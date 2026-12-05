// The leash's tools: the two kinds that can be granted, the fixed set of a leash without lists, and how the
// public log's rules, the snapback and the lookup flags read them.
import { describe, expect, it } from 'vitest';
import { CLI_OWN_HOSTS, DEFAULT_GRANT, LOOKUP_HOSTS, lookupFault, lookupFlags, lookupNotice, plainHost } from '../../src/brain/lookups.js';
import { readStream } from '../../src/brain/runner.js';
import { cleanTools, defaultTools, lookupGrant, owedTools, readTool, toolsInForce, toolWords } from '../../src/leash/tools.js';
import { longerOn, reduceGovernance } from '../../src/log/governance.js';
import { LeashSchema } from '../../src/log/schema.js';
import { shorterOf } from '../../src/rules/snapback.js';
import { AGENT, FakeTopic, HOUR, MINUTE, OWNER, T0, config, leash, leashProposal } from '../log/helpers.js';

const FIXED = [...LOOKUP_HOSTS.map((h) => `fetch:${h}`), 'search'];
const flag = (flags: string[], name: string): string => flags[flags.indexOf(name) + 1]!;

describe('the two kinds of tool', () => {
  it('web fetch of one plain public host and web search are tools', () => {
    expect(readTool('search')).toEqual({ ok: true, tool: { kind: 'search' } });
    expect(readTool('fetch:api.coingecko.com')).toEqual({ ok: true, tool: { kind: 'fetch', host: 'api.coingecko.com' } });
  });

  it.each([
    'bash', 'shell', 'Bash', 'Read', 'read:/etc/passwd', 'file:///etc/passwd', 'write', 'mcp:wallet', 'sign', 'send', 'exec:ls', 'WebFetch', 'WebSearch', 'search:anything', 'fetch', 'fetch:', '', ' search',
  ])('%j is no tool, and the note says which two kinds are', (entry) => {
    const read = readTool(entry);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.why).toMatch(/only web fetch of one host \("fetch:<host>"\) and web search \("search"\) can|does not name one plain public host/);
  });

  it.each([
    'fetch:127.0.0.1', 'fetch:169.254.169.254', 'fetch:localhost', 'fetch:db.internal', 'fetch:printer.local', 'fetch:[::1]', 'fetch:hashscan.io/mainnet', 'fetch:https://hashscan.io', 'fetch:hashscan.io:8443',
    'fetch:*.hashscan.io', 'fetch:HashScan.io', 'fetch:user@hashscan.io', 'fetch:hashscan.io,Bash', 'fetch:hashscan.io)', 'fetch:a b.io', 'fetch:io', 'fetch:-bad.io',
  ])('%j does not name one plain public host', (entry) => {
    const read = readTool(entry);
    expect(read.ok).toBe(false);
    expect(plainHost(entry.slice(6))).toBe(false);
  });

  it('something that is not text is refused too', () => {
    for (const entry of [undefined, null, 7, { kind: 'search' }, ['search']]) expect(readTool(entry).ok).toBe(false);
  });
});

