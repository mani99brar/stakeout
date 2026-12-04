// Turns collected facts into four scores, a list of factors with evidence, and a grade.
// Everything here is plain arithmetic on public records: no model is asked, nothing is random,
// and the same facts with the same thresholds always give the same profile.
import { LIMITS, NETWORKS } from '../config.js';
import type { Evidence, FactorKey, Grade, RiskFactor, RiskProfile, Scores, Thresholds } from '../types.js';
import { describeKey, type KeyShape } from '../watch/hedera-key.js';
import { itemEvidence } from '../watch/offchain.js';
import type { DayBar } from '../watch/saucerswap.js';
import { HACKS_PAGE, hackDay, protocolPage, type LlamaHack, type LlamaProtocol } from '../watch/sources/defillama.js';
import { incidentUrl, STATUS_PAGE } from '../watch/status.js';
import { KEY_ROLES, type ContractFacts, type HeldInput, type HolderFacts, type KeyRole, type PoolFacts, type TokenFacts, type VenueFacts } from './facts.js';
import { checkThresholds, gradeFor, nearCutOff, weightedScore } from './thresholds.js';

type Concern = RiskFactor['concern'];

/** One line of working: how many points a finding took from (or what it set) one score. */
export interface ScoreLine {
  score: keyof Scores;
  points: number; // points taken off; for price and profit, 100 minus the score the estimate gave
  why: string;
}

/** A finding whose truth is still open and which would block the venue if it proved true. */
export interface OpenFinding {
  id: string; // stable from read to read, so a reader with memory can tell a new one from a standing one
  what: string; // one plain sentence
}

/**
 * A RiskProfile plus the working behind it. Anything that takes a RiskProfile takes this.
 *
 * `grade`, `scores` and `weighted` are what this one read gives: the raw letter and score, kept
 * for the public record. The letter money follows is worked out from these with memory by
 * `steadyGrade` (src/profile/steady.ts), so that a score wandering around a line moves nothing.
 */
export interface GradedProfile extends RiskProfile {
  weighted: number; // the four scores combined by the thresholds' weights
  forcedD: boolean; // a blocking finding set the grade to D whatever the weighted score says
  /**
   * True when a finding is waiting to be judged (`needsJudging` is not empty). Where the score
   * sits never sets it: a venue can sit a point from a line for weeks, and being unsure opens a
   * market that costs a reward. A score near a line is steadied by `steadyGrade` instead.
   */
  unsure: boolean;
  /** Findings rated high whose truth is open: an unconfirmed price gap, an unknown recovery, a sharp fall in liquidity, a serious open incident. */
  needsJudging?: OpenFinding[];
  /** The weighted score is within the thresholds' unsure band of a grade line. For the record only. */
  nearLine?: boolean;
  /**
   * False when an input could not be read and nothing stood in for it. The scores that depend on
   * it were set with caution; they are not a measurement, and no grade may move on them alone.
   */
  current?: boolean;
  notCurrent?: string[]; // what could not be read, in plain words
  /**
   * Which of the four scores depend on an input in `notCurrent`. The others were worked out from
   * inputs that were read, and stand as measured. Present whenever `current` is false.
   */
  staleScores?: (keyof Scores)[];
  held?: HeldInput[]; // inputs standing in from an earlier read, each within its stated keep time
  basis: ScoreLine[];
  estimates: {
    feeAprPct?: number;
    feeAprFrom?: 'fee counters' | 'volume'; // measured from the pool's fee counters, or estimated from volume when they could not be used
    feeDays?: number; // the days the fee figure covers
    dailyVolatilityPct?: number;
    tvlUsd?: number;
    change7dPct?: number; // liquidity in dollars, last finished day against the day 7 before: the drain check
    flow7dPct?: number; // liquidity, last week's mean against the week before, price moves taken out: the sentiment input
  };
  sourcesDown: string[];
}

interface Finding {
  factor: RiskFactor;
  short?: string; // a one-line form for the summary, when the finding itself is long
  security?: number;
  sentiment?: number;
  judge?: OpenFinding; // set when the finding is waiting to be judged
}

// ---------- settings of the arithmetic (code, not thresholds: an heir tunes weights and cut-offs) ----------

/** How much each token power matters to someone whose money sits in the token. */
const POWER_WEIGHT: Record<KeyRole, number> = { admin: 12, wipe: 10, freeze: 8, pause: 8, kyc: 6, supply: 4, feeSchedule: 3 };
const POWER_WORDS: Record<KeyRole, string> = {
  admin: 'admin (can rotate the other keys or delete the token)',
  wipe: 'wipe (can remove the token from any account)',
  freeze: 'freeze (can lock the token in any account)',
  pause: 'pause (can stop every transfer)',
  kyc: 'KYC (can bar an account from the token)',
  supply: 'supply (can mint and burn)',
  feeSchedule: 'fee schedule (can add a fee to transfers)',
};
const TOKEN_PENALTY_CAP = 40;
const BLOCKED_SECURITY_CAP = 10;
const DAY_MS = 86_400_000;

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const round1 = (n: number): number => Math.round(n * 10) / 10;
const usd = (n: number): string => (n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `$${Math.round(n / 1_000)}k` : `$${n.toFixed(0)}`);
const pct = (n: number, digits = 1): string => `${n.toFixed(digits)}%`;

// ---------- who holds a key ----------

/** 0 = nobody can use the power, 1 = one signer can, in between for several signers or a contract. */
export function holderRisk(h: HolderFacts): { risk: number; who: string } {
  const k: KeyShape = h.key;
  switch (k.kind) {
    case 'none':
      return { risk: 0, who: 'no key' };
    case 'ed25519':
    case 'ecdsa':
      return { risk: 1, who: describeKey(k) };
    case 'threshold':
      return { risk: k.threshold <= 1 ? 1 : 0.4, who: describeKey(k) };
    case 'list':
      return { risk: k.keys.length <= 1 ? 1 : 0.4, who: describeKey(k) };
    case 'unknown':
      return { risk: 0.6, who: describeKey(k) };
    case 'contract': {
      const c = h.contract;
      if (!c || !c.exists) return { risk: 0.6, who: `contract ${k.id}, which could not be read` };
      if (c.safe) return { risk: c.safe.threshold <= 1 ? 1 : 0.4, who: `contract ${c.id}, a multisig needing ${c.safe.threshold} of ${c.safe.owners} owners` };
      if (c.proxy || c.canUpgrade) return { risk: 0.6, who: `contract ${c.id}, an upgradable proxy` };
      // No upgrade found in code that was not read is no finding at all.
      if (c.unread) return { risk: 0.6, who: `contract ${c.id}, which could not be fully read (${c.unread})` };
      if (c.selfAdmin || c.adminKey.kind === 'none') return { risk: 0.15, who: `contract ${c.id}, whose code cannot be changed` };
      return { risk: 0.3, who: `contract ${c.id} (its own admin key: ${describeKey(c.adminKey)})` };
    }
  }
}

function concernFromPoints(points: number, bands: [number, number, number]): Concern {
  if (points <= 0) return 'none';
  if (points <= bands[0]) return 'low';
  if (points <= bands[1]) return 'medium';
  if (points <= bands[2]) return 'high';
  return 'high';
}

function contractEvidence(c: ContractFacts): Evidence[] {
  const out: Evidence[] = [{ what: `Contract ${c.id} on the explorer`, url: c.url }];
  if (c.proxy) out.push({ what: `Implementation slot of ${c.id}, last changed ${c.proxy.changedAt.slice(0, 10)}`, url: c.proxy.url, at: c.proxy.changedAt });
  return out;
}

// ---------- security findings ----------

