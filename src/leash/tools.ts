// The leash's tools: what a model call may look things up with, by role, as the owner's signed leash says.
//
// A tool here only reads and asks. There are two kinds and no others:
//   "fetch:<host>"   web fetch of that one public host, over https
//   "search"         web search
// Each role has its own list: the deep review, and the heir's writer. The quick check has no list and never
// gets a tool. A leash that carries no lists gives the fixed set (the five hosts of src/brain/lookups.ts and
// web search, for both roles), whatever tier it stands on. A leash that carries lists gives exactly what they
// name: an empty list is no tool for that role.
//
// Every entry is read here before a flag is built from it. An entry that is not one of the two kinds (a
// shell, a file, a tool server, a host that is not a plain public name) is refused with a note and gives
// nothing; the other entries still count. More tools than the leash in force gives is a longer leash, so it
// comes only through the agent's public request; fewer is a cut and counts at once. A later leash message
// that names no lists keeps the lists in force (src/log/governance.ts): tools change only where they are named.
//
// This module is pure: it reads no clock, no file and no network.
import { LOOKUP_HOSTS, type LookupGrant, plainHost } from '../brain/lookups.js';
import { TOOLS_MAX } from '../log/schema.js';
import type { Leash, LeashTools } from '../types.js';

export type ToolRole = 'review' | 'writer';
export const TOOL_ROLES: readonly ToolRole[] = ['review', 'writer'];
export const ROLE_WORDS: Record<ToolRole, string> = { review: 'the deep review', writer: "the heir's writer" };

const FETCH = 'fetch:';
const SEARCH = 'search';

export type Tool = { kind: 'fetch'; host: string } | { kind: 'search' };

/** Reads one entry. Only the two kinds pass; everything else comes back with the reason it is refused. */
export function readTool(entry: unknown): { ok: true; tool: Tool } | { ok: false; why: string } {
  const shown = typeof entry === 'string' ? JSON.stringify(entry.slice(0, 80)) : 'an entry that is not text';
  if (entry === SEARCH) return { ok: true, tool: { kind: 'search' } };
  if (typeof entry === 'string' && entry.startsWith(FETCH)) {
    const host = entry.slice(FETCH.length);
    if (plainHost(host)) return { ok: true, tool: { kind: 'fetch', host } };
    return { ok: false, why: `${shown} does not name one plain public host (lower case, no port, no path, no address in numbers)` };
  }
  return { ok: false, why: `${shown} is not a tool that can be granted: only web fetch of one host ("fetch:<host>") and web search ("search") can` };
}

/** The fixed set, as lists: what a leash without lists gives. A fresh copy each time. */
export function defaultTools(): LeashTools {
  const fixed = [...LOOKUP_HOSTS.map((h) => FETCH + h), SEARCH];
  return { review: [...fixed], writer: [...fixed] };
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The lists a leash gives: its own, or the fixed set when it carries none. */
export function toolsInForce(leash: Pick<Leash, 'tools'> | null | undefined): LeashTools {
  const own = leash?.tools;
  if (own === undefined || own === null) return defaultTools();
  return { review: list(own.review).map(String), writer: list(own.writer).map(String) };
}

/**
 * What one role may look up under a leash, with every refused entry named. `trial` adds a candidate's own
 * entries for its ghost run; `tried` then lists those that gave it something the leash does not.
 */
export function lookupGrant(leash: Pick<Leash, 'tools'> | null | undefined, role: ToolRole, trial: readonly unknown[] = []): { grant: LookupGrant; refused: string[]; tried: string[] } {
  const hosts: string[] = [];
  let search = false;
  const refused: string[] = [];
  const tried: string[] = [];
  const add = (entry: unknown, onTrial: boolean): void => {
    const read = readTool(entry);
    if (!read.ok) {
      refused.push(read.why);
      return;
    }
    const isNew = read.tool.kind === 'search' ? !search : !hosts.includes(read.tool.host);
    if (read.tool.kind === 'search') search = true;
    else if (isNew) hosts.push(read.tool.host);
    if (onTrial && isNew) tried.push(entry as string);
  };
  const own = leash?.tools;
  const given: unknown[] = own === undefined || own === null ? defaultTools()[role] : list(own[role]);
  for (const entry of given) add(entry, false);
  for (const entry of trial) add(entry, true);
  return { grant: { hosts, search }, refused, tried };
}

/** Lists with the entries that are tools, each once, at most `max` a role; the rest are named in `refused`. */
export function cleanTools(raw: unknown, max = 8): { tools?: LeashTools; refused: string[] } {
  const refused: string[] = [];
  if (raw === undefined || raw === null) return { refused };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { refused: ['the list of tools is not an object with a list for each role'] };
  const given = raw as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!(TOOL_ROLES as readonly string[]).includes(key)) refused.push(`${JSON.stringify(key.slice(0, 40))} is not a role that can have a tool (the quick check never gets one)`);
  }
  const tools: LeashTools = { review: [], writer: [] };
  for (const role of TOOL_ROLES) {
    if (given[role] !== undefined && !Array.isArray(given[role])) refused.push(`the tools for ${ROLE_WORDS[role]} are not a list`);
    for (const entry of list(given[role])) {
      const read = readTool(entry);
      if (!read.ok) refused.push(read.why);
      else if (tools[role].includes(entry as string)) continue;
      else if (tools[role].length >= max) refused.push(`${JSON.stringify(entry)} is one more than the ${max} tools a role may ask for at once`);
      else tools[role].push(entry as string);
    }
  }
  return tools.review.length + tools.writer.length > 0 ? { tools, refused } : { refused };
}

