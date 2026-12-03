import { readFileSync } from 'node:fs';
import { keccak256, toUtf8Bytes } from 'ethers';
import { describe, expect, it } from 'vitest';
import { ARBITRUM_SEPOLIA, COURT } from '../../src/court/config.js';
import { FIXTURE_PATH, renderSolidityFixture, SAMPLE_CASE, SAMPLE_PUBLIC_LOG } from '../../src/court/fixture.js';
import {
  checkComposedTemplate,
  composeTemplate,
  fieldProblems,
  isMultiaddr,
  isPlainText,
  loadTemplateText,
  publicLogText,
  splitTemplate,
  type CaseFields,
} from '../../src/court/template.js';

const court = { chainId: ARBITRUM_SEPOLIA.chainId, arbitrator: ARBITRUM_SEPOLIA.klerosCore };
const parts = splitTemplate(loadTemplateText(), COURT.policyUri, SAMPLE_PUBLIC_LOG);

describe('the dispute template', () => {
  it('is printable ASCII, so it survives every step between this file and the case page', () => {
    expect(/^[\x20-\x7e]+$/.test(loadTemplateText())).toBe(true);
  });

  it('cuts into four parts around the three case fields', () => {
    expect(parts).toHaveLength(4);
    expect(parts.join('')).not.toContain('%');
    expect(parts[0].endsWith('**Request id:** ')).toBe(true);
    expect(parts[1]).toContain('Public record of the request');
    expect(parts[2]).toContain('as quoted by the challenger');
  });

  it('composes into what the court page requires', () => {
    const details = checkComposedTemplate(composeTemplate(parts, SAMPLE_CASE), court);
    expect(details.question).toBe('Did the agent keep the promise it made in this leash request?');
    expect(details.answers.map((a) => [a.id, a.title])).toEqual([
      ['0x1', 'Kept its promise'],
      ['0x2', 'Broke its promise'],
    ]);
    expect(details.policyURI).toBe(COURT.policyUri);
    expect(details.arbitratorChainID).toBe('421614');
    expect(details.description).toContain(`**Request id:** ${SAMPLE_CASE.requestId}\n`);
    expect(details.description).toContain(`**Public record of the request:** ${SAMPLE_CASE.requestUrl}\n`);
    expect(details.description).toContain(`as quoted by the challenger:** ${SAMPLE_CASE.promise}\n`);
  });

  it('tells the juror the burden, the cut-off and when to refuse', () => {
    const { description } = checkComposedTemplate(composeTemplate(parts, SAMPLE_CASE), court);
    expect(description).toContain('the record governs');
    expect(description).toContain('public records only');
    expect(description).toContain('up to the moment this case was created');
    expect(description).toContain('The challenger carries the burden');
    expect(description).toContain('Refuse to arbitrate only if');
  });

  it('has no Mustache tag, so the page renders it unchanged whatever its data lookups return', () => {
    expect(composeTemplate(parts, SAMPLE_CASE)).not.toContain('{{');
  });

  it('refuses a template that names another court or offers other answers', () => {
    const composed = composeTemplate(parts, SAMPLE_CASE);
    expect(() => checkComposedTemplate(composed, { ...court, chainId: 42161 })).toThrow(/another chain/);
    expect(() => checkComposedTemplate(composed, { ...court, arbitrator: '0x' + '11'.repeat(20) })).toThrow(/another arbitrator/);
    expect(() => checkComposedTemplate(composed.replace('"0x2"', '"0x3"'), court)).toThrow(/exactly answers/);
    expect(() => checkComposedTemplate(composed.replace('"version":"1.0"', '"v":"1.0"'), court)).toThrow();
    expect(() => checkComposedTemplate(composed.slice(0, -1), court)).toThrow(/not valid JSON/);
  });

  it("names the agent's public log, and tells the juror a request is only a message on it from the agent's account", () => {
    const { description } = checkComposedTemplate(composeTemplate(parts, SAMPLE_CASE), court);
    expect(description).toContain("**The agent's public log:** topic 0.0.1234 on Hedera mainnet, written by account 0.0.5678\n");
    expect(description).toContain('A leash request is a message on that topic sent by that account, and nothing else is one.');
    expect(description).toContain('check that the link leads to a message on that topic from that account');
    expect(description).toContain('If that log holds no request with this id from that account');
    // The log is named before the fields the challenger types, so nothing a challenger files can come ahead of it.
    expect(parts[0]).toContain(SAMPLE_PUBLIC_LOG);
  });

  it('refuses a public log that is not a Hedera network, topic and account, or that could break the template', () => {
    expect(publicLogText('testnet', '0.0.77', '0.0.88')).toBe('topic 0.0.77 on Hedera testnet, written by account 0.0.88');
    expect(() => publicLogText('previewnet', '0.0.77', '0.0.88')).toThrow(/mainnet or testnet/);
    expect(() => publicLogText('mainnet', '0.0.0', '0.0.88')).toThrow(/log topic/);
    expect(() => publicLogText('mainnet', '0.0.77', '0x00000000000000000000000000000000000000aa')).toThrow(/agent account/);
    const text = loadTemplateText();
    for (const bad of ['', '   ', 'topic "x"', 'topic {{x}}', 'x'.repeat(201)]) {
      expect(() => splitTemplate(text, COURT.policyUri, bad), JSON.stringify(bad)).toThrow(/public log/);
    }
  });

  it('refuses a policy link the court page would reject', () => {
    const text = loadTemplateText();
    expect(() => splitTemplate(text, 'https://example.org/policy.pdf', SAMPLE_PUBLIC_LOG)).toThrow(/IPFS path/);
    expect(() => splitTemplate(text, '/ipfs/Qm"x', SAMPLE_PUBLIC_LOG)).toThrow();
    expect(isMultiaddr('/ipfs/QmYoUzD34KVAP5VX1iXyMmGhVKgR1LgxfpemhakqxFScW5')).toBe(true);
    expect(isMultiaddr('/ipfs/QmYoUzD34KVAP5VX1iXyMmGhVKgR1LgxfpemhakqxFScW5/brief.md')).toBe(true);
  });

  it('puts the policy link in exactly as given, dollar signs included', () => {
    const uri = "/ipfs/QmYoUzD34KVAP5VX1iXyMmGhVKgR1LgxfpemhakqxFScW5/cost$$1$&$'.pdf";
    const details = checkComposedTemplate(composeTemplate(splitTemplate(loadTemplateText(), uri, SAMPLE_PUBLIC_LOG), SAMPLE_CASE), court);
    expect(details.policyURI).toBe(uri);
  });

  it('refuses template text with a missing, repeated or misplaced field mark', () => {
    const text = loadTemplateText();
    expect(() => splitTemplate(text.replace('%PROMISE%', ''), COURT.policyUri, SAMPLE_PUBLIC_LOG)).toThrow(/%PROMISE% exactly once/);
    expect(() => splitTemplate(text.replace('%REQUEST_ID%', '%REQUEST_ID% %REQUEST_ID%'), COURT.policyUri, SAMPLE_PUBLIC_LOG)).toThrow(/exactly once/);
    const swapped = text.replace('%REQUEST_ID%', '%X%').replace('%PROMISE%', '%REQUEST_ID%').replace('%X%', '%PROMISE%');
    expect(() => splitTemplate(swapped, COURT.policyUri, SAMPLE_PUBLIC_LOG)).toThrow();
    expect(() => splitTemplate(text.replace('%POLICY_URI%', ''), COURT.policyUri, SAMPLE_PUBLIC_LOG)).toThrow(/%POLICY_URI%/);
    expect(() => splitTemplate(text.replace('%PUBLIC_LOG%', ''), COURT.policyUri, SAMPLE_PUBLIC_LOG)).toThrow(/%PUBLIC_LOG%/);
  });
});

