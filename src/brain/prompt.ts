// Builds the text the model reads. The template is one file, prompt.md; its SHA-256 is the prompt's
// fingerprint, so a change to the wording is a change anyone can see on the public log.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { latestPositions } from '../leash/value.js';
import type { DecisionInput } from '../types.js';

export type Mode = 'screen' | 'review';

const TEMPLATE_URL = new URL('./prompt.md', import.meta.url);

/** The template exactly as it is on disk. */
export function loadTemplate(): string {
  return readFileSync(TEMPLATE_URL, 'utf8');
}

/** SHA-256 of the raw template, before anything is filled in. */
export function hashTemplate(template: string): string {
  return createHash('sha256').update(template, 'utf8').digest('hex');
}

/** JSON with bigint amounts written as decimal strings. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

/**
 * Venues the model may answer for: the ones the leash allows, and the ones the agent holds money in.
 * "Holds" is read from the newest record of each position: one that was open once and has closed since is not held.
 */
export function venuesInPlay(input: DecisionInput): string[] {
  const ids = new Set<string>(input.leash.allowedVenues);
  for (const p of latestPositions(input.positions).values()) if (p.open) ids.add(p.venueId);
  return [...ids];
}

// A citable link is one plain web address: no spaces, no line breaks, no quotes, not absurdly long.
const LINK_SHAPE = /^https?:\/\/[^\s<>"'`\\]{1,500}$/;

/** Every link that already appears in the input. The model may cite these and no others. */
export function linksInInput(input: DecisionInput): Map<string, { what: string; url: string; at?: string }> {
  const links = new Map<string, { what: string; url: string; at?: string }>();
  const add = (list: { what: string; url: string; at?: string }[] | undefined) => {
    for (const e of list ?? []) {
      if (typeof e?.url !== 'string') continue;
      const url = e.url.trim();
      if (LINK_SHAPE.test(url) && !links.has(url)) links.set(url, { ...e, url });
    }
  };
  for (const s of input.signals) add(s.evidence);
  for (const p of input.profiles) for (const f of p.factors) add(f.evidence);
  for (const c of input.lastCalls) add(c.evidence);
  return links;
}

const MODE_WORDS: Record<Mode, string> = {
  screen: 'quick check, run every few minutes: decide if you can, and ask for a deep review if something needs a closer look',
  review: 'deep review, run because something unusual is on record: weigh every record with care and decide',
};

export interface RenderedPrompt {
  text: string;
  fence: string; // the per-call code on the fence lines
}

/**
 * Fills the template. Outsiders' text goes in as one line of JSON between two fence lines that carry a
 * random code made for this call, so nothing inside can close the fence: JSON keeps every line break
 * escaped, and the code cannot be guessed.
 */
export function renderPrompt(template: string, mode: Mode, input: DecisionInput, fence = randomBytes(12).toString('hex')): RenderedPrompt {
  const { policy, now, ...records } = input;
  const venues = venuesInPlay(input);
  const linksYouMayCite = [...linksInInput(input).keys()];
  const values: Record<string, string> = {
    MODE: MODE_WORDS[mode],
    FENCE: fence,
    POLICY: policy,
    NOW: now,
    DATA: toJson({ ...records, linksYouMayCite }),
    VENUES: venues.length ? venues.map((v) => JSON.stringify(v)).join(', ') : '(none)',
  };
  // One pass over the template only: text that was filled in is never scanned again, so a placeholder
  // written inside the policy or the records stays plain text.
  const text = template.replace(/\{\{([A-Z]+)\}\}/g, (whole, name: string) => values[name] ?? whole);
  return { text, fence };
}