describe('what a leash gives', () => {
  it('a leash without lists gives the fixed set to both roles, whatever its caps: the five hosts and web search', () => {
    for (const total of [0, 5, 500, 5_000_000]) {
      for (const role of ['review', 'writer'] as const) {
        const read = lookupGrant(leash({ maxTotalUsd: total }), role);
        expect(read).toEqual({ grant: { hosts: [...LOOKUP_HOSTS], search: true }, refused: [], tried: [] });
      }
    }
    expect(toolsInForce(leash())).toEqual({ review: FIXED, writer: FIXED });
    expect(toolsInForce(undefined)).toEqual(defaultTools());
    expect(lookupGrant(undefined, 'review').grant).toEqual({ hosts: [...DEFAULT_GRANT.hosts], search: true });
  });

  it('a leash with lists gives exactly what they name, each role its own', () => {
    const l = leash({ tools: { review: ['fetch:hashscan.io', 'fetch:api.coingecko.com'], writer: ['search'] } });
    expect(lookupGrant(l, 'review').grant).toEqual({ hosts: ['hashscan.io', 'api.coingecko.com'], search: false });
    expect(lookupGrant(l, 'writer').grant).toEqual({ hosts: [], search: true });
  });

  it('an empty list is no tool for that role', () => {
    const l = leash({ tools: { review: [], writer: FIXED } });
    expect(lookupGrant(l, 'review').grant).toEqual({ hosts: [], search: false });
    expect(lookupGrant(l, 'writer').grant.search).toBe(true);
  });

  it('an entry outside the two kinds is refused with a note and gives nothing; the other entries still count', () => {
    const l = leash({ tools: { review: ['fetch:hashscan.io', 'bash', 'fetch:127.0.0.1', 'mcp:wallet', 'search'], writer: [] } });
    const read = lookupGrant(l, 'review');
    expect(read.grant).toEqual({ hosts: ['hashscan.io'], search: true });
    expect(read.refused).toHaveLength(3);
    expect(read.refused[0]).toMatch(/"bash" is not a tool that can be granted/);
    expect(read.refused[1]).toMatch(/"fetch:127.0.0.1" does not name one plain public host/);
    expect(read.refused[2]).toMatch(/"mcp:wallet" is not a tool that can be granted/);
    // Nothing of a refused entry reaches a flag.
    const flags = lookupFlags(read.grant).join(' ');
    for (const never of ['bash', 'Bash', '127.0.0.1', 'mcp', 'wallet']) expect(flags).not.toContain(never);
  });

  it('lists that are not lists give nothing and do not throw', () => {
    const odd = { tools: { review: 'search', writer: null } } as unknown as { tools: { review: string[]; writer: string[] } };
    expect(lookupGrant(odd, 'review').grant).toEqual({ hosts: [], search: false });
    expect(lookupGrant(odd, 'writer').grant).toEqual({ hosts: [], search: false });
  });

  it('the log accepts lists for the deep review and the writer, and no list for the quick check', () => {
    expect(LeashSchema.safeParse(leash({ tools: { review: ['fetch:hashscan.io'], writer: [] } })).success).toBe(true);
    expect(LeashSchema.safeParse(leash()).success).toBe(true);
    expect(LeashSchema.safeParse({ ...leash(), tools: { review: [], writer: [], screen: ['search'] } }).success).toBe(false);
    expect(LeashSchema.safeParse({ ...leash(), tools: { review: ['search'] } }).success).toBe(false);
    expect(LeashSchema.safeParse({ ...leash(), tools: { review: ['search', 'search'], writer: [] } }).success).toBe(false);
    expect(LeashSchema.safeParse({ ...leash(), tools: { review: ['a tool'], writer: [] } }).success).toBe(false);
  });
});