function tokenKeys(t: TokenFacts): Finding {
  let points = 0;
  const held: string[] = [];
  const missing: string[] = [];
  let strongest: { role: KeyRole; who: string; points: number } | undefined;
  const evidence: Evidence[] = [
    { what: `${t.symbol} (${t.id}) on the explorer`, url: t.url },
    { what: `Mirror-node record of ${t.symbol}'s keys`, url: t.apiUrl },
  ];
  for (const role of KEY_ROLES) {
    const h = t.keys[role];
    const { risk, who } = holderRisk(h);
    if (risk === 0) {
      missing.push(role === 'feeSchedule' ? 'fee-schedule' : role === 'kyc' ? 'KYC' : role);
      continue;
    }
    // A supply key on a token already at its maximum supply cannot mint.
    const noHeadroom = role === 'supply' && t.supplyType === 'FINITE' && t.totalSupply >= t.maxSupply;
    const rolePoints = POWER_WEIGHT[role] * risk * (noHeadroom ? 0.25 : 1);
    points += rolePoints;
    if (!strongest || rolePoints > strongest.points) strongest = { role, who, points: rolePoints };
    held.push(`${POWER_WORDS[role]}: ${who}`);
    if (h.contract) evidence.push(...contractEvidence(h.contract));
  }
  points = round1(Math.min(points, TOKEN_PENALTY_CAP));
  // One signer holding the admin key alone (12 points) already rates high.
  const concern = concernFromPoints(points, [4, 11.9, TOKEN_PENALTY_CAP]);
  const finding =
    held.length === 0
      ? `${t.symbol} (${t.id}) has no keys at all: nobody can freeze, wipe, pause, mint or change it.`
      : `${t.symbol} (${t.id}) keys: ${held.join('; ')}. ${missing.length ? `It has no ${missing.join(', ')} key, and a key missing at creation can never be added.` : ''}`.trim();
  const short = strongest ? `${t.symbol}'s ${strongest.role === 'feeSchedule' ? 'fee-schedule' : strongest.role} key is held by ${strongest.who}.` : undefined;
  return { factor: { key: 'token-admin-keys', finding, concern, evidence: dedupe(evidence) }, security: points, ...(short ? { short } : {}) };
}

function contractControl(f: VenueFacts): Finding {
  const p = f.pool;
  if (!p) {
    return {
      factor: {
        key: 'contract-control',
        finding: 'A token held in the agent\'s own account sits in no contract, so no contract owner can move or lock it. The token\'s own keys are listed separately.',
        concern: 'none',
        evidence: f.tokens.map((t) => ({ what: `${t.symbol} on the explorer`, url: t.url })),
      },
      security: 0,
    };
  }
  const c = p.contract;
  let points = 0;
  const parts: string[] = [];
  const evidence = contractEvidence(c);
  if (!c.exists) {
    points += 15;
    parts.push(`The pool contract ${c.id} could not be read from the mirror node, so its controls are unknown.`);
  } else {
    if (c.proxy || c.canUpgrade) {
      points += 15;
      parts.push(`The pool contract ${c.id} can be upgraded${c.proxy ? ` (implementation ${c.proxy.implementation.slice(0, 10)}…, last changed ${c.proxy.changedAt.slice(0, 10)})` : ''}.`);
    } else if (c.unread) {
      points += 15;
      parts.push(`The pool contract ${c.id} could not be fully read (${c.unread}), so whether it can be upgraded or paused is unknown.`);
    } else {
      parts.push(`The pool contract ${c.id} is not a proxy and its bytecode shows no upgrade function.`);
    }
    if (c.unread) {
      // said above; no claim either way about a pause function
    } else if (c.canPause) {
      points += 10;
      parts.push('Its bytecode contains a pause function.');
    } else {
      parts.push('No pause function was found in its bytecode.');
    }
    if (!c.selfAdmin && c.adminKey.kind !== 'none') {
      points += 5;
      parts.push(`Its Hedera admin key is ${describeKey(c.adminKey)}, which can change the entity's settings but not its code.`);
    } else {
      parts.push('Its Hedera admin key is the contract itself, so no outside key can change the entity.');
    }
  }
  if (p.factory) {
    const owner = holderRisk({ key: p.factory.ownerKey });
    const ownerPoints = owner.risk >= 1 ? 4 : owner.risk > 0 ? 2 : 0;
    points += ownerPoints;
    evidence.push({ what: `Factory ${p.factory.id} on the explorer`, url: p.factory.url });
    if (p.factory.ownerUrl) evidence.push({ what: `The factory owner's account ${p.factory.owner ?? ''}`.trim(), url: p.factory.ownerUrl });
    parts.push(
      p.factory.owner
        ? `The factory's owner is account ${p.factory.owner}, held by ${owner.who}; in this design the owner sets the protocol's share of fees, not who may withdraw.`
        : 'The factory owner could not be read.',
    );
  }
  parts.push('These points come from a scan of the deployed bytecode and the mirror node, not from verified source.');
  return { factor: { key: 'contract-control', finding: parts.join(' '), concern: concernFromPoints(points, [5, 15, 100]), evidence: dedupe(evidence) }, security: points };
}

function pauseState(f: VenueFacts): Finding {
  const blocks: string[] = [];
  const cautions: string[] = [];
  const evidence: Evidence[] = [];
  for (const t of f.tokens) {
    if (t.deleted) blocks.push(`${t.symbol} (${t.id}) has been deleted: it can no longer be transferred.`);
    if (t.paused) blocks.push(`${t.symbol} (${t.id}) is paused: every transfer of it is stopped.`);
    if (t.freezeDefault) cautions.push(`${t.symbol} starts every new holder frozen until its freeze key holder unfreezes them.`);
    if (t.deleted || t.paused || t.freezeDefault) evidence.push({ what: `Mirror-node record of ${t.symbol}`, url: t.apiUrl });
  }
  if (f.pool) {
    evidence.push({ what: `The pool account's token balances and freeze status`, url: f.pool.reservesUrl });
    for (const r of f.pool.reserves) {
      const sym = f.tokens.find((t) => t.id === r.tokenId)?.symbol ?? r.tokenId;
      if (r.frozen) blocks.push(`The pool's account is frozen for ${sym} (${r.tokenId}): nothing can be withdrawn in that token.`);
      if (r.kycRevoked) blocks.push(`The pool's account has had KYC revoked for ${sym} (${r.tokenId}): it cannot move that token.`);
      if (!r.associated) blocks.push(`The pool's account holds no ${sym} (${r.tokenId}) relationship at all.`);
    }
    if (f.pool.contract.deleted) blocks.push(`The pool contract ${f.pool.contractId} has been deleted.`);
  }
  if (f.tradingPool) {
    const tp = f.tradingPool;
    evidence.push({ what: `The token balances and freeze status of the pool ${tp.contractId} it trades through`, url: tp.rowsUrl });
    for (const r of tp.rows) {
      const sym = f.tokens.find((t) => t.id === r.tokenId)?.symbol ?? r.tokenId;
      if (r.frozen) blocks.push(`The pool ${tp.contractId} this token trades through is frozen for ${sym} (${r.tokenId}): it cannot be sold there.`);
      if (r.kycRevoked) blocks.push(`The pool ${tp.contractId} this token trades through has had KYC revoked for ${sym} (${r.tokenId}): it cannot be sold there.`);
      if (!r.associated) blocks.push(`The pool ${tp.contractId} this token trades through holds no ${sym} (${r.tokenId}) relationship at all.`);
    }
  }
  if (evidence.length === 0) evidence.push(...f.tokens.map((t) => ({ what: `Mirror-node record of ${t.symbol}`, url: t.apiUrl })));
  if (blocks.length) return { factor: { key: 'pause-state', finding: blocks.join(' '), concern: 'blocking', evidence: dedupe(evidence) }, security: 100 };
  if (cautions.length) return { factor: { key: 'pause-state', finding: cautions.join(' '), concern: 'high', evidence: dedupe(evidence) }, security: 20 };
  return {
    factor: {
      key: 'pause-state',
      finding: f.pool
        ? 'Nothing is frozen or paused now: no token is paused or deleted, and the pool\'s account is not frozen for either token.'
        : f.tradingPool
          ? `Nothing is paused now: the token is neither paused nor deleted, new holders do not start frozen, and the pool ${f.tradingPool.contractId} it trades through is not frozen for either of its tokens.`
          : 'Nothing is paused now: the token is neither paused nor deleted, and new holders do not start frozen.',
      concern: 'none',
      evidence: dedupe(evidence),
    },
    security: 0,
  };
}

/**
 * A protocol counts as drained when a hack is recorded against that same protocol within a year
 * and almost nothing is locked there now. Sibling protocols under one parent are not blamed, a
 * record dated after the read is not counted, and a protocol with no locked-value figure is
 * unknown, not empty.
 */
