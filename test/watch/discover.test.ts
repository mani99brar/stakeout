import { describe, expect, it } from 'vitest';
import { discoverVenues, findVenue, parseVenueId, poolVenueId, roughTvlUsd, tokenVenueId } from '../../src/watch/discover.js';
import { Saucer, type SaucerPool, type SaucerTokenInfo } from '../../src/watch/saucerswap.js';
import { fakeNet, when } from './fake.js';

const tok = (id: string, symbol: string, decimals: number, priceUsd: number): SaucerTokenInfo => ({ id, name: symbol, symbol, decimals, priceUsd });
const USDC = tok('0.0.456858', 'USDC', 6, 1.002);
const WHBAR = tok('0.0.1456986', 'HBAR', 8, 0.0498);
const USDT0 = tok('0.0.10282787', 'USDT0', 6, 1.001);
const OLD_USDC = tok('0.0.1055459', 'USDC[hts]', 6, 0.463);
const FAKE_USDC = tok('0.0.4858083', 'USDC', 6, 1);

const pool = (id: number, contractId: string, a: SaucerTokenInfo, b: SaucerTokenInfo, amountA: string, amountB: string, fee: number): SaucerPool => ({
  id, contractId, tokenA: a, tokenB: b, amountA, amountB, fee, sqrtRatioX96: '79228162514264337593543950336', tickCurrent: 0, liquidity: '1000',
});

const POOLS = [
  pool(1, '0.0.3948521', USDC, OLD_USDC, '-881301008', '9587117664', 500),
  pool(49, '0.0.10418141', USDC, USDT0, '154262402462', '114187315768', 500),
  pool(9, '0.0.3964804', USDC, WHBAR, '882599843485', '4047428297697546', 1500),
  pool(77, '0.0.7777777', FAKE_USDC, USDT0, '5000000', '5000000', 500),
];
const TOKENS = [USDC, WHBAR, USDT0, OLD_USDC, FAKE_USDC, tok('0.0.0', 'HBAR', 8, 0.0498), tok('0.0.5555', 'LONELY', 6, 1)];

function saucer() {
  const net = fakeNet([when(['api.saucerswap.finance/v2/pools/'], POOLS), when(['api.saucerswap.finance/tokens/'], TOKENS)]);
  return { net, saucer: new Saucer(net.http, 'mainnet', () => net.clock.now) };
}

describe('venue ids', () => {
  it('builds and parses pool and token ids', () => {
    expect(poolVenueId('0.0.3964804')).toBe('hedera:saucerswap-v2:0.0.3964804');
    expect(tokenVenueId('0.0.731861')).toBe('hedera:token:0.0.731861');
    expect(parseVenueId('hedera:saucerswap-v2:0.0.3964804')).toEqual({ kind: 'pool', entity: '0.0.3964804' });
    expect(parseVenueId('hedera:token:0.0.731861')).toEqual({ kind: 'token', entity: '0.0.731861' });
    expect(parseVenueId('hedera:saucerswap-v2:USDC-HBAR-1500')).toBeUndefined();
    expect(() => poolVenueId('0x1234')).toThrow();
  });
});

describe('discoverVenues', () => {
  it('lists pools largest first with stable ids and plain names', async () => {
    const found = await discoverVenues(saucer().saucer);
    expect(found.pools.map((p) => p.venue.id)).toEqual([
      'hedera:saucerswap-v2:0.0.3964804',
      'hedera:saucerswap-v2:0.0.10418141',
      'hedera:saucerswap-v2:0.0.3948521',
      'hedera:saucerswap-v2:0.0.7777777',
    ]);
    const main = found.pools[0]!.venue;
    expect(main).toMatchObject({ chain: 'hedera', network: 'mainnet', kind: 'saucerswap-v2-pool', name: 'SaucerSwap V2 USDC/HBAR 0.15%', contract: '0.0.3964804', tokens: ['0.0.456858', '0.0.1456986'], exposure: 'moving' });
  });

  it('calls a pool steady only when both tokens are dollar tokens by id', async () => {
    const found = await discoverVenues(saucer().saucer);
    const byId = (id: string) => found.pools.find((p) => p.pool.contractId === id)!.venue;
    expect(byId('0.0.10418141').exposure).toBe('steady');
    // A token that merely calls itself USDC is not a dollar token.
    expect(byId('0.0.7777777').exposure).toBe('moving');
  });

  it('counts a negative reserve from the API as nothing', () => {
    expect(roughTvlUsd(POOLS[0]!)).toBeCloseTo(9587.117664 * 0.463, 3);
  });

  it('lists only tokens that trade in a V2 pool and never the 0.0.0 placeholder', async () => {
    const found = await discoverVenues(saucer().saucer);
    const ids = found.tokens.map((t) => t.venue.id);
    expect(ids).toContain('hedera:token:0.0.456858');
    expect(ids).not.toContain('hedera:token:0.0.0');
    expect(ids).not.toContain('hedera:token:0.0.5555');
    expect(found.tokens.find((t) => t.token.id === '0.0.456858')!.venue).toMatchObject({ kind: 'token-holding', tokens: ['0.0.456858'], exposure: 'steady' });
  });

  it('finds a venue by its id or by a bare entity id', async () => {
    const found = await discoverVenues(saucer().saucer);
    expect(findVenue(found, '0.0.3964804')?.id).toBe('hedera:saucerswap-v2:0.0.3964804');
    expect(findVenue(found, 'hedera:token:0.0.10282787')?.kind).toBe('token-holding');
    expect(findVenue(found, '0.0.1')).toBeUndefined();
  });

  it('makes two API calls however often it is asked', async () => {
    const s = saucer();
    await discoverVenues(s.saucer);
    await discoverVenues(s.saucer);
    expect(s.net.calls).toHaveLength(2);
  });
});
