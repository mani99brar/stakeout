import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderPrompt } from '../../src/brain/prompt.js';
import { BRAINS_DIR, loadActiveJudgement } from '../../src/heir/active.js';
import { DEFAULT_MODEL, GENESIS } from '../../src/heir/genesis.js';
import { BrainStore } from '../../src/heir/store.js';
import { ALLOWED_MODELS, checkModel, checkTemplate, checkThresholds, makeVersion } from '../../src/heir/version.js';
import { DEFAULT_THRESHOLDS } from '../../src/profile/thresholds.js';
import { inputAt, live } from './fakes.js';

const repo = (path: string): string => resolve(import.meta.dirname, '../..', path);

describe('the first version', () => {
  it('is made from src/brain/prompt.md, the default thresholds of the grading and the default model, and nothing else', () => {
    expect(GENESIS.promptTemplate).toBe(readFileSync(repo('src/brain/prompt.md'), 'utf8'));
    expect(GENESIS.thresholds).toEqual(JSON.parse(readFileSync(repo('src/profile/thresholds.default.json'), 'utf8')));
    expect(GENESIS.thresholds).toEqual(DEFAULT_THRESHOLDS);
    expect(GENESIS.model).toBe(DEFAULT_MODEL);
    expect(Object.keys(GENESIS).sort()).toEqual(['model', 'promptTemplate', 'thresholds']);
  });

  it('passes the same checks as any heir', () => {
    expect(checkTemplate(GENESIS.promptTemplate)).toEqual([]);
    expect(checkThresholds(GENESIS.thresholds)).toEqual([]);
    expect(checkModel(GENESIS.model)).toEqual([]);
    expect(ALLOWED_MODELS).toContain(GENESIS.model);
  });

  it('is the version kept in brains/, byte for byte', () => {
    const store = new BrainStore(repo('brains'));
    const first = makeVersion(GENESIS);
    expect(store.list()).toContain(first.hash);
    const kept = store.get(first.hash);
    expect(kept.config).toEqual(first.config);
    expect(kept.promptTemplate).toBe(GENESIS.promptTemplate);
    expect(kept.thresholds).toEqual(GENESIS.thresholds);
    expect(kept.meta.parent).toBeNull();
    // Every version in the store must read back clean, and the pointer must name one of them.
    for (const hash of store.list()) expect(store.get(hash).hash).toBe(hash);
    expect(store.list()).toContain(store.activeHash());
  });

  it('renders into a prompt that carries the policy verbatim, its thresholds and the fixed answer rules', () => {
    const input = inputAt('2026-12-04T10:00:00Z');
    const { text, fence } = renderPrompt(live, 'review', input);
    expect(text).toContain(`<<<POLICY ${fence}>>>\n${input.policy}\n<<<END POLICY ${fence}>>>`);
    expect(text).toContain(`"reenterAfterHours": ${GENESIS.thresholds.reenterAfterHours}`);
    expect(text).toContain('exactly one of STAY, PARTIAL, LEAVE, RE-ENTER');
    expect(text).toContain('"amount":"250000000"');
    expect(text.split(input.policy).length).toBe(2); // the policy appears once, outside the records
  });
});

describe('the one loader of the active version', () => {
  it('reads brains/ACTIVE and returns the version with its thresholds, the numbers the grading must use', () => {
    const active = loadActiveJudgement();
    expect(BRAINS_DIR).toBe(repo('brains'));
    expect(active.version.hash).toBe(new BrainStore(repo('brains')).activeHash());
    expect(active.thresholds).toEqual(active.version.thresholds);
    expect(active.version.config).toEqual(makeVersion(active.version).config);
    expect(checkThresholds(active.thresholds)).toEqual([]);
    // While the first version holds the seat, the grading's defaults and the live thresholds are the same
    // numbers. Once an heir has taken over they may differ, and the grading must be given these.
    if (active.version.meta.parent === null) expect(active.thresholds).toEqual(DEFAULT_THRESHOLDS);
  });
});