export function drained(p: LlamaProtocol, hacks: LlamaHack[], nowMs: number): LlamaHack | undefined {
  const tvl = p.tvl;
  if (tvl == null || !Number.isFinite(tvl)) return undefined;
  return hacks.find((h) => {
    const age = nowMs - h.date * 1000;
    return hackedItself(p, h) && age >= 0 && age <= 365 * DAY_MS && (h.amount ?? 0) > 0 && tvl < 0.1 * (h.amount ?? 0);
  });
}

const hackedItself = (p: LlamaProtocol, h: LlamaHack): boolean => h.defillamaId != null && String(h.defillamaId) === String(p.id);

/** A hack on record against this same protocol within a year, where DefiLlama gives no locked-value figure to judge recovery by. */
export function recoveryUnknown(p: LlamaProtocol, hacks: LlamaHack[], nowMs: number): boolean {
  if (p.tvl != null && Number.isFinite(p.tvl)) return false;
  return hacks.some((h) => hackedItself(p, h) && nowMs - h.date * 1000 <= 365 * DAY_MS && (h.amount ?? 0) > 0);
}

function history(f: VenueFacts, nowMs: number): Finding[] {
  const out: Finding[] = [];
  const protocols = uniqueProtocols(f);
  const evidence: Evidence[] = [{ what: 'DefiLlama hacks list', url: HACKS_PAGE }];
  const lines: string[] = [];
  let security = 0;
  let sentiment = 0;
  let blocking = false;
  let unknownRecovery = false;
  let judge: OpenFinding | undefined;
  for (const p of protocols) {
    const hit = drained(p, f.talk.hacks, nowMs);
    if (hit) {
      blocking = true;
      lines.push(`${p.name} was exploited for ${usd(hit.amount ?? 0)} on ${hackDay(hit)} and DefiLlama shows ${usd(p.tvl ?? 0)} locked there today: it was drained and has not recovered.`);
      evidence.push({ what: `${p.name} on DefiLlama (value locked now)`, url: protocolPage(p.slug) });
      sentiment += 40;
    } else if (recoveryUnknown(p, f.talk.hacks, nowMs)) {
      unknownRecovery = true;
      judge ??= { id: `recovery-unknown:${p.slug}`, what: `Whether ${p.name} recovered from its exploit is unknown.` };
      lines.push(`DefiLlama gives no figure for what is locked in ${p.name} now, so whether it recovered from its exploit is unknown.`);
      evidence.push({ what: `${p.name} on DefiLlama`, url: protocolPage(p.slug) });
    }
  }
  for (const h of f.talk.hacks) {
    const ageDays = (nowMs - h.date * 1000) / DAY_MS;
    security += ageDays <= 180 ? 25 : ageDays <= 365 ? 15 : ageDays <= 730 ? 8 : 3;
    if (ageDays <= 90) sentiment += 40;
    else if (ageDays <= 365) sentiment += 15;
    lines.push(`${h.name}: ${h.classification ?? 'exploit'}${h.technique ? ` (${h.technique})` : ''}, ${usd(h.amount ?? 0)} on ${hackDay(h)}.`);
  }
  security = Math.min(security, 30);
  sentiment = Math.min(sentiment, 60);
  if (lines.length === 0) {
    const names = protocols.map((p) => p.name).join(', ');
    // Hacks are joined to a venue through the protocol list, so either list missing means the
    // search was not made. That is never reported as a clean record.
    const hacksDown = f.talk.sourcesDown.includes('defillama-hacks');
    const unread = hacksDown || f.talk.sourcesDown.includes('defillama-protocols');
    out.push({
      factor: {
        key: 'history',
        finding: hacksDown
          ? 'The hacks list could not be read this time, so past exploits are unknown.'
          : unread
            ? 'DefiLlama\'s protocol list could not be read this time, so its hacks list could not be matched to this venue: past exploits are unknown.'
            : `No exploit is recorded against ${names || 'this venue or its tokens'} in DefiLlama's hacks list. The list is not complete, so this is absence of a record, not proof.`,
        concern: unread ? 'low' : 'none',
        evidence,
      },
      security: unread ? 5 : 0,
    });
  } else {
    out.push({
      factor: { key: 'history', finding: lines.join(' '), concern: blocking ? 'blocking' : unknownRecovery ? 'high' : concernFromPoints(security, [5, 15, 100]), evidence: dedupe(evidence) },
      security: blocking ? 100 : security,
      sentiment,
      ...(judge && !blocking ? { judge } : {}),
    });
  }
  return out;
}

function network(f: VenueFacts, nowMs: number): Finding {
  const evidence: Evidence[] = [{ what: 'Hedera status page', url: STATUS_PAGE }];
  const lines: string[] = [];
  let security = 0;
  let sentiment = 0;
  // Maintenance that has not started costs nothing; it is listed so a reader sees it coming.
  const planned = f.talk.incidents.filter((i) => i.status === 'scheduled');
  const live = f.talk.incidents.filter((i) => i.status !== 'scheduled');
  let minor = 0;
  let judge: OpenFinding | undefined;
  for (const i of live) {
    const serious = i.impact === 'critical' || i.impact === 'major';
    if (serious) {
      security += 25;
      sentiment += 30;
      judge ??= { id: `incident:${i.id}`, what: `The status page has an open ${i.impact} incident: "${i.name}".` };
    } else if (minor++ === 0) {
      security += 5;
      sentiment += 5;
    }
    lines.push(`Open on the status page: "${i.name}" (${i.status.replace(/_/g, ' ')}, impact ${i.impact}).`);
    evidence.push({ what: `Status page entry "${i.name}"`, url: incidentUrl(i), at: i.updated_at });
  }
  if (live.length === 0 && !f.talk.sourcesDown.includes('hedera-status')) lines.push('The status page shows no open incident for this network.');
  if (planned.length) {
    lines.push(`${planned.length} planned maintenance notice${planned.length === 1 ? ' is' : 's are'} posted and not yet started (for example "${planned[0]!.name}").`);
    evidence.push({ what: `Status page entry "${planned[0]!.name}"`, url: incidentUrl(planned[0]!), at: planned[0]!.updated_at });
  }
  for (const h of f.talk.networkHacks) {
    const ageDays = (nowMs - h.date * 1000) / DAY_MS;
    security += ageDays <= 365 ? 15 : ageDays <= 730 ? 8 : 3;
    lines.push(`The network itself has an exploit on record: ${usd(h.amount ?? 0)} on ${hackDay(h)} (${h.technique ?? h.classification ?? 'exploit'}).`);
    evidence.push({ what: 'DefiLlama hacks list', url: HACKS_PAGE });
  }
  if (f.talk.sourcesDown.includes('hedera-status')) lines.push('The status page could not be read this time.');

  lines.push('A network-wide stop locks every venue at once and cannot be exited during it.');
  security = Math.min(security, 40);
  return { factor: { key: 'network', finding: lines.join(' '), concern: concernFromPoints(security, [5, 15, 100]), evidence: dedupe(evidence) }, security, sentiment: Math.min(sentiment, 30), ...(judge ? { judge } : {}) };
}

// ---------- size, flows, price ----------

/** Dollar value of the pool's reserves at the exchange's own prices; undefined when a price is missing. */
export function poolTvlUsd(p: PoolFacts, tokens: TokenFacts[]): number | undefined {
  let sum = 0;
  for (const r of p.reserves) {
    const t = tokens.find((x) => x.id === r.tokenId);
    const price = t ? usablePrice(t) : undefined;
    if (!t || price === undefined) return undefined;
    sum += (Number(r.amount) / 10 ** t.decimals) * price;
  }
  return sum;
}

function usablePrice(t: TokenFacts): number | undefined {
  const p = t.priceUsd;
  return p !== undefined && Number.isFinite(p) && p > 0 && p < 1e7 ? p : undefined;
}

/** Change in a daily series over its last 7 finished days, in percent; undefined with too little history. */
export function change7d(bars: DayBar[], pick: (b: DayBar) => number): number | undefined {
  if (bars.length < 8) return undefined;
  const then = pick(bars[bars.length - 8]!);
  const now = pick(bars[bars.length - 1]!);
  if (!(then > 0) || !Number.isFinite(now)) return undefined;
  return ((now - then) / then) * 100;
}

