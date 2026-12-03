// The takeover: the one place where the active version changes.
//
// It happens only for a proposal that is in force (its challenge period passed unchallenged, the arbitrator
// upheld it, or the owner let it through in public). The order is fixed: say it on the log first, switch
// after. If any message fails to reach the log, nothing is switched, and a later retry carries on from the
// messages that did get through.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LogMessage, LogRef, Proposal, ProposalState, PublicLog } from '../types.js';
import { canonical, fromCanonical, hashOf, sha256Hex } from './canon.js';
import { type BrainStore, type StoredVersion, writeAtomic } from './store.js';
import { type ChangedPart, sameConfig, validateCandidate, versionHashOf } from './version.js';

/** Tells what state a proposal is in. Supplied by the part that runs challenge periods and rulings. */
export type ProposalStateOf = (proposalId: string) => Promise<ProposalState>;

export type TakeoverResult =
  | { switched: true; active: StoredVersion; refs: Record<string, LogRef>; alreadyDone: boolean }
  // `retry` is set only when the log would not take the messages: the same call may succeed later. Every
  // other refusal is final for this proposal.
  | { switched: false; why: string; retry?: true };

export interface TakeoverOptions {
  proposal: Proposal;
  stateOf: ProposalStateOf;
  store: BrainStore;
  log: PublicLog;
  now?: () => Date;
  allowedModels?: readonly string[];
}

/** What has reached the log so far for one proposal, kept beside the versions so a retry can carry on. */
interface Journal {
  proposalHash: string;
  refs: Record<string, LogRef>; // "handover", "config:prompt", "config:thresholds", "config:model"
  switchedAt: string | null;
}

const journalFile = (proposalId: string): string => `takeover-${proposalId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;

function readJournal(path: string, proposalHash: string): Journal {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { proposalHash, refs: {}, switchedAt: null };
  }
  const journal = fromCanonical(text) as Journal;
  // The same id with different contents is a different proposal; never carry on from its messages.
  if (journal.proposalHash !== proposalHash) throw new Error('a different proposal with this id was already taken up');
  return journal;
}

export async function takeOver(opts: TakeoverOptions): Promise<TakeoverResult> {
  const { proposal, store, log } = opts;
  const now = opts.now ?? (() => new Date());
  if (proposal.kind !== 'heir' || proposal.body.kind !== 'heir') return { switched: false, why: 'not an heir proposal' };
  const handover = proposal.body.handover;

  const state = await opts.stateOf(proposal.id);
  if (state !== 'in-force') return { switched: false, why: `the proposal is ${state}, not in force` };

  const proposalHash = hashOf(proposal);
  const journalPath = join(store.root, journalFile(proposal.id));
  const journal = readJournal(journalPath, proposalHash);
  const toHash = versionHashOf(handover.to);
  const fromHash = versionHashOf(handover.from);

  const activeHash = store.activeHash();
  if (activeHash === toHash && journal.refs.handover !== undefined) {
    // Already switched by an earlier attempt. If that attempt stopped before noting it, note it now.
    if (journal.switchedAt === null) {
      journal.switchedAt = now().toISOString();
      writeAtomic(journalPath, canonical(journal));
    }
    return { switched: true, active: store.active(), refs: journal.refs, alreadyDone: true };
  }
  // A proposal speaks for the pair of versions it compared. If the seat has changed hands since, it is stale.
  if (activeHash !== fromHash) return { switched: false, why: 'the active version is not the one this proposal was tried against' };

  // Read both versions back from disk and check the heir once more, exactly as when it was written.
  if (!store.has(toHash)) return { switched: false, why: 'the proposed version is not in the store' };
  let parent: StoredVersion;
  let candidate: StoredVersion;
  try {
    parent = store.get(fromHash);
    candidate = store.get(toHash); // fails if a folder's contents no longer hash to its name
  } catch (err) {
    return { switched: false, why: `a version could not be read back from the store: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!sameConfig(candidate.config, handover.to) || !sameConfig(parent.config, handover.from)) {
    return { switched: false, why: 'the stored versions do not match the handover' };
  }
  // An heir descends from the version it replaces. One written from any other version was never tried against this one.
  if (candidate.meta.parent !== fromHash) return { switched: false, why: 'the proposed version was not written from the active version' };
  const checked = validateCandidate(
    parent,
    { promptTemplate: candidate.promptTemplate, thresholds: candidate.thresholds, model: candidate.model },
    { allowedModels: opts.allowedModels },
  );
  if (!checked.ok) return { switched: false, why: `the proposed version does not pass validation: ${checked.why.join('; ')}` };

  // Words first. Each message is recorded as soon as it is on the log, so a retry never says it twice.
  const say = async (key: string, msg: LogMessage): Promise<void> => {
    if (journal.refs[key] !== undefined) return;
    journal.refs[key] = await log.publish(msg);
    writeAtomic(journalPath, canonical(journal));
  };
  const hashFor: Record<ChangedPart, string> = {
    prompt: candidate.config.promptHash,
    thresholds: candidate.config.thresholdsHash,
    model: sha256Hex(candidate.model), // a model has no file to fingerprint, so its name is hashed
  };
  try {
    await say('handover', { v: 1, type: 'handover', handover });
    for (const part of checked.changed) {
      await say(`config:${part}`, { v: 1, type: 'config', what: part, hash: hashFor[part], at: now().toISOString() });
    }
  } catch (err) {
    return { switched: false, retry: true, why: `the log did not take the takeover messages: ${err instanceof Error ? err.message : String(err)}` };
  }

  // Then the switch, in one step. The store checks once more that the seat is still held by the version this
  // proposal was tried against: another takeover may have finished while the messages above were on their way.
  let active: StoredVersion;
  try {
    active = store.handOver(fromHash, toHash);
  } catch (err) {
    return { switched: false, why: `the switch was refused: ${err instanceof Error ? err.message : String(err)}` };
  }
  journal.switchedAt = now().toISOString();
  writeAtomic(journalPath, canonical(journal));
  return { switched: true, active, refs: journal.refs, alreadyDone: false };
}
