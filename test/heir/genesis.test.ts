import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GENESIS } from '../../src/heir/genesis.js';
import { ANSWER_RULES, promptFor, situationOf } from '../../src/heir/render.js';
import { BrainStore } from '../../src/heir/store.js';
import { ALLOWED_MODELS, checkModel, checkTemplate, checkThresholds, makeVersion } from '../../src/heir/version.js';
import { inputAt, live } from './fakes.js';

describe('the first version', () => {
  it('passes the same checks as any heir', () => {
    expect(checkTemplate(GENESIS.promptTemplate)).toEqual([]);
    expect(checkThresholds(GENESIS.thresholds)).toEqual([]);
    expect(checkModel(GENESIS.model)).toEqual([]);
    expect(ALLOWED_MODELS).toContain(GENESIS.model);
  });

  it('is the version kept in brains/, byte for byte', () => {
    const store = new BrainStore(resolve(import.meta.dirname, '../../brains'));
    const first = makeVersion(GENESIS);
    expect(store.list()).toContain(first.hash);
    const kept = store.get(first.hash);
    expect(kept.config).toEqual(first.config);
    expect(kept.meta.parent).toBeNull();
    // Every version in the store must read back clean, and the pointer must name one of them.
    for (const hash of store.list()) expect(store.get(hash).hash).toBe(hash);
    expect(store.list()).toContain(store.activeHash());
  });

  it('renders into a prompt that carries the policy verbatim and the fixed answer rules', () => {
    const input = inputAt('2026-12-04T10:00:00Z');
    const prompt = promptFor(live, input);
    expect(prompt).toContain(`<policy>\n${input.policy}\n</policy>`);
    expect(prompt).toContain(ANSWER_RULES);
    expect(prompt).toContain('"reenterAfterHours": 24');
    expect(prompt).toContain('{"$bigint":"250000000"}');
    expect(situationOf(input)).not.toContain(input.policy);
  });
});