/**
 * How much liquidity came or went over the last 7 finished days, in percent: the mean of those
 * days against the mean of the 7 before them. Whole weeks are averaged so that one day entering
 * the window moves the figure by a seventh of that day's change at most. `deflate` gives, for
 * a day, the factor by which price alone scaled the dollar figure; dividing it out keeps a fall
 * in a token's price from reading as money leaving. Undefined with fewer than 14 finished days,
 * or when a day cannot be deflated.
 */
export function flow7dPct(bars: DayBar[], deflate: (b: DayBar) => number | undefined = () => 1): number | undefined {
  if (bars.length < 14) return undefined;
  const level = (days: DayBar[]): number | undefined => {
    let sum = 0;
    for (const b of days) {
      const d = deflate(b);
      if (d === undefined || !(d > 0) || !Number.isFinite(b.liquidityUsd)) return undefined;
      sum += b.liquidityUsd / d;
    }
    return sum / days.length;
  };
  const now = level(bars.slice(-7));
  const then = level(bars.slice(-14, -7));
  if (now === undefined || then === undefined || !(then > 0)) return undefined;
  return (now / then - 1) * 100;
}

/**
 * For a pool, the dollar value of a fixed amount of liquidity moves with the square root of its
 * tokens' prices (exactly so for liquidity spread over every price, and to first order for a
 * band around the price). This returns that factor for a day; a dollar token counts as 1.
 *
 * A pool of one dollar token and one moving token carries the moving token's price in its own
 * daily bars (the close is token1 per token0), so the factor comes from the same record as the
 * liquidity figure and the two can never be a day apart. The exchange writes a token's own
 * daily bar later than a pool's, which would otherwise leave the newest day without a price for
 * the first hours after midnight UTC. Other pools use the tokens' own daily dollar prices, and
 * the factor is undefined for a day one of them lacks.
 */
function priceFactor(f: VenueFacts): { deflate: (b: DayBar) => number | undefined; moving: string[] } {
  const moving = f.tokens.filter((t) => !t.dollar);
  const dollars = f.tokens.filter((t) => t.dollar);
  if (f.pool && moving.length === 1 && dollars.length === 1) {
    const dollarIsToken0 = f.pool.reserves[0]?.tokenId === dollars[0]!.id;
    return {
      moving: [moving[0]!.symbol],
      // close = token1 per token0: with the dollar as token0 the moving token is worth 1/close dollars.
      deflate: (b) => (b.close > 0 && Number.isFinite(b.close) ? Math.sqrt(dollarIsToken0 ? 1 / b.close : b.close) : undefined),
    };
  }
  const byDay = moving.map((t) => new Map(t.daily.map((b) => [b.day, b.close] as const)));
  return {
    moving: moving.map((t) => t.symbol),
    deflate: (b) => {
      let product = 1;
      for (const prices of byDay) {
        const p = prices.get(b.day);
        if (p === undefined || !(p > 0) || !Number.isFinite(p)) return undefined;
        product *= p;
      }
      return Math.sqrt(product);
    },
  };
}

function depth(f: VenueFacts): { findings: Finding[]; tvlUsd?: number; change?: number; flow?: number } {
  const bars = f.pool ? f.pool.daily : (f.tokens[0]?.daily ?? []);
  const url = f.pool ? f.pool.dailyUrl : f.tokens[0]?.dailyUrl;
  const lastBar = bars[bars.length - 1];
  const tvl = f.pool ? (poolTvlUsd(f.pool, f.tokens) ?? lastBar?.liquidityUsd) : lastBar?.liquidityUsd;
  const change = change7d(bars, (b) => b.liquidityUsd);
  const evidence: Evidence[] = [];
  if (f.pool) evidence.push({ what: 'The pool account\'s reserves on the mirror node', url: f.pool.reservesUrl });
  if (url) evidence.push({ what: 'Daily liquidity and volume from the exchange\'s API', url });
  if (evidence.length === 0 && f.tokens[0]) evidence.push({ what: `${f.tokens[0].symbol} on the explorer`, url: f.tokens[0].url });
  const what = f.pool ? 'The pool holds' : 'Pools trading this token hold';
  let security: number;
  let concern: Concern;
  let line: string;
  if (tvl === undefined) {
    security = 15;
    concern = 'medium';
    line = 'Its size could not be measured: a price or the liquidity history is missing.';
  } else if (tvl < 10_000) {
    security = 100;
    concern = 'blocking';
    line = f.pool
      ? `${what} about ${usd(tvl)}: it is all but empty, and nothing of size can trade in it at a fair price.`
      : `${what} about ${usd(tvl)}: there is next to nothing to sell into, so an exit of any size would not clear at a fair price.`;
  } else if (tvl < 50_000) {
    security = 20;
    concern = 'high';
    line = `${what} about ${usd(tvl)}: a small exit would move the price.`;
  } else if (tvl < 250_000) {
    security = 8;
    concern = 'medium';
    line = `${what} about ${usd(tvl)}: an exit of a few hundred dollars clears, larger ones move the price.`;
  } else if (tvl < 1_000_000) {
    security = 3;
    concern = 'low';
    line = `${what} about ${usd(tvl)}.`;
  } else {
    security = 0;
    concern = 'none';
    line = `${what} about ${usd(tvl)}.`;
  }
  if (f.pool && concern !== 'blocking') line += ' Leaving a position is one transaction that takes out only the agent\'s own share; it needs no buyer.';
  if (change !== undefined && change <= -50 && concern !== 'blocking') {
    security = 100;
    concern = 'blocking';
    // The figure is in dollars, so it cannot tell money leaving from prices falling. It is stated as what it is.
    line += ` Its liquidity in dollars fell ${pct(-change, 0)} in the last 7 finished days, which is what a drain looks like; the figure alone cannot tell money leaving from prices falling.`;
  } else if (change !== undefined && change <= -25 && security < 20) {
    security = 20;
    concern = 'high';
    line += ` Liquidity fell ${pct(-change, 0)} in the last 7 finished days.`;
  }
  // A fall this sharp that is not yet a verdict is exactly what needs judging: a drain, or a price move.
  const sharpFall = change !== undefined && change <= -25 && concern !== 'blocking';
  const findings: Finding[] = [
    {
      factor: { key: 'depth', finding: line, concern, evidence: dedupe(evidence) },
      security,
      ...(sharpFall ? { judge: { id: 'liquidity-fall', what: `Liquidity in dollars fell ${pct(-change!, 0)} in 7 days; whether that is money leaving or prices falling is open.` } } : {}),
    },
  ];

  // Money flowing out moves sentiment. Falls inside 2% are noise. The check above stays on the
  // plain day-to-day figure so that a drain shows at once; sentiment reads the steadier
  // week-against-week figure, with price moves taken out where the pool holds a moving token.
  const protoLines: string[] = [];
  let sentiment = 0;
  const factor = f.pool ? priceFactor(f) : undefined;
  const adjusted = factor && factor.moving.length > 0 ? flow7dPct(bars, factor.deflate) : undefined;
  const flow = adjusted ?? flow7dPct(bars);
  const flowNote = adjusted !== undefined ? `, after taking out what the price of ${factor!.moving.join(' and ')} alone did to the dollar figure` : factor && factor.moving.length > 0 && flow !== undefined ? ' (in dollars; price moves could not be taken out)' : '';
  if (flow !== undefined) {
    if (flow < -2) sentiment += Math.min(40, -flow * 2);
    protoLines.push(`Liquidity here averaged ${pct(Math.abs(flow))} ${flow >= 0 ? 'more' : 'less'} over the last 7 finished days than over the 7 before${flowNote}.`);
  } else if (change !== undefined && change < -2) {
    // Too little history for two whole weeks: the day-to-day figure is all there is.
    sentiment += Math.min(40, -change * 2);
    protoLines.push(`Liquidity here is down ${pct(-change)} over the last 7 finished days.`);
  } else if (change !== undefined) {
    protoLines.push(`Liquidity here changed ${change >= 0 ? '+' : ''}${pct(change)} over the last 7 finished days.`);
  }
  const flowEvidence: Evidence[] = url ? [{ what: 'Daily liquidity from the exchange\'s API', url }] : [];
  for (const p of uniqueProtocols(f)) {
    if (p.change_7d == null) continue;
    flowEvidence.push({ what: `${p.name} on DefiLlama`, url: protocolPage(p.slug) });
    protoLines.push(`${p.name} as a whole: ${p.change_7d >= 0 ? '+' : ''}${pct(p.change_7d)} value locked in 7 days (${usd(p.tvl ?? 0)} now).`);
    if (p.change_7d < -2) sentiment += Math.min(20, -p.change_7d) * (f.pool ? 0.5 : 1);
  }
  if (protoLines.length) {
    sentiment = round1(Math.min(sentiment, 50));
    findings.push({
      factor: { key: 'activity', finding: `Flows: ${protoLines.join(' ')}`, concern: sentiment >= 30 ? 'high' : sentiment >= 12 ? 'medium' : sentiment > 0 ? 'low' : 'none', evidence: dedupe(flowEvidence) },
      sentiment,
    });
  }
  return { findings, ...(tvl !== undefined ? { tvlUsd: tvl } : {}), ...(change !== undefined ? { change } : {}), ...(flow !== undefined ? { flow } : {}) };
}

