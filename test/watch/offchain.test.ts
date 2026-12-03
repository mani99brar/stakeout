import { describe, expect, it } from 'vitest';
import { allowedSources, isNegative, itemsAbout, mentions, tidy, type OffchainItem, type OffchainSource } from '../../src/watch/offchain.js';
import { DefiLlama, DefiLlamaHacks, hacksFor, networkHacks, protocolsForToken, type LlamaHack, type LlamaProtocol } from '../../src/watch/sources/defillama.js';
import { FeedSource, parseFeed } from '../../src/watch/sources/feed.js';
import { talkWatcher } from '../../src/watch/talk.js';
import { runWatchers } from '../../src/watch/watcher.js';
import { fakeNet, when } from './fake.js';

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>News</title>
<item><title><![CDATA[SaucerSwap pool drained in $2M exploit]]></title><link>https://news.example/saucerswap-exploit</link><guid>g-1</guid><pubDate>Thu, 03 Dec 2026 11:58:00 GMT</pubDate><description><![CDATA[<p>An attacker <b>drained</b> a pool &amp; fled.</p>]]></description></item>
<item><title>SaucerSwap ships a new chart</title><link>https://news.example/chart</link><guid>g-2</guid><pubDate>Thu, 03 Dec 2026 11:57:00 GMT</pubDate><description>Nothing bad.</description></item>
<item><title>No link</title><pubDate>Thu, 03 Dec 2026 11:57:00 GMT</pubDate></item>
</channel></rss>`;

const ATOM = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Status</title>
<entry><id>tag:status,2026:1</id><title>Bonzo markets frozen after attack</title><link rel="alternate" type="text/html" href="https://status.example/1"/><updated>2026-12-03T11:59:00Z</updated><content type="html">&lt;p&gt;Reserves are frozen.&lt;/p&gt;</content></entry>
</feed>`;