describe('the flags are built from the grant, and only from the two kinds', () => {
  it('the fixed set builds the same flags as before', () => {
    expect(lookupFlags()).toEqual(lookupFlags(DEFAULT_GRANT));
    expect(flag(lookupFlags(), '--tools')).toBe('WebFetch,WebSearch');
  });

  it('a grant without web search hands the child no search tool', () => {
    const flags = lookupFlags({ hosts: ['hashscan.io'], search: false });
    expect(flag(flags, '--tools')).toBe('WebFetch');
    expect(flag(flags, '--allowedTools')).toBe('WebFetch(domain:hashscan.io)');
    expect(flags.join(' ')).not.toContain('WebSearch');
  });

  it('a grant with web search only hands the child no fetch tool', () => {
    const flags = lookupFlags({ hosts: [], search: true });
    expect(flag(flags, '--tools')).toBe('WebSearch');
    expect(flag(flags, '--allowedTools')).toBe('WebSearch');
  });

  it('a granted host is fetched; a host of the CLI\'s own list stays denied unless the grant names it', () => {
    const flags = lookupFlags({ hosts: ['api.coingecko.com', 'github.com'], search: false });
    expect(flag(flags, '--allowedTools')).toBe('WebFetch(domain:api.coingecko.com),WebFetch(domain:github.com)');
    const denied = flag(flags, '--disallowedTools').split(',');
    expect(denied).not.toContain('WebFetch(domain:github.com)');
    expect(denied).toHaveLength(CLI_OWN_HOSTS.length - 1);
    expect(flag(flags, '--permission-mode')).toBe('dontAsk');
  });

  it('builds no flags at all for an empty grant or a host that is not plain, whoever built the grant', () => {
    expect(() => lookupFlags({ hosts: [], search: false })).toThrow(/no lookup is granted/);
    for (const host of ['hashscan.io,Bash', 'hashscan.io),Bash(rm', '127.0.0.1', 'localhost', '*']) {
      expect(() => lookupFlags({ hosts: [host], search: true })).toThrow(/not a plain public host/);
    }
  });

  it('the check after the run reads the same grant: a search that was not granted, or a fetch outside the granted hosts, drops the answer', () => {
    const line = (o: unknown): string => JSON.stringify(o);
    const run = (tools: string[], name: string, input: Record<string, unknown>): ReturnType<typeof readStream> =>
      readStream(
        [
          line({ type: 'system', subtype: 'init', tools, mcp_servers: [], model: 'm' }),
          line({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', id: 't1', name, input }] } }),
          line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'text' }] }, tool_result_meta: [{ id: 't1', permission_decision: { decision: 'accept' } }] }),
        ].join('\n'),
      );
    const fetchOnly = { hosts: ['api.coingecko.com'], search: false };
    expect(lookupFault(run(['StructuredOutput', 'WebFetch'], 'WebFetch', { url: 'https://api.coingecko.com/api/v3/ping' }), fetchOnly)).toBeNull();
    // The same fetch under the fixed set is outside the hosts.
    expect(lookupFault(run(['StructuredOutput', 'WebFetch'], 'WebFetch', { url: 'https://api.coingecko.com/api/v3/ping' }))).toMatch(/outside the allowed hosts/);
    expect(lookupFault(run(['StructuredOutput', 'WebFetch'], 'WebFetch', { url: 'https://hashscan.io/mainnet' }), fetchOnly)).toMatch(/outside the allowed hosts/);
    expect(lookupFault(run(['StructuredOutput', 'WebFetch', 'WebSearch'], 'WebFetch', { url: 'https://api.coingecko.com/x' }), fetchOnly)).toMatch(/the child has tools beyond web fetch: WebSearch/);
    expect(lookupFault(run(['StructuredOutput', 'WebFetch'], 'WebSearch', { query: 'x' }), fetchOnly)).toMatch(/the model called: WebSearch/);
  });

  it('the model is told what it has: the granted hosts, and no web search where none is granted', () => {
    const fetchOnly = lookupNotice('to check a fact', { hosts: ['api.coingecko.com'], search: false });
    expect(fetchOnly).toContain('You have one tool and no other: web fetch.');
    expect(fetchOnly).toContain('these hosts, over https: api.coingecko.com.');
    expect(fetchOnly).toContain('You have no web search.');
    expect(fetchOnly).not.toContain('hashscan.io');
    const searchOnly = lookupNotice('to check a fact', { hosts: [], search: true });
    expect(searchOnly).toContain('You have one tool and no other: web search.');
    expect(searchOnly).not.toContain('Web fetch opens');
    expect(lookupNotice('to check a fact')).toContain('You have two tools and no others: web fetch and web search. Both only read.');
  });
});