/** Standard deviation of daily log returns, in percent; undefined with fewer than 8 usable days. */
export function dailyVolatilityPct(bars: DayBar[]): number | undefined {
  const closes = bars.slice(-31).map((b) => b.close).filter((c) => Number.isFinite(c) && c > 0);
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    if (Math.abs(r) < Math.log(5)) rets.push(r); // a five-fold jump in a day is a data fault, not a price
  }
  if (rets.length < 7) return undefined;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * 100;
}

/** The pool's price as whole token1 per whole token0. */
export function poolPrice(p: PoolFacts, tokens: TokenFacts[]): number | undefined {
  const t0 = tokens.find((t) => t.id === p.reserves[0]?.tokenId);
  const t1 = tokens.find((t) => t.id === p.reserves[1]?.tokenId);
  if (!t0 || !t1 || p.sqrtPriceX96 <= 0n) return undefined;
  const sqrt = Number(p.sqrtPriceX96) / 2 ** 96;
  return sqrt * sqrt * 10 ** (t0.decimals - t1.decimals);
}

const PEG_LEAVE_PCT = 2; // the policy's line: a dollar token more than 2% off its dollar

/** How far a ratio is from 1, in percent, kept to six decimals so that exactly 2% is not "more than 2%". */
export const offPct = (ratio: number): number => Math.round(Math.abs(ratio - 1) * 1e8) / 1e6;

interface PegRead {
  finding?: Finding;
  worstDollarDevPct: number; // the widest gap a trusted price shows
  unconfirmedDevPct: number; // the widest gap shown by the exchange's own price alone
  unpriced: string[]; // dollar tokens with no price at all
}

function peg(f: VenueFacts): PegRead {
  const lines: string[] = [];
  const evidence: Evidence[] = [];
  const unpriced: string[] = [];
  let worst = 0;
  let unconfirmedWorst = 0;
  let security = 0;
  let blocking = false;
  let unconfirmed = false;
  let judge: OpenFinding | undefined;
  for (const t of f.tokens.filter((x) => x.dollar)) {
    const price = t.refPrice?.priceUsd ?? usablePrice(t);
    const src = t.refPrice ? 'DefiLlama\'s reference price' : 'the exchange\'s own pool price';
    evidence.push({ what: `${t.symbol} price from ${src}`, url: t.refPrice?.url ?? t.priceUrl, ...(t.refPrice ? { at: t.refPrice.at } : {}) });
    if (price === undefined) {
      security += 10;
      unpriced.push(t.symbol);
      lines.push(`${t.symbol} is meant to be a dollar but no price for it could be read.`);
      continue;
    }
    const dev = offPct(price);
    if (dev > PEG_LEAVE_PCT && !t.refPrice) {
      // The exchange's own dollar figure is a pool price times a reference rate and has shown
      // wild values before. Alone it is a warning, not a verdict.
      security += 20;
      unconfirmed = true;
      unconfirmedWorst = Math.max(unconfirmedWorst, dev);
      judge ??= { id: `peg-unconfirmed:${t.id}`, what: `${t.symbol} shows ${pct(dev)} off its dollar by the exchange's own price, and no outside price confirms or denies it.` };
      lines.push(
        `${t.symbol} (${t.id}) is meant to be a dollar and shows $${price.toFixed(4)} by ${src}, ${pct(dev)} off. ` +
          (t.refPriceUnread ? 'The outside reference price could not be read this time, so this is unconfirmed.' : 'No outside reference price confirms it, so this is unconfirmed.'),
      );
      continue;
    }
    worst = Math.max(worst, dev);
    if (dev > PEG_LEAVE_PCT) {
      blocking = true;
      lines.push(`${t.symbol} (${t.id}) is meant to be a dollar and trades at $${price.toFixed(4)}, ${pct(dev)} off, by ${src}. More than ${PEG_LEAVE_PCT}% off is a reason to leave.`);
    } else if (dev > 0.5) {
      security += 10;
      lines.push(`${t.symbol} trades at $${price.toFixed(4)}, ${pct(dev, 2)} off its dollar, by ${src}.`);
    } else {
      lines.push(`${t.symbol} holds its dollar: $${price.toFixed(4)} by ${src}.`);
    }
  }
  const dollars = f.tokens.filter((x) => x.dollar);
  if (f.pool && dollars.length === 2) {
    const ratio = poolPrice(f.pool, f.tokens);
    if (ratio !== undefined) {
      const dev = offPct(ratio);
      worst = Math.max(worst, dev);
      evidence.push({ what: 'The pool contract, whose price is the ratio between the two dollar tokens', url: f.pool.url });
      if (dev > PEG_LEAVE_PCT) {
        blocking = true;
        lines.push(`Inside the pool one dollar token trades at ${ratio.toFixed(4)} of the other, ${pct(dev)} apart.`);
      } else {
        lines.push(`Inside the pool the two trade at ${ratio.toFixed(4)} to one another.`);
      }
    }
  }
  for (const t of f.tokens.filter((x) => x.redemption)) {
    const red = t.redemption!;
    evidence.push({ what: `${t.symbol}'s redemption contract ${red.contract}`, url: red.url });
    const other = f.tokens.find((x) => x.id !== t.id);
    const ratio = f.pool ? poolPrice(f.pool, f.tokens) : undefined;
    // Market rate in HBAR per token, read from the pool only when the other side is wrapped HBAR:
    // a price in any other token is not a price in HBAR.
    let market: number | undefined;
    if (f.pool && ratio !== undefined && other && other.id === NETWORKS[f.venue.network].tokens.whbar) market = f.pool.reserves[0]?.tokenId === t.id ? ratio : 1 / ratio;
    if (market === undefined || !(red.rate > 0)) {
      lines.push(`${t.symbol} redeems at ${red.rate.toFixed(5)} HBAR each from contract ${red.contract}.`);
      continue;
    }
    const dev = ((market - red.rate) / red.rate) * 100;
    if (Math.abs(dev) > 5) {
      security += 20;
      judge ??= { id: `redemption-gap:${t.id}`, what: `${t.symbol} trades ${pct(Math.abs(dev))} away from its redemption rate.` };
    } else if (Math.abs(dev) > PEG_LEAVE_PCT) security += 10;
    lines.push(`${t.symbol} trades in the pool at ${market.toFixed(5)} HBAR against a redemption rate of ${red.rate.toFixed(5)} (${dev >= 0 ? '+' : ''}${pct(dev, 2)}).`);
  }
  const read = { worstDollarDevPct: worst, unconfirmedDevPct: unconfirmedWorst, unpriced };
  if (lines.length === 0) return read;
  return {
    finding: {
      factor: { key: 'peg', finding: lines.join(' '), concern: blocking ? 'blocking' : unconfirmed ? 'high' : concernFromPoints(security, [5, 15, 100]), evidence: dedupe(evidence) },
      security: blocking ? 100 : security,
      ...(judge && !blocking ? { judge } : {}),
    },
    ...read,
  };
}

