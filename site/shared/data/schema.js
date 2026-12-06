// The shape of every message the agent's public log carries, checked as strictly as the agent's own reader
// checks it: an object with a key it does not know, a missing field or a value of the wrong kind fails the
// whole message. A message that fails is not shown; it is counted, with the reason, under "Check it yourself".
// Each shape below follows the agent's own definitions one for one.
import { isoToNanos } from './time.js';

export class SchemaError extends Error {
  constructor(path, message) {
    super(`${path || 'message'}: ${message}`);
    this.path = path;
  }
}
const fail = (path, message) => {
  throw new SchemaError(path, message);
};
const at = (path, key) => (path ? `${path}.${key}` : String(key));

const OPTIONAL = Symbol('optional');
const opt = (check) => {
  const f = (v, p) => check(v, p);
  f[OPTIONAL] = true;
  return f;
};

const str = ({ min = 0, max = Infinity, re = null, refine = null, why = '' } = {}) => (v, p) => {
  if (typeof v !== 'string') fail(p, 'expected text');
  if (v.length < min) fail(p, `text shorter than ${min}`);
  if (v.length > max) fail(p, `text longer than ${max}`);
  if (re && !re.test(v)) fail(p, why || 'text of the wrong form');
  if (refine && !refine(v)) fail(p, why || 'text of the wrong form');
  return v;
};
const num = ({ int = false, min = -Infinity, max = Infinity, gt = null } = {}) => (v, p) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(p, 'expected a number');
  if (int && !Number.isInteger(v)) fail(p, 'expected a whole number');
  if (v < min) fail(p, `under ${min}`);
  if (v > max) fail(p, `over ${max}`);
  if (gt !== null && !(v > gt)) fail(p, `not above ${gt}`);
  return v;
};
const bool = () => (v, p) => (typeof v === 'boolean' ? v : fail(p, 'expected true or false'));
const lit = (x) => (v, p) => (v === x ? v : fail(p, `expected ${JSON.stringify(x)}`));
const oneOf = (list) => (v, p) => (list.includes(v) ? v : fail(p, `expected one of ${list.join(', ')}`));
const nullable = (check) => (v, p) => (v === null ? null : check(v, p));
const arr = (item, { min = 0, max = Infinity, refine = null, why = '' } = {}) => (v, p) => {
  if (!Array.isArray(v)) fail(p, 'expected a list');
  if (v.length < min) fail(p, `fewer than ${min} items`);
  if (v.length > max) fail(p, `more than ${max} items`);
  v.forEach((x, i) => item(x, `${p}[${i}]`));
  if (refine && !refine(v)) fail(p, why);
  return v;
};
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && typeof v !== 'bigint';
const obj = (shape, refines = []) => (v, p) => {
  if (!isPlain(v)) fail(p, 'expected an object');
  for (const key of Object.keys(v)) if (!Object.prototype.hasOwnProperty.call(shape, key)) fail(at(p, key), 'a key this message kind does not have');
  for (const [key, check] of Object.entries(shape)) {
    if (Object.prototype.hasOwnProperty.call(v, key) && v[key] !== undefined) check(v[key], at(p, key));
    else if (!check[OPTIONAL]) fail(at(p, key), 'missing');
  }
  for (const [test, why, where] of refines) if (!test(v)) fail(where ? at(p, where) : p, why);
  return v;
};
const byKey = (key, map) => (v, p) => {
  if (!isPlain(v)) fail(p, 'expected an object');
  const check = map[v[key]];
  if (!check) fail(at(p, key), `unknown kind ${JSON.stringify(String(v[key]).slice(0, 40))}`);
  return check(v, p);
};

const TEXT_MAX = 4000;
const text = str({ min: 1, max: TEXT_MAX });
const id = str({ min: 1, max: 200 });
const usd = num({ min: 0 });
const anyNum = num();
const whole = num({ int: true, min: 0, max: Number.MAX_SAFE_INTEGER });
const isoTime = str({ refine: (s) => isoToNanos(s) !== null, why: 'must be an ISO 8601 UTC time ending in Z' });
const unique = (items) => new Set(items).size === items.length;

const Network = oneOf(['testnet', 'mainnet']);
const Grade = oneOf(['A', 'B', 'C', 'D']);
const Word = oneOf(['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER']);
const ActionKind = oneOf(['enter', 'exit', 'collect', 'swap']);
const Chain = oneOf(['hedera', 'base', 'arbitrum', 'ethereum']);
const YesNoVoid = oneOf(['yes', 'no', 'void']);

