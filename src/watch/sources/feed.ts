// A public RSS or Atom feed as an off-chain source. The parser is deliberately small: it reads
// titles, links, dates and summaries and nothing else, and it treats every byte as data.
import { createHash } from 'node:crypto';
import type { Http } from '../http.js';
import { tidy, type OffchainItem, type OffchainSource } from '../offchain.js';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function clean(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block);
  return m?.[1];
}

function atomLink(block: string): string | undefined {
  const links = [...block.matchAll(/<link\b([^>]*)\/?>/gi)].map((m) => m[1] ?? '');
  const pick = links.find((a) => /rel=["']alternate["']/i.test(a)) ?? links.find((a) => !/rel=/i.test(a)) ?? links[0];
  return pick ? /href=["']([^"']+)["']/i.exec(pick)?.[1] : undefined;
}

export interface FeedEntry {
  id: string;
  at: string;
  title: string;
  url: string;
  text: string;
}

/** Reads the items of an RSS 2.0 or Atom document. Items without a usable link or date are dropped. */
export function parseFeed(xml: string): FeedEntry[] {
  const blocks = [...xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map((m) => m[2] ?? '');
  const out: FeedEntry[] = [];
  for (const b of blocks) {
    const title = tidy(clean(tag(b, 'title')), 200);
    const url = clean(tag(b, 'link')) || clean(atomLink(b));
    const when = clean(tag(b, 'pubDate')) || clean(tag(b, 'updated')) || clean(tag(b, 'published')) || clean(tag(b, 'dc:date'));
    const ms = Date.parse(when);
    if (!title || !/^https?:\/\//.test(url) || !Number.isFinite(ms)) continue;
    const guid = clean(tag(b, 'guid')) || clean(tag(b, 'id')) || url;
    const text = clean(tag(b, 'description')) || clean(tag(b, 'summary')) || clean(tag(b, 'content'));
    out.push({ id: createHash('sha256').update(guid).digest('hex').slice(0, 16), at: new Date(ms).toISOString(), title, url, text: text.slice(0, 2_000) });
  }
  return out;
}

export class FeedSource implements OffchainSource {
  readonly paid = false;
  constructor(
    readonly name: string,
    readonly feedUrl: string,
    readonly home: string,
    private readonly http: Http,
  ) {}

  async items(): Promise<OffchainItem[]> {
    const xml = await this.http.getText(this.feedUrl, { ttlMs: 15 * 60_000 });
    // A feed with no items is a quiet feed. An error page served with status 200 is not a feed
    // at all, and must count as a source that could not be read.
    if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new Error(`${this.feedUrl} did not answer with an RSS or Atom document`);
    return parseFeed(xml).map((e) => ({ ...e, source: this.name }));
  }
}

/** Free public feeds read by default: Hedera's own blog and two incident-focused news feeds. */
export function defaultFeeds(http: Http): FeedSource[] {
  return [
    new FeedSource('hedera-blog', 'https://hedera.com/blog/rss.xml', 'https://hedera.com/blog', http),
    new FeedSource('rekt-news', 'https://rekt.news/rss/feed.xml', 'https://rekt.news', http),
    new FeedSource('cointelegraph-hacks', 'https://cointelegraph.com/rss/tag/hacks', 'https://cointelegraph.com/tags/hacks', http),
  ];
}
