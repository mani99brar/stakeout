// The books on the books topic: never more than an hour apart, retried in the next round when a publish
// fails, and each published snapshot kept on disk by its hash so a promise can be checked against it.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ENTER, makeHarness } from './harness.js';

describe('the books on the books topic', () => {
  it('go out a little under every hour, so two records are never more than an hour apart', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    for (let i = 0; i < 3; i++) {
      h.advance(56 * 60_000);
      h.drill('B');
      h.model({});
      await h.round();
    }
    const books = (await h.log.read('books')).filter((e) => e.msg.type === 'books');
    expect(books.length).toBe(4);
    for (let i = 1; i < books.length; i++) {
      const gap = Date.parse(books[i]!.ref.consensusAt) - Date.parse(books[i - 1]!.ref.consensusAt);
      expect(gap).toBeLessThanOrEqual(60 * 60_000);
    }
    const kept = join(h.parts.dataDir, 'books-snapshots', 'testnet');
    expect(existsSync(kept)).toBe(true);
    expect(readdirSync(kept).length).toBe(4);
  });

  it('are tried again in the next round when a publish fails, not an hour later', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    const books = h.parts.books!;
    const real = books.snapshot.bind(books);
    books.snapshot = async () => {
      throw new Error('the disk is full');
    };
    h.model({});
    const failed = await h.round();
    expect(failed.notes.join('\n')).toContain('tried again next round');
    books.snapshot = real;
    h.drill('B');
    await h.round();
    expect((await h.log.read('books')).filter((e) => e.msg.type === 'books')).toHaveLength(1);
  });
});
