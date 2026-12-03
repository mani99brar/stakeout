// Off-chain sources sit behind one small interface, so a paid source (for example X) can be
// added later without touching the watchers. Only free sources are built here; a source that
// costs money is skipped unless the owner's leash names it.
import type { Evidence } from '../types.js';

/**
 * Text that came from outside (a feed title, a token's self-chosen symbol, an incident name) is
 * quoted in findings and signals that a model later reads. It is kept as plain, short data:
 * control characters and markup brackets are dropped, whitespace collapsed, length capped.
 */
export function tidy(text: unknown, max = 160): string {
  const s = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\u2066-\u2069]/g, ' ')
    .replace(/[<>`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export interface OffchainItem {
  id: string; // stable within its source: a guid, a record id, or a hash of the link
  source: string;
  at: string; // ISO time the item was published
  title: string;
  url: string;
  text: string; // used for matching only, never republished
  amountUsd?: number; // hack lists: what was taken
  protocolId?: string; // hack lists: DefiLlama's id of the protocol hit
  parentProtocolId?: string;
  chains?: string[];
}

export interface OffchainSource {
  name: string;
  paid: boolean; // true = needs the leash to list it in `paidSources`
  home: string; // a page a reader can open to see the source itself
  items(): Promise<OffchainItem[]>;
}

/** The sources a run may read: every free one, and a paid one only if the leash lists it. */
export function allowedSources(sources: OffchainSource[], paidSources: string[] = []): OffchainSource[] {
  return sources.filter((s) => !s.paid || paidSources.includes(s.name));
}

/** Words that mark an item as bad news. Matching is on whole words, lower case. */
export const NEGATIVE_WORDS = [
  'hack', 'hacked', 'exploit', 'exploited', 'exploiter', 'drain', 'drained', 'stolen', 'theft', 'attack', 'attacker',
  'vulnerability', 'frozen', 'freeze', 'froze', 'paused', 'halt', 'halted', 'depeg', 'depegged', 'rug', 'insolvent',
  'insolvency', 'bad debt', 'compromised', 'breach', 'phishing', 'shutdown', 'sunset', 'lawsuit', 'outage',
] as const;

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when `text` holds `word` as a whole word (or phrase), ignoring case. */
export function mentions(text: string, word: string): boolean {
  return new RegExp(`(^|[^a-z0-9])${escape(word.toLowerCase())}([^a-z0-9]|$)`).test(text.toLowerCase());
}

export function isNegative(item: Pick<OffchainItem, 'title' | 'text'>): boolean {
  const t = `${item.title} ${item.text}`;
  return NEGATIVE_WORDS.some((w) => mentions(t, w));
}

/** Items that name any of the given words, newest first. */
export function itemsAbout(items: OffchainItem[], words: readonly string[]): OffchainItem[] {
  if (words.length === 0) return [];
  return items
    .filter((i) => words.some((w) => mentions(`${i.title} ${i.text}`, w)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function itemEvidence(i: OffchainItem): Evidence {
  return { what: `${i.source}: ${i.title}`, url: i.url, at: i.at };
}
