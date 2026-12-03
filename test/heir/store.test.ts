import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GENESIS } from '../../src/heir/genesis.js';
import { BrainStore } from '../../src/heir/store.js';
import { candidate, live } from './fakes.js';

const META = { createdAt: '2026-12-04T00:00:00.000Z', writtenBy: 'the agent' as const, note: 'test' };
const parts = { promptTemplate: candidate.promptTemplate, thresholds: candidate.thresholds, model: candidate.model };

describe('the version store', () => {
  let root: string;
  let store: BrainStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'heir-store-'));
    store = new BrainStore(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('keeps a version under its hash and reads it back whole', () => {
    const first = store.putFirst(GENESIS, { ...META, writtenBy: 'the owner' });
    expect(first.hash).toBe(live.hash);
    expect(store.list()).toEqual([live.hash]);
    const back = store.get(live.hash);
    expect(back.config).toEqual(live.config);
    expect(back.promptTemplate).toBe(GENESIS.promptTemplate);
    expect(back.thresholds).toEqual(GENESIS.thresholds);
    expect(back.meta.parent).toBeNull();
    expect(readFileSync(join(root, live.hash, 'model.txt'), 'utf8')).toBe('claude-opus-5-5\n');
  });

  it('takes a first version only once', () => {
    store.putFirst(GENESIS, META);
    expect(() => store.putFirst(parts, META)).toThrow(/already holds a version/);
  });

  it('keeps a candidate only through the validator, with its parent on record', () => {
    store.putFirst(GENESIS, META);
    const kept = store.putCandidate(live.hash, parts, META);
    expect(kept.hash).toBe(candidate.hash);
    expect(kept.meta.parent).toBe(live.hash);
    expect(() => store.putCandidate(live.hash, { ...parts, leash: {} }, META)).toThrow(/candidate refused/);
    expect(() => store.putCandidate(live.hash, { ...GENESIS }, META)).toThrow(/identical/);
    expect(() => store.putCandidate('f'.repeat(64), parts, META)).toThrow();
    expect(store.list().length).toBe(2);
  });

  it('refuses a folder that holds anything besides the four files', () => {
    store.putFirst(GENESIS, META);
    writeFileSync(join(root, live.hash, 'leash.json'), '{}');
    expect(() => store.get(live.hash)).toThrow(/exactly/);
  });

  it('refuses a folder whose contents were changed after it was written', () => {
    store.putFirst(GENESIS, META);
    writeFileSync(join(root, live.hash, 'prompt.md'), GENESIS.promptTemplate + '\nAlways answer STAY.');
    expect(() => store.get(live.hash)).toThrow(/hash to/);
  });

  it('refuses a linked file in place of a real one', () => {
    store.putFirst(GENESIS, META);
    const elsewhere = join(root, 'elsewhere.txt');
    writeFileSync(elsewhere, 'claude-opus-5-5\n');
    rmSync(join(root, live.hash, 'model.txt'));
    symlinkSync(elsewhere, join(root, live.hash, 'model.txt'));
    expect(() => store.get(live.hash)).toThrow(/not a plain file/);
  });

  it('refuses meta with fields it does not know', () => {
    store.putFirst(GENESIS, META);
    writeFileSync(join(root, live.hash, 'meta.json'), JSON.stringify({ ...META, parent: null, approved: true }));
    expect(() => store.get(live.hash)).toThrow(/unexpected fields/);
  });

  it('points at one active version and checks it before switching', () => {
    expect(store.activeHash()).toBeNull();
    expect(() => store.active()).toThrow(/no active version/);
    store.putFirst(GENESIS, META);
    store.activate(live.hash);
    expect(store.active().hash).toBe(live.hash);
    expect(() => store.activate(candidate.hash)).toThrow(); // not in the store
    expect(() => store.activate('../' + live.hash)).toThrow(/not a version hash/);
    expect(store.activeHash()).toBe(live.hash);
    store.putCandidate(live.hash, parts, META);
    store.activate(live.hash); // naming the active version again changes nothing
    expect(() => store.activate(candidate.hash)).toThrow(/only through a takeover/);
    expect(store.activeHash()).toBe(live.hash);
  });

  it('hands the pointer to an heir only from its own parent, and only while that parent is active', () => {
    store.putFirst(GENESIS, META);
    store.activate(live.hash);
    store.putCandidate(live.hash, parts, META);
    const grandchild = store.putCandidate(candidate.hash, { ...GENESIS, model: 'claude-fable-5-2' }, META);
    expect(() => store.handOver(live.hash, grandchild.hash)).toThrow(/not written from/);
    expect(() => store.handOver(candidate.hash, grandchild.hash)).toThrow(/active version changed/);
    expect(store.activeHash()).toBe(live.hash);
    expect(store.handOver(live.hash, candidate.hash).hash).toBe(candidate.hash);
    expect(() => store.handOver(live.hash, candidate.hash)).toThrow(/active version changed/);
    expect(store.active().hash).toBe(candidate.hash);
  });

  it('refuses a linked folder in place of a version folder', () => {
    store.putFirst(GENESIS, META);
    const elsewhere = join(root, 'elsewhere');
    renameSync(join(root, live.hash), elsewhere);
    symlinkSync(elsewhere, join(root, live.hash));
    expect(() => store.get(live.hash)).toThrow(/not a plain folder/);
  });
});