function priceScore(f: VenueFacts, pg: PegRead, tvlShares: Map<string, number>): { score: number; finding: Finding; volPct?: number } {
  if (f.venue.exposure === 'steady') {
    // A gap only the exchange's own price shows still counts against the price score (it does not
    // block), and a dollar token with no price at all is unknown, never a gap of zero.
    const confirmed = pg.worstDollarDevPct;
    const gap = Math.max(confirmed, pg.unconfirmedDevPct);
    let score = Math.round(clamp(100 - 20 * gap, gap > PEG_LEAVE_PCT ? 0 : 60, 100));
    if (gap > PEG_LEAVE_PCT) score = Math.min(score, 20);
    if (pg.unpriced.length) score = Math.min(score, 50);
    const note =
      (pg.unconfirmedDevPct > confirmed ? ' That gap is by the exchange\'s own price alone and is unconfirmed.' : '') +
      (pg.unpriced.length ? ` No price could be read for ${pg.unpriced.join(', ')}, so the gap there is unknown and this score is held at 50 or less.` : '');
    return {
      score,
      finding: {
        factor: {
          key: 'peg',
          finding: `Price: steady. Every token here is a dollar token, so its dollar value moves only if one loses its dollar; the widest gap ${pg.unpriced.length ? 'that could be read' : 'now'} is ${pct(gap, 2)}.${note}`,
          concern: confirmed > PEG_LEAVE_PCT ? 'blocking' : pg.unconfirmedDevPct > PEG_LEAVE_PCT ? 'high' : pg.unpriced.length || gap > 0.5 ? 'medium' : 'none',
          evidence: f.tokens.map((t) => ({ what: `${t.symbol} price`, url: t.refPrice?.url ?? t.priceUrl })),
        },
      },
    };
  }
  // Moving: volatility of each token's dollar price, weighted by how much of the venue it is.
  let vol = 0;
  const parts: string[] = [];
  const evidence: Evidence[] = [];
  for (const t of f.tokens) {
    const share = tvlShares.get(t.id) ?? 1 / f.tokens.length;
    if (t.dollar) {
      parts.push(`${t.symbol} is a dollar token (${pct(share * 100, 0)} of the venue)`);
      continue;
    }
    const v = dailyVolatilityPct(t.daily);
    if (t.dailyUrl) evidence.push({ what: `${t.symbol} daily prices from the exchange's API`, url: t.dailyUrl });
    if (v === undefined) {
      vol += share * 6; // no history: assume a volatile token
      parts.push(`${t.symbol} has too little price history, so 6% a day is assumed (${pct(share * 100, 0)} of the venue)`);
    } else {
      vol += share * v;
      parts.push(`${t.symbol} moved ${pct(v)} a day over the last ${Math.min(30, t.daily.length - 1)} days (${pct(share * 100, 0)} of the venue)`);
    }
  }
  const score = Math.round(clamp(90 - 12 * vol, 0, 90));
  return {
    score,
    volPct: round1(vol),
    finding: {
      factor: {
        key: 'peg',
        finding: `Price: moving. ${parts.join('; ')}. Weighted, the venue's dollar value moves about ${pct(vol)} a day. This is price risk, not security risk.`,
        concern: vol >= 6 ? 'high' : vol >= 3 ? 'medium' : 'low',
        evidence: dedupe(evidence.length ? evidence : f.tokens.map((t) => ({ what: `${t.symbol} price`, url: t.priceUrl }))),
      },
    },
  };
}

// ---------- profit (an estimate) ----------

const REF_POSITION_USD = 1_000;

/** The liquidity $1,000 buys when spread evenly across a band around today's price, with each token's dollar value per smallest unit. */
function referencePosition(p: PoolFacts, tokens: TokenFacts[], bandPct: number): { refL: number; usd0: number; usd1: number } | undefined {
  const t0 = tokens.find((t) => t.id === p.reserves[0]?.tokenId);
  const t1 = tokens.find((t) => t.id === p.reserves[1]?.tokenId);
  const p0 = t0 ? usablePrice(t0) : undefined;
  const p1 = t1 ? usablePrice(t1) : undefined;
  if (!t0 || !t1 || p0 === undefined || p1 === undefined || p.sqrtPriceX96 <= 0n) return undefined;
  const sqrtP = Number(p.sqrtPriceX96) / 2 ** 96;
  const k = Math.sqrt(1 + bandPct / 100);
  const usd0 = p0 / 10 ** t0.decimals;
  const usd1 = p1 / 10 ** t1.decimals;
  // Dollar value of one unit of liquidity placed across [P/(1+band), P*(1+band)].
  const usdPerL = (1 / sqrtP - 1 / (sqrtP * k)) * usd0 + (sqrtP - sqrtP / k) * usd1;
  if (!(usdPerL > 0)) return undefined;
  return { refL: REF_POSITION_USD / usdPerL, usd0, usd1 };
}

/**
 * Yearly fee income, in percent, of the same reference position, measured instead of estimated:
 * what the pool's own fee counters paid a unit of liquidity in range over the last 30 whole UTC
 * days, times the liquidity $1,000 buys in the band. It needs no volume figure, no fee tier and
 * no guess at how much liquidity is in range right now, which is why it is preferred: the
 * liquidity in range at one moment moved by 10% within a quarter of an hour on the live pool,
 * and the volume estimate moved with it. It still assumes the position stayed in range.
 */
export function measuredFeeAprPct(p: PoolFacts, tokens: TokenFacts[], bandPct: number): { aprPct: number; incomeUsd: number } | undefined {
  const g = p.feeGrowth;
  const ref = referencePosition(p, tokens, bandPct);
  if (!g || !ref || !(g.days > 0) || g.token0X128 < 0n || g.token1X128 < 0n) return undefined;
  const perUnit = (Number(g.token0X128) / 2 ** 128) * ref.usd0 + (Number(g.token1X128) / 2 ** 128) * ref.usd1;
  const incomeUsd = ref.refL * perUnit;
  if (!Number.isFinite(incomeUsd)) return undefined;
  return { aprPct: (incomeUsd / REF_POSITION_USD) * (365 / g.days) * 100, incomeUsd };
}

/**
 * Fee income is read from the mean daily volume of this many finished days. A week was too
 * short: one busy day entering a 7-day window moved the estimate by 40% and the profit score by
 * 8 points at midnight UTC. Over 30 days the same day moves the score by a point or two.
 */
export const VOLUME_DAYS = 30;
const MIN_VOLUME_DAYS = 7;

/** The finished days fee income is estimated from. */
export const volumeWindow = (daily: DayBar[]): DayBar[] => daily.slice(-VOLUME_DAYS);

/**
 * Yearly fee income, in percent, of a reference position: $1,000 spread evenly across a band
 * around today's price. It assumes the mean daily volume of the last 30 finished days repeats
 * and all of it trades while the price is inside the band. It leaves out impermanent loss, time
 * out of range and rewards. Undefined with fewer than 7 finished days.
 */
export function feeAprPct(p: PoolFacts, tokens: TokenFacts[], bandPct: number): number | undefined {
  const ref = referencePosition(p, tokens, bandPct);
  const days = volumeWindow(p.daily);
  if (!ref || days.length < MIN_VOLUME_DAYS) return undefined;
  const { refL } = ref;
  const share = refL / (Number(p.liquidity) + refL);
  const dailyVolume = days.reduce((a, b) => a + b.volumeUsd, 0) / days.length;
  const dailyIncome = dailyVolume * (p.feePips / 1_000_000) * p.lpFeeShare * share;
  return (dailyIncome * 365 * 100) / REF_POSITION_USD;
}