const Evidence = obj({ what: text, url: text, at: opt(isoTime) });
const evidenceList = arr(Evidence, { max: 50 });

const toolEntries = arr(str({ min: 1, max: 259, re: /^\S+$/, why: 'a tool entry has a space in it' }), { max: 40, refine: unique, why: 'a tool is listed twice' });
const LeashTools = obj({ review: toolEntries, writer: toolEntries });

export const Leash = obj(
  {
    version: num({ int: true, min: 1, max: Number.MAX_SAFE_INTEGER }),
    network: Network,
    allowedVenues: arr(id, { max: 200, refine: unique, why: 'a venue is listed twice' }),
    maxTotalUsd: usd,
    maxUsdByGrade: obj({ A: usd, B: usd, C: usd, D: usd }),
    maxMovingUsd: usd,
    securityFloor: num({ min: 0, max: 100 }),
    dataBudgetUsdPerDay: usd,
    paidSources: arr(id, { max: 50, refine: unique, why: 'a paid source is listed twice' }),
    lossStopPct: nullable(num({ gt: 0, max: 100 })),
    exitOnly: bool(),
    tools: opt(LeashTools),
  },
  [[(l) => l.maxUsdByGrade.D === 0, 'grade D may never hold money']],
);

const Lookup = obj({
  tool: oneOf(['fetch', 'search']),
  target: str({ min: 1, max: 500 }),
  at: isoTime,
  outcome: oneOf(['ok', 'refused', 'failed']),
});
const lookups = opt(arr(Lookup, { min: 1, max: 12 }));

const DecidedBy = byKey('by', {
  model: obj({ by: lit('model'), model: text, promptHash: text, thresholdsHash: opt(text) }),
  rule: obj({ by: lit('rule'), rule: oneOf(['range', 'loss-stop', 'log-slow', 'model-unavailable', 'leash', 'owner-order', 'market', 'allocation']) }),
});

export const Call = obj({
  seq: num({ int: true, min: 1, max: Number.MAX_SAFE_INTEGER }),
  at: isoTime,
  venueId: id,
  word: Word,
  fractionBps: opt(num({ int: true, min: 1, max: 10000 })),
  reason: text,
  kind: oneOf(['security', 'price', 'allocation', 'owner']),
  evidence: evidenceList,
  decidedBy: DecidedBy,
  policyHash: text,
  leashVersion: whole,
  expects: opt(obj({ lossAvoidedUsd: opt(anyNum), feesGivenUpPerHourUsd: opt(anyNum) })),
  drill: opt(bool()),
  lookups,
  lookupsDropped: lookups,
});

const Question = obj(
  {
    id,
    venueId: id,
    text,
    opensAt: isoTime,
    closesAt: isoTime,
    settlesBy: text,
    market: opt(obj({ chain: Chain, contract: id, marketId: id })),
    holdingCall: Word,
    rule: obj({ yesMeans: lit('danger'), leaveIfYesPctAtLeast: num({ min: 0, max: 100 }) }),
    answerValueUsd: usd,
    valueNote: text,
    rewardUsd: usd,
  },
  [[(q) => q.rewardUsd < q.answerValueUsd, 'the reward must be less than what the answer is worth']],
);

const BrainConfig = obj({ model: text, promptHash: text, thresholdsHash: text });

const Handover = obj({
  at: isoTime,
  from: BrainConfig,
  to: BrainConfig,
  proposedBy: oneOf(['the agent', 'an outsider']),
  trial: obj({ casesHash: text, scoreFrom: anyNum, scoreTo: anyNum }),
  approvedBy: oneOf(['owner', 'market']),
  toolsOwed: opt(LeashTools),
});

const ProposalBody = byKey('kind', {
  leash: obj({ kind: lit('leash'), leash: Leash, why: text, costUsdPerDay: opt(usd) }),
  'market-answer': obj({ kind: lit('market-answer'), questionId: id, answer: YesNoVoid, evidence: evidenceList }),
  heir: obj({ kind: lit('heir'), handover: Handover }),
});

export const Proposal = obj(
  {
    id,
    kind: oneOf(['leash', 'market-answer', 'heir']),
    at: isoTime,
    challengeEndsAt: isoTime,
    promise: opt(text),
    body: ProposalBody,
  },
  [
    [(p) => p.kind === p.body.kind, 'the proposal kind and its body disagree'],
    [(p) => p.kind !== 'leash' || (p.promise ?? '').trim() !== '', 'a leash request needs a promise anyone can check', 'promise'],
    [(p) => p.body.kind !== 'heir' || p.body.handover.trial.scoreTo > p.body.handover.trial.scoreFrom, 'an heir must score better than the version it replaces', 'body.handover.trial.scoreTo'],
  ],
);

