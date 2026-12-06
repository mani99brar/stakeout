// The values the demo writes: the leash tiers of POLICY.md section 5, in cents, and two real judgement
// versions of this repository (the folders under brains/).
import { keccak256, toBytes, toFunctionSelector, type Hex } from 'viem';

export interface LeashValues {
  maxTotalCents: bigint;
  maxGradeACents: bigint;
  maxGradeBCents: bigint;
  maxGradeCCents: bigint;
  maxMovingCents: bigint;
  securityFloor: number;
  lossStopBps: number;
}

/** The venues of the starting leash in docs/runbook.md, sorted and joined by a line feed, then hashed. */
export const VENUES = ['hedera:saucerswap-v2:0.0.10418141', 'hedera:saucerswap-v2:0.0.3964804'];
export const VENUES_HASH: Hex = keccak256(toBytes([...VENUES].sort().join('\n')));

/** Tier 1: $500 in all; grade A the whole, grade B 60%, grade C 20%; moving money 60%; floor 60; stop 6%. */
export const TIER_1: LeashValues = {
  maxTotalCents: 50_000n,
  maxGradeACents: 50_000n,
  maxGradeBCents: 30_000n,
  maxGradeCCents: 10_000n,
  maxMovingCents: 30_000n,
  securityFloor: 60,
  lossStopBps: 600,
};

/** Tier 2: $1,000 in all, same shares. */
export const TIER_2: LeashValues = {
  maxTotalCents: 100_000n,
  maxGradeACents: 100_000n,
  maxGradeBCents: 60_000n,
  maxGradeCCents: 20_000n,
  maxMovingCents: 60_000n,
  securityFloor: 60,
  lossStopBps: 600,
};

/** Every cap of tier 1 halved: what a costly false alarm costs on the lowest tier. */
export const TIER_1_HALVED: LeashValues = {
  maxTotalCents: 25_000n,
  maxGradeACents: 25_000n,
  maxGradeBCents: 15_000n,
  maxGradeCCents: 5_000n,
  maxMovingCents: 15_000n,
  securityFloor: 60,
  lossStopBps: 600,
};

/** The judgement version before the one in the seat today (its parent), and the one in the seat today. */
export const JUDGEMENT_FIRST: Hex = '0x550885adab4dc630c4f21c9e19f17db7ed286373b5f886be0ba88941b963cc1e';
export const JUDGEMENT_HEIR: Hex = '0x1abb002206141a3ac86c82e1912ab080994558707f61d6451a43078bd3a76401';

export const SIGNATURES = {
  cut: 'cut(uint64,uint64,uint64,uint64,uint64,uint16,uint16)',
  raise: 'raise(uint64,uint64,uint64,uint64,uint64,uint16,uint16,bytes32)',
  handover: 'handover(bytes32)',
} as const;

export const SELECTORS = {
  cut: toFunctionSelector(SIGNATURES.cut),
  raise: toFunctionSelector(SIGNATURES.raise),
  handover: toFunctionSelector(SIGNATURES.handover),
} as const;

/** Operation names as registered on the account; the operation type is the hash of the name. */
export const OPERATIONS = {
  cut: 'LEASH_CUT',
  raise: 'LEASH_RAISE',
  handover: 'HEIR_HANDOVER',
} as const;

export const operationType = (name: string): Hex => keccak256(toBytes(name));

/** The agent's role on the account. The role's id is the hash of its name. */
export const AGENT_ROLE_NAME = 'STAKEOUT_AGENT';
export const AGENT_ROLE: Hex = keccak256(toBytes(AGENT_ROLE_NAME));

/** The hold: the shortest the official account allows. */
export const HOLD_SECONDS = 86_400n;
