// Asking for a longer leash.
//
// The agent cannot lengthen its own leash. It posts a request in public, with a promise anyone can check
// against public records, and a challenge period follows. One request may add several venues, raise caps
// and ask for paid data with its daily price, or for a lookup tool (web fetch of a host, web search) for the
// deep review or the heir's writer. A request changes those things and nothing else: the security floor, the
// loss stop, the network and exit-only mode are the owner's alone.
import { createHash } from 'node:crypto';
import { renderPromise, type LeashPromise } from '../rules/promise.js';
import { TOOLS_MAX } from '../log/schema.js';
import type { Leash, LeashTools, Proposal } from '../types.js';
import { ROLE_WORDS, TOOL_ROLES, readTool, toolsBeyond, toolsInForce } from './tools.js';

export const CHALLENGE_HOURS = 4;

// ---------- the request ----------

/** What the agent wishes for. Every number is the new, higher value, not the increase. */
export interface LeashWish {
  addVenues?: string[]; // several venues or tokens in one request
  maxTotalUsd?: number;
  maxUsdByGrade?: Partial<Record<'A' | 'B' | 'C', number>>;
  maxMovingUsd?: number;
  /** Paid data: the sources to add, and what they cost per day. The daily data budget rises by that price. */
  paidData?: { sources: string[]; usdPerDay: number };
  /**
   * Lookup tools to add, by role: "fetch:<host>" or "search". Only these two kinds can be asked for. Which
   * tier may ask for which is the ladder's to say (src/leash/tiers.ts); the caller checks that first.
   */
  addTools?: Partial<LeashTools>;
  why: string;
  // What the agent promises in return, as one of the kinds src/rules/promise.ts can write and check.
  // That module alone turns it into the line that goes on the log.
  promise: LeashPromise;
}

export class LeashRequestError extends Error {}