function profitScore(f: VenueFacts): { score: number; finding: Finding; aprPct?: number; days?: number; from?: 'fee counters' | 'volume' } {
  if (f.pool) {
    // The band is the one the agent itself opens: a position ten times narrower would earn ten
    // times the share of fees, and scoring that would promise income the agent never collects.
    const band = f.venue.exposure === 'steady' ? LIMITS.steadyRangePct : LIMITS.rangePct;
    const measured = measuredFeeAprPct(f.pool, f.tokens, band);
    const apr = measured?.aprPct ?? feeAprPct(f.pool, f.tokens, band);
    const days = volumeWindow(f.pool.daily);
    const volume = days.reduce((a, b) => a + b.volumeUsd, 0);
    const evidence: Evidence[] = [
      { what: 'Daily volume from the exchange\'s API', url: f.pool.dailyUrl },
      { what: 'The pool contract (fee tier, active liquidity, protocol fee share)', url: f.pool.url },
    ];
    if (apr === undefined) {
      return { score: 20, finding: { factor: { key: 'activity', finding: `Fee income (estimate): it could not be estimated, because a price is missing or fewer than ${MIN_VOLUME_DAYS} finished days of volume are on record.`, concern: 'medium', evidence } } };
    }
    // A negative volume figure from the API must not push the score under its floor.
    const score = Math.round(20 + 80 * (1 - Math.exp(-Math.max(0, apr) / 30)));
    // A small yield is shown with two decimals: "0.0%" would read as none at all.
    const shown = apr < 1 ? pct(apr, 2) : pct(apr);
    if (measured && f.pool.feeGrowth) {
      const g = f.pool.feeGrowth;
      const volumeNote = days.length ? ` By the exchange's own figures traders did ${usd(volume)} of volume in the last ${days.length} finished days at the ${pct(f.pool.feePips / 10_000, 2)} tier.` : '';
      return {
        score,
        aprPct: apr < 1 ? Math.round(apr * 100) / 100 : round1(apr),
        days: g.days,
        from: 'fee counters',
        finding: {
          factor: {
            key: 'activity',
            finding:
              `Fee income (estimate): read from the pool's own fee counters over the ${g.days} whole days that ended at 00:00 UTC on ${g.to.slice(0, 10)}. ` +
              `A $${REF_POSITION_USD.toLocaleString('en-US')} position within ±${band}% of today's price that stayed in range all that time would have been paid about $${measured.incomeUsd.toFixed(2)}, which is ${shown} a year.${volumeNote} ` +
              'It leaves out impermanent loss, time out of range, rewards and network fees.',
            concern: apr < 2 ? 'medium' : 'none',
            evidence: [{ what: 'The pool\'s fee counter on the mirror node, as it stood at the end of the period', url: g.url }, ...evidence],
          },
        },
      };
    }
    return {
      score,
      aprPct: apr < 1 ? Math.round(apr * 100) / 100 : round1(apr),
      days: days.length,
      from: 'volume',
      finding: {
        factor: {
          key: 'activity',
          finding:
            `Fee income (estimate): traders paid fees on ${usd(volume)} of volume in the last ${days.length} finished days (about ${usd(volume / days.length)} a day) at the ${pct(f.pool.feePips / 10_000, 2)} tier, of which liquidity providers keep ${pct(f.pool.lpFeeShare * 100, 0)}. ` +
            `A $${REF_POSITION_USD.toLocaleString('en-US')} position within ±${band}% of today's price would earn about ${shown} a year in fees if that volume repeats and the price stays in the band. ` +
            'It leaves out impermanent loss, time out of range, rewards and network fees.',
          concern: apr < 2 ? 'medium' : 'none',
          evidence,
        },
      },
    };
  }
  const t = f.tokens[0];
  const bars = t?.daily ?? [];
  const evidence: Evidence[] = t?.dailyUrl ? [{ what: `${t.symbol} daily liquidity and volume from the exchange's API`, url: t.dailyUrl }] : t ? [{ what: `${t.symbol} on the explorer`, url: t.url }] : [];
  if (bars.length < 14) {
    return { score: 35, finding: { factor: { key: 'activity', finding: 'Chance of profit (estimate): a held token pays nothing by itself, and there is too little history to read a trend.', concern: 'medium', evidence } } };
  }
  const avg = (xs: DayBar[], pick: (b: DayBar) => number): number => xs.reduce((a, b) => a + pick(b), 0) / xs.length;
  const last = bars.slice(-7);
  const prev = bars.slice(-14, -7);
  const trend = (pick: (b: DayBar) => number): number => {
    const before = avg(prev, pick);
    return before > 0 ? avg(last, pick) / before - 1 : 0;
  };
  const liq = trend((b) => b.liquidityUsd);
  const vol = trend((b) => b.volumeUsd);
  const score = Math.round(clamp(35 + 100 * clamp(liq, -0.2, 0.2) + 50 * clamp(vol, -0.3, 0.3), 0, 70));
  return {
    score,
    finding: {
      factor: {
        key: 'activity',
        finding:
          `Chance of profit (estimate): a held token pays nothing by itself, so this reads its market's direction only. Against the 7 days before, liquidity is ${liq >= 0 ? 'up' : 'down'} ${pct(Math.abs(liq) * 100)} ` +
          `and daily volume is ${vol >= 0 ? 'up' : 'down'} ${pct(Math.abs(vol) * 100)} (about ${usd(avg(last, (b) => b.volumeUsd))} a day).`,
        concern: liq < -0.1 ? 'medium' : 'low',
        evidence,
      },
    },
  };
}

// ---------- talk ----------

function talk(f: VenueFacts): Finding {
  const n = f.talk.news.length;
  const sentiment = Math.min(32, n * 8);
  const evidence = f.talk.news.slice(0, 4).map(itemEvidence);
  const read = f.talk.sourcesRead.length ? `Sources read: ${f.talk.sourcesRead.join(', ')}.` : 'No source could be read.';
  const down = f.talk.sourcesDown.length ? ` Not reachable this time: ${f.talk.sourcesDown.join(', ')}.` : '';
  return {
    factor: {
      key: 'history',
      finding: `Talk: ${n === 0 ? 'no negative item names this venue or its tokens in the last 30 days' : `${n} negative item${n === 1 ? '' : 's'} in the last 30 days name this venue or its tokens`}. ${read}${down} Talk moves the sentiment score only; it never justifies entering.`,
      concern: n >= 3 ? 'high' : n >= 1 ? 'medium' : 'none',
      evidence: evidence.length ? evidence : [{ what: 'DefiLlama hacks list', url: HACKS_PAGE }],
    },
    sentiment,
  };
}

// ---------- what a missing input touches ----------

const SCORE_KEYS: (keyof Scores)[] = ['security', 'price', 'profit', 'sentiment'];

// Each kind of on-chain or exchange read that can fail, by the start of its gap note, and the scores
// it feeds. A gap of a kind not listed here is taken to touch all four.
const GAP_FEEDS: [string, (keyof Scores)[]][] = [
  ['contract ', ['security']],
  ['proxy slot of ', ['security']],
  ['multisig check of ', ['security']],
  ['factory owner', ['security']],
  ['redemption rate of ', ['security']],
  ['price history of ', ['security', 'price', 'sentiment']],
  ['live pool state of ', ['security', 'price', 'profit']],
  ['volume history of ', ['security', 'profit', 'sentiment']],
  ['fee counters of ', ['profit']],
];

// Sources of public talk and records, by name, and the scores they feed. A news feed not listed
// here moves sentiment only.
const SOURCE_FEEDS: Record<string, (keyof Scores)[]> = {
  'defillama-hacks': ['security', 'sentiment'],
  'defillama-protocols': ['security', 'sentiment'],
  'hedera-status': ['security', 'sentiment'],
  'hedera-maintenance': ['security', 'sentiment'],
};

/**
 * The scores that rest on an input this read could not get. A news feed that is down leaves the
 * security, price and profit scores as measured; only sentiment is in doubt.
 */
export function staleScores(f: VenueFacts): (keyof Scores)[] {
  const out = new Set<keyof Scores>();
  for (const gap of f.gaps) {
    const hit = GAP_FEEDS.find(([start]) => gap.startsWith(start));
    for (const k of hit ? hit[1] : SCORE_KEYS) out.add(k);
  }
  for (const name of f.talk.sourcesDown) for (const k of SOURCE_FEEDS[name] ?? ['sentiment']) out.add(k);
  if (f.tokens.some((t) => t.refPriceUnread)) {
    out.add('security');
    out.add('price');
  }
  return SCORE_KEYS.filter((k) => out.has(k));
}

// ---------- putting it together ----------

function uniqueProtocols(f: VenueFacts): LlamaProtocol[] {
  const seen = new Set<string>();
  return [...f.protocols, ...f.tokens.flatMap((t) => t.protocols)].filter((p) => (seen.has(p.slug) ? false : (seen.add(p.slug), true)));
}