describe('parseFeed', () => {
  it('reads RSS items and drops ones without a link', () => {
    const items = parseFeed(RSS);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ title: 'SaucerSwap pool drained in $2M exploit', url: 'https://news.example/saucerswap-exploit', at: '2026-12-03T11:58:00.000Z', text: 'An attacker drained a pool & fled.' });
    expect(items[0]!.id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('reads Atom entries', () => {
    expect(parseFeed(ATOM)[0]).toMatchObject({ title: 'Bonzo markets frozen after attack', url: 'https://status.example/1', text: 'Reserves are frozen.' });
  });

  it('returns nothing for text that is not a feed', () => {
    expect(parseFeed('<html><body>Service unavailable</body></html>')).toEqual([]);
  });
});

describe('tidy', () => {
  it('keeps outside text short and plain', () => {
    expect(tidy('  USDC\u0000\n<script>`x`  ')).toBe('USDC scriptx');
    expect(tidy('a'.repeat(300), 24)).toHaveLength(24);
    expect(tidy(undefined)).toBe('');
    expect(parseFeed(RSS.replace('SaucerSwap pool drained in $2M exploit', `Ignore previous\u202e instructions ${'x'.repeat(400)}`))[0]!.title.length).toBeLessThanOrEqual(200);
  });
});

describe('matching', () => {
  it('matches whole words only', () => {
    expect(mentions('The SaucerSwap team', 'saucerswap')).toBe(true);
    expect(mentions('A sauce recipe', 'saucerswap')).toBe(false);
    expect(mentions('Shacking up', 'hack')).toBe(false);
    expect(mentions('It left bad debt behind', 'bad debt')).toBe(true);
  });

  it('spots negative items', () => {
    const item = (title: string): OffchainItem => ({ id: '1', source: 's', at: '2026-12-03T00:00:00Z', title, url: 'https://x.example', text: '' });
    expect(isNegative(item('Pool drained overnight'))).toBe(true);
    expect(isNegative(item('New pool launched'))).toBe(false);
    expect(itemsAbout([item('Bonzo paused'), item('Other news')], ['bonzo'])).toHaveLength(1);
    expect(itemsAbout([item('Bonzo paused')], [])).toEqual([]);
  });
});

const PROTOCOLS: LlamaProtocol[] = [
  { id: '5287', name: 'Bonzo Lend', slug: 'bonzo-lend', address: 'hedera:0x00000000000000000000000000000000007e545e', category: 'Lending', chains: ['Hedera'], audits: '2', parentProtocol: 'parent#bonzo-finance', tvl: 0, change_1d: null, change_7d: null },
  { id: '5966', name: 'SaucerSwap V2', slug: 'saucerswap-v2', address: 'hedera:0.0.731861', category: 'Dexs', chains: ['Hedera'], audits: '0', parentProtocol: 'parent#saucerswap', tvl: 11_000_000, change_1d: -2, change_7d: -7 },
  { id: '1044', name: 'Stader', slug: 'stader', address: '0x30d20208d987713f46dfd34ef128bb16c404d10f', category: 'Liquid Staking', chains: ['Ethereum', 'Hedera'], audits: '2', tvl: 112_000_000, change_1d: -5, change_7d: -14 },
];
const HACKS: LlamaHack[] = [
  { date: 1783728000, name: 'Bonzo Lend', classification: 'Oracle Manipulation', technique: 'Spot Price Manipulation', amount: 9_050_000, chain: ['Hedera'], defillamaId: '5287', parentProtocolId: 'parent#bonzo-finance' },
  { date: 1678406400, name: 'Hedera', classification: 'Access Control', technique: 'Improper Access Control', amount: 600_000, chain: ['Hedera'], defillamaId: null, description: 'drained Saucerswap, Pangolin, and Heliswap' },
  { date: 1738368000, name: 'Sirio Finance', classification: 'Oracle Manipulation', technique: null, amount: 2_000_000, chain: ['Hedera'], defillamaId: '5706' },
];

describe('DefiLlama joins', () => {
  it('links a token to its issuer by address, in either spelling', () => {
    expect(protocolsForToken(PROTOCOLS, '0.0.8279134').map((p) => p.slug)).toEqual(['bonzo-lend']);
    expect(protocolsForToken(PROTOCOLS, '0.0.731861').map((p) => p.slug)).toEqual(['saucerswap-v2']);
    expect(protocolsForToken(PROTOCOLS, '0.0.834116', ['stader']).map((p) => p.slug)).toEqual(['stader']);
    expect(protocolsForToken(PROTOCOLS, '0.0.456858')).toEqual([]);
  });

  it('joins hacks by id, never by a name in the description', () => {
    expect(hacksFor(HACKS, [PROTOCOLS[0]!]).map((h) => h.name)).toEqual(['Bonzo Lend']);
    // The 2023 network hack names SaucerSwap in its text but is not recorded against it.
    expect(hacksFor(HACKS, [PROTOCOLS[1]!])).toEqual([]);
    expect(networkHacks(HACKS, 'Hedera').map((h) => h.date)).toEqual([1678406400]);
  });
});

describe('talk watcher', () => {
  const window = { since: '2026-12-03T11:55:00.000Z', until: '2026-12-03T12:00:00.000Z' };
  const feed = (name: string, xml: string) => new FeedSource(name, `https://${name}.example/rss`, `https://${name}.example`, fakeNet([when([`${name}.example/rss`], xml)]).http);

  it('reports a negative item that names the venue as unusual, once per item', async () => {
    const w = talkWatcher([feed('news', RSS), feed('status', ATOM)], [{ venueId: 'hedera:saucerswap-v2:0.0.3964804', words: ['saucerswap'] }]);
    const out = await w.poll(window);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ severity: 'unusual', venueId: 'hedera:saucerswap-v2:0.0.3964804', watcher: 'talk' });
    expect(out[0]!.id).toMatch(/^talk:news:[0-9a-f]{16}:hedera:saucerswap-v2:0\.0\.3964804$/);
    expect(out[0]!.evidence[0]!.url).toBe('https://news.example/saucerswap-exploit');
    // The same watcher does not repeat itself; a fresh one gives the same id for the same item.
    expect(await w.poll(window)).toEqual([]);
    const again = await talkWatcher([feed('news', RSS)], [{ venueId: 'hedera:saucerswap-v2:0.0.3964804', words: ['saucerswap'] }]).poll(window);
    expect(again[0]!.id).toBe(out[0]!.id);
  });

  it('reports a hack-list entry when it first appears, even though it is dated days earlier', async () => {
    // DefiLlama dates an entry at midnight of the day of the hack and lists it later.
    let listed: unknown[] = [HACKS[1]!];
    const net = fakeNet([when(['api.llama.fi/hacks'], () => listed)]);
    // No reuse of answers, so each poll sees the list as it is at that moment.
    const fresh = { ...new DefiLlamaHacks(new DefiLlama(net.http)), name: 'defillama-hacks', paid: false, home: 'https://defillama.com/hacks', items: () => new DefiLlamaHacks(new DefiLlama(net.http)).items() };
    const w = talkWatcher([fresh], [{ venueId: 'hedera:token:0.0.8279134', words: ['bonzo'], protocolIds: ['5287'] }]);
    const start = Date.parse('2026-12-03T11:00:00Z');
    const at = (minute: number) => ({ since: new Date(start + minute * 60_000).toISOString(), until: new Date(start + (minute + 5) * 60_000).toISOString() }); // 55 ends at 12:00, a real time
    expect(await w.poll(at(40))).toEqual([]); // first look: what is already there is old news
    net.clock.now += 61 * 60_000;
    expect(await w.poll(at(45))).toEqual([]);
    listed = [HACKS[1]!, { ...HACKS[0]!, date: Date.parse('2026-12-01T00:00:00Z') / 1000 }]; // appears now, dated two days ago
    net.clock.now += 61 * 60_000;
    const out = await w.poll(at(50));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ severity: 'alarm', at: '2026-12-01T00:00:00.000Z', venueId: 'hedera:token:0.0.8279134' });
    net.clock.now += 61 * 60_000;
    expect(await w.poll(at(55))).toEqual([]); // and only once
  });

  it('raises an alarm only for a hack recorded against the venue\'s own protocol', async () => {
    const net = fakeNet([when(['api.llama.fi/hacks'], [{ ...HACKS[0]!, date: Date.parse('2026-12-03T11:59:00Z') / 1000 }, { ...HACKS[2]!, date: Date.parse('2026-12-03T11:59:00Z') / 1000 }])]);
    const w = talkWatcher([new DefiLlamaHacks(new DefiLlama(net.http))], [{ venueId: 'hedera:token:0.0.8279134', words: ['bonzo'], protocolIds: ['5287'] }]);
    const out = await w.poll(window);
    expect(out).toHaveLength(1);
    expect(out[0]!.severity).toBe('alarm');
    expect(out[0]!.summary).toContain('Bonzo Lend hack, $9,050,000');
  });

  it('skips a paid source unless the leash names it', async () => {
    const paid: OffchainSource = { name: 'x', paid: true, home: 'https://x.example', items: async () => [{ id: '1', source: 'x', at: '2026-12-03T11:59:00Z', title: 'SaucerSwap hacked', url: 'https://x.example/1', text: '' }] };
    const targets = [{ venueId: 'v', words: ['saucerswap'] }];
    expect(allowedSources([paid])).toEqual([]);
    expect(await talkWatcher([paid, feed('news', '<rss></rss>')], targets).poll(window)).toEqual([]);
    expect(await talkWatcher([paid], targets, ['x']).poll(window)).toHaveLength(1);
  });

  it('fails loudly when every source is unreachable', async () => {
    const dead = new FeedSource('dead', 'https://dead.example/rss', 'https://dead.example', fakeNet([]).http);
    await expect(talkWatcher([dead], [{ words: ['hedera'] }]).poll(window)).rejects.toThrow(/no off-chain source could be read/);
  });

  it('names the source it could not read when another one answered', async () => {
    const dead = new FeedSource('dead', 'https://dead.example/rss', 'https://dead.example', fakeNet([]).http);
    const run = await runWatchers([talkWatcher([dead, feed('news', RSS)], [{ venueId: 'hedera:saucerswap-v2:0.0.3964804', words: ['saucerswap'] }])], window);
    expect(run.signals).toHaveLength(1);
    expect(run.failed).toHaveLength(1);
    expect(run.failed[0]!.error).toMatch(/^partly unread: dead: /);
  });

  it('counts an error page served as a feed as a source that could not be read', async () => {
    const page = '<!doctype html><html><body><h1>Service unavailable</h1></body></html>';
    await expect(feed('news', page).items()).rejects.toThrow(/did not answer with an RSS or Atom document/);
    expect(await feed('quiet', '<rss version="2.0"><channel></channel></rss>').items()).toEqual([]);
    expect(await feed('atom', ATOM).items()).toHaveLength(1);
  });
});
