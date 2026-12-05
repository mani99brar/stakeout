// The price series only keeps score. A line of its file cut short (a full disk, a power cut) is dropped and the
// file written again with the good lines, and no problem with the file stops the money rules that follow it.
import { appendFileSync, chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENTER, makeHarness, type Harness } from './harness.js';

async function entered(): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n });
  await h.signLeash();
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  return h;
}

const seriesFile = (h: Harness): string => join(h.parts.dataDir, 'series.testnet.jsonl');

async function exitOnly(h: Harness): Promise<void> {
  await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
  h.advance(1000);
}

/** Every line of the file reads as a point, and the file ends on a line end. */
function clean(file: string): { points: number } {
  const text = readFileSync(file, 'utf8');
  expect(text.endsWith('\n')).toBe(true);
  const lines = text.split('\n').filter((l) => l !== '');
  for (const l of lines) expect(typeof (JSON.parse(l) as { at: unknown }).at).toBe('string');
  return { points: lines.length };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a line of the price series cut short', () => {
  it("is dropped and the file written again; the round goes on and the owner's exit-only order is carried out", async () => {
    const h = await entered();
    const file = seriesFile(h);
    const before = clean(file).points;
    // The process stopped half way through an append, and a line that reads as JSON but as no point.
    appendFileSync(file, 'null\n{"at":"2026-12-05T18:0');
    h.restart();
    await exitOnly(h);
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('2 line(s) of series.testnet.jsonl could not be read and are dropped');
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    // The good lines are kept, and this round's point went on a line of its own.
    expect(clean(file).points).toBe(before + 1);
  });

  it('a last line with no line end is ended before the next point is added', async () => {
    const h = await entered();
    const file = seriesFile(h);
    const text = readFileSync(file, 'utf8');
    const last = text.trimEnd().split('\n').at(-1)!;
    // The append stopped just before its line end: the line reads, the next append would join onto it.
    appendFileSync(file, last.replace(/"at":"[^"]+"/, `"at":"${new Date(h.now().getTime() - 1000).toISOString()}"`));
    const before = readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').length;
    h.restart();
    h.drill('B');
    const report = await h.round();
    expect(clean(file).points).toBe(before + 1);
    expect(report.notes.join('\n')).toContain('the last line of series.testnet.jsonl has no line end');
  });

  it.skipIf(process.getuid?.() === 0)('after an append that failed, the file is read again before the next point, so that point never joins a cut line', async () => {
    const h = await entered();
    const file = seriesFile(h);
    // What a full disk leaves: part of a line, and an append that fails. The same process goes on.
    appendFileSync(file, '{"at":"2026-12-05T18:');
    chmodSync(file, 0o444);
    h.drill('B');
    const failed = await h.round();
    expect(failed.notes.join('\n')).toContain('the price series could not be kept this round');
    // Space is freed.
    chmodSync(file, 0o644);
    h.drill('B');
    const next = await h.round();
    expect([...failed.notes, ...next.notes].join('\n')).toContain('1 line(s) of series.testnet.jsonl could not be read and are dropped');
    clean(file);
  });
});

describe('a problem with the price series file', () => {
  it("does not stop the round: the owner's exit-only order is carried out", async () => {
    const h = await entered();
    vi.spyOn(h.agent.upkeep, 'keepScore').mockRejectedValue(new Error('ENOSPC: no space left on device, write'));
    await exitOnly(h);
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('the price series could not be kept this round (ENOSPC: no space left on device, write); the round goes on');
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
  });
});
