// The record of which calls have already been acted on, kept in a file so that "one call, one move" holds
// across a restart. One JSON object per line, appended and flushed to disk before the method returns:
//   {"v":1,"op":"add","key":"testnet:0.0.7001:12:enter","at":"2027-01-15T08:00:00.000Z"}
//   {"v":1,"op":"delete","key":"testnet:0.0.7001:12:enter","at":"2027-01-15T08:00:02.000Z"}
// The file is only ever appended to, so it is also a plain history of what was tried and what was taken back.
//
// One process writes a ledger file at a time. Keys carry the network and the topic, so one file can serve
// every venue of one agent.
import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DoneLedger } from './action-module.js';

interface Line {
  v: 1;
  op: 'add' | 'delete';
  key: string;
  at: string;
}

function parseLine(text: string): Line | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const line = value as Partial<Line> | null;
  if (!line || typeof line !== 'object' || line.v !== 1 || (line.op !== 'add' && line.op !== 'delete') || typeof line.key !== 'string' || line.key === '') {
    return null;
  }
  return line as Line;
}

export class FileDoneLedger implements DoneLedger {
  private readonly keys = new Set<string>();
  private fd: number | null;

  private constructor(
    readonly path: string,
    private readonly now: () => Date,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    const isNew = !existsSync(path);
    if (!isNew) this.load();
    this.fd = openSync(path, 'a');
    if (isNew) {
      // Make the new file's name durable too, where the platform lets a directory be flushed.
      try {
        const dir = openSync(dirname(path), 'r');
        try {
          fsyncSync(dir);
        } finally {
          closeSync(dir);
        }
      } catch {
        // Not every file system allows it; the lines themselves are still flushed one by one.
      }
    }
  }

  /**
   * Opens the ledger at `path`, creating the file and its folder if they are missing, and reads back every
   * key recorded so far. Throws if a line in the middle of the file cannot be read: a ledger that may have
   * forgotten a move must not be used to allow one.
   */
  static open(path: string, opts: { now?: () => Date } = {}): FileDoneLedger {
    return new FileDoneLedger(path, opts.now ?? (() => new Date()));
  }

  private load(): void {
    const bytes = readFileSync(this.path);
    const text = bytes.toString('utf8');
    const endsClean = text === '' || text.endsWith('\n');
    const pieces = text.split('\n');
    const last = endsClean ? '' : pieces.pop()!;
    pieces.forEach((piece, index) => {
      if (piece.trim() === '') return;
      const line = parseLine(piece);
      if (!line) throw new Error(`done-ledger ${this.path}: line ${index + 1} cannot be read; refusing to guess what was done`);
      this.apply(line);
    });
    if (endsClean) return;
    // The last line has no line end: the process stopped while writing it. A key is written before its send
    // starts, so a half-written "add" belongs to a send that never began, and a half-written "delete" leaves
    // its key spent, which is the careful side. A whole line that only lacks its line end is kept.
    const whole = parseLine(last);
    const keep = whole ? bytes.length : bytes.lastIndexOf(0x0a) + 1; // just past the last complete line
    const fd = openSync(this.path, 'r+');
    try {
      ftruncateSync(fd, keep);
      if (whole) {
        writeSync(fd, '\n', keep);
        this.apply(whole);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private apply(line: Line): void {
    if (line.op === 'add') this.keys.add(line.key);
    else this.keys.delete(line.key);
  }

  private append(op: Line['op'], key: string): void {
    if (this.fd === null) throw new Error(`done-ledger ${this.path} is closed`);
    if (typeof key !== 'string' || key === '') throw new Error('a done-ledger key is a non-empty string');
    const line: Line = { v: 1, op, key, at: this.now().toISOString() };
    writeSync(this.fd, JSON.stringify(line) + '\n');
    fsyncSync(this.fd);
  }

  has(key: string): boolean {
    return this.keys.has(key);
  }

  /** Records the key on disk before returning. If the write fails it throws, and the caller must not send. */
  add(key: string): void {
    if (this.keys.has(key)) return;
    this.append('add', key);
    this.keys.add(key);
  }

  /** Takes a key back, on disk first. Used only when a send provably did not happen. */
  delete(key: string): boolean {
    if (!this.keys.has(key)) return false;
    this.append('delete', key);
    this.keys.delete(key);
    return true;
  }

  /** How many keys are recorded right now. */
  get size(): number {
    return this.keys.size;
  }

  close(): void {
    if (this.fd === null) return;
    closeSync(this.fd);
    this.fd = null;
  }
}