/** The entries of `next` that `current` does not hold, by role. Undefined when there are none. */
export function toolsBeyond(next: LeashTools | undefined, current: LeashTools): LeashTools | undefined {
  if (!next) return undefined;
  const more: LeashTools = { review: [], writer: [] };
  for (const role of TOOL_ROLES) more[role] = list(next[role]).map(String).filter((entry, i, all) => !current[role].includes(entry) && all.indexOf(entry) === i);
  return more.review.length + more.writer.length > 0 ? more : undefined;
}

/** The tools a version asks for that the leash does not give: owed, and not used until a leash lists them. */
export function owedTools(wish: unknown, leash: Pick<Leash, 'tools'> | null | undefined): LeashTools | undefined {
  return toolsBeyond(cleanTools(wish, Number.MAX_SAFE_INTEGER).tools, toolsInForce(leash));
}

/**
 * The tools a candidate's ghost run adds for its deep review: the review entries of its wish that are tools,
 * whatever the leash gives. The ghost brain is built from this list and the draft's announcement names the
 * same list, so a cut to the leash during the run cannot leave a tool that was used and never named. The
 * writer's entries are no part of it: no ghost call is a writer's call.
 */
export function trialTools(wish: unknown): string[] {
  return cleanTools(wish, Number.MAX_SAFE_INTEGER).tools?.review ?? [];
}

/**
 * Keeps a request inside the room the leash's lists have left (at most TOOLS_MAX entries a role). What does
 * not fit is named in `noRoom` and not asked for, so the rest of the request can still be made.
 */
export function toolsThatFit(current: LeashTools, ask: LeashTools | undefined): { ask: LeashTools | undefined; noRoom: { role: ToolRole; entry: string }[] } {
  const fit: LeashTools = { review: [], writer: [] };
  const noRoom: { role: ToolRole; entry: string }[] = [];
  for (const role of TOOL_ROLES) {
    let room = TOOLS_MAX - current[role].length;
    for (const entry of ask?.[role] ?? []) {
      if (current[role].includes(entry) || fit[role].includes(entry)) continue;
      if (room > 0) {
        fit[role].push(entry);
        room -= 1;
      } else noRoom.push({ role, entry });
    }
  }
  return { ask: fit.review.length + fit.writer.length > 0 ? fit : undefined, noRoom };
}

/** True when `next` gives a tool that `current` does not: a longer leash. */
export function longerOnTools(next: Pick<Leash, 'tools'>, current: Pick<Leash, 'tools'>): boolean {
  return toolsBeyond(toolsInForce(next), toolsInForce(current)) !== undefined;
}

/**
 * The tools both leashes give, for the tighter of two leashes. Undefined when neither carries lists: both
 * then give the fixed set, and the result says nothing either.
 */
export function toolsOfBoth(a: Pick<Leash, 'tools'>, b: Pick<Leash, 'tools'>): LeashTools | undefined {
  if (!a.tools && !b.tools) return undefined;
  const one = toolsInForce(a);
  const other = toolsInForce(b);
  return { review: one.review.filter((t) => other.review.includes(t)), writer: one.writer.filter((t) => other.writer.includes(t)) };
}

/** Lists in a few words: "fetch:example.org for the deep review; search for the heir's writer". */
export function toolWords(tools: LeashTools): string {
  return TOOL_ROLES.filter((role) => tools[role].length > 0)
    .map((role) => `${tools[role].join(', ')} for ${ROLE_WORDS[role]}`)
    .join('; ');
}
