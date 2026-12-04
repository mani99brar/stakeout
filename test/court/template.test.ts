import { existsSync, readFileSync } from 'node:fs';
import { keccak256, toUtf8Bytes } from 'ethers';
import { describe, expect, it } from 'vitest';
import { ARBITRUM_SEPOLIA, COURT } from '../../src/court/config.js';
import { FIXTURE_PATH, REHEARSAL_CASE, REHEARSAL_LOG, renderSolidityFixture, SAMPLE_CASE } from '../../src/court/fixture.js';
import { KIND_GUIDES, kindGuidesMarkdown, OTHER_PROMISE_GUIDE } from '../../src/court/guides.js';
import {
  checkComposedTemplate,
  checkPublicLog,
  composeTemplate,
  FIELD_LIMITS,
  fieldProblems,
  filingProblems,
  isMultiaddr,
  isPlainText,
  linksIn,
  loadTemplateText,
  logLinks,
  LONGEST_FIELDS,
  PAGE_LIMITS,
  pageProblems,
  splitTemplate,
  type CaseFields,
  type PublicLog,
  type TemplateParts,
} from '../../src/court/template.js';
import { logSlowRule } from '../../src/rules/plain.js';
import { parsePromise, PROMISE_KINDS, renderPromise, type LeashPromise } from '../../src/rules/promise.js';

const court = { chainId: ARBITRUM_SEPOLIA.chainId, arbitrator: ARBITRUM_SEPOLIA.klerosCore };
const parts = splitTemplate(loadTemplateText(), COURT.policyUri, REHEARSAL_LOG);
const page = checkComposedTemplate(composeTemplate(parts, REHEARSAL_CASE), court);
const brief = readFileSync(new URL('../../src/court/juror-brief.md', import.meta.url), 'utf8');

const MAINNET_LOG: PublicLog = {
  network: 'mainnet',
  agent: '0.0.5678',
  owner: '0.0.5001',
  arbitrator: '0.0.5002',
  governanceTopic: '0.0.1234',
  callsTopic: '0.0.1235',
  booksTopic: '0.0.1236',
};

