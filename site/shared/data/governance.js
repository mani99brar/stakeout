// What is in force on the governance topic: the leash, the owner's policy fingerprint, each request's state.
// This is the agent's own rule set, carried over line for line, so the page reaches the same answer the agent
// and its owner's terminal tools reach from the same public messages. The topic is open to anyone, so who sent
// a message is the account that paid for it (as the mirror node records it), never a name inside the message.
//
// The rules, in short:
// 1. The first leash is a leash message paid by the owner.
// 2. A shorter leash (no limit raised) from the agent or the owner is a cut and counts at once.
// 3. A longer leash needs a request (a proposal) paid by the agent. It comes into force when its challenge
//    period ends unchallenged, when the arbitrator upholds it after a challenge, or on the owner's bypass.
// 4. A request lapses if the leash changes before it comes into force.
// 5. Exit-only is a switch only the owner's re-arm turns off.
// 6. A market answer or a handover counts only as a request that came into force.
import { checkMessage } from './schema.js';
import { isoToNanos, nanosToIso, toNanos } from './time.js';

export const DEFAULT_CHALLENGE_PERIOD_MS = 4 * 60 * 60 * 1000;
const GRADES = ['A', 'B', 'C', 'D'];
const ACCOUNT_ID = /^\d+\.\d+\.\d+$/;

// The lookup tools a leash without lists gives: the agent's fixed set.
const LOOKUP_HOSTS = ['mainnet-public.mirrornode.hedera.com', 'mainnet.mirrornode.hedera.com', 'testnet.mirrornode.hedera.com', 'api.saucerswap.finance', 'hashscan.io'];
const defaultTools = () => {
  const fixed = [...LOOKUP_HOSTS.map((h) => `fetch:${h}`), 'search'];
  return { review: [...fixed], writer: [...fixed] };
};
const list = (v) => (Array.isArray(v) ? v : []);
export function toolsInForce(leash) {
  const own = leash?.tools;
  if (own === undefined || own === null) return defaultTools();
  return { review: list(own.review).map(String), writer: list(own.writer).map(String) };
}
function toolsBeyond(next, current) {
  if (!next) return undefined;
  const more = { review: [], writer: [] };
  for (const role of ['review', 'writer']) more[role] = list(next[role]).map(String).filter((entry, i, all) => !current[role].includes(entry) && all.indexOf(entry) === i);
  return more.review.length + more.writer.length > 0 ? more : undefined;
}
const longerOnTools = (next, current) => toolsBeyond(toolsInForce(next), toolsInForce(current)) !== undefined;

export function longerOn(next, current) {
  const longer = [];
  if (next.allowedVenues.some((venue) => !current.allowedVenues.includes(venue))) longer.push('allowedVenues');
  if (next.maxTotalUsd > current.maxTotalUsd) longer.push('maxTotalUsd');
  for (const grade of GRADES) if (next.maxUsdByGrade[grade] > current.maxUsdByGrade[grade]) longer.push(`maxUsdByGrade.${grade}`);
  if (next.maxMovingUsd > current.maxMovingUsd) longer.push('maxMovingUsd');
  if (next.securityFloor < current.securityFloor) longer.push('securityFloor');
  if (next.dataBudgetUsdPerDay > current.dataBudgetUsdPerDay) longer.push('dataBudgetUsdPerDay');
  if (next.paidSources.some((source) => !current.paidSources.includes(source))) longer.push('paidSources');
  if (longerOnTools(next, current)) longer.push('tools');
  if (current.lossStopPct !== null && (next.lossStopPct === null || next.lossStopPct > current.lossStopPct)) longer.push('lossStopPct');
  if (current.exitOnly && !next.exitOnly) longer.push('exitOnly');
  return longer;
}

/**
 * entries: [{ msg (unchecked), ref: { topicId, sequenceNumber, consensusAt, url }, payer }]
 * config: { owner, arbitrator, agent, network, now, challengePeriodMs, topicId }
 */
