// The UnsureMarket contract's interface (contracts/src/market/UnsureMarket.sol), written out by hand
// because compiled output is not kept in the repository. test/market/abi.test.ts compares it with
// the compiler's output whenever a build is present.
export const MARKET_ABI = [
  'constructor(address agent_, address arbitrator_, address owner_)',

  'function MAX_WINDOW() view returns (uint64)',
  'function ANSWER_WINDOW() view returns (uint64)',
  'function RULING_WINDOW() view returns (uint64)',
  'function agent() view returns (address)',
  'function arbitrator() view returns (address)',
  'function owner() view returns (address)',
  'function minBetOf(bytes32 questionId) view returns (uint256)',
  'function questions(bytes32 questionId) view returns (uint64 closesAt, uint64 challengePeriod, uint64 challengeEndsAt, uint64 challengedAt, uint8 phase, uint8 answer, bool refunded, uint256 maxBet, uint256 reward, uint256 yesPot, uint256 noPot, uint256 paidOut)',
  'function yesStake(bytes32 questionId, address account) view returns (uint256)',
  'function noStake(bytes32 questionId, address account) view returns (uint256)',
  'function claimed(bytes32 questionId, address account) view returns (bool)',
  'function pots(bytes32 questionId) view returns (uint256 yesPot, uint256 noPot, uint256 reward)',
  'function impliedYesBps(bytes32 questionId) view returns (uint256)',
  'function claimable(bytes32 questionId, address account) view returns (uint256)',

  'function open(bytes32 questionId, uint64 closesAt, uint64 challengePeriod, uint256 minBet, uint256 maxBet) payable',
  'function bet(bytes32 questionId, bool yes) payable',
  'function proposeAnswer(bytes32 questionId, uint8 answer)',
  'function challenge(bytes32 questionId)',
  'function rule(bytes32 questionId, uint8 answer)',
  'function finalize(bytes32 questionId)',
  'function bypass(bytes32 questionId)',
  'function expire(bytes32 questionId)',
  'function claim(bytes32 questionId)',

  'event Opened(bytes32 indexed questionId, uint64 closesAt, uint64 challengePeriod, uint256 minBet, uint256 maxBet, uint256 reward)',
  'event BetPlaced(bytes32 indexed questionId, address indexed bettor, bool yes, uint256 amount, uint256 yesPot, uint256 noPot)',
  'event AnswerProposed(bytes32 indexed questionId, uint8 answer, uint64 challengeEndsAt)',
  'event Challenged(bytes32 indexed questionId, address indexed challenger)',
  'event Ruled(bytes32 indexed questionId, uint8 answer)',
  'event Bypassed(bytes32 indexed questionId, address indexed owner, uint64 challengeEndsAt)',
  'event Expired(bytes32 indexed questionId, uint8 stalledIn)',
  'event Finalized(bytes32 indexed questionId, uint8 answer, bool refunded)',
  'event Claimed(bytes32 indexed questionId, address indexed account, uint256 amount)',

  'error ZeroAddress()',
  'error RolesOverlap()',
  'error NotAgent()',
  'error NotArbitrator()',
  'error NotOwner()',
  'error Reentrancy()',
  'error QuestionExists()',
  'error WrongPhase(uint8 phase)',
  'error BadCloseTime()',
  'error BadChallengePeriod()',
  'error BadMaxBet()',
  'error BadMinBet()',
  'error AgentCannotBet()',
  'error BettingClosed()',
  'error BettingStillOpen()',
  'error BadAmount()',
  'error BadAnswer()',
  'error ChallengePeriodOver()',
  'error ChallengePeriodRunning()',
  'error NotStalled()',
  'error AlreadyClaimed()',
  'error NothingToClaim()',
  'error OverPot()',
  'error PaymentFailed()',
] as const;

/** Every function that changes state. Money leaves the contract through `claim` and nothing else. */
export const MARKET_WRITE_FUNCTIONS = [
  'open',
  'bet',
  'proposeAnswer',
  'challenge',
  'rule',
  'finalize',
  'bypass',
  'expire',
  'claim',
] as const;

export type MarketAnswer = 'yes' | 'no' | 'void';
/** `expired`: the question stalled and ended with no answer; every bet is refunded. */
export type MarketPhase = 'none' | 'open' | 'proposed' | 'challenged' | 'final' | 'expired';

/** The contract's Answer enum: 0 is "no answer yet". */
export const ANSWER_CODE: Record<MarketAnswer, 1 | 2 | 3> = { yes: 1, no: 2, void: 3 };
const ANSWERS: readonly (MarketAnswer | null)[] = [null, 'yes', 'no', 'void'];
const PHASES: readonly MarketPhase[] = ['none', 'open', 'proposed', 'challenged', 'final', 'expired'];

export function answerFromCode(code: number | bigint): MarketAnswer | null {
  const n = Number(code);
  if (!Number.isInteger(n) || n < 0 || n >= ANSWERS.length) throw new Error(`unknown answer code ${code}`);
  return ANSWERS[n] ?? null;
}

export function phaseFromCode(code: number | bigint): MarketPhase {
  const phase = PHASES[Number(code)];
  if (!phase) throw new Error(`unknown phase code ${code}`);
  return phase;
}