const Totals = obj({ revenueUsd: anyNum, costUsd: anyNum, operatingProfitUsd: anyNum });
const Capital = obj({ startUsd: anyNum, nowUsd: anyNum, holdUsd: anyNum, ghostUsd: anyNum, twinUsd: anyNum });
const v = lit(1);
const drill = opt(bool());

const MESSAGE = {
  policy: obj({ v, type: lit('policy'), hash: text, at: isoTime }),
  leash: obj({ v, type: lit('leash'), leash: Leash }),
  call: obj({ v, type: lit('call'), call: Call }),
  receipt: obj({ v, type: lit('receipt'), callSeq: whole, action: ActionKind, venueId: id, txId: text, consensusAt: isoTime, drill }),
  question: obj({ v, type: lit('question'), question: Question, drill }),
  answer: obj({ v, type: lit('answer'), questionId: id, answer: YesNoVoid, evidence: evidenceList, at: isoTime, drill }),
  handover: obj({ v, type: lit('handover'), handover: Handover }),
  'ghost-call': obj({ v, type: lit('ghost-call'), runId: id, version: BrainConfig, call: Call }),
  proposal: obj({ v, type: lit('proposal'), proposal: Proposal, drill }),
  challenge: obj({ v, type: lit('challenge'), proposalId: id, reason: text, evidence: evidenceList, at: isoTime }),
  ruling: obj({ v, type: lit('ruling'), proposalId: id, upheld: bool(), note: text, at: isoTime }),
  bypass: obj({ v, type: lit('bypass'), target: oneOf(['challenge-period', 'ghost-run']), proposalId: id, note: text, at: isoTime }),
  profile: obj({ v, type: lit('profile'), venueId: id, grade: Grade, hash: text, at: isoTime, drill }),
  books: obj({ v, type: lit('books'), hash: text, totals: Totals, capital: Capital, at: isoTime, statement: opt(str({ max: 500 })), drill }),
  incident: obj({ v, type: lit('incident'), what: text, at: isoTime, evidence: evidenceList, drill }),
  config: obj({ v, type: lit('config'), what: oneOf(['prompt', 'model', 'thresholds']), hash: text, at: isoTime }),
  approval: obj({ v, type: lit('approval'), what: oneOf(['step-up', 're-arm', 'drill', 'exit-only', 'resolved', 'draft-heir']), note: text, at: isoTime }),
  'heir-candidate': obj({
    v,
    type: lit('heir-candidate'),
    version: BrainConfig,
    parent: BrainConfig,
    why: text,
    record: obj({ from: isoTime, to: isoTime, scored: whole, misses: whole, falseAlarms: whole, leftOut: whole }),
    order: opt(whole),
    at: isoTime,
    hash: str({ re: /^[0-9a-f]{64}$/ }),
    parentHash: str({ re: /^[0-9a-f]{64}$/ }),
    changed: arr(oneOf(['prompt', 'thresholds', 'model']), { max: 3 }),
    drill,
    lookups,
    lookupsDropped: lookups,
    toolsTried: opt(LeashTools),
  }),
};

const LogMessage = byKey('type', MESSAGE);

/** The topic each message kind belongs on. "governance" is the open topic the agent's code calls "approvals". */
export const TOPIC_OF = {
  call: 'calls',
  receipt: 'calls',
  question: 'calls',
  answer: 'calls',
  handover: 'calls',
  'ghost-call': 'calls',
  'heir-candidate': 'calls',
  profile: 'calls',
  incident: 'calls',
  config: 'calls',
  books: 'books',
  policy: 'governance',
  leash: 'governance',
  proposal: 'governance',
  challenge: 'governance',
  ruling: 'governance',
  bypass: 'governance',
  approval: 'governance',
};

/** { ok: true, msg } for a well-formed log message, else { ok: false, why }. Never throws. */
export function checkMessage(value) {
  try {
    return { ok: true, msg: LogMessage(value, '') };
  } catch (err) {
    if (err instanceof SchemaError) return { ok: false, why: `not a Stakeout log message (${err.message})` };
    return { ok: false, why: 'not a Stakeout log message' };
  }
}
