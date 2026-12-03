// Profile sources for running the shop by itself: a JSON file the grading side writes, and a
// labelled sample for testnet demonstrations.
import { readFile } from 'node:fs/promises';
import { NETWORKS, type Network } from '../config.js';
import type { Grade, RiskFactor, RiskProfile } from '../types.js';
import type { ProfileSource } from './reads.js';

const GRADES: readonly Grade[] = ['A', 'B', 'C', 'D'];
const SCORE_KEYS = ['security', 'price', 'profit', 'sentiment'] as const;
const CONCERNS: readonly RiskFactor['concern'][] = ['none', 'low', 'medium', 'high', 'blocking'];

/** True for one finding with its concern level and linked records, as the paid answers read them. */
function isRiskFactor(value: unknown): value is RiskFactor {
  if (typeof value !== 'object' || value === null) return false;
  const f = value as Partial<RiskFactor>;
  return (
    typeof f.key === 'string' &&
    typeof f.finding === 'string' &&
    CONCERNS.includes(f.concern as RiskFactor['concern']) &&
    Array.isArray(f.evidence) &&
    f.evidence.every((e: unknown) => typeof e === 'object' && e !== null && typeof (e as { what?: unknown }).what === 'string' && typeof (e as { url?: unknown }).url === 'string')
  );
}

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
    (venue.network === 'mainnet' || venue.network === 'testnet') &&
    typeof venue.name === 'string' &&
    Array.isArray(venue.tokens) &&
    venue.tokens.every((t: unknown) => typeof t === 'string') &&
    typeof p.at === 'string' &&
    GRADES.includes(p.grade as Grade) &&
    typeof scores === 'object' &&
    scores !== null &&
    SCORE_KEYS.every((k) => typeof scores[k] === 'number' && scores[k] >= 0 && scores[k] <= 100) &&
    typeof p.summary === 'string' &&
    Array.isArray(p.factors) &&
    p.factors.every(isRiskFactor) &&
    typeof p.hasStake === 'boolean' &&
    typeof p.stakeNote === 'string'
  );
}

/**
 * Reads profiles from a JSON file holding an array of them. The file is read again on every
 * call, so whoever grades can replace it while the shop runs.
 *
 * Pass `network` as the network the shop sells on. A mainnet shop then leaves out every profile
 * of a Hedera testnet venue, so a test profile is never sold for real money under a mainnet id.
 */
export function fileProfiles(path: string, onSkip: (why: string) => void = () => {}, network?: Network): ProfileSource {
  const list = async (): Promise<RiskProfile[]> => {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error(`${path} must hold a JSON array of profiles`);
    const complete = parsed.filter(isRiskProfile);
    if (complete.length !== parsed.length) onSkip(`${parsed.length - complete.length} entries in ${path} are not complete profiles and were left out`);
    const good = network === 'mainnet' ? complete.filter((p) => !(p.venue.chain === 'hedera' && p.venue.network !== 'mainnet')) : complete;
    if (good.length !== complete.length) onSkip(`${complete.length - good.length} profiles in ${path} are of Hedera testnet venues and were left out of a mainnet shop`);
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
