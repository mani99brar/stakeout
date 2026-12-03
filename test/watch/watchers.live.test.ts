// Replays real windows of Hedera mainnet history through the watchers (read-only).
// Runs only with STAKEOUT_LIVE=1.
import { describe, expect, it } from 'vitest';
import { collectFacts, makeReaders, watchTargetFor } from '../../src/profile/index.js';
import { discoverVenues, findVenue } from '../../src/watch/discover.js';
import { contractWatcher, reservesWatcher, tokenAdminWatcher } from '../../src/watch/index.js';
import { isoToTs } from '../../src/watch/mirror.js';

const readers = makeReaders('mainnet', { cacheDir: 'data/cache/http' });
const WAIT = 600_000;

async function targetOf(entity: string) {
  const venue = findVenue(await discoverVenues(readers.saucer), entity)!;
  return watchTargetFor(await collectFacts(venue, readers));
}

describe('watchers on real mainnet records', () => {
  it('sees the multisig that holds USDT0\'s keys execute a transaction on 30 Nov 2026', async () => {
    const target = await targetOf('0.0.10418141');
    expect(target.contracts).toContain('0.0.9938995');
    const out = await contractWatcher(readers.mirror, [target]).poll({ since: '2026-11-30T12:25:00Z', until: '2026-11-30T12:40:00Z' });
    const hit = out.filter((s) => s.id.startsWith('contract-change:event:0.0.9938995:1796041894.084363354:'));
    expect(hit.length).toBeGreaterThan(0);
    expect(hit[0]!.severity).toBe('routine');
    expect(hit[0]!.evidence[0]!.url).toBe('https://hashscan.io/mainnet/transaction/1796041894.084363354');
  }, WAIT);

  it('finds every outflow of the USDC/HBAR pool backed by an event, even while an attacker was selling into it', async () => {
    // 11 Jul 2026, 02:15-02:25 UTC: the Bonzo Lend attacker swapped stolen HBAR through this pool.
    const target = await targetOf('0.0.3964804');
    const window = { since: '2026-07-11T02:15:00Z', until: '2026-07-11T02:25:00Z' };
    const moved = await readers.mirror.transactionsForAccount('0.0.3964804', isoToTs(window.since), isoToTs(window.until), 10);
    const outflows = moved.rows.filter((t) => t.token_transfers.some((x) => x.account === '0.0.3964804' && BigInt(x.amount) < 0n));
    expect(outflows.length).toBeGreaterThan(5); // the check below is not passing on an empty window
    const out = await reservesWatcher(readers.mirror, [target]).poll(window);
    expect(out.filter((s) => s.severity === 'alarm')).toEqual([]);
  }, WAIT);

  it('reads the real USDC key rotation of 29 Aug 2024 as a key change with no fewer signers', async () => {
    const target = await targetOf('0.0.3964804');
    const out = await tokenAdminWatcher(readers.mirror, [target]).poll({ since: '2024-08-29T18:00:00Z', until: '2024-08-29T18:10:00Z' });
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe('token-admin:1724954703.071334003:hedera:saucerswap-v2:0.0.3964804');
    expect(out[0]!.severity).toBe('unusual');
    expect(out[0]!.summary).toContain('admin: 2-of-3 keys -> 2-of-4 keys');
  }, WAIT);

  it('calls routine unwrap wipes routine', async () => {
    // 3 Dec 2026, 20:10-20:20 UTC: two wipes of HTS-WBTC, both from other accounts (unwraps).
    const target = await targetOf('0.0.10092996');
    const out = await tokenAdminWatcher(readers.mirror, [target]).poll({ since: '2026-12-03T20:10:00Z', until: '2026-12-03T20:20:00Z' });
    expect(out.map((s) => s.id)).toEqual(['token-admin:1796328775.029259410:hedera:saucerswap-v2:0.0.10092996', 'token-admin:1796329019.743026903:hedera:saucerswap-v2:0.0.10092996']);
    expect(out.every((s) => s.severity === 'routine')).toBe(true);
  }, WAIT);
});