describe('the dispute template', () => {
  it('is printable ASCII, so it survives every step between this file and the case page', () => {
    expect(/^[\x20-\x7e]+$/.test(loadTemplateText())).toBe(true);
  });

  it('cuts into seven parts around the six case fields, with no mark left in them', () => {
    expect(parts).toHaveLength(7);
    expect(parts.join('')).not.toMatch(/%[A-Z_]+%/);
    expect(parts[0].endsWith('- Request id: ')).toBe(true);
    expect(parts[1].endsWith('/api/v1/topics/0.0.11720552/messages/')).toBe(true);
    expect(parts[2].endsWith('<https://hashscan.io/testnet/transaction/')).toBe(true);
    expect(parts[3].endsWith('- The promise, as quoted: ')).toBe(true);
    expect(parts[4].endsWith('- The request came into force at: ')).toBe(true);
    expect(parts[5].endsWith("- The promise's window ends at: ")).toBe(true);
  });

  it('composes into what the court page requires', () => {
    expect(page.title).toBe('Did the Stakeout agent keep the promise in its leash request?');
    expect(page.question).toBe('Did the agent keep the promise it made in this leash request?');
    expect(page.answers.map((a) => [a.id, a.title])).toEqual([
      ['0x1', 'Kept its promise'],
      ['0x2', 'Broke its promise'],
    ]);
    expect(page.policyURI).toBe(COURT.policyUri);
    expect(page.arbitratorChainID).toBe('421614');
  });

  it('shows the request id, the promise line, the in-force time and the deadline, each as filed', () => {
    const d = page.description;
    expect(d).toContain('- Request id: leash-v2-22a80c385454\n');
    expect(d).toContain(
      '- The promise, as quoted: promise/v1 kind=no-loss-stop within-hours=24 | For 24 hours after this request comes into force, my loss stop will not fire.\n',
    );
    expect(d).toContain('- The request came into force at: 2026-12-03T23:58:11.036870747Z\n');
    expect(d).toContain("- The promise's window ends at: 2026-12-04T23:58:11.036870747Z\n");
  });

  it('names the agent account, its owner, the arbitrator and the three topics', () => {
    const d = page.description;
    expect(d).toContain('The agent is account 0.0.11717768 on Hedera testnet: <https://hashscan.io/testnet/account/0.0.11717768>.');
    expect(d).toContain('Its owner is account 0.0.11718525, and the arbitrator on Hedera is account 0.0.11718525.');
    expect(d).toContain('- Governance topic 0.0.11720552:');
    expect(d).toContain('- Calls topic 0.0.11720549:');
    expect(d).toContain('- Books topic 0.0.11720550:');
    // The log is named before the lines a challenger files, so nothing in a filing can come ahead of it.
    for (const id of ['0.0.11717768', '0.0.11720552', '0.0.11720549', '0.0.11720550']) expect(parts[0]).toContain(id);
  });

  it('gives links a juror can open: the topic and the request message on HashScan, and both on the mirror node', () => {
    const links = linksIn(page.description);
    for (const wanted of [
      'https://hashscan.io/testnet/account/0.0.11717768',
      'https://hashscan.io/testnet/topic/0.0.11720552',
      'https://hashscan.io/testnet/topic/0.0.11720549',
      'https://hashscan.io/testnet/topic/0.0.11720550',
      'https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11720552/messages?order=asc&limit=100',
      'https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11720549/messages?order=asc&limit=100',
      'https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11720550/messages?order=asc&limit=100',
      // The two links to the request itself: a filing only adds the number and the timestamp at their ends.
      'https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11720552/messages/3',
      'https://hashscan.io/testnet/transaction/1796342279.373162104',
    ]) {
      expect(links, wanted).toContain(wanted);
    }
    expect(links).toHaveLength(9);
    // Every address on the page is inside angle brackets: the court's page turns only those into links.
    // One more address is a pattern inside a code span, for looking up a transaction by its id.
    expect(page.description.match(/https:\/\//g)).toHaveLength(10);
    expect(page.description).toContain('`https://testnet.mirrornode.hedera.com/api/v1/transactions/ID`');
    const links2 = logLinks(REHEARSAL_LOG);
    expect(links2.requestRecord(REHEARSAL_CASE.messageNumber)).toBe(links[7]);
    expect(links2.requestPage(REHEARSAL_CASE.messageTime)).toBe(links[8]);
  });

  it('points at mainnet when the deployment names a mainnet log', () => {
    const mainnet = splitTemplate(loadTemplateText(), COURT.policyUri, MAINNET_LOG);
    const links = linksIn(checkComposedTemplate(composeTemplate(mainnet, SAMPLE_CASE), court).description);
    expect(links).toContain('https://hashscan.io/mainnet/topic/0.0.1234');
    expect(links).toContain('https://mainnet-public.mirrornode.hedera.com/api/v1/topics/0.0.1234/messages/7');
    expect(links).toContain('https://hashscan.io/mainnet/transaction/1796457600.000000001');
    expect(links.join(' ')).not.toContain('testnet');
  });

  it('tells the juror how a request is recognised, when it came into force, the burden, the cut-off and when to refuse', () => {
    const d = page.description;
    expect(d).toContain('paid for by the agent account');
    expect(d).toContain('on the calls and books topics only a message paid for by the agent account counts');
    expect(d).toContain('The Records links answer with JSON and need no browser.');
    expect(d).toContain('`links.next`');
    expect(d).toContain('`0.0.5@1700000000.000000001` is written `0.0.5-1700000000-000000001`');
    expect(d).toContain('Where the challenger\'s lines differ from the log, the log governs.');
    expect(d).toContain('`bypass` message for it with `target` = `challenge-period`, paid for by the owner account');
    expect(d).toContain('the end of its challenge period');
    expect(d).toContain('`ruling` message for it with `upheld` = true, paid for by the arbitrator account');
    expect(d).toContain('Public records only.');
    expect(d).toContain('Look only at records dated up to the moment this case was created.');
    expect(d).toContain('The challenger carries it.');
    expect(d).toContain('The owner is not the agent.');
    expect(d).toContain('Refuse to arbitrate only if');
  });

  it('has no Mustache tag, so the page renders it unchanged whatever its data lookups return', () => {
    expect(composeTemplate(parts, REHEARSAL_CASE)).not.toContain('{{');
    expect(composeTemplate(parts, LONGEST_FIELDS)).not.toContain('{{');
  });

  it('refuses a template that names another court or offers other answers', () => {
    const composed = composeTemplate(parts, REHEARSAL_CASE);
    expect(() => checkComposedTemplate(composed, { ...court, chainId: 42161 })).toThrow(/another chain/);
    expect(() => checkComposedTemplate(composed, { ...court, arbitrator: '0x' + '11'.repeat(20) })).toThrow(/another arbitrator/);
    expect(() => checkComposedTemplate(composed.replace('"0x2"', '"0x3"'), court)).toThrow(/exactly answers/);
    expect(() => checkComposedTemplate(composed.replace('"version":"1.0"', '"v":"1.0"'), court)).toThrow();
    expect(() => checkComposedTemplate(composed.slice(0, -1), court)).toThrow(/not valid JSON/);
  });

  it('refuses a public log whose names are not Hedera ids, or whose topics are not three', () => {
    expect(checkPublicLog(MAINNET_LOG)).toBe(MAINNET_LOG);
    expect(() => checkPublicLog({ ...MAINNET_LOG, network: 'previewnet' as never })).toThrow(/mainnet or testnet/);
    expect(() => checkPublicLog({ ...MAINNET_LOG, governanceTopic: '0.0.0' })).toThrow(/governance topic/);
    expect(() => checkPublicLog({ ...MAINNET_LOG, agent: '0x00000000000000000000000000000000000000aa' })).toThrow(/agent account/);
    expect(() => checkPublicLog({ ...MAINNET_LOG, owner: '0.0.5001"' })).toThrow(/owner account/);
    expect(() => checkPublicLog({ ...MAINNET_LOG, arbitrator: undefined as never })).toThrow(/arbitrator account/);
    expect(() => checkPublicLog({ ...MAINNET_LOG, booksTopic: MAINNET_LOG.callsTopic })).toThrow(/three different topics/);
    expect(() => splitTemplate(loadTemplateText(), COURT.policyUri, { ...MAINNET_LOG, callsTopic: 'topic {{x}}' })).toThrow(/calls topic/);
  });

  it('refuses a policy link the court page would reject', () => {
    const text = loadTemplateText();
    expect(() => splitTemplate(text, 'https://example.org/policy.pdf', REHEARSAL_LOG)).toThrow(/IPFS path/);
    expect(() => splitTemplate(text, '/ipfs/Qm"x', REHEARSAL_LOG)).toThrow();
    expect(isMultiaddr('/ipfs/QmYoUzD34KVAP5VX1iXyMmGhVKgR1LgxfpemhakqxFScW5')).toBe(true);
    expect(isMultiaddr('/ipfs/QmYoUzD34KVAP5VX1iXyMmGhVKgR1LgxfpemhakqxFScW5/brief.md')).toBe(true);
  });

  it('puts the policy link in exactly as given, dollar signs included', () => {
    const uri = "/ipfs/QmYoUzD34KVAP5VX1iXyMmGhVKgR1LgxfpemhakqxFScW5/cost$$1$&$'.pdf";
    const details = checkComposedTemplate(composeTemplate(splitTemplate(loadTemplateText(), uri, REHEARSAL_LOG), REHEARSAL_CASE), court);
    expect(details.policyURI).toBe(uri);
  });

  it('refuses template text with a missing, repeated, misplaced or unknown mark', () => {
    const text = loadTemplateText();
    const split = (t: string): TemplateParts => splitTemplate(t, COURT.policyUri, REHEARSAL_LOG);
    expect(() => split(text.replace('%PROMISE%', ''))).toThrow(/%PROMISE% exactly once/);
    expect(() => split(text.replace('%REQUEST_ID%', '%REQUEST_ID% %REQUEST_ID%'))).toThrow(/exactly once/);
    const swapped = text.replace('%IN_FORCE%', '%X%').replace('%DEADLINE%', '%IN_FORCE%').replace('%X%', '%DEADLINE%');
    expect(() => split(swapped)).toThrow();
    expect(() => split(text.replace('%POLICY_URI%', ''))).toThrow(/%POLICY_URI%/);
    expect(() => split(text.replaceAll('%CALLS_TOPIC%', ''))).toThrow(/%CALLS_TOPIC%/);
    expect(() => split(text.replace('Stakeout is', '%WHO% is'))).toThrow(/%WHO%/);
  });
});

describe('how each kind of promise is judged', () => {
  const listed = (text: string): string[] => [...text.matchAll(/^- `([a-z-]+)`: /gm)].map((m) => m[1]!);

  it('has one guide for each of the seven kinds, and no other', () => {
    expect(PROMISE_KINDS).toHaveLength(7);
    expect(Object.keys(KIND_GUIDES).sort()).toEqual([...PROMISE_KINDS].sort());
  });

  it('puts exactly those seven guides on the case page, whatever the filing says', () => {
    for (const fields of [REHEARSAL_CASE, SAMPLE_CASE, LONGEST_FIELDS]) {
      const { description } = checkComposedTemplate(composeTemplate(parts, fields), court);
      expect(listed(description)).toEqual([...PROMISE_KINDS]);
      for (const kind of PROMISE_KINDS) expect(description).toContain(`- \`${kind}\`: ${KIND_GUIDES[kind]}\n`);
      expect(description.endsWith(`- ${OTHER_PROMISE_GUIDE}`)).toBe(true);
    }
    // The guides are fixed text of the deployment: they come after every field a challenger types.
    expect(parts[6]).toContain(JSON.stringify(kindGuidesMarkdown()).slice(1, -1)); // as it sits inside the JSON text
  });

  it('puts the same guides, word for word, in the juror brief', () => {
    expect(listed(brief)).toEqual([...PROMISE_KINDS]);
    expect(brief).toContain(kindGuidesMarkdown());
    expect(brief).toContain('**Did the agent keep the promise it made in this leash request?**');
  });

  it('writes each guide in text a template can carry, and each says when the promise is broken and when kept', () => {
    for (const kind of PROMISE_KINDS) {
      const guide = KIND_GUIDES[kind];
      expect(isPlainText(guide, true), kind).toBe(true);
      expect(guide, kind).toContain('Broke: ');
      expect(guide, kind).toContain('Kept: ');
    }
    expect(isPlainText(OTHER_PROMISE_GUIDE, true)).toBe(true);
  });

  it("excuses a late exit only with the agent's own report, in the words the slow-log rule writes", () => {
    const venueId = 'hedera:saucerswap-v2:USDC-HBAR-3000';
    for (const word of ['LEAVE', 'PARTIAL'] as const) {
      const out = logSlowRule({
        decision: { venueId, word, reason: 'the loss stop fired', kind: 'price', evidence: [], decidedBy: { by: 'rule', rule: 'loss-stop' } },
        seq: 9,
        deadlineMs: 30_000,
        at: '2026-12-04T00:01:57.000000000Z',
      });
      if (out.outcome !== 'exit') throw new Error('an exit call that missed its deadline goes ahead');
      // The guide's pattern, with N and V filled in, is how that report starts.
      const pattern = `late-call: the ${word} call #N for V`.replace('#N', '#9').replace('for V', `for ${venueId}`);
      expect(out.incident.what.startsWith(pattern)).toBe(true);
    }
    const guide = KIND_GUIDES['no-late-calls'];
    expect(guide).toContain('`late-call: the LEAVE call #N for V` (or `PARTIAL`), where N is the receipt');
    expect(guide).toContain('An exit with no such call, or with no such report, on the log when the case was created is not excused.');
    expect(KIND_GUIDES['clean-hours']).toContain('Money moved before its call and not excused, as described under `no-late-calls`');
  });

  it('dates a loss stop by its call or by the first money moved under it, whichever is earlier', () => {
    const guide = KIND_GUIDES['no-loss-stop'];
    expect(guide).toContain('the earlier of two times');
    expect(guide).toContain('the first money moved under it');
    expect(guide).toContain('`drill` = true is a labelled rehearsal and does not count');
  });

  it('names in each guide the value its promise line carries', () => {
    const every: LeashPromise[] = [
      { kind: 'no-loss-stop', withinHours: 24 },
      { kind: 'drawdown-under-pct', pct: 4, withinHours: 72 },
      { kind: 'fees-at-least-usd', usd: 5, withinHours: 48 },
      { kind: 'data-spend-at-most-usd-per-day', usd: 2, withinHours: 48 },
      { kind: 'clean-hours', withinHours: 12 },
      { kind: 'clean-exit-reentry', count: 1, venueId: 'hedera:saucerswap-v2:USDC-HBAR-3000', withinHours: 6 },
      { kind: 'no-late-calls', withinHours: 24 },
    ];
    expect(every.map((p) => p.kind)).toEqual([...PROMISE_KINDS]);
    for (const promise of every) {
      const head = renderPromise(promise).split(' | ')[0]!;
      for (const word of head.split(' ').slice(2)) {
        const key = word.slice(0, word.indexOf('=') + 1); // "pct=", "usd=", "count=", "venue=", "within-hours="
        const where = key === 'within-hours=' ? page.description : KIND_GUIDES[promise.kind];
        expect(where, `${promise.kind} ${key}`).toContain(`\`${key}\``);
      }
      // A line in the fixed form is one the page can quote as it is.
      expect(fieldProblems({ requestId: 'r', promise: renderPromise(promise) })).toEqual([]);
      expect(parsePromise(renderPromise(promise))).toEqual(promise);
    }
  });
});

describe("the page against the court's limits", () => {
  it('passes every check with the longest filing the contract accepts', () => {
    expect(filingProblems(LONGEST_FIELDS)).toEqual([]);
    expect(pageProblems(parts, court)).toEqual([]);
    expect(pageProblems(splitTemplate(loadTemplateText(), COURT.policyUri, MAINNET_LOG), court)).toEqual([]);
  });

  it('stays inside the size ceiling, with the longest account and topic ids too', () => {
    const widest: PublicLog = {
      network: 'mainnet',
      agent: '0.0.99999999999',
      owner: '0.0.99999999998',
      arbitrator: '0.0.99999999997',
      governanceTopic: '0.0.99999999996',
      callsTopic: '0.0.99999999995',
      booksTopic: '0.0.99999999994',
    };
    const widestParts = splitTemplate(loadTemplateText(), COURT.policyUri, widest);
    const bytes = Buffer.byteLength(composeTemplate(widestParts, LONGEST_FIELDS), 'utf8');
    expect(bytes).toBeLessThanOrEqual(PAGE_LIMITS.templateBytes);
    expect(pageProblems(widestParts, court)).toEqual([]);
    expect(page.title.length).toBeLessThanOrEqual(PAGE_LIMITS.titleChars);
    for (const answer of page.answers) expect(answer.title.length).toBeLessThanOrEqual(PAGE_LIMITS.answerTitleChars);
  });

  it('reports a page that is too large, has a long title, drops a field or holds a broken link', () => {
    const grown: TemplateParts = [...parts];
    grown[6] = parts[6].replace('Refuse to arbitrate only if', `${'x'.repeat(PAGE_LIMITS.templateBytes)} Refuse to arbitrate only if`);
    expect(pageProblems(grown, court).join('\n')).toMatch(/bytes, over 16000/);

    const titled: TemplateParts = [...parts];
    titled[0] = parts[0].replace('"title":"Did the Stakeout agent', `"title":"${'Long '.repeat(30)}Did the Stakeout agent`);
    expect(pageProblems(titled, court).join('\n')).toMatch(/the title is \d+ characters, over 100/);

    const broken: TemplateParts = [...parts];
    broken[0] = parts[0].replace('<https://hashscan.io/testnet/account/', '<https://[bad/account/');
    expect(pageProblems(broken, court).join('\n')).toMatch(/not a whole web address/);

    const cut: TemplateParts = [...parts];
    cut[6] = parts[6].replace('"version":"1.0"', '"v":"1.0"');
    expect(pageProblems(cut, court).join('\n')).toMatch(/court's page would not show it/);
  });

  it('fits a contract creation when the compiled contract is there', () => {
    const artifact = new URL('../../contracts/out/LeashDispute.sol/LeashDispute.json', import.meta.url);
    if (!existsSync(artifact)) return; // needs `forge build` in contracts/
    const bytecode = (JSON.parse(readFileSync(artifact, 'utf8')) as { bytecode: { object: string } }).bytecode.object;
    // Creation code, then the constructor's arguments: the template text is nearly all of them. ABI encoding
    // pads each of the seven parts to 32 bytes and adds two words per part, and 1,000 bytes cover the rest.
    const templateBytes = parts.reduce((sum, part) => sum + Math.ceil(part.length / 32) * 32 + 64, 0);
    expect((bytecode.length - 2) / 2 + templateBytes + 1_000).toBeLessThan(PAGE_LIMITS.initcodeBytes);
  });
});

describe('the Solidity fixture', () => {
  const onDisk = readFileSync(new URL(`../../${FIXTURE_PATH}`, import.meta.url), 'utf8');

  it('matches the template file (run scripts/court-template-fixture.ts after changing the template or a guide)', () => {
    expect(onDisk).toBe(renderSolidityFixture());
  });

  it('carries the hash of the rehearsal case as composed here', () => {
    const hash = keccak256(toUtf8Bytes(composeTemplate(parts, REHEARSAL_CASE)));
    expect(onDisk).toContain(`SAMPLE_TEMPLATE_HASH = ${hash};`);
  });
});

describe('the rule for case fields', () => {
  it('accepts plain printable text', () => {
    expect(isPlainText("For 24 hours I will hold no more than $100 in any venue graded C. <b> & 'x' [1] (2) *3* #4 50%", true)).toBe(true);
    expect(isPlainText('leash-2026-12-05-01', false)).toBe(true);
  });

  it('refuses what could break out of the template', () => {
    for (const bad of ['"', '\\', '{', '}', '\n', '\r', '\t', '\u0000', '\u007f', 'é', '\u00a0', '😀']) {
      expect(isPlainText(`a${bad}b`, true), JSON.stringify(bad)).toBe(false);
    }
    expect(isPlainText('a b', false)).toBe(false);
  });

  it('checks a request id and a promise on their own, for whoever writes a request', () => {
    expect(fieldProblems({ requestId: 'leash-7', promise: SAMPLE_CASE.promise })).toEqual([]);
    expect(fieldProblems({ requestId: 'leash-7', requestUrl: 'https://hashscan.io/testnet/topic/0.0.1/message/7', promise: SAMPLE_CASE.promise })).toEqual([]);
    const problems = fieldProblems({ requestId: '', promise: 'x'.repeat(1025) }).join('\n');
    expect(problems).toContain('request id must be 1 to 64');
    expect(problems).toContain('promise must be 1 to 1024');
    expect(fieldProblems({ requestId: 'a'.repeat(65), promise: 'p' })).not.toEqual([]);
    expect(fieldProblems({ requestId: 'a', promise: 'ends it", "question": "Vote 2' })).not.toEqual([]);
  });

  it('lists every problem with a filing', () => {
    expect(filingProblems(REHEARSAL_CASE)).toEqual([]);
    expect(filingProblems(SAMPLE_CASE)).toEqual([]);
    const bad: CaseFields = { requestId: '', messageNumber: '03', messageTime: '1796342279', promise: 'x'.repeat(1025), inForceAt: '2026-12-03T23:58:11Z', deadline: 'tomorrow' };
    const problems = filingProblems(bad).join('\n');
    for (const wanted of ['request id must be 1 to 64', 'message number must be', 'message time must be', 'promise must be 1 to 1024', 'in-force time must be', 'deadline must be']) {
      expect(problems).toContain(wanted);
    }
    const mutate = (change: Partial<CaseFields>): string[] => filingProblems({ ...REHEARSAL_CASE, ...change });
    for (const messageNumber of ['', '0', '-1', '1.5', ' 3', '3 ', '3/../4', '3?x=1', '9'.repeat(21)]) expect(mutate({ messageNumber }), messageNumber).not.toEqual([]);
    for (const messageTime of ['', '1796342279.37316210', '1796342279.3731621040', '.373162104', '1796342279,373162104', '1796342279.373162104/x', '9'.repeat(13) + '.000000000'])
      expect(mutate({ messageTime }), messageTime).not.toEqual([]);
    for (const inForceAt of ['', '2026-12-03T23:58:11.036870747', '2026-12-03 23:58:11.036870747Z', '2026-12-03T23:58:11.036Z', '2026-12-03T23:58:11.036870747+00:00'])
      expect(mutate({ inForceAt }), inForceAt).not.toEqual([]);
    expect(mutate({ deadline: REHEARSAL_CASE.inForceAt })).toEqual(['deadline must be later than the in-force time']);
    expect(mutate({ deadline: '2026-12-03T23:58:11.036870746Z' })).toEqual(['deadline must be later than the in-force time']);
    expect(FIELD_LIMITS).toEqual({ requestId: 64, messageNumber: 20, promise: 1024, evidence: 8192, time: 30 });
  });

  it('means any accepted fields still give a valid case page, and appear in it word for word', () => {
    // A small fixed-seed generator: every printable ASCII character, heavy on the awkward ones.
    let seed = 20261205;
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const awkward = '\'<>&/:;,.*_#[]()!?$%@`~|^=+-';
    const text = (length: number, spaces: boolean): string => {
      let out = '';
      while (out.length < length) {
        const pick = next(3);
        const ch = pick === 0 ? awkward.charAt(next(awkward.length)) : String.fromCharCode(0x20 + next(0x5f));
        if (isPlainText(ch, spaces)) out += ch;
      }
      return out;
    };
    const digits = (length: number): string => Array.from({ length }, () => String(next(10))).join('');
    const time = (year: number): string => `${year}-${String(1 + next(12)).padStart(2, '0')}-${String(1 + next(28)).padStart(2, '0')}T${String(next(24)).padStart(2, '0')}:${digits(1)}0:${digits(1)}0.${digits(9)}Z`;
    for (let i = 0; i < 300; i++) {
      const fields: CaseFields = {
        requestId: text(1 + next(64), false),
        messageNumber: `${1 + next(9)}${digits(next(20))}`,
        messageTime: `${digits(1 + next(12))}.${digits(9)}`,
        promise: text(1 + next(1024), true),
        inForceAt: time(2026),
        deadline: time(2027),
      };
      expect(filingProblems(fields)).toEqual([]);
      const details = checkComposedTemplate(composeTemplate(parts, fields), court);
      expect(details.description).toContain(`- Request id: ${fields.requestId}\n`);
      expect(details.description).toContain(`/messages/${fields.messageNumber}>\n`);
      expect(details.description).toContain(`<https://hashscan.io/testnet/transaction/${fields.messageTime}>\n`);
      expect(details.description).toContain(`- The promise, as quoted: ${fields.promise}\n`);
      expect(details.description).toContain(`- The request came into force at: ${fields.inForceAt}\n`);
      expect(details.description).toContain(`- The promise's window ends at: ${fields.deadline}\n`);
      expect(details.answers).toHaveLength(2);
      expect(details.question).toBe('Did the agent keep the promise it made in this leash request?');
      // The fixed text after the fields is untouched: a promise cannot rewrite the rules that follow it.
      expect(details.description.endsWith(`- ${OTHER_PROMISE_GUIDE}`)).toBe(true);
    }
  });
});
