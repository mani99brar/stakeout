// The heir's trials, read from the public record only. A trial is one new version of the agent's judgement that the
// agent drafted (a `heir-candidate` message), its ghost run beside the live version (`ghost-call` messages: the new
// version's answer to each case the live version put to its model; no money moves on them), the owner's early end of
// that run (a `bypass` with target `ghost-run`), the comparison's proposal (a `proposal` of kind `heir`) and the
// handover. Pure: it reads no network and never throws for a well-formed record.
//
// The product's own rules it follows:
// - A run id is `ghost-<UTC start, YYYYMMDDTHHMMSS>-<the first 8 hex of the new version's hash>`, and a run lasts six
//   hours (GHOST_RUN_MS). A run id reaches the log only with a ghost call, the owner's early end or the proposal; until
//   then the run's start is taken as the draft's own time on the log, as the agent starts the run straight after.
// - After a run ends, the agent waits up to an hour for outcomes it does not know yet (the cycle's settle time), then
//   compares. It proposes a handover only if the new version scored higher on the cases it could score and answered
//   each of them with its own model (src/heir/compare.ts); a run it drops leaves no message, so the log never says
//   which of these failed.
// - A run with no case on the log can never be proposed: the new version must have answered every scored case.
// - The proposal opens a challenge period; the governance rules (governance.js) give its state. The new version
//   takes the seat with a `handover` message once the proposal is in force.
import { msOf } from './time.js';
import { CALL_KINDS, lookupText, RULES, shareText, spanText, utcText } from './plain.js';

export const GHOST_RUN_MS = 6 * 60 * 60 * 1000; // src/heir/ghost.ts GHOST_RUN_MS, the owner's ruling
export const SETTLE_MS = 60 * 60 * 1000; // src/heir/cycle.ts settleMs, one hour by default
export const GRACE_MS = 10 * 60 * 1000; // a round or two for the agent to post what it settled
export const PAIR_MS = 20 * 60 * 1000; // a live call and the ghost call of the same round sit at most this far apart
export const WINDOW_MS = 24 * 60 * 60 * 1000; // a finished trial is "current" for a day

const RUN_ID = /^ghost-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})-([0-9a-f]{8})$/;
const REPLAY = /^\[replay:([a-z0-9-]{1,48})\]\s*/;

const same = (a, b) => !!a && !!b && a.model === b.model && a.promptHash === b.promptHash && a.thresholdsHash === b.thresholdsHash;