describe('more tools is a longer leash, fewer is a cut', () => {
  const base = leash();
  it('lists that name the fixed set are the same leash as no lists', () => {
    expect(longerOn(leash({ tools: defaultTools() }), base)).toEqual([]);
    expect(longerOn(base, leash({ tools: defaultTools() }))).toEqual([]);
  });

  it('a host or a search the leash in force does not give is longer, for either role', () => {
    expect(longerOn(leash({ tools: { review: [...FIXED, 'fetch:api.coingecko.com'], writer: FIXED } }), base)).toEqual(['tools']);
    expect(longerOn(leash({ tools: { review: FIXED, writer: [...FIXED, 'fetch:api.coingecko.com'] } }), base)).toEqual(['tools']);
    const noSearch = leash({ tools: { review: ['fetch:hashscan.io'], writer: [] } });
    expect(longerOn(leash({ tools: { review: ['fetch:hashscan.io', 'search'], writer: [] } }), noSearch)).toEqual(['tools']);
    // Dropping the lists hands the fixed set back: longer than a leash that had cut it.
    expect(longerOn(base, noSearch)).toEqual(['tools']);
    // An entry that is no tool is still more than the leash in force lists.
    expect(longerOn(leash({ tools: { review: [...FIXED, 'bash'], writer: FIXED } }), base)).toEqual(['tools']);
  });

  it('fewer tools is a cut', () => {
    expect(longerOn(leash({ tools: { review: ['fetch:hashscan.io'], writer: [] } }), base)).toEqual([]);
    expect(longerOn(leash({ tools: { review: [], writer: [] } }), base)).toEqual([]);
  });

  it('on the log: the owner cuts a tool at once; nobody adds one with a leash message; the agent\'s request adds it after the challenge period', () => {
    const topic = new FakeTopic();
    topic.leash(OWNER, leash(), T0);
    const cut = leash({ version: 2, tools: { review: ['fetch:hashscan.io'], writer: [] } });
    topic.leash(OWNER, cut, T0 + MINUTE);
    let state = reduceGovernance(topic.entries, config(T0 + 2 * MINUTE));
    expect(state.leash?.leash.tools).toEqual({ review: ['fetch:hashscan.io'], writer: [] });
    expect(state.leash?.via).toBe('cut');

    const more = leash({ version: 3, tools: { review: ['fetch:hashscan.io', 'search'], writer: [] } });
    for (const payer of [OWNER, AGENT]) topic.leash(payer, more, T0 + 3 * MINUTE);
    state = reduceGovernance(topic.entries, config(T0 + 4 * MINUTE));
    expect(state.leash?.leash.version).toBe(2);
    expect(state.ignored.map((i) => i.why)).toEqual([expect.stringMatching(/longer than the leash in force on tools/), expect.stringMatching(/longer than the leash in force on tools/)]);

    topic.proposal(AGENT, leashProposal('leash-v3-tools', more, T0 + 5 * MINUTE), T0 + 5 * MINUTE);
    expect(reduceGovernance(topic.entries, config(T0 + HOUR)).leash?.leash.version).toBe(2);
    state = reduceGovernance(topic.entries, config(T0 + 5 * HOUR));
    expect(state.leash?.via).toBe('proposal');
    expect(state.leash?.leash.tools).toEqual({ review: ['fetch:hashscan.io', 'search'], writer: [] });
  });

  it('a later leash message that names no tools keeps the lists in force: a cap cut after a tool cut is taken at once', () => {
    const topic = new FakeTopic();
    topic.leash(OWNER, leash(), T0);
    topic.leash(OWNER, leash({ version: 2, tools: { review: ['fetch:hashscan.io'], writer: [] } }), T0 + MINUTE);
    // The owner halves the caps from a file written before the tool cut: it has no lists.
    const halved = leash({ version: 3, maxTotalUsd: leash().maxTotalUsd / 2 });
    expect('tools' in halved).toBe(false);
    topic.leash(OWNER, halved, T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 3 * MINUTE));
    expect(state.ignored).toEqual([]);
    expect(state.leash?.leash.version).toBe(3);
    expect(state.leash?.via).toBe('cut');
    expect(state.leash?.leash.maxTotalUsd).toBe(leash().maxTotalUsd / 2);
    expect(state.leash?.leash.tools).toEqual({ review: ['fetch:hashscan.io'], writer: [] }); // web search stays cut
    expect(state.leash?.note).toBe('this message names no tools: the lists in force stay');
    // The agent's own cut reads the same way.
    topic.leash(AGENT, leash({ version: 4, maxTotalUsd: 1 }), T0 + 4 * MINUTE);
    const after = reduceGovernance(topic.entries, config(T0 + 5 * MINUTE));
    expect(after.leash?.leash).toMatchObject({ version: 4, maxTotalUsd: 1, tools: { review: ['fetch:hashscan.io'], writer: [] } });
  });

  it('a cap cut that names no tools does not take a granted tool back; a message that names its lists still cuts them', () => {
    const topic = new FakeTopic();
    topic.leash(OWNER, leash(), T0);
    const granted = { review: FIXED, writer: [...FIXED, 'fetch:api.coingecko.com'] };
    topic.proposal(AGENT, leashProposal('leash-v2-tools', leash({ version: 2, tools: granted }), T0 + MINUTE), T0 + MINUTE);
    expect(reduceGovernance(topic.entries, config(T0 + 5 * HOUR)).leash?.leash.tools).toEqual(granted);
    topic.leash(OWNER, leash({ version: 3, maxTotalUsd: 1 }), T0 + 6 * HOUR);
    let state = reduceGovernance(topic.entries, config(T0 + 7 * HOUR));
    expect(state.leash?.leash).toMatchObject({ version: 3, maxTotalUsd: 1, tools: granted });
    // Naming the lists is how tools are cut, back to the fixed set or to none.
    topic.leash(OWNER, leash({ version: 4, maxTotalUsd: 1, tools: { review: FIXED, writer: [] } }), T0 + 8 * HOUR);
    state = reduceGovernance(topic.entries, config(T0 + 9 * HOUR));
    expect(state.leash?.leash.tools).toEqual({ review: FIXED, writer: [] });
    expect(state.leash?.note).toBeUndefined();
    // A first leash with no lists still gives the fixed set and carries none.
    const fresh = new FakeTopic();
    fresh.leash(OWNER, leash(), T0);
    expect('tools' in reduceGovernance(fresh.entries, config(T0 + MINUTE)).leash!.leash).toBe(false);
  });

  it('the tighter of two leashes keeps a tool only where both give it, and stays a cut against each', () => {
    const before = leash({ tools: { review: ['fetch:hashscan.io'], writer: ['search'] } });
    const now = leash({ version: 5, tools: { review: ['fetch:hashscan.io', 'fetch:api.coingecko.com', 'search'], writer: ['search'] } });
    const tighter = shorterOf(now, before);
    expect(tighter.tools).toEqual({ review: ['fetch:hashscan.io'], writer: ['search'] });
    expect(longerOn(tighter, now)).toEqual([]);
    // One with lists, one without: the fixed set is what the other gives.
    const cutList = leash({ tools: { review: ['fetch:hashscan.io'], writer: [] } });
    expect(shorterOf(leash({ version: 5 }), cutList).tools).toEqual({ review: ['fetch:hashscan.io'], writer: [] });
    expect(longerOn(shorterOf(leash({ version: 5 }), cutList), cutList)).toEqual([]);
    // Neither carries lists: the result carries none.
    expect('tools' in shorterOf(leash({ version: 5 }), leash())).toBe(false);
  });
});

