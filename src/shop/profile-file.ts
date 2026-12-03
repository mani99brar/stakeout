// Profile sources for running the shop by itself: a JSON file the grading side writes, and a
// labelled sample for testnet demonstrations.
import { readFile } from 'node:fs/promises';
import { NETWORKS } from '../config.js';
import type { Grade, RiskProfile } from '../types.js';
import type { ProfileSource } from './reads.js';

const GRADES: readonly Grade[] = ['A', 'B', 'C', 'D'];
const SCORE_KEYS = ['security', 'price', 'profit', 'sentiment'] as const;

/** True when a value has every field the shop serves from. Anything else is left out, never patched up. */
export function isRiskProfile(value: unknown): value is RiskProfile {
  if (typeof value !== 'object' || value === null) return false;
  const p = value as Partial<RiskProfile>;
  const venue = p.venue as Partial<RiskProfile['venue']> | undefined;
  const scores = p.scores as Partial<RiskProfile['scores']> | undefined;
  return (
    typeof venue === 'object' &&
    venue !== null &&
    typeof venue.id === 'string' &&
    venue.id.length > 0 &&
    typeof venue.chain === 'string' &&
    typeof venue.name === 'string' &&
    Array.isArray(venue.tokens) &&
    typeof p.at === 'string' &&
    GRADES.includes(p.grade as Grade) &&
    typeof scores === 'object' &&
    scores !== null &&
    SCORE_KEYS.every((k) => typeof scores[k] === 'number' && scores[k] >= 0 && scores[k] <= 100) &&
    typeof p.summary === 'string' &&
    Array.isArray(p.factors) &&
    typeof p.hasStake === 'boolean' &&
    typeof p.stakeNote === 'string'
  );
}

/**
 * Reads profiles from a JSON file holding an array of them. The file is read again on every
 * call, so whoever grades can replace it while the shop runs.
 */
export function fileProfiles(path: string, onSkip: (why: string) => void = () => {}): ProfileSource {
  const list = async (): Promise<RiskProfile[]> => {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error(`${path} must hold a JSON array of profiles`);
    const good = parsed.filter(isRiskProfile);
    if (good.length !== parsed.length) onSkip(`${parsed.length - good.length} entries in ${path} are not complete profiles and were left out`);
    return good;
  };
  return {
    list,
    get: async (venueId) => (await list()).find((p) => p.venue.id === venueId),
  };
}

/**
 * One made-up profile of the testnet pool, so the payment path can be shown end to end before
 * the grading side is wired in. Every sentence in it says it is a sample.
 */
export function sampleProfiles(at: string): ProfileSource {
  const cfg = NETWORKS.testnet;
  const sample: RiskProfile = {
    venue: {
      id: 'hedera:saucerswap-v2:USDC-HBAR-3000',
      chain: 'hedera',
      network: 'testnet',
      kind: 'saucerswap-v2-pool',
      name: 'SaucerSwap V2 USDC/HBAR 0.30% (testnet)',
      contract: cfg.saucer.pool,
      tokens: [cfg.tokens.usdc, cfg.tokens.whbar],
      exposure: 'moving',
    },
    at,
    grade: 'C',
    scores: { security: 60, price: 40, profit: 30, sentiment: 50 },
    summary: 'SAMPLE for testnet demonstrations: these scores are placeholders, not a grade of this pool. Testnet tokens have no value.',
    factors: [
      {
        key: 'token-admin-keys',
        finding: 'SAMPLE: the pool holds a test USDC and wrapped HBAR; who holds their keys is on each token record.',
        concern: 'low',
        evidence: [
          { what: 'Token record of the test USDC', url: `${cfg.hashscan}/token/${cfg.tokens.usdc}` },
          { what: 'Token record of wrapped HBAR', url: `${cfg.hashscan}/token/${cfg.tokens.whbar}` },
        ],
      },
      {
        key: 'depth',
        finding: 'SAMPLE: testnet liquidity is thin and says nothing about mainnet.',
        concern: 'medium',
        evidence: [{ what: 'The pool contract', url: `${cfg.hashscan}/contract/${cfg.saucer.pool}` }],
      },
    ],
    hasStake: false,
    stakeNote: 'I have no money there; this is a read, not a stake.',
  };
  return { list: async () => [sample], get: async (venueId) => (venueId === sample.venue.id ? sample : undefined) };
}
