// What the running agent is built from. Every part is handed in already made, so the same round
// runs against the real network, against a dry run with no key, and against test stand-ins that sit
// at the network's edge (the mirror node, the consensus service, the relay, the model's CLI).
import type { Feature, Network } from '../config.js';
import type { BrainOptions } from '../brain/claude-brain.js';
import type { TierSettings } from '../leash/tiers.js';
import type { AskClaude } from '../heir/claude.js';
import type { Books } from '../log/books.js';
import type { HcsLog } from '../log/hcs-log.js';
import type { Mirror as LogMirror } from '../log/mirror.js';
import type { Roles } from '../log/standing.js';
import type { MarketClient } from '../market/client.js';
import type { Readers } from '../profile/collect.js';
import type { Leash } from '../types.js';
import type { ChainReader, TxSender } from '../venues/ports.js';
import type { Http } from '../watch/http.js';

/** Numbers the round runs on. The defaults come from LIMITS; a test network may shorten the waits. */
export interface Tuning {
  publishDeadlineMs: number; // how long a call may take to reach the log
  lateWaitMs: number; // how long the agent waits to learn where a late call landed before it reports it
  hourlyMs: number; // books, promise checks, and the least-often model check
  feeReserveTinybar: bigint; // HBAR never placed
  minMoveUsd: number; // a gap to the allocator's target smaller than this is left alone
  collectMinUsd: number; // uncollected fees worth less than this are left in the position
  marketWindowMs: number; // how long a market takes bets
  marketChallengeSec: number; // how long a proposed answer can be challenged
  marketLeavePct: number; // the stated rule: leave when YES closes at or above this share
  minBetTinybar: bigint;
  maxBetTinybar: bigint;
  costlyFalseAlarmUsd: number;
  assumeCapitalUsd: number; // a dry run with no account: the dollars it is assumed to hold
  leashRaise: number; // not read any more: a request asks for exactly the next tier (src/leash/tiers.ts)
  callFreshMs: number; // how old a call that landed late may be and still be acted on
  ghostSettleMs?: number; // how long an heir's ghost run waits for outcomes after it ends
}

export interface MarketPart {
  client: MarketClient;
  contractId: string; // 0.0.N
}

export interface Parts {
  network: Network;
  /** True: nothing is signed, published or written to disk; the round reports what it would say and do. */
  dryRun: boolean;
  features: ReadonlySet<Feature>;
  dataDir: string;
  agentAccount: string | null; // null only in a dry run with no account to look at
  roles: Roles | null; // who the owner, the arbitrator and the agent are; null with no log
  challengePeriodMs: number;
  policy: { text: string; hash: string };
  chain: ChainReader;
  sender: TxSender | null; // null: the agent can read and cannot move anything
  log: HcsLog | null; // null: no topics are known (a dry run with a draft leash)
  draftLeash: Leash | null; // a leash to try instead of the one in force (dry runs only)
  readers: Readers; // the grading's readers
  http: Http; // the watchers' reader
  brain: BrainOptions;
  brainsDir: string;
  market: MarketPart | null;
  books: Books | null;
  feeMirror: Pick<LogMirror, 'get'> | null; // where the fee of a sent transaction is looked up
  /** Transaction ids of the agent's own log messages, filled by the submitter; their fees go into the books. */
  logTxIds: string[];
  drillFile: string | null; // test networks only
  tune: Tuning;
  /** The tier ladder's settings. Default: the network's own, read from the environment (src/leash/tiers.ts). */
  tiers?: TierSettings;
  /** How the heir's writer asks its model. Default: the `claude` tool, with the brain's login settings. */
  heirAsk?: AskClaude;
  now: () => Date;
  say: (line: string) => void; // the operator's own log; never a secret
}

export type { Roles };