const MAX_WHY = 500;
// A request id is quoted on a court case page: at most 64 printable ASCII characters, with no space and
// none of " \ { }.
const MAX_ID_CHARS = 64;
const ID_SAFE = /^[!#-\[\]-z|~]+$/;

function raised(name: string, wished: number | undefined, current: number): number {
  if (wished === undefined) return current;
  if (!Number.isFinite(wished) || wished < 0) throw new LeashRequestError(name + ' must be a dollar amount of 0 or more');
  if (wished < current) throw new LeashRequestError(name + ' is lower than the leash in force: a request can only lengthen the leash');
  return wished;
}

/** Key order never changes the fingerprint. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>;
    return '{' + Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stable(o[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/** The changes between two leashes, one plain line each. */
export function describeLeashChange(from: Leash, to: Leash): string[] {
  const lines: string[] = [];
  const added = to.allowedVenues.filter((v) => !from.allowedVenues.includes(v));
  if (added.length) lines.push('adds ' + added.length + (added.length === 1 ? ' venue: ' : ' venues: ') + added.join(', '));
  if (to.maxTotalUsd !== from.maxTotalUsd) lines.push('total cap $' + from.maxTotalUsd + ' -> $' + to.maxTotalUsd);
  for (const g of ['A', 'B', 'C', 'D'] as const) {
    if (to.maxUsdByGrade[g] !== from.maxUsdByGrade[g]) lines.push('grade ' + g + ' cap $' + from.maxUsdByGrade[g] + ' -> $' + to.maxUsdByGrade[g]);
  }
  if (to.maxMovingUsd !== from.maxMovingUsd) lines.push('moving cap $' + from.maxMovingUsd + ' -> $' + to.maxMovingUsd);
  const sources = to.paidSources.filter((s) => !from.paidSources.includes(s));
  if (sources.length) lines.push('adds paid data: ' + sources.join(', '));
  const tools = toolsBeyond(toolsInForce(to), toolsInForce(from));
  for (const role of TOOL_ROLES) {
    if (tools && tools[role].length) lines.push('adds ' + (tools[role].length === 1 ? 'a tool' : 'tools') + ' for ' + ROLE_WORDS[role] + ': ' + tools[role].join(', '));
  }
  if (to.dataBudgetUsdPerDay !== from.dataBudgetUsdPerDay) lines.push('data budget $' + from.dataBudgetUsdPerDay + ' -> $' + to.dataBudgetUsdPerDay + ' a day');
  return lines;
}

/**
 * Builds the public request. Throws LeashRequestError when the wish asks for nothing, asks for less,
 * or carries no promise, or one that code cannot check. The result is only a proposal: it moves no limit until it is
 * in force, and the leash check keeps reading the signed leash, not this.
 */
export function buildLeashRequest(current: Leash, wish: LeashWish, opts: { now: string; challengeHours?: number }): Proposal {
  const at = Date.parse(opts.now);
  if (!Number.isFinite(at)) throw new LeashRequestError('the time of the request is not a date');
  // The period may be longer than the standard one, never shorter. Ending it early is the owner's public
  // bypass message on the log, not something a request can ask for itself.
  const hours = opts.challengeHours ?? CHALLENGE_HOURS;
  if (!Number.isFinite(hours) || hours < CHALLENGE_HOURS) {
    throw new LeashRequestError('the challenge period cannot be shorter than ' + CHALLENGE_HOURS + ' hours');
  }
  const why = (wish.why ?? '').trim();
  if (!why || why.length > MAX_WHY) throw new LeashRequestError('the request needs a reason of at most ' + MAX_WHY + ' characters');
  // No promise, no request. The line is written by the promise module, which refuses what it could not read back.
  if (wish.promise === undefined || wish.promise === null) throw new LeashRequestError('the request needs a promise anyone can check');
  let promise: string;
  try {
    promise = renderPromise(wish.promise);
  } catch (err) {
    throw new LeashRequestError(err instanceof Error ? err.message : 'the promise cannot be written');
  }

  const allowedVenues = [...current.allowedVenues];
  for (const raw of wish.addVenues ?? []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || /\s/.test(id)) throw new LeashRequestError('a venue id is empty or has a space in it');
    if (!allowedVenues.includes(id)) allowedVenues.push(id);
  }

  const maxUsdByGrade = { ...current.maxUsdByGrade, D: 0 };
  for (const [grade, value] of Object.entries(wish.maxUsdByGrade ?? {})) {
    if (grade !== 'A' && grade !== 'B' && grade !== 'C') throw new LeashRequestError('only grades A, B and C have a cap to raise');
    maxUsdByGrade[grade] = raised('the grade ' + grade + ' cap', value, current.maxUsdByGrade[grade]);
  }

  const paidSources = [...current.paidSources];
  let dataBudgetUsdPerDay = current.dataBudgetUsdPerDay;
  let costUsdPerDay: number | undefined;
  if (wish.paidData) {
    const { sources, usdPerDay } = wish.paidData;
    if (!Array.isArray(sources) || sources.length === 0) throw new LeashRequestError('paid data needs at least one named source');
    if (!Number.isFinite(usdPerDay) || !(usdPerDay > 0)) throw new LeashRequestError('paid data needs its price per day');
    for (const raw of sources) {
      const source = typeof raw === 'string' ? raw.trim() : '';
      if (!source || /\s/.test(source)) throw new LeashRequestError('a data source name is empty or has a space in it');
      if (!paidSources.includes(source)) paidSources.push(source);
    }
    costUsdPerDay = usdPerDay;
    dataBudgetUsdPerDay = current.dataBudgetUsdPerDay + usdPerDay;
  }

  // Tools: the lists the leash in force gives, with the new entries added. An entry that is not one of the
  // two safe kinds is never asked for. A request that adds no tool leaves the lists as they are.
  let tools: LeashTools | undefined;
  if (wish.addTools !== undefined) {
    if (wish.addTools === null || typeof wish.addTools !== 'object' || Array.isArray(wish.addTools)) throw new LeashRequestError('the tools asked for must be lists by role');
    const next = toolsInForce(current);
    let added = 0;
    for (const role of Object.keys(wish.addTools)) {
      if (role !== 'review' && role !== 'writer') throw new LeashRequestError("only the deep review and the heir's writer can be given a tool");
      const entries = wish.addTools[role];
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) throw new LeashRequestError('the tools asked for must be lists by role');
      for (const entry of entries) {
        const read = readTool(entry);
        if (!read.ok) throw new LeashRequestError(read.why);
        if (next[role].includes(entry)) continue;
        // The log takes no longer list. Said here, so the caller can ask for what fits (toolsThatFit).
        if (next[role].length >= TOOLS_MAX) throw new LeashRequestError(`the list for ${ROLE_WORDS[role]} is full: a leash names at most ${TOOLS_MAX} tools a role`);
        next[role].push(entry);
        added += 1;
      }
    }
    if (added > 0) tools = next;
  }

  const leash: Leash = {
    ...current,
    ...(tools ? { tools } : {}),
    version: current.version + 1,
    allowedVenues,
    maxTotalUsd: raised('the total cap', wish.maxTotalUsd, current.maxTotalUsd),
    maxUsdByGrade,
    maxMovingUsd: raised('the moving cap', wish.maxMovingUsd, current.maxMovingUsd),
    dataBudgetUsdPerDay,
    paidSources,
  };
  // Grade D is held at 0 whatever the old leash said; that alone is not something to ask for.
  const asked = describeLeashChange(current, leash).filter((line) => !line.startsWith('grade D'));
  if (asked.length === 0) throw new LeashRequestError('the request asks for nothing the leash does not already give');

  const body: Proposal['body'] = { kind: 'leash', leash, why, ...(costUsdPerDay === undefined ? {} : { costUsdPerDay }) };
  const atIso = new Date(at).toISOString();
  const challengeEndsAt = new Date(at + hours * 3_600_000).toISOString();
  // The deadline is part of the fingerprint: two requests that differ only in when they come into force are two requests.
  const id = 'leash-v' + leash.version + '-' + createHash('sha256').update(stable({ at: atIso, body, challengeEndsAt, promise })).digest('hex').slice(0, 12);
  if (!Number.isSafeInteger(leash.version) || leash.version < 1 || id.length > MAX_ID_CHARS || !ID_SAFE.test(id)) {
    throw new LeashRequestError('the leash in force has no usable version number, so the request cannot be given an id');
  }
  return { id, kind: 'leash', at: atIso, challengeEndsAt, promise, body };
}