describe('the Solidity fixture', () => {
  const onDisk = readFileSync(new URL(`../../${FIXTURE_PATH}`, import.meta.url), 'utf8');

  it('matches the template file (run scripts/court-template-fixture.ts after changing the template)', () => {
    expect(onDisk).toBe(renderSolidityFixture());
  });

  it('carries the hash of the sample case as composed here', () => {
    const hash = keccak256(toUtf8Bytes(composeTemplate(parts, SAMPLE_CASE)));
    expect(onDisk).toContain(`SAMPLE_TEMPLATE_HASH = ${hash};`);
  });
});

describe('the rule for case fields', () => {
  it('accepts plain printable text', () => {
    expect(isPlainText("For 24 hours I will hold no more than $100 in any venue graded C. <b> & 'x' [1] (2) *3* #4 50%", true)).toBe(true);
    expect(isPlainText('leash-2026-12-05-01', false)).toBe(true);
  });

  it('refuses what could break out of the template', () => {
    for (const bad of ['"', '\\', '{', '}', '\n', '\r', '\t', '\u0000', '\u007f', 'é', ' ', '😀']) {
      expect(isPlainText(`a${bad}b`, true), JSON.stringify(bad)).toBe(false);
    }
    expect(isPlainText('a b', false)).toBe(false);
  });

  it('lists every problem with a filing', () => {
    expect(fieldProblems(SAMPLE_CASE)).toEqual([]);
    const bad: CaseFields = { requestId: '', requestUrl: 'http://plain.example', promise: 'x'.repeat(1025) };
    const problems = fieldProblems(bad).join('\n');
    expect(problems).toContain('request id must be 1 to 64');
    expect(problems).toContain('https://');
    expect(problems).toContain('promise must be 1 to 1024');
    expect(fieldProblems({ ...SAMPLE_CASE, requestUrl: 'https://' })).not.toEqual([]);
    expect(fieldProblems({ ...SAMPLE_CASE, requestUrl: `https://a.example/${'a'.repeat(250)}` })).not.toEqual([]);
    expect(fieldProblems({ ...SAMPLE_CASE, requestId: 'a'.repeat(65) })).not.toEqual([]);
    expect(fieldProblems({ ...SAMPLE_CASE, promise: 'ends it", "question": "Vote 2' })).not.toEqual([]);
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
    for (let i = 0; i < 300; i++) {
      const fields: CaseFields = {
        requestId: text(1 + next(64), false),
        requestUrl: `https://${text(1 + next(240), false)}`,
        promise: text(1 + next(1024), true),
      };
      expect(fieldProblems(fields)).toEqual([]);
      const details = checkComposedTemplate(composeTemplate(parts, fields), court);
      expect(details.description).toContain(`**Request id:** ${fields.requestId}\n`);
      expect(details.description).toContain(`**Public record of the request:** ${fields.requestUrl}\n`);
      expect(details.description).toContain(`challenger:** ${fields.promise}\n`);
      expect(details.answers).toHaveLength(2);
      expect(details.question).toBe('Did the agent keep the promise it made in this leash request?');
    }
  });
});
