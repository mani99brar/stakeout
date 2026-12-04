// One process per key: the lock file in the data folder.
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KeyLock, KeyLockRefused, lockFile } from '../../src/app/lock.js';

const fresh = (): string => lockFile(mkdtempSync(join(tmpdir(), 'stakeout-lock-')), 'testnet', '0.0.5001');

describe('the lock on a key', () => {
  it('is taken by the first process and given back when it ends', () => {
    const path = fresh();
    const lock = KeyLock.take(path);
    expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.pid);
    lock.release();
    expect(existsSync(path)).toBe(false);
  });

  it('refuses a second process while the first one runs', () => {
    const path = fresh();
    writeFileSync(path, JSON.stringify({ pid: process.ppid, host: hostname(), since: '2026-12-04T00:00:00.000Z' }));
    expect(() => KeyLock.take(path)).toThrow(KeyLockRefused);
    expect(() => KeyLock.take(path)).toThrow(/already signs with this key/);
  });

  it('is taken over from a process that died', () => {
    const path = fresh();
    writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname(), since: '2026-12-04T00:00:00.000Z' }));
    KeyLock.take(path);
    expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.pid);
  });

  it('is refused when another machine wrote it, since this one cannot tell whether that process runs', () => {
    const path = fresh();
    writeFileSync(path, JSON.stringify({ pid: 4242, host: `${hostname()}-elsewhere`, since: '2026-12-04T00:00:00.000Z' }));
    expect(() => KeyLock.take(path)).toThrow(/cannot tell whether it still runs/);
  });

  it('is named for the network and the account, so a testnet agent and a mainnet agent do not block each other', () => {
    expect(lockFile('/d', 'testnet', '0.0.1')).not.toBe(lockFile('/d', 'mainnet', '0.0.1'));
  });
});
