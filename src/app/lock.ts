// One process signs with one key. Two agents on one account would each think they hold the book: both
// could enter, both could sell. A lock file in the data folder, named for the network and the account,
// stops a second process at start. A lock left by a process that died is taken over; one held by a live
// process, or written on another machine, is refused.
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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
      // Written in full to a file of this process's own first, then linked into place in one step: another
      // process never sees the lock half written, and the link fails if a lock is already there.
      const draft = `${path}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(draft, JSON.stringify({ pid: process.pid, host: hostname(), since: now().toISOString() } satisfies LockLine) + '\n', { flag: 'wx' });
        linkSync(draft, path);
        return new KeyLock(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      } finally {
        try {
          unlinkSync(draft);
        } catch {
          // Never written.
        }
      }
      let text = '';
      let held: Partial<LockLine> = {};
      try {
        text = readFileSync(path, 'utf8');
        held = JSON.parse(text) as Partial<LockLine>;
      } catch {
        // Unreadable: left by an older version that wrote the lock in two steps and died between them. Taken over below.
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
      // The process that held it is gone: take it over, unless another process already did.
      try {
        if (readFileSync(path, 'utf8') === text) unlinkSync(path);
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
