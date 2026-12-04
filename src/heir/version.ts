// A version of the agent's judgement: a prompt template, a set of thresholds and a model name.
// Nothing else belongs to a version, and the checks here refuse a candidate that tries to carry more.
import type { BrainConfig, DecidedBy, Decision, Thresholds } from '../types.js';
import { hashOf, sha256Hex } from './canon.js';

/** A version with its contents. `config` is its public description: the three fingerprints. */
export interface BrainVersion {
  hash: string; // sha-256 of the canonical config; also the folder name under brains/
  config: BrainConfig;
  promptTemplate: string;
  thresholds: Thresholds;
  model: string;
}

/** What a candidate may consist of. A candidate with any other field is refused. */
export interface VersionParts {
  promptTemplate: string;
  thresholds: Thresholds;
  model: string;
}

/**
 * The slots code fills when it renders a template (src/brain/prompt.ts is the one renderer). Each appears
 * exactly once in every template:
 *   {{mode}}        which check this is: the quick one or the deep review
 *   {{policy}}      the owner's policy, verbatim, between two marked lines
 *   {{thresholds}}  this version's thresholds, as JSON
 *   {{situation}}   what the agent sees now, as one fenced line of data, with the warning that it is data
 *   {{answer}}      the fixed answer rules (no tools, the four words, the reply shape), written by code
 * The policy, the fence around outsiders' text and the answer rules are slots so that no version can reword them.
 */
export const SLOTS = ['mode', 'policy', 'thresholds', 'situation', 'answer'] as const;
export type Slot = (typeof SLOTS)[number];

/** Model names a version may use. Each was resolved by the claude CLI on 4 Dec 2026. */
export const ALLOWED_MODELS: readonly string[] = ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5'];

export const TEMPLATE_MIN_CHARS = 200;
export const TEMPLATE_MAX_CHARS = 12_000;

const SLOT_PATTERN = /\{\{\s*([A-Za-z0-9_-]*)\s*\}\}/g;

/** The fingerprint of a template is the sha-256 of its UTF-8 bytes, exactly as stored in prompt.md. */
export function promptHashOf(template: string): string {
  return sha256Hex(Buffer.from(template, 'utf8'));
}

/** The fingerprint of thresholds is the sha-256 of their canonical JSON, so file formatting never matters. */
export function thresholdsHashOf(thresholds: Thresholds): string {
  return hashOf(thresholds);
}

export function configOf(parts: VersionParts): BrainConfig {
  return {
    model: parts.model,
    promptHash: promptHashOf(parts.promptTemplate),
    thresholdsHash: thresholdsHashOf(parts.thresholds),
  };
}

export function versionHashOf(config: BrainConfig): string {
  return hashOf({ model: config.model, promptHash: config.promptHash, thresholdsHash: config.thresholdsHash });
}

export function sameConfig(a: BrainConfig, b: BrainConfig): boolean {
  return a.model === b.model && a.promptHash === b.promptHash && a.thresholdsHash === b.thresholdsHash;
}

export function makeVersion(parts: VersionParts): BrainVersion {
  const config = configOf(parts);
  return {
    hash: versionHashOf(config),
    config,
    promptTemplate: parts.promptTemplate,
    thresholds: parts.thresholds,
    model: parts.model,
  };
}

/**
 * Fills a template's slots in one pass over the template only, so text that arrives inside one slot can never
 * open another. A template that fails the checks is never filled.
 */
export function fillSlots(template: string, fill: Record<Slot, string>): string {
  const problems = checkTemplate(template);
  if (problems.length > 0) throw new Error(`template cannot be rendered: ${problems.join('; ')}`);
  return template.replace(SLOT_PATTERN, (_whole, name: string) => fill[name as Slot]);
}

// ---------- naming the version in a decision ----------

/**
 * Who decided, when a model did: the three fingerprints of the version that answered. The shared `DecidedBy`
 * has no `thresholdsHash` yet, so the full stamp lives here and `sharedDecidedBy` cuts it down for the places
 * that accept the shared shape only (the public log's `call` message).
 */
export type VersionStamp = { by: 'model'; model: string; promptHash: string; thresholdsHash: string };
export type VersionedDecidedBy = VersionStamp | Extract<DecidedBy, { by: 'rule' }>;
/** A Decision whose `decidedBy` names the whole version. It is still a `Decision` to every other part. */
export type VersionedDecision = Omit<Decision, 'decidedBy'> & { decidedBy: VersionedDecidedBy };

export function stampOf(config: BrainConfig): VersionStamp {
  return { by: 'model', model: config.model, promptHash: config.promptHash, thresholdsHash: config.thresholdsHash };
}