/** The start time a run id carries, as an ISO time, or null when it is not a run id. */
export function runStart(runId) {
  const m = RUN_ID.exec(String(runId || ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : null;
}

/** The parts a new version changed, by comparing its three fingerprints with its parent's. */
export function changedParts(version, parent) {
  const out = [];
  if (version.promptHash !== parent.promptHash) out.push('prompt');
  if (version.thresholdsHash !== parent.thresholdsHash) out.push('thresholds');
  if (version.model !== parent.model) out.push('model');
  return out;
}
const PART_WORDS = { prompt: 'its prompt', thresholds: 'its thresholds', model: 'its model' };
function changedText(parts) {
  const w = parts.map((p) => PART_WORDS[p]);
  if (!w.length) return 'Nothing: the two versions have the same fingerprints';
  const s = w.length === 1 ? w[0] : `${w.slice(0, -1).join(', ')} and ${w[w.length - 1]}`;
  return s[0].toUpperCase() + s.slice(1);
}

/** "5 h 12 min left", "40 min left", "under a minute left". */
export function leftText(ms) {
  if (!(ms > 0)) return 'no time left';
  if (ms < 60000) return 'under a minute left';
  const totalMin = Math.floor(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h} h${m ? ` ${m} min` : ''} left` : `${m} min left`;
}

/** A time for a short line: "21:40 UTC" on the day of `nowMs`, else "7 Dec, 01:40 UTC". */
function clockAt(iso, nowMs) {
  const a = new Date(msOf(iso));
  const b = new Date(nowMs);
  const sameDay = a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() === b.getUTCDate();
  return utcText(iso, { date: !sameDay });
}
const isoOf = (ms) => new Date(ms).toISOString();

/**
 * Where a trial stands at `nowMs`, in words for a quick look and one sentence for its sheet. Worked out again as
 * time passes (a run ends, a settling hour runs out) with no new message on the log.
 * { state, open, label, value, sentence, leftMs, fraction, dueBy, settledAt }
 * state: 'running' | 'settling' | 'ended' | 'ended-early' | 'proposed' | 'challenged' | 'in-force' | 'rejected' | 'took-seat'
 */
export function trialNow(t, nowMs = Date.now()) {
  const at = (iso) => clockAt(iso, nowMs);
  const base = { leftMs: null, fraction: null, dueBy: null, settledAt: null };
  const open = (o) => ({ ...base, open: true, label: 'Heir on trial', ...o });
  const done = (o) => ({ ...base, open: false, label: 'Heir trial', ...o });
  if (t.handover) {
    return done({ state: 'took-seat', value: 'Took the seat', sentence: `The new version took the seat at ${at(t.handover.publishedAt)}.`, settledAt: t.handover.publishedAt });
  }
  const p = t.proposal;
  if (p) {
    if (p.state === 'waiting') return open({ state: 'proposed', value: `Proposed, challenge ends ${at(p.challengeEndsAt)}`, sentence: `The agent proposed the handover. Anyone may object until ${at(p.challengeEndsAt)}; unchallenged, the new version then takes the seat.` });
    if (p.state === 'challenged') return open({ state: 'challenged', value: 'Challenged, waiting for the arbitrator', sentence: 'Someone objected to the handover before its challenge period ended. The arbitrator’s ruling decides it.' });
    if (p.state === 'in-force') return open({ state: 'in-force', value: 'Approved, taking the seat', sentence: `The handover is in force${p.decidedAt ? ` since ${at(p.decidedAt)}` : ''}. The new version takes the seat at the agent’s next step, which it says on the log.` });
    return done({ state: 'rejected', value: 'Proposal rejected', sentence: `The handover was not approved${p.why ? `: ${p.why}` : ''}. The live version keeps the seat.`, settledAt: p.decidedAt || p.challengeEndsAt });
  }
  const startMs = msOf(t.startsAt);
  const endsMs = msOf(t.endsAt);
  const early = t.endedEarly;
  if (!early && nowMs < endsMs) {
    const leftMs = endsMs - nowMs;
    return open({ state: 'running', value: leftText(leftMs), sentence: `It runs until ${at(t.endsAt)}${t.startExact ? '' : ' (about)'}, unless the owner ends it early.`, leftMs, fraction: Math.max(0, Math.min(1, (nowMs - startMs) / (endsMs - startMs))) });
  }
  const endIso = early ? early.at : t.endsAt;
  const endMs = msOf(endIso);
  if (!t.cases.length) {
    return early
      ? done({ state: 'ended-early', value: 'Ended early by the owner', sentence: `The owner ended the run early at ${at(endIso)}, before any case was seen. There was nothing to compare, so no handover is proposed.`, settledAt: endIso })
      : done({ state: 'ended', value: 'Ended, no handover', sentence: `The run ended at ${at(endIso)} with no case on the log. There was nothing to compare, so no handover is proposed.`, settledAt: endIso });
  }
  const dueMs = endMs + SETTLE_MS;
  if (nowMs < dueMs + GRACE_MS) {
    return open({
      state: 'settling',
      value: `${early ? 'Ended early' : 'Run over'}, comparison due by ${at(isoOf(dueMs))}`,
      sentence: `${early ? `The owner ended the run early at ${at(endIso)}.` : `The run ended at ${at(endIso)}.`} The agent may wait up to an hour for the outcome of each case, then compares the two versions. A handover is proposed only if the new version scored higher.`,
      dueBy: isoOf(dueMs),
    });
  }
  return done({
    state: 'ended',
    value: `${early ? 'Ended early' : 'Ended'}, no handover`,
    sentence: `${early ? `The owner ended the run early at ${at(endIso)}.` : `The run ended at ${at(endIso)}.`} No handover was proposed, so the live version keeps the seat.`,
    settledAt: isoOf(dueMs),
  });
}

/** The newest trial when it is still open or settled within the last day; else null. */
export function currentTrial(trials, nowMs = Date.now()) {
  const t = trials && trials[0];
  if (!t) return null;
  const s = trialNow(t, nowMs);
  if (s.open) return t;
  return s.settledAt && nowMs - msOf(s.settledAt) < WINDOW_MS ? t : null;
}

/**
 * Every trial on the record, newest first.
 * opts: { calls: the calls topic's entries ({ msg, ref }), gov: the governance rules' result (or null; its owner's
 *         notes give the direction), liveCalls: the part `calls.list`, venue(id), L: link makers, nowMs }
 */
export function buildTrials({ calls, gov, liveCalls, venue, L, nowMs }) {
  const candidates = [];
  const ghosts = [];
  const handovers = [];
  for (const e of calls) {
    if (e.msg.type === 'heir-candidate') candidates.push(e);
    else if (e.msg.type === 'ghost-call') ghosts.push(e);
    else if (e.msg.type === 'handover') handovers.push(e);
  }
  const byTime = (a, b) => msOf(a.ref.consensusAt) - msOf(b.ref.consensusAt) || a.ref.sequenceNumber - b.ref.sequenceNumber;
  candidates.sort(byTime);
  ghosts.sort(byTime);
  const notes = gov ? gov.ownerNotes || [] : [];
  const bypasses = gov ? gov.ghostRunBypasses || [] : [];
  const proposals = gov ? (gov.proposals || []).filter((p) => p.proposal && p.proposal.kind === 'heir') : [];
  const live = (liveCalls || []).slice().sort((a, b) => msOf(a.publishedAt) - msOf(b.publishedAt));

  const trials = candidates.map((c) => {
    const m = c.msg;
    const short = m.hash.slice(0, 8);
    // The run id: from a ghost call, the owner's early end or the proposal, whichever names one first.
    const ours = (id) => RUN_ID.test(String(id || '')) && String(id).endsWith(`-${short}`) && msOf(runStart(id)) >= msOf(c.ref.consensusAt) - 60000;
    const runId =
      (ghosts.find((g) => ours(g.msg.runId)) || {}).msg?.runId ||
      (bypasses.find((b) => ours(b.proposalId)) || {}).proposalId ||
      ((proposals.find((p) => ours(String(p.proposal.id).replace(/^heir:/, ''))) || {}).proposal?.id || '').replace(/^heir:/, '') ||
      null;
    const startsAt = runId ? runStart(runId) : c.ref.consensusAt;
    const endsAt = isoOf(msOf(startsAt) + GHOST_RUN_MS);
    const bp = runId ? bypasses.find((b) => b.proposalId === runId && msOf(b.ref.consensusAt) < msOf(endsAt)) : null;
    const order = m.order !== undefined ? notes.find((n) => n.what === 'draft-heir' && n.ref.sequenceNumber === m.order) || null : null;
    const changed = changedParts(m.version, m.parent);

    // The cases: this run's ghost calls, each beside the live call of the same round on the same venue.
    const mine = runId ? ghosts.filter((g) => g.msg.runId === runId) : [];
    const replayLive = new Map(); // replay id -> the live version's own ghost call
    const cases = [];
    let prevMs = msOf(startsAt) - 1;
    for (const g of mine) {
      const call = g.msg.call;
      const replayId = call.drill === true && REPLAY.test(call.reason) ? REPLAY.exec(call.reason)[1] : null;
      if (replayId && same(g.msg.version, m.parent) && !same(g.msg.version, m.version)) {
        replayLive.set(replayId, g);
        continue;
      }
      if (!same(g.msg.version, m.version)) continue; // not an answer of this run's new version
      const gMs = msOf(g.ref.consensusAt);
      const v = venue(call.venueId);
      const out = {
        key: `ghost:${g.ref.sequenceNumber}`,
        at: call.at,
        publishedAt: g.ref.consensusAt,
        venueId: call.venueId,
        venueName: v.name,
        replay: !!replayId,
        replayId,
        next: answerOf(call, L.message(g.ref)),
        live: null,
        pairedBy: null,
        nearest: null,
        differ: null,
      };
      if (replayId) {
        const lg = replayLive.get(replayId);
        if (lg) {
          out.live = answerOf(lg.msg.call, L.message(lg.ref));
          out.pairedBy = 'replay';
        }
      } else {
        // Live calls published after the run's previous case and before this one, decided in the round this case
        // answers (no earlier than PAIR_MS before the new version's answer): the newest such round, same venue.
        const between = live.filter((lc) => msOf(lc.publishedAt) > prevMs && msOf(lc.publishedAt) < gMs && msOf(lc.at) <= msOf(call.at) && msOf(call.at) - msOf(lc.at) <= PAIR_MS);
        const roundAt = between.reduce((mx, lc) => Math.max(mx, msOf(lc.at)), -Infinity);
        const round = between.filter((lc) => msOf(lc.at) === roundAt);
        const hit = round.find((lc) => lc.venueId === call.venueId);
        if (hit) {
          out.live = liveAnswerOf(hit);
          out.pairedBy = 'round';
        } else {
          const near = live.filter((lc) => msOf(lc.publishedAt) < gMs).pop();
          if (near) out.nearest = { seq: near.seq, word: near.word, share: near.share, venueName: near.venueName, at: near.at, publishedAt: near.publishedAt, sameRound: round.includes(near), link: near.links.message };
        }
        prevMs = gMs;
      }
      if (out.live) out.differ = out.live.word !== out.next.word || (out.live.word === 'PARTIAL' && out.live.fractionBps !== out.next.fractionBps);
      cases.push(out);
    }
    cases.reverse(); // newest first

    const pr = proposals.find((p) => (runId && p.proposal.id === `heir:${runId}`) || (same(p.proposal.body.handover.to, m.version) && same(p.proposal.body.handover.from, m.parent)));
    const ho = handovers.find((h) => same(h.msg.handover.to, m.version) && same(h.msg.handover.from, m.parent) && msOf(h.ref.consensusAt) >= msOf(c.ref.consensusAt));
    const trial = {
      key: m.hash,
      runId,
      startsAt,
      startExact: !!runId,
      endsAt,
      lengthText: spanText(GHOST_RUN_MS),
      endedEarly: bp ? { at: bp.ref.consensusAt, note: bp.note, link: L.message(bp.ref) } : null,
      live: { hash: m.parentHash, fingerprint: L.hash(m.parentHash), ...m.parent },
      next: { hash: m.hash, fingerprint: L.hash(m.hash), ...m.version },
      changed,
      changedText: changedText(changed),
      why: m.why,
      record: m.record,
      recordText: `Drafted from ${m.record.scored} scored ${m.record.scored === 1 ? 'call' : 'calls'} of the live version: ${m.record.misses} ${m.record.misses === 1 ? 'miss' : 'misses'}, ${m.record.falseAlarms} false ${m.record.falseAlarms === 1 ? 'alarm' : 'alarms'}, ${m.record.leftOut} left out.`,
      drafted: { at: m.at, publishedAt: c.ref.consensusAt, link: L.message(c.ref) },
      byOwner: m.order !== undefined,
      orderSeq: m.order ?? null,
      order: order ? { seq: order.ref.sequenceNumber, note: order.note, at: order.ref.consensusAt, link: L.message(order.ref) } : null,
      staged: m.drill === true,
      lookups: (m.lookups || []).map((l) => ({ ...l, text: lookupText(l) })),
      cases,
      proposal: pr
        ? {
            id: pr.proposal.id,
            state: pr.state,
            how: pr.how ?? null,
            why: pr.why ?? null,
            at: pr.waitFrom,
            decidedAt: pr.decidedAt ?? null,
            challengeEndsAt: pr.challengeEndsAt,
            scoreFrom: pr.proposal.body.handover.trial.scoreFrom,
            scoreTo: pr.proposal.body.handover.trial.scoreTo,
            casesFingerprint: L.hash(pr.proposal.body.handover.trial.casesHash),
            challenges: (pr.challenges || []).map((x) => ({ by: L.account(x.payer), reason: x.reason, link: L.message(x.ref) })),
            ruling: pr.ruling ? { upheld: pr.ruling.upheld, note: pr.ruling.note, link: L.message(pr.ruling.ref) } : null,
            link: L.message(pr.ref),
          }
        : null,
      handover: ho ? { at: ho.msg.handover.at, publishedAt: ho.ref.consensusAt, link: L.message(ho.ref) } : null,
    };
    trial.status = trialNow(trial, nowMs);
    return trial;
  });
  trials.reverse(); // newest first
  return { trials, current: currentTrial(trials, nowMs) };
}

function answerOf(call, link) {
  const by = call.decidedBy;
  return {
    word: call.word,
    fractionBps: call.fractionBps ?? null,
    share: call.word === 'PARTIAL' ? shareText(call.fractionBps) : call.word === 'LEAVE' ? 'all' : null,
    reason: String(call.reason).replace(REPLAY, ''),
    kind: call.kind,
    kindText: CALL_KINDS[call.kind],
    decidedBy: by.by === 'model' ? 'its model' : `a fixed rule: ${RULES[by.rule] || by.rule}`,
    lookups: (call.lookups || []).map((l) => ({ ...l, text: lookupText(l) })),
    at: call.at,
    link,
  };
}

function liveAnswerOf(c) {
  return {
    seq: c.seq,
    word: c.word,
    fractionBps: c.fractionBps ?? null,
    share: c.share,
    reason: c.reason,
    kind: c.kind,
    kindText: c.kindText,
    decidedBy: c.decidedBy.by === 'model' ? 'its model' : `a fixed rule: ${RULES[c.decidedBy.rule] || c.decidedBy.rule}`,
    lookups: c.lookups || [],
    at: c.at,
    title: c.title,
    link: c.links.message,
  };
}
