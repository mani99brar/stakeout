// Asking for a tool: a leash request may add one, the ladder says which tier's request may carry it, and
// nothing but the two kinds can be asked for.
import { describe, expect, it } from 'vitest';
import { LOOKUP_HOSTS } from '../../src/brain/lookups.js';
import { buildLeashRequest, describeLeashChange, LeashRequestError, type LeashWish } from '../../src/leash/request.js';
import { TOOL_TIER, dropOneTier, tierForTool, toolsForTier } from '../../src/leash/tiers.js';
import { toolsInForce, toolsThatFit } from '../../src/leash/tools.js';
import { longerOn } from '../../src/log/governance.js';
import { ProposalSchema } from '../../src/log/schema.js';
import { AT, leash } from './fixtures.js';

const FIXED = [...LOOKUP_HOSTS.map((h) => `fetch:${h}`), 'search'];
const COINGECKO = 'fetch:api.coingecko.com';
const LLAMA = 'fetch:api.llama.fi';
const wish = (over: Partial<LeashWish> = {}): LeashWish => ({ why: 'The version in the seat was tried with it.', promise: { kind: 'no-loss-stop', withinHours: 24 }, ...over });
const leashOf = (p: ReturnType<typeof buildLeashRequest>) => {
  if (p.body.kind !== 'leash') throw new Error('not a leash request');
  return p.body.leash;
};

