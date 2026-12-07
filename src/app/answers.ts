// What the model answered, every time it was asked: one record per venue it was shown, for each check
// (quick or deep). The records go into the round's notes, one line per venue, and onto the end of a file in
// the data folder, so that a round in which the model kept money out says why in the model's own words.
// They hold the model's text, names and numbers only; nothing of a key or the keyring ever reaches them.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Network } from '../config.js';
import type { BrainTrace } from '../brain/claude-brain.js';
import { lookupWords } from '../brain/lookups.js';
import type { PlacementView } from '../brain/prompt.js';
import type { Lookup } from '../types.js';

export const answersFileName = (network: Network): string => `model-answers.${network}.jsonl`;
export const answersFile = (dataDir: string, network: Network): string => join(dataDir, answersFileName(network));

export interface AnswerRecord {
  at: string; // the round's time
  asked: string; // why the model was asked this round
  check: 'quick' | 'deep';
  model: string; // the model the call was made for
  answeredBy: string; // the model the CLI said answered; empty when none did
  venueId: string;
  /** answered: a word that passed the check. refused: the check dropped it. missing: no word for this venue. failed: no usable answer came back at all. */
  outcome: 'answered' | 'refused' | 'missing' | 'failed';
  word: string | null;
  fractionBps?: number;
  kind?: string;
  reason: string | null; // the model's own words
  unsure?: { question: string; chancePct: number };
  decidedBy: string; // "model", or the rule that stood in, or "nobody" when no word for the venue stands
  problem?: string; // why the model's answer was not used, as the brain recorded it
  needsDeepReview?: boolean;
  costUsd: number; // what the CLI reported for the call, a dropped try with lookups and the reading of fetched pages included
  /**
   * Every lookup the model made in this call (the tool, the address or the words searched, the time, its
   * fate). `lookupsUsed`: the answer on this record came from the try that made them. `lookupProblem`: why
   * that try was dropped and the model asked again without tools, or why none was tried.
   */
  lookups?: Lookup[];
  lookupsUsed?: boolean;
  lookupProblem?: string;
  seconds: number;
  attempts: number;
  drill: boolean;
  /** What the model was shown about the venue: the figures its word rests on, an addition's own when it had them. */
  shown?: Pick<PlacementView, 'grade' | 'placedUsd' | 'roomUsd' | 'feesPerDayUsd' | 'moveCostUsd' | 'addFeesPerDayUsd' | 'addCostUsd' | 'entryBlockedBy'>;
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** One record per venue the model was shown, for one call of the model. */
export function answerRecords(o: { at: string; asked: string; drill: boolean; trace: BrainTrace; venues: string[]; placements: PlacementView[] }): AnswerRecord[] {
  const { trace } = o;
  const failed = trace.cause !== undefined;
  return o.venues.map((venueId) => {
    const p = o.placements.find((x) => x.venueId === venueId);
    const a = trace.answers.find((x) => x.venueId === venueId);
    const outcome: AnswerRecord['outcome'] = a?.refused !== undefined ? 'refused' : failed ? 'failed' : a ? 'answered' : 'missing';
    const problem =
      outcome === 'refused'
        ? `the answer check refused it: ${a!.refused}`
        : outcome === 'failed'
          ? `${trace.cause}${trace.detail ? `: ${trace.detail}` : ''}`
          : outcome === 'missing'
            ? 'the model gave no word for this venue'
            : undefined;
    return {
      at: o.at,
      asked: o.asked,
      check: trace.mode === 'review' ? 'deep' : 'quick',
      model: trace.asked,
      answeredBy: trace.model,
      venueId,
      outcome,
      word: a ? a.word : null,
      ...(a?.fractionBps !== undefined ? { fractionBps: a.fractionBps } : {}),
      ...(a?.kind !== undefined ? { kind: a.kind } : {}),
      reason: a ? a.reason : null,
      ...(a?.unsure ? { unsure: a.unsure } : {}),
      decidedBy: outcome === 'answered' ? 'model' : failed ? 'rule (model-unavailable): nothing changes on the model\'s account' : 'nobody: no usable word for this venue',
      ...(problem ? { problem: oneLine(problem) } : {}),
      ...(trace.needsDeepReview !== undefined ? { needsDeepReview: trace.needsDeepReview } : {}),
      costUsd: trace.costUsd,
      ...(trace.lookups.length > 0 ? { lookups: trace.lookups, lookupsUsed: trace.lookupsUsed } : {}),
      ...(trace.lookupProblem ? { lookupProblem: oneLine(trace.lookupProblem) } : {}),
      seconds: Math.round(trace.seconds * 10) / 10,
      attempts: trace.attempts,
      drill: o.drill,
      ...(p
        ? {
            shown: {
              grade: p.grade,
              placedUsd: p.placedUsd,
              roomUsd: p.roomUsd,
              feesPerDayUsd: p.feesPerDayUsd,
              moveCostUsd: p.moveCostUsd,
              ...(p.addFeesPerDayUsd !== undefined ? { addFeesPerDayUsd: p.addFeesPerDayUsd } : {}),
              ...(p.addCostUsd !== undefined ? { addCostUsd: p.addCostUsd } : {}),
              ...(p.entryBlockedBy ? { entryBlockedBy: p.entryBlockedBy } : {}),
            },
          }
        : {}),
    };
  });
}

/** The record as one line of the round's notes. */
export function answerNote(r: AnswerRecord): string {
  const head = `model answer (${r.check === 'deep' ? 'deep review' : 'quick check'}, ${r.answeredBy || r.model}, ${r.seconds.toFixed(1)} s, $${r.costUsd.toFixed(4)}, decided by ${r.decidedBy})`;
  const addition =
    r.shown?.addFeesPerDayUsd !== undefined || r.shown?.addCostUsd !== undefined
      ? `, an addition's fees $${r.shown.addFeesPerDayUsd ?? 0}/day and cost $${r.shown.addCostUsd ?? 0}`
      : '';
  const shown = r.shown ? ` [shown: room $${r.shown.roomUsd}, fees $${r.shown.feesPerDayUsd}/day, move cost $${r.shown.moveCostUsd}${addition}${r.shown.entryBlockedBy ? `, entry blocked: ${r.shown.entryBlockedBy}` : ''}]` : '';
  const said = r.word === null ? 'no word' : `${r.word}${r.fractionBps !== undefined ? ` ${r.fractionBps} bps` : ''}${r.kind ? ` (${r.kind})` : ''}`;
  const reason = r.reason ? `: "${oneLine(r.reason)}"` : '';
  const problem = r.problem ? `; NOT USED: ${r.problem}` : '';
  const unsure = r.unsure ? `; unsure: "${oneLine(r.unsure.question)}" (${r.unsure.chancePct}%)` : '';
  const looked = r.lookups?.length ? ` [looked up${r.lookupsUsed ? '' : ', in a try that was dropped'}: ${r.lookups.map(lookupWords).join('; ')}]` : '';
  const lookupProblem = r.lookupProblem ? ` [lookups: ${r.lookupProblem}]` : '';
  return `${head}: ${r.venueId} ${said}${reason}${unsure}${problem}${shown}${looked}${lookupProblem}`;
}

/** Adds the records to the end of the answers file, one JSON line each. */
export function appendAnswers(file: string, records: AnswerRecord[]): void {
  if (records.length === 0) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