describe('a version\'s wish for tools', () => {
  it('keeps the entries that are tools, each once, and names the rest', () => {
    const read = cleanTools({ review: ['fetch:api.coingecko.com', 'fetch:api.coingecko.com', 'bash', 'search'], writer: ['read:/etc/passwd'], screen: ['search'] });
    expect(read.tools).toEqual({ review: ['fetch:api.coingecko.com', 'search'], writer: [] });
    expect(read.refused).toHaveLength(3);
    expect(read.refused.join(' | ')).toMatch(/"screen" is not a role that can have a tool/);
    expect(cleanTools(undefined)).toEqual({ refused: [] });
    expect(cleanTools('search').tools).toBeUndefined();
    expect(cleanTools({ review: Array.from({ length: 12 }, (_, i) => `fetch:h${i}.example.org`), writer: [] }).tools!.review).toHaveLength(8);
  });

  it('what is owed is what the wish names and the leash does not give', () => {
    const wish = { review: ['fetch:api.coingecko.com', 'search', 'fetch:hashscan.io'], writer: ['fetch:defillama.com'] };
    expect(owedTools(wish, leash())).toEqual({ review: ['fetch:api.coingecko.com'], writer: ['fetch:defillama.com'] });
    expect(owedTools(wish, leash({ tools: { review: [...FIXED, 'fetch:api.coingecko.com'], writer: [...FIXED, 'fetch:defillama.com'] } }))).toBeUndefined();
    expect(owedTools(undefined, leash())).toBeUndefined();
    expect(toolWords({ review: ['fetch:api.coingecko.com'], writer: ['search'] })).toBe("fetch:api.coingecko.com for the deep review; search for the heir's writer");
  });
});