describe('a leash request that asks for a tool', () => {
  it('adds it to the lists the leash in force gives, with a promise and the challenge period, and is longer on tools only', () => {
    const p = buildLeashRequest(leash(), wish({ addTools: { writer: [COINGECKO] } }), { now: AT });
    expect(leashOf(p).tools).toEqual({ review: FIXED, writer: [...FIXED, COINGECKO] });
    expect(p.promise).toMatch(/no-loss-stop/);
    expect(p.challengeEndsAt).toBe('2026-12-04T14:00:00.000Z');
    expect(longerOn(leashOf(p), leash())).toEqual(['tools']);
    expect(describeLeashChange(leash(), leashOf(p))).toEqual(["adds a tool for the heir's writer: fetch:api.coingecko.com"]);
    expect(ProposalSchema.safeParse(p).success).toBe(true);
  });

  it('may ride with caps, for both roles, on a leash that already carries lists', () => {
    const current = leash({ tools: { review: ['fetch:hashscan.io'], writer: [] } });
    const p = buildLeashRequest(current, wish({ maxTotalUsd: 1000, addTools: { review: [COINGECKO, 'search'], writer: ['search'] } }), { now: AT });
    expect(leashOf(p).tools).toEqual({ review: ['fetch:hashscan.io', COINGECKO, 'search'], writer: ['search'] });
    expect(leashOf(p).maxTotalUsd).toBe(1000);
    expect(describeLeashChange(current, leashOf(p))).toContain('adds tools for the deep review: fetch:api.coingecko.com, search');
  });

  it.each(['bash', 'Bash', 'read:/etc/passwd', 'mcp:wallet', 'sign', 'fetch:127.0.0.1', 'fetch:localhost', 'fetch:hashscan.io/x', 'fetch:*.io'])('refuses to ask for %j', (entry) => {
    expect(() => buildLeashRequest(leash(), wish({ addTools: { review: [entry] } }), { now: AT })).toThrow(LeashRequestError);
    expect(() => buildLeashRequest(leash(), wish({ maxTotalUsd: 1000, addTools: { writer: [COINGECKO, entry] } }), { now: AT })).toThrow(/can be granted|plain public host/);
  });

  it('refuses a tool for the quick check, or for any role that is not one', () => {
    for (const role of ['screen', 'quick', 'all']) {
      expect(() => buildLeashRequest(leash(), wish({ addTools: { [role]: ['search'] } as LeashWish['addTools'] }), { now: AT })).toThrow(/only the deep review and the heir's writer/);
    }
  });

  it('a request for a tool the leash already gives asks for nothing, and leaves a leash without lists without them', () => {
    expect(() => buildLeashRequest(leash(), wish({ addTools: { review: ['search', 'fetch:hashscan.io'] } }), { now: AT })).toThrow(/asks for nothing/);
    const p = buildLeashRequest(leash(), wish({ maxTotalUsd: 1000, addTools: { review: ['search'] } }), { now: AT });
    expect('tools' in leashOf(p)).toBe(false);
  });
});

describe('a list that is full', () => {
  const full = Array.from({ length: 39 }, (_, i) => `fetch:h${i}.example.org`);
  const current = leash({ tools: { review: FIXED, writer: full } });

  it('a request past 40 entries a role is refused by name, not left for the log to refuse', () => {
    expect(ProposalSchema.safeParse(buildLeashRequest(current, wish({ addTools: { writer: [LLAMA] } }), { now: AT })).success).toBe(true);
    expect(() => buildLeashRequest(current, wish({ addTools: { writer: [LLAMA, COINGECKO] } }), { now: AT })).toThrow(LeashRequestError);
    expect(() => buildLeashRequest(current, wish({ addTools: { writer: [LLAMA, COINGECKO] } }), { now: AT })).toThrow(/the list for the heir's writer is full: a leash names at most 40 tools a role/);
  });

  it('toolsThatFit keeps to the room left, by role, and names the rest', () => {
    const lists = toolsInForce(current);
    expect(toolsThatFit(lists, { review: [COINGECKO], writer: [LLAMA, COINGECKO] })).toEqual({ ask: { review: [COINGECKO], writer: [LLAMA] }, noRoom: [{ role: 'writer', entry: COINGECKO }] });
    // What fits makes a request the log takes.
    const fit = toolsThatFit(lists, { review: [], writer: [LLAMA, COINGECKO] });
    expect(ProposalSchema.safeParse(buildLeashRequest(current, wish({ addTools: fit.ask! }), { now: AT })).success).toBe(true);
    // An entry already on the list takes no room, and no room at all asks for nothing.
    expect(toolsThatFit(lists, { review: [], writer: [full[0]!, LLAMA] })).toEqual({ ask: { review: [], writer: [LLAMA] }, noRoom: [] });
    const brim = { review: FIXED, writer: [...full, LLAMA] };
    expect(toolsThatFit(brim, { review: [], writer: [COINGECKO] })).toEqual({ ask: undefined, noRoom: [{ role: 'writer', entry: COINGECKO }] });
    expect(toolsThatFit(brim, undefined)).toEqual({ ask: undefined, noRoom: [] });
  });
});

describe('which tools a tier may ask for', () => {
  it('the fixed set needs no tier; more hosts for the writer from tier 2, for the deep review from tier 3', () => {
    expect(TOOL_TIER).toEqual({ writer: 2, review: 3 });
    for (const role of ['review', 'writer'] as const) for (const entry of FIXED) expect(tierForTool(role, entry)).toBe(0);
    expect(tierForTool('writer', COINGECKO)).toBe(2);
    expect(tierForTool('review', COINGECKO)).toBe(3);
    for (const entry of ['bash', 'fetch:localhost', 'mcp:x']) expect(tierForTool('review', entry)).toBeNull();
  });

  it('a request for tier 1 carries no tool beyond the fixed set; each later tier carries what it may and names what waits', () => {
    const wanted = { review: [COINGECKO, 'bash'], writer: [LLAMA] };
    expect(toolsForTier(1, wanted)).toEqual({ ask: undefined, notYet: [{ role: 'review', entry: COINGECKO, tier: 3 }, { role: 'writer', entry: LLAMA, tier: 2 }] });
    expect(toolsForTier(2, wanted)).toEqual({ ask: { review: [], writer: [LLAMA] }, notYet: [{ role: 'review', entry: COINGECKO, tier: 3 }] });
    expect(toolsForTier(3, wanted)).toEqual({ ask: { review: [COINGECKO], writer: [LLAMA] }, notYet: [] });
    // No ceiling above: a high tier may ask for as many hosts as are owed. What is no tool is never asked for.
    const many = { review: Array.from({ length: 30 }, (_, i) => `fetch:h${i}.example.org`), writer: [] };
    expect(toolsForTier(9, many).ask).toEqual(many);
    expect(toolsForTier(60, { review: ['bash'], writer: ['sign'] })).toEqual({ ask: undefined, notYet: [] });
    expect(toolsForTier(3, undefined)).toEqual({ ask: undefined, notYet: [] });
  });

  it('a leash that lost web search may ask for it back on tier 1', () => {
    expect(toolsForTier(1, { review: ['search'], writer: [] }).ask).toEqual({ review: ['search'], writer: [] });
  });

  it('a drop of one tier lowers the money caps and keeps the tools the leash lists', () => {
    const settings = { scale: 1, windowHours: 6 };
    const tools = { review: [...FIXED, COINGECKO], writer: FIXED };
    const top = leash({ maxTotalUsd: 1000, maxUsdByGrade: { A: 1000, B: 600, C: 200, D: 0 }, maxMovingUsd: 600, tools });
    const lower = dropOneTier(top, settings)!;
    expect(lower.maxTotalUsd).toBe(500);
    expect(lower.tools).toEqual(tools);
    expect(longerOn(lower, top)).toEqual([]);
  });
});