export function reduceGovernance(entries, config) {
  for (const role of ['owner', 'arbitrator', 'agent']) {
    if (typeof config[role] !== 'string' || !ACCOUNT_ID.test(config[role])) throw new Error(`governance config: ${role} must be an account id like 0.0.123`);
  }
  const periodMs = config.challengePeriodMs ?? DEFAULT_CHALLENGE_PERIOD_MS;
  if (!Number.isSafeInteger(periodMs) || periodMs < 0) throw new Error('governance config: challengePeriodMs must be a whole number of milliseconds');
  if (config.network === 'mainnet' && periodMs < DEFAULT_CHALLENGE_PERIOD_MS) throw new Error('governance config: on mainnet the challenge period is at least four hours');
  const periodNs = BigInt(periodMs) * 1000000n;
  const nowNs = toNanos(config.now);

  let leash = null;
  const leashHistory = [];
  const proposals = new Map();
  const answers = [];
  const handovers = [];
  let policy = null;
  const ownerNotes = [];
  const ownerOrders = [];
  const ghostRunBypasses = [];
  const ignored = [];

  const ignore = (entry, why, type) => {
    ignored.push({ ref: entry.ref, payer: String(entry.payer), ...(type ? { type } : {}), why });
  };
  const versionAfter = (posted) => (leash && posted <= leash.leash.version ? leash.leash.version + 1 : posted);
  const lapsePendingLeashRequests = (atNs, except) => {
    for (const p of proposals.values()) {
      if (p.proposal.kind !== 'leash' || p.proposal.id === except) continue;
      if (p.state !== 'waiting' && p.state !== 'challenged') continue;
      p.state = 'rejected';
      p.how = 'lapsed';
      p.decidedAt = nanosToIso(atNs);
      p.why = 'the leash changed after this request was posted; post it again against the new leash';
    }
  };
  const setLeash = (next, atNs, exceptProposal) => {
    leash = next;
    leashHistory.push(next);
    lapsePendingLeashRequests(atNs, exceptProposal);
  };

  const enforce = (p, atNs, how) => {
    const since = nanosToIso(atNs);
    const reject = (why) => {
      p.state = 'rejected';
      p.how = 'refused';
      p.decidedAt = since;
      p.why = why;
    };
    const body = p.proposal.body;
    if (body.kind === 'leash') {
      if (!leash || body.leash.version !== leash.leash.version + 1) {
        reject('the leash changed after this request was posted');
        return;
      }
      const stayExitOnly = leash.leash.exitOnly && !body.leash.exitOnly;
      setLeash(
        {
          leash: { ...body.leash, exitOnly: leash.leash.exitOnly || body.leash.exitOnly },
          signedBy: p.payer,
          logRef: p.ref,
          since,
          via: 'proposal',
          proposalId: p.proposal.id,
          ...(stayExitOnly ? { note: 'exit-only stays on until the owner re-arms' } : {}),
        },
        atNs,
        p.proposal.id,
      );
    } else if (body.kind === 'market-answer') {
      if (answers.some((a) => a.questionId === body.questionId)) {
        reject('this question already has an answer in force');
        return;
      }
      answers.push({ questionId: body.questionId, answer: body.answer, evidence: body.evidence, proposalId: p.proposal.id, since, ref: p.ref });
    } else {
      handovers.push({ handover: body.handover, proposalId: p.proposal.id, since, ref: p.ref });
    }
    p.state = 'in-force';
    p.how = how;
    p.decidedAt = since;
  };

  const matureUpTo = (upToNs) => {
    for (;;) {
      let due;
      for (const p of proposals.values()) {
        if (p.state !== 'waiting' || p.endNs > upToNs) continue;
        if (!due || p.endNs < due.endNs || (p.endNs === due.endNs && p.seq < due.seq)) due = p;
      }
      if (!due) return;
      enforce(due, due.endNs, 'unchallenged');
    }
  };

  const apply = (entry, atNs) => {
    const parsed = checkMessage(entry.msg);
    if (!parsed.ok) return ignore(entry, `malformed: ${parsed.why}`);
    const msg = parsed.msg;
    const payer = entry.payer;
    const at = nanosToIso(atNs);

    switch (msg.type) {
      case 'policy': {
        if (payer !== config.owner) return ignore(entry, 'only the owner sets the policy', msg.type);
        policy = { hash: msg.hash, since: at, ref: entry.ref };
        return;
      }
      case 'leash': {
        if (msg.leash.network !== config.network) return ignore(entry, `this leash is for ${msg.leash.network}`, msg.type);
        const keptTools = leash !== null && msg.leash.tools === undefined && leash.leash.tools !== undefined;
        const posted = keptTools ? { ...msg.leash, tools: leash.leash.tools } : msg.leash;
        if (!leash) {
          if (payer !== config.owner) return ignore(entry, 'the first leash must come from the owner', msg.type);
          setLeash({ leash: posted, signedBy: payer, logRef: entry.ref, since: at, via: 'first-leash' }, atNs);
          return;
        }
        const fromOwner = payer === config.owner;
        if (!fromOwner && payer !== config.agent) return ignore(entry, 'only the owner or the agent may cut the leash', msg.type);
        const version = versionAfter(posted.version);
        const longer = longerOn(posted, leash.leash);
        if (longer.length === 0) {
          setLeash({ leash: { ...posted, version }, signedBy: payer, logRef: entry.ref, since: at, via: 'cut', ...(keptTools ? { note: 'this message names no tools: the lists in force stay' } : {}) }, atNs);
          return;
        }
        if (posted.exitOnly && !leash.leash.exitOnly) {
          setLeash(
            {
              leash: { ...leash.leash, version: leash.leash.version + 1, exitOnly: true },
              signedBy: payer,
              logRef: entry.ref,
              since: at,
              via: 'exit-only',
              note: `only the exit-only switch was applied; this message also raised ${longer.join(', ')}, which needs a proposal`,
            },
            atNs,
          );
          return;
        }
        return ignore(entry, `longer than the leash in force on ${longer.join(', ')}; a longer leash needs a proposal`, msg.type);
      }
      case 'approval': {
        if (payer !== config.owner) return ignore(entry, 'only the owner sends orders', msg.type);
        if (msg.what === 'step-up' || msg.what === 'drill' || msg.what === 'resolved' || msg.what === 'draft-heir') {
          ownerNotes.push({ what: msg.what, note: msg.note, ref: entry.ref });
          return;
        }
        if (!leash) return ignore(entry, 'there is no leash in force yet', msg.type);
        const wantExitOnly = msg.what === 'exit-only';
        if (leash.leash.exitOnly === wantExitOnly) return ignore(entry, wantExitOnly ? 'exit-only is already on' : 'exit-only is not on, so there is nothing to re-arm', msg.type);
        ownerOrders.push({ what: msg.what, note: msg.note, ref: entry.ref });
        setLeash({ leash: { ...leash.leash, version: leash.leash.version + 1, exitOnly: wantExitOnly }, signedBy: payer, logRef: entry.ref, since: at, via: wantExitOnly ? 'exit-only' : 're-arm', note: msg.note }, atNs);
        return;
      }
      case 'proposal': {
        if (payer !== config.agent) return ignore(entry, 'only the agent may propose', msg.type);
        const proposal = msg.proposal;
        if (proposals.has(proposal.id)) return ignore(entry, `proposal id ${proposal.id} was already used`, msg.type);
        const statedEnd = isoToNanos(proposal.challengeEndsAt);
        if (statedEnd === null) return ignore(entry, 'challengeEndsAt is not a time', msg.type);
        const earliestEnd = atNs + periodNs;
        const endNs = statedEnd > earliestEnd ? statedEnd : earliestEnd;
        const tracked = { proposal, state: 'waiting', ref: entry.ref, payer, waitFrom: at, challengeEndsAt: nanosToIso(endNs), challenges: [], endNs, seq: entry.ref.sequenceNumber };
        proposals.set(proposal.id, tracked);
        const refuse = (why) => {
          tracked.state = 'rejected';
          tracked.how = 'refused';
          tracked.decidedAt = at;
          tracked.why = why;
        };
        const body = proposal.body;
        if (body.kind === 'leash') {
          if (body.leash.network !== config.network) refuse(`the requested leash is for ${body.leash.network}`);
          else if (!leash) refuse('there is no leash in force yet; the owner signs the first one');
          else if (body.leash.version !== leash.leash.version + 1) refuse(`the requested leash must carry version ${leash.leash.version + 1}, one above the leash in force`);
        } else if (body.kind === 'market-answer') {
          if (answers.some((a) => a.questionId === body.questionId)) refuse('this question already has an answer in force');
        }
        return;
      }
      case 'challenge': {
        const p = proposals.get(msg.proposalId);
        if (!p) return ignore(entry, `there is no proposal ${msg.proposalId} to challenge`, msg.type);
        if (p.state !== 'waiting' && p.state !== 'challenged') return ignore(entry, `too late: proposal ${msg.proposalId} is already ${p.state}`, msg.type);
        if (atNs >= p.endNs) return ignore(entry, `too late: the challenge period of proposal ${msg.proposalId} ended at ${p.challengeEndsAt}`, msg.type);
        p.challenges.push({ ref: entry.ref, payer, reason: msg.reason, evidence: msg.evidence });
        p.state = 'challenged';
        return;
      }
      case 'ruling': {
        if (payer !== config.arbitrator) return ignore(entry, 'only the arbitrator rules', msg.type);
        const p = proposals.get(msg.proposalId);
        if (!p) return ignore(entry, `there is no proposal ${msg.proposalId} to rule on`, msg.type);
        if (p.state !== 'challenged') return ignore(entry, `proposal ${msg.proposalId} is ${p.state}, not challenged, so there is nothing to rule on`, msg.type);
        p.ruling = { ref: entry.ref, upheld: msg.upheld, note: msg.note };
        if (msg.upheld) enforce(p, atNs, 'upheld');
        else {
          p.state = 'rejected';
          p.how = 'ruled-against';
          p.decidedAt = at;
          p.why = msg.note;
        }
        return;
      }
      case 'bypass': {
        if (payer !== config.owner) return ignore(entry, 'only the owner may bypass a waiting period', msg.type);
        if (msg.target === 'ghost-run') {
          ghostRunBypasses.push({ proposalId: msg.proposalId, note: msg.note, ref: entry.ref });
          return;
        }
        const p = proposals.get(msg.proposalId);
        if (!p) return ignore(entry, `there is no proposal ${msg.proposalId} to bypass`, msg.type);
        if (p.state !== 'waiting' && p.state !== 'challenged') return ignore(entry, `proposal ${msg.proposalId} is already ${p.state}`, msg.type);
        p.bypass = { ref: entry.ref, note: msg.note };
        enforce(p, atNs, 'bypass');
        return;
      }
      default:
        return ignore(entry, 'not a governance message; nothing comes into force from it', msg.type);
    }
  };

  const ordered = [];
  const seen = new Set();
  for (const entry of entries) {
    const ref = entry?.ref;
    const atNs = ref ? isoToNanos(ref.consensusAt) : null;
    if (!ref || !Number.isSafeInteger(ref.sequenceNumber) || ref.sequenceNumber < 1 || atNs === null) continue;
    if (config.topicId !== undefined && ref.topicId !== config.topicId) continue;
    if (seen.has(ref.sequenceNumber)) continue;
    seen.add(ref.sequenceNumber);
    ordered.push({ entry, atNs });
  }
  ordered.sort((a, b) => a.entry.ref.sequenceNumber - b.entry.ref.sequenceNumber);

  let clockNs = 0n;
  for (const { entry, atNs } of ordered) {
    if (atNs > nowNs) continue;
    if (atNs > clockNs) clockNs = atNs;
    matureUpTo(clockNs);
    apply(entry, clockNs);
  }
  matureUpTo(nowNs);

  let nextNs = null;
  for (const p of proposals.values()) if (p.state === 'waiting' && (nextNs === null || p.endNs < nextNs)) nextNs = p.endNs;

  return {
    asOf: nanosToIso(nowNs),
    leash,
    leashHistory,
    proposals: [...proposals.values()].map(({ endNs: _e, seq: _s, ...status }) => status),
    answers,
    handovers,
    policy,
    ownerNotes,
    ownerOrders,
    ghostRunBypasses,
    ignored,
    nextChangeAt: nextNs === null ? null : nanosToIso(nextNs),
  };
}