function dedupe(evidence: Evidence[]): Evidence[] {
  const seen = new Set<string>();
  return evidence.filter((e) => (seen.has(e.url) ? false : (seen.add(e.url), true)));
}

const ORDER: Concern[] = ['blocking', 'high', 'medium', 'low', 'none'];

export const NO_STAKE_NOTE = 'I have no money there; this is a read, not a stake.';
export const STAKE_NOTE = 'My own money is in this venue right now.';
export const STAKE_UNKNOWN_NOTE = 'My own positions were not checked for this read, so it does not say whether I have money there.';

/** The pure scoring step: facts in, profile out. */
export function scoreVenue(f: VenueFacts, thresholds: Thresholds): GradedProfile {
  checkThresholds(thresholds);
  const nowMs = Date.parse(f.at);
  const findings: Finding[] = [];
  for (const t of f.tokens) findings.push(tokenKeys(t));
  findings.push(contractControl(f), pauseState(f));
  if (f.pool) {
    findings.push({
      factor: { key: 'oracle', finding: 'The pool prices from its own trades and trusts no outside price feed.', concern: 'none', evidence: [{ what: `Pool contract ${f.pool.contractId}`, url: f.pool.url }] },
      security: 0,
    });
  }
  findings.push(...history(f, nowMs), network(f, nowMs));
  const d = depth(f);
  findings.push(...d.findings);
  const pg = peg(f);
  if (pg.finding) findings.push(pg.finding);
  if (f.gaps.length) {
    findings.push({
      factor: { key: 'contract-control', finding: `Some records could not be read and were scored with caution: ${f.gaps.join('; ')}.`, concern: 'medium', evidence: f.tokens.map((t) => ({ what: `${t.symbol} on the explorer`, url: t.url })) },
      security: Math.min(20, 5 * f.gaps.length),
    });
  }

  // Shares of the venue's dollar value, for weighting price moves.
  // They come from one valuation of every reserve, so they sum to 1. If any token has no price
  // the map stays empty and each token counts equally.
  const shares = new Map<string, number>();
  if (f.pool) {
    const values = f.pool.reserves.map((r) => {
      const t = f.tokens.find((x) => x.id === r.tokenId);
      const price = t ? usablePrice(t) : undefined;
      return t && price !== undefined ? { id: t.id, usd: (Number(r.amount) / 10 ** t.decimals) * price } : undefined;
    });
    const total = values.reduce((a, v) => a + (v?.usd ?? 0), 0);
    if (values.every((v) => v !== undefined) && total > 0) for (const v of values) shares.set(v!.id, v!.usd / total);
  }
  const price = priceScore(f, pg, shares);
  const profit = profitScore(f);
  const said = talk(f);
  findings.push(price.finding, profit.finding, said);

  const blocking = findings.filter((x) => x.factor.concern === 'blocking');
  const basis: ScoreLine[] = [];
  let security = 100;
  let sentiment = 100;
  for (const x of findings) {
    if (x.security) {
      security -= x.security;
      basis.push({ score: 'security', points: x.security, why: `${x.factor.key}: ${x.factor.finding}` });
    }
    if (x.sentiment) {
      sentiment -= x.sentiment;
      basis.push({ score: 'sentiment', points: x.sentiment, why: `${x.factor.key}: ${x.factor.finding}` });
    }
  }
  security = clamp(Math.round(security), 0, 100);
  if (blocking.length) security = Math.min(security, BLOCKED_SECURITY_CAP);
  sentiment = clamp(Math.round(sentiment), 0, 100);
  basis.push({ score: 'price', points: 100 - price.score, why: price.finding.factor.finding });
  basis.push({ score: 'profit', points: 100 - profit.score, why: profit.finding.factor.finding });

  const scores: Scores = { security, price: clamp(price.score, 0, 100), profit: clamp(profit.score, 0, 100), sentiment };
  const weighted = weightedScore(scores, thresholds);
  // A blocking finding means money there can be taken or locked now. No weighting of the other
  // scores may buy that back, so the grade is D whatever the weighted score says.
  const forcedD = blocking.length > 0;
  const grade: Grade = forcedD ? 'D' : gradeFor(weighted, thresholds);
  // Being unsure opens a market, and a market costs a reward. So "unsure" is tied to a finding
  // that is waiting to be judged: one rated high, whose truth is open, and which would block the
  // venue if it proved true. Where the score sits does not count: both pools this agent first
  // watched sat inside the band around a line on every read, which would have meant a question
  // every hour for nothing a market can settle. A score near a line is the business of
  // steadyGrade, which simply does not move the letter until the score clears the line by a margin.
  const needsJudging = forcedD ? [] : findings.flatMap((x) => (x.judge ? [x.judge] : []));
  const unsure = needsJudging.length > 0;
  const nearLine = !forcedD && nearCutOff(weighted, thresholds);
  // What could not be read and had nothing to stand in for it. The scores above treated each
  // with caution; that caution is a guess, so the profile is marked as not current.
  const notCurrent = [
    ...f.gaps,
    ...f.talk.sourcesDown.map((name) => `source ${name}`),
    ...f.tokens.filter((t) => t.refPriceUnread).map((t) => `the outside reference price of ${t.symbol}`),
  ];
  const held = f.held ?? [];

  const ranked = [...findings].sort((a, b) => ORDER.indexOf(a.factor.concern) - ORDER.indexOf(b.factor.concern));
  const factors = ranked.map((x) => x.factor);
  const worst = ranked.filter((x) => x.factor.concern === 'high').slice(0, 1);
  const summary = [
    forcedD
      ? `Grade D: do not put money in ${f.venue.name}. ${firstSentence(blocking[0]!.factor.finding)}`
      : `Grade ${grade} for ${f.venue.name}: ${weighted} of 100 (security ${security}, price ${price.score}, profit ${profit.score}, sentiment ${sentiment}).`,
    !forcedD && worst.length ? `Main concern: ${worst[0]!.short ?? firstSentence(worst[0]!.factor.finding)}` : !forcedD ? 'No finding is rated high or blocking.' : `Weighted it scores ${weighted} of 100, but a blocking finding overrides the weighting.`,
    unsure ? `Waiting to be judged: ${needsJudging[0]!.what}` : '',
    nearLine ? `The score is within ${thresholds.unsureBand} points of a grade line; that alone is no reason to be unsure, and the grade the agent acts on does not move until the score clears a line by a margin.` : '',
    notCurrent.length ? `Not current: ${notCurrent.length} input${notCurrent.length === 1 ? '' : 's'} could not be read (${notCurrent.slice(0, 3).join('; ')}${notCurrent.length > 3 ? '; ...' : ''}). The scores that depend on them were set with caution and are not a measurement.` : '',
    held.length ? `Held from an earlier read because the source could not be read now: ${held.map((h) => h.what).join('; ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');

  return {
    venue: f.venue,
    at: f.at,
    grade,
    scores,
    summary,
    factors,
    hasStake: f.hasStake,
    stakeNote: f.hasStake ? STAKE_NOTE : f.stakeUnknown ? STAKE_UNKNOWN_NOTE : NO_STAKE_NOTE,
    weighted,
    forcedD,
    unsure,
    ...(needsJudging.length ? { needsJudging } : {}),
    nearLine,
    current: notCurrent.length === 0,
    ...(notCurrent.length ? { notCurrent, staleScores: staleScores(f) } : {}),
    ...(held.length ? { held } : {}),
    basis,
    estimates: {
      ...(profit.aprPct !== undefined ? { feeAprPct: profit.aprPct } : {}),
      ...(profit.from !== undefined ? { feeAprFrom: profit.from } : {}),
      ...(profit.days !== undefined ? { feeDays: profit.days } : {}),
      ...(price.volPct !== undefined ? { dailyVolatilityPct: price.volPct } : {}),
      ...(d.tvlUsd !== undefined ? { tvlUsd: Math.round(d.tvlUsd) } : {}),
      ...(d.change !== undefined ? { change7dPct: round1(d.change) } : {}),
      ...(d.flow !== undefined ? { flow7dPct: round1(d.flow) } : {}),
    },
    sourcesDown: f.talk.sourcesDown,
  };
}

function firstSentence(s: string): string {
  const m = /^.*?[.!?](?=\s|$)/.exec(s);
  return m ? m[0] : s;
}

export type { FactorKey };
