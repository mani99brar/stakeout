// Versions on disk. Each lives in brains/<hash>/ as four small files, and one pointer file names the active one.
//
//   prompt.md        the prompt template (its bytes are what promptHash covers)
//   thresholds.json  the thresholds
//   model.txt        the model name
//   meta.json        where it came from: its parent, when it was written, by whom and why, and the lookup
//                    tools it asks for beyond the leash, if any (tried in its ghost run only; see below)
//
// A folder that holds anything else, or whose contents do not hash to its name, is refused on read.
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanTools } from '../leash/tools.js';
import type { LeashTools, Thresholds } from '../types.js';
import {
  type BrainVersion,
  type VersionParts,
  checkModel,
  checkTemplate,
  checkThresholds,
  makeVersion,
  validateCandidate,
} from './version.js';

export interface VersionMeta {
  parent: string | null; // hash of the version it was written from; null for the first one
  createdAt: string;
  writtenBy: 'the owner' | 'the agent';
  note: string; // why this version exists, in plain words
  /**
   * Lookup tools the version asks for, by role. They are a wish and no grant: its ghost run may use the deep
   * review's, where no money moves. In the seat it uses only what the leash in force lists. Not part of the hash.
   */
  tools?: LeashTools;
}

export interface StoredVersion extends BrainVersion {
  meta: VersionMeta;
}

const FILES = ['meta.json', 'model.txt', 'prompt.md', 'thresholds.json'] as const;
const HASH = /^[0-9a-f]{64}$/;
const ACTIVE_FILE = 'ACTIVE';

function checkMeta(meta: unknown): VersionMeta {
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('meta.json must be an object');
  const m = meta as Record<string, unknown>;
  const keys = Object.keys(m).filter((k) => k !== 'tools' || m.tools === undefined).sort().join(',');
  if (keys !== 'createdAt,note,parent,writtenBy' && keys !== 'createdAt,note,parent,tools,writtenBy') throw new Error(`meta.json has unexpected fields: ${keys}`);
  if (m.parent !== null && (typeof m.parent !== 'string' || !HASH.test(m.parent))) throw new Error('meta.parent must be a version hash or null');
  if (typeof m.createdAt !== 'string' || Number.isNaN(Date.parse(m.createdAt))) throw new Error('meta.createdAt must be a time');
  if (m.writtenBy !== 'the owner' && m.writtenBy !== 'the agent') throw new Error('meta.writtenBy must be the owner or the agent');
  if (typeof m.note !== 'string' || m.note.length > 2000) throw new Error('meta.note must be text of at most 2000 characters');
  if (m.tools === undefined) return { parent: m.parent, createdAt: m.createdAt, writtenBy: m.writtenBy, note: m.note };
  // Only the two kinds of tool are kept on disk: anything else in the list stops the version being read.
  const tools = cleanTools(m.tools, Number.MAX_SAFE_INTEGER);
  if (tools.refused.length > 0 || !tools.tools) throw new Error(`meta.tools must list tools by role: ${tools.refused.join('; ') || 'it is empty'}`);
  return { parent: m.parent, createdAt: m.createdAt, writtenBy: m.writtenBy, note: m.note, tools: tools.tools };
}

/** Writes a file so that a reader sees the old content or the new, never half of either. */
export function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
  renameSync(tmp, path);
}

export class BrainStore {
  constructor(readonly root: string) {}

  private dir(hash: string): string {
    if (!HASH.test(hash)) throw new Error(`not a version hash: ${hash}`);
    return join(this.root, hash);
  }

  has(hash: string): boolean {
    try {
      return lstatSync(this.dir(hash)).isDirectory();
    } catch {
      return false;
    }
  }

