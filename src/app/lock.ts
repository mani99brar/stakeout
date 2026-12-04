// One process signs with one key. Two agents on one account would each think they hold the book: both
// could enter, both could sell. A lock file in the data folder, named for the network and the account,
// stops a second process at start. A lock left by a process that died is taken over; one held by a live
// process, or written on another machine, is refused.
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

export class KeyLockRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyLockRefused';
  }
}

interface LockLine {
  pid: number;
  host: string;
  since: string;
}

export function lockFile(dataDir: string, network: string, account: string): string {
  return join(dataDir, `agent.${network}.${account}.lock`);
}

/** True when a process with this id runs on this machine. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it runs, under another user.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class KeyLock {
  private released = false;

  private constructor(readonly path: string) {}

  /** Takes the lock, or throws KeyLockRefused naming the process that holds it. */
  static take(path: string, now: () => Date = () => new Date()): KeyLock {
    mkdirSync(dirname(path), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, 'wx');
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), since: now().toISOString() } satisfies LockLine) + '\n');
        } finally {
          closeSync(fd);
        }
        return new KeyLock(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      let held: Partial<LockLine> = {};
      try {
        held = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockLine>;
      } catch {
        // Unreadable: written half way by a process that died while writing it. Taken over below.
      }
      if (typeof held.pid === 'number') {
        if (held.host !== undefined && held.host !== hostname()) {
          throw new KeyLockRefused(`${path} was written by process ${held.pid} on ${held.host} at ${held.since}; this machine cannot tell whether it still runs. Delete the file only when sure no other agent signs with this key`);
        }
        if (held.pid === process.pid) return new KeyLock(path);
        if (alive(held.pid)) {
          throw new KeyLockRefused(`another agent (process ${held.pid}, since ${held.since}) already signs with this key; stop it first`);
        }
      }
      // The process that held it is gone: take it over.
      try {
        unlinkSync(path);
      } catch {
        // Another process took it over first; the next attempt says so.
      }
    }
    throw new KeyLockRefused(`${path} could not be taken; another process may be starting with this key`);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      const held = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<LockLine>;
      if (held.pid === process.pid) unlinkSync(this.path);
    } catch {
      // Already gone.
    }
  }
}
