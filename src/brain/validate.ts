// Checks the model's answer before it can become a call. The model is treated as an outsider here:
// whatever does not pass is dropped whole, and the agent runs on plain rules instead.
import { WORDS } from '../config.js';
import type { Call, DecisionInput, Evidence, RiskProfile, Word } from '../types.js';
import { isLater } from '../leash/value.js';
import { type JudgementInput, linksInInput, venuesInPlay, venuesWithOpenQuestion } from './prompt.js';
import { KINDS, MAX_EVIDENCE, MAX_QUESTION, MAX_REASON } from './schema.js';

export interface CheckedAnswer {
  ok: true;
  venueId: string;
  word: Word;
  fractionBps?: number;
  kind: Exclude<Call['kind'], 'owner'>;
  reason: string;
  evidence: Evidence[];
  needsDeepReview: boolean;
  unsure: null | { question: string; settlesBy: string; chance: number }; // chance: 0 to 1
}
export type Checked = CheckedAnswer | { ok: false; why: string };

const no = (why: string): Checked => ({ ok: false, why });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Anything that reads as a web address: with a scheme, with www., with a bare "//" in front of a host, or a
// domain followed by a path.
const LINK_IN_TEXT = /(?:https?:\/\/|www\.)[^\s<>"'`)\]]+|\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+[^\s<>"'`)\]]*|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"'`)\]]*/gi;

/** Links written inside free text, with closing punctuation removed. */
export function linksInText(text: string): string[] {
  return (text.match(LINK_IN_TEXT) ?? []).map((l) => l.replace(/[.,;:!?]+$/, ''));
}

/** The newest profile for a venue, or undefined. */
export function latestProfile(profiles: RiskProfile[], venueId: string): RiskProfile | undefined {
  let best: RiskProfile | undefined;
  for (const p of profiles) if (p.venue.id === venueId && (!best || isLater(p.at, best.at))) best = p;
  return best;
}

/** Links of the records that are about one venue: its signals and network-wide ones, its profile, its own calls. */
function linksAbout(input: DecisionInput, venueId: string): Set<string> {
  const links = new Set<string>();
  const add = (list: Evidence[] | undefined) => {
    for (const e of list ?? []) if (typeof e?.url === 'string') links.add(e.url.trim());
  };
  for (const s of input.signals) if (s.venueId === undefined || s.venueId === venueId) add(s.evidence);
  for (const p of input.profiles) if (p.venue.id === venueId) for (const f of p.factors) add(f.evidence);
  for (const c of input.lastCalls) if (c.venueId === venueId) add(c.evidence);
  return links;
}

export function checkAnswer(raw: unknown, input: JudgementInput): Checked {
  if (!isObject(raw)) return no('the answer is not an object');

  // 1. The word is one of the four.
  const word = raw.word;
  if (typeof word !== 'string' || !(WORDS as readonly string[]).includes(word)) return no('the word is not one of the four');

  // 2. The venue is one the leash allows or one the agent holds.
  const venueId = raw.venueId;
  if (typeof venueId !== 'string' || !venuesInPlay(input).includes(venueId)) return no('the venue is neither allowed by the leash nor held');

  const kind = raw.kind;
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) return no('the kind is not security, price or allocation');

  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
  if (!reason || reason.length > MAX_REASON) return no('the reason is missing or too long');

  // A value of the wrong type is never read as "false": a quick check that meant to ask for a closer look
  // must not lose that request to a malformed field.
  if (typeof raw.needsDeepReview !== 'boolean') return no('needsDeepReview is not true or false');

  // 3. Every evidence link already appears in the input.
  const known = linksInInput(input);
  if (!Array.isArray(raw.evidence) || raw.evidence.length > MAX_EVIDENCE) return no('the evidence is not a short list');
  const evidence: Evidence[] = [];
  for (const item of raw.evidence) {
    if (typeof item !== 'string') return no('an evidence entry is not a link');
    const found = known.get(item.trim());
    if (!found) return no('an evidence link does not appear in the input');
    if (!evidence.some((e) => e.url === found.url)) evidence.push(found);
  }

  let fractionBps: number | undefined;
  if (word === 'PARTIAL') {
    const f = raw.fractionBps;
    if (typeof f !== 'number' || !Number.isInteger(f) || f < 1 || f > 9999) return no('PARTIAL needs a share between 1 and 9999 basis points');
    fractionBps = f;
  }

  let unsure: CheckedAnswer['unsure'] = null;
  if (raw.unsure !== null && raw.unsure !== undefined) {
    const u = raw.unsure;
    if (!isObject(u)) return no('the unsure block is malformed');
    const question = typeof u.question === 'string' ? u.question.trim() : '';
    const settlesBy = typeof u.settlesBy === 'string' ? u.settlesBy.trim() : '';
    const pct = u.chancePct;
    if (!question || question.length > MAX_QUESTION) return no('the question is missing or too long');
    if (!settlesBy || settlesBy.length > MAX_QUESTION) return no('the settling record is missing or too long');
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 1 || pct > 99) return no('the chance is not between 1 and 99 percent');
    if (word === 'RE-ENTER') return no('it cannot be unsure and go back in');
    // LEAVE is already the most cautious move, and a market can only push toward caution: nothing to ask.
    if (word !== 'LEAVE') unsure = { question, settlesBy, chance: pct / 100 };
  }

  // The model may not introduce a link anywhere, including inside its own sentences.
  for (const text of [reason, unsure?.question ?? '', unsure?.settlesBy ?? '']) {
    for (const link of linksInText(text)) if (!known.has(link)) return no('the text contains a link that does not appear in the input');
  }

  // Going back in is the one word that puts money at risk, so what code can check, code checks.
  if (word === 'RE-ENTER') {
    if (input.leash.exitOnly) return no('RE-ENTER while the leash is exit-only');
    // While a question about the venue is open, half stays out: the doubt is not settled yet.
    if (venuesWithOpenQuestion(input).has(venueId)) return no('RE-ENTER while a question about that venue is still open');
    if (!input.leash.allowedVenues.includes(venueId)) return no('RE-ENTER into a venue the leash does not allow');
    const profile = latestProfile(input.profiles, venueId);
    if (!profile) return no('RE-ENTER into a venue with no risk profile');
    if (profile.venue.network !== input.leash.network) return no('RE-ENTER into a venue on another network than the leash');
    if (profile.grade === 'D' || !(profile.scores.security >= input.leash.securityFloor)) return no('RE-ENTER into a venue under the security floor');
    if (evidence.length === 0) return no('RE-ENTER without a public record');
    // The cause must be resolved on the record, so at least one cited record has to be about this venue
    // (or about the whole network). A record about some other venue shows nothing here.
    const about = linksAbout(input, venueId);
    if (!evidence.some((e) => about.has(e.url))) return no('RE-ENTER without a public record about that venue');
  }

  return {
    ok: true,
    venueId,
    word: word as Word,
    ...(fractionBps === undefined ? {} : { fractionBps }),
    kind: kind as CheckedAnswer['kind'],
    reason,
    evidence,
    needsDeepReview: raw.needsDeepReview === true,
    unsure,
  };
}

/** The checked answer for every venue: the ones that passed, and the ones dropped with the reason. */
export type CheckedList =
  | { ok: true; needsDeepReview: boolean; answers: CheckedAnswer[]; dropped: { venueId: string; why: string }[] }
  | { ok: false; why: string };

/**
 * Checks an answer that names a word for each venue. Each venue's answer is checked on its own with
 * checkAnswer: one that fails is dropped and named, and the others stand. The list as a whole is refused
 * when it is not a list, or names one venue twice (two words for one venue cannot both be meant). A single
 * answer in the older one-venue shape is read as a list of one.
 */
export function checkAnswers(raw: unknown, input: JudgementInput): CheckedList {
  if (!isObject(raw)) return { ok: false, why: 'the answer is not an object' };
  if (!('venues' in raw)) {
    const one = checkAnswer(raw, input);
    return one.ok ? { ok: true, needsDeepReview: one.needsDeepReview, answers: [one], dropped: [] } : { ok: false, why: one.why };
  }
  if (typeof raw.needsDeepReview !== 'boolean') return { ok: false, why: 'needsDeepReview is not true or false' };
  const list = raw.venues;
  if (!Array.isArray(list) || list.length === 0) return { ok: false, why: 'the answer names no venue' };
  const seen = new Set<string>();
  for (const item of list) {
    const id = isObject(item) && typeof item.venueId === 'string' ? item.venueId : '';
    if (seen.has(id)) return { ok: false, why: 'the answer names one venue twice' };
    seen.add(id);
  }
  const answers: CheckedAnswer[] = [];
  const dropped: { venueId: string; why: string }[] = [];
  for (const item of list) {
    const checked = checkAnswer(isObject(item) ? { ...item, needsDeepReview: raw.needsDeepReview } : item, input);
    if (checked.ok) answers.push(checked);
    else dropped.push({ venueId: isObject(item) && typeof item.venueId === 'string' ? item.venueId.slice(0, 80) : '?', why: checked.why });
  }
  if (answers.length === 0) return { ok: false, why: `no venue's answer passed: ${dropped.map((d) => d.why).join('; ')}`.slice(0, 500) };
  return { ok: true, needsDeepReview: raw.needsDeepReview, answers, dropped };
}