  /** Every version folder in the store, by hash. */
  list(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return [];
    }
    return names.filter((n) => HASH.test(n)).sort();
  }

  /**
   * Reads one version and checks it: the folder holds exactly the four files (no links, no extras),
   * every part is well formed, and the contents hash to the folder's name.
   */
  get(hash: string): StoredVersion {
    const dir = this.dir(hash);
    if (!lstatSync(dir).isDirectory()) throw new Error(`version ${hash} is not a plain folder`);
    const names = readdirSync(dir).sort();
    if (names.length !== FILES.length || names.some((n, i) => n !== FILES[i])) {
      throw new Error(`version ${hash} must hold exactly ${FILES.join(', ')} (found ${names.join(', ') || 'nothing'})`);
    }
    for (const name of names) {
      if (!lstatSync(join(dir, name)).isFile()) throw new Error(`version ${hash}: ${name} is not a plain file`);
    }
    const promptTemplate = readFileSync(join(dir, 'prompt.md'), 'utf8');
    const model = readFileSync(join(dir, 'model.txt'), 'utf8').trim();
    const thresholds = JSON.parse(readFileSync(join(dir, 'thresholds.json'), 'utf8')) as unknown;
    const problems = [...checkTemplate(promptTemplate), ...checkThresholds(thresholds)];
    if (typeof model !== 'string' || model.length === 0) problems.push('model.txt is empty');
    if (problems.length > 0) throw new Error(`version ${hash} is malformed: ${problems.join('; ')}`);
    const version = makeVersion({ promptTemplate, thresholds: thresholds as Thresholds, model });
    if (version.hash !== hash) throw new Error(`version folder ${hash} holds contents that hash to ${version.hash}`);
    const meta = checkMeta(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as unknown);
    return { ...version, meta };
  }

  private write(version: BrainVersion, meta: VersionMeta): StoredVersion {
    checkMeta(meta);
    if (this.has(version.hash)) return this.get(version.hash); // same contents, already kept
    mkdirSync(this.root, { recursive: true });
    // Build the folder beside its final place and move it in whole.
    const tmp = join(this.root, `.tmp-${version.hash}-${process.pid}-${Date.now()}`);
    mkdirSync(tmp);
    try {
      writeFileSync(join(tmp, 'prompt.md'), version.promptTemplate, 'utf8');
      writeFileSync(join(tmp, 'thresholds.json'), JSON.stringify(version.thresholds, null, 2) + '\n', 'utf8');
      writeFileSync(join(tmp, 'model.txt'), version.model + '\n', 'utf8');
      writeFileSync(join(tmp, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
      renameSync(tmp, this.dir(version.hash));
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
    return this.get(version.hash);
  }

  /** Keeps the first version. Only an empty store accepts one: every later version must name a parent. */
  putFirst(parts: VersionParts, meta: Omit<VersionMeta, 'parent'>, allowedModels?: readonly string[]): StoredVersion {
    if (this.list().length > 0) throw new Error('the store already holds a version; later versions need a parent');
    const problems = [...checkTemplate(parts.promptTemplate), ...checkThresholds(parts.thresholds), ...checkModel(parts.model, allowedModels)];
    if (problems.length > 0) throw new Error(`first version refused: ${problems.join('; ')}`);
    return this.write(makeVersion(parts), { ...meta, parent: null });
  }

  /**
   * Keeps a candidate written from `parentHash`. The candidate goes through the same validator as
   * everywhere else, so nothing reaches the disk that differs from its parent outside the three parts.
   */
  putCandidate(
    parentHash: string,
    candidate: unknown,
    meta: Omit<VersionMeta, 'parent'>,
    allowedModels?: readonly string[],
  ): StoredVersion {
    const parent = this.get(parentHash);
    const result = validateCandidate(parent, candidate, { allowedModels });
    if (!result.ok) throw new Error(`candidate refused: ${result.why.join('; ')}`);
    return this.write(result.version, { ...meta, parent: parentHash });
  }

  /** The hash the pointer names, or null if no version has been made active yet. */
  activeHash(): string | null {
    let text: string;
    try {
      text = readFileSync(join(this.root, ACTIVE_FILE), 'utf8').trim();
    } catch {
      return null;
    }
    if (!HASH.test(text)) throw new Error('the active pointer does not hold a version hash');
    return text;
  }

  active(): StoredVersion {
    const hash = this.activeHash();
    if (hash === null) throw new Error('no active version: the store has no pointer yet');
    return this.get(hash);
  }

  /**
   * Points the store at its first active version. The version is read and checked first. Once a pointer
   * exists this refuses to move it: from then on the active version changes only through `handOver`.
   */
  activate(hash: string): StoredVersion {
    const version = this.get(hash);
    const current = this.activeHash();
    if (current !== null && current !== hash) {
      throw new Error('the store already has an active version; it changes only through a takeover');
    }
    writeAtomic(join(this.root, ACTIVE_FILE), hash + '\n');
    return version;
  }

  /**
   * Moves the pointer from the active version to its heir, in one step. It refuses unless the heir was
   * written from `fromHash` and `fromHash` is the active version at this very moment. Nothing in here waits,
   * so of two switches away from the same version only the first can pass. This is the takeover's last step;
   * whether the heir may take over at all is decided there, not here.
   */
  handOver(fromHash: string, toHash: string): StoredVersion {
    const heir = this.get(toHash);
    if (heir.meta.parent !== fromHash) throw new Error('the heir was not written from the version it would replace');
    if (this.activeHash() !== fromHash) throw new Error('the active version changed; it is no longer the one being replaced');
    writeAtomic(join(this.root, ACTIVE_FILE), toHash + '\n');
    return heir;
  }
}