/**
 * True when a decision's stamp names exactly this version: its prompt and thresholds, and either its own
 * model or one of the models a quick check may run on (`screenModels`), since a version's quick checks can
 * run on a smaller model while its deep reviews run on its own.
 */
export function stampedBy(decidedBy: unknown, config: BrainConfig, screenModels: readonly string[] = []): boolean {
  if (decidedBy === null || typeof decidedBy !== 'object') return false;
  const d = decidedBy as Record<string, unknown>;
  const model = d.model === config.model || (typeof d.model === 'string' && screenModels.includes(d.model));
  return d.by === 'model' && model && d.promptHash === config.promptHash && d.thresholdsHash === config.thresholdsHash;
}

/** The shared shape of `decidedBy`, for a `Call` on the public log: the same stamp without `thresholdsHash`. */
export function sharedDecidedBy(decidedBy: VersionedDecidedBy | DecidedBy): DecidedBy {
  return decidedBy.by === 'model' ? { by: 'model', model: decidedBy.model, promptHash: decidedBy.promptHash } : { by: 'rule', rule: decidedBy.rule };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A deep copy of a value made of plain data only, each field read once. Whatever is not plain data is listed
 * in `out`: an object with a prototype of its own (it could carry inherited fields the checks never see), a
 * hidden or symbol-named field, and a computed field (it could show the checks one value and the build another).
 */
function plainCopy(value: unknown, what: string, out: string[]): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item, i) => plainCopy(item, `${what}[${i}]`, out));
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    out.push(`${what} must be plain data, not an object with a prototype of its own`);
    return undefined;
  }
  // No prototype on the copy, so a field named __proto__ stays an ordinary field and is counted with the rest.
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || field === undefined || field.enumerable !== true || !('value' in field)) {
      out.push(`${what} must be plain data: its field ${String(key)} is hidden or computed`);
      continue;
    }
    copy[key] = plainCopy(field.value, `${what}.${key}`, out);
  }
  return copy;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], what: string, out: string[]): boolean {
  const have = Object.keys(value).sort();
  const want = [...keys].sort();
  if (have.length === want.length && have.every((k, i) => k === want[i])) return true;
  out.push(`${what} must have exactly the fields ${want.join(', ')} (got ${have.join(', ') || 'none'})`);
  return false;
}

function numberIn(value: unknown, min: number, max: number, what: string, out: string[]): value is number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max) return true;
  out.push(`${what} must be a number from ${min} to ${max}`);
  return false;
}

/** Every reason a template is not acceptable. An empty list means it is. */
export function checkTemplate(template: unknown): string[] {
  const out: string[] = [];
  if (typeof template !== 'string') return ['the prompt template must be text'];
  if (template.length < TEMPLATE_MIN_CHARS || template.length > TEMPLATE_MAX_CHARS) {
    out.push(`the prompt template must be ${TEMPLATE_MIN_CHARS} to ${TEMPLATE_MAX_CHARS} characters (got ${template.length})`);
  }
  // Printable text only: tabs and line feeds are the only control characters allowed.
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁤﻿]/.test(template)) {
    out.push('the prompt template holds control or invisible characters');
  }
  const seen = new Map<string, number>();
  for (const match of template.matchAll(SLOT_PATTERN)) {
    const whole = match[0];
    const name = match[1] ?? '';
    if (whole !== `{{${name}}}`) out.push(`slot ${whole} must be written without spaces`);
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  for (const slot of SLOTS) {
    const count = seen.get(slot) ?? 0;
    if (count !== 1) out.push(`slot {{${slot}}} must appear exactly once (found ${count})`);
    seen.delete(slot);
  }
  for (const name of seen.keys()) out.push(`unknown slot {{${name}}}`);
  if (template.replace(SLOT_PATTERN, '').includes('{{')) out.push('the prompt template holds an unfinished slot');
  // A judgement prompt has no reason to name an account, a contract, a key or a web address. Evidence
  // reaches the model through the situation slot; destinations are fixed in code.
  if (/\b0x[0-9a-fA-F]{40,}\b/.test(template) || /\b[0-9a-fA-F]{64,}\b/.test(template)) {
    out.push('the prompt template names an address or a key-sized hex value');
  }
  if (/\b\d+\.\d+\.\d{3,}\b/.test(template) || /\b0\.0\.\d+\b/.test(template)) out.push('the prompt template names a ledger account or contract id');
  if (/\b[a-z][a-z0-9+.-]*:\/\//i.test(template) || /\bwww\./i.test(template)) out.push('the prompt template holds a web address');
  return out;
}

/** Every reason a thresholds object is not acceptable. An empty list means it is. */
export function checkThresholds(thresholds: unknown): string[] {
  const out: string[] = [];
  if (!isRecord(thresholds)) return ['thresholds must be an object'];
  if (!exactKeys(thresholds, ['weights', 'gradeAtLeast', 'unsureBand', 'reenterAfterHours'], 'thresholds', out)) return out;

  const weights = thresholds.weights;
  if (!isRecord(weights)) out.push('thresholds.weights must be an object');
  else if (exactKeys(weights, ['security', 'price', 'profit', 'sentiment'], 'thresholds.weights', out)) {
    let sum = 0;
    let ok = true;
    for (const key of ['security', 'price', 'profit', 'sentiment']) {
      if (numberIn(weights[key], 0, 1, `thresholds.weights.${key}`, out)) sum += weights[key];
      else ok = false;
    }
    if (ok && Math.abs(sum - 1) > 1e-6) out.push(`thresholds.weights must sum to 1 (got ${sum})`);
  }

  const grade = thresholds.gradeAtLeast;
  if (!isRecord(grade)) out.push('thresholds.gradeAtLeast must be an object');
  else if (exactKeys(grade, ['A', 'B', 'C'], 'thresholds.gradeAtLeast', out)) {
    const a = grade.A;
    const b = grade.B;
    const c = grade.C;
    const okA = numberIn(a, 0, 100, 'thresholds.gradeAtLeast.A', out);
    const okB = numberIn(b, 0, 100, 'thresholds.gradeAtLeast.B', out);
    const okC = numberIn(c, 0, 100, 'thresholds.gradeAtLeast.C', out);
    if (okA && okB && okC && !(a > b && b > c && c > 0)) out.push('thresholds.gradeAtLeast must satisfy A > B > C > 0');
  }

  numberIn(thresholds.unsureBand, 0, 25, 'thresholds.unsureBand', out);
  numberIn(thresholds.reenterAfterHours, 0, 720, 'thresholds.reenterAfterHours', out);
  return out;
}

export function checkModel(model: unknown, allowed: readonly string[] = ALLOWED_MODELS): string[] {
  if (typeof model !== 'string' || !allowed.includes(model)) {
    return [`the model must be one of ${allowed.join(', ')}`];
  }
  return [];
}

export type ChangedPart = 'prompt' | 'thresholds' | 'model';

export type Validation =
  | { ok: true; version: BrainVersion; changed: ChangedPart[] }
  | { ok: false; why: string[] };

/** Which of the three parts differ between two versions. */
export function changedParts(from: BrainConfig, to: BrainConfig): ChangedPart[] {
  const changed: ChangedPart[] = [];
  if (from.promptHash !== to.promptHash) changed.push('prompt');
  if (from.thresholdsHash !== to.thresholdsHash) changed.push('thresholds');
  if (from.model !== to.model) changed.push('model');
  return changed;
}

/**
 * Decides whether `candidate` may stand as an heir to `parent`.
 * It passes only if it is exactly a prompt template, thresholds and a model name; each of those is well
 * formed; and at least one of them differs from the parent. Anything else it carries is a reason to refuse.
 */
export function validateCandidate(
  parent: BrainVersion,
  candidate: unknown,
  opts: { allowedModels?: readonly string[] } = {},
): Validation {
  const why: string[] = [];
  // Everything below works on one plain copy, so what is checked is exactly what the version is built from.
  const copy = plainCopy(candidate, 'a candidate', why);
  if (why.length > 0) return { ok: false, why };
  if (!isRecord(copy)) return { ok: false, why: ['a candidate must be an object'] };
  if (!exactKeys(copy, ['promptTemplate', 'thresholds', 'model'], 'a candidate', why)) return { ok: false, why };
  why.push(...checkTemplate(copy.promptTemplate));
  why.push(...checkThresholds(copy.thresholds));
  why.push(...checkModel(copy.model, opts.allowedModels));
  if (why.length > 0) return { ok: false, why };

  // Rebuild field by field, so the stored version holds nothing the checks did not look at.
  const thresholds = copy.thresholds as Thresholds;
  const version = makeVersion({
    promptTemplate: copy.promptTemplate as string,
    thresholds: {
      weights: {
        security: thresholds.weights.security,
        price: thresholds.weights.price,
        profit: thresholds.weights.profit,
        sentiment: thresholds.weights.sentiment,
      },
      gradeAtLeast: { A: thresholds.gradeAtLeast.A, B: thresholds.gradeAtLeast.B, C: thresholds.gradeAtLeast.C },
      unsureBand: thresholds.unsureBand,
      reenterAfterHours: thresholds.reenterAfterHours,
    },
    model: copy.model as string,
  });
  const changed = changedParts(parent.config, version.config);
  if (changed.length === 0) return { ok: false, why: ['the candidate is identical to its parent'] };
  return { ok: true, version, changed };
}
