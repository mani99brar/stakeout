// How the brain is run. Nothing here is judgement: the prompt, the thresholds and the model name belong to
// the version (see src/heir/version.ts), so that the live brain and a version on trial cannot be made to
// differ by a setting.
import type { AskSettings } from './value.js';
import type { Mode } from './prompt.js';

export interface BrainSettings {
  bin: string; // the claude CLI
  screenTimeoutMs: number;
  reviewTimeoutMs: number;
  /**
   * Where the child gets its login.
   * - 'token': the child gets its own empty config directory and home, and a long-lived token from the
   *   CLAUDE_CODE_OAUTH_TOKEN variable (made once by the owner with `claude setup-token`). The default.
   * - 'own-login': the child uses the CLI's own config directory and the login already in it. Safe mode and
   *   an empty settings list still keep memory, settings, hooks and servers out. For a developer's machine.
   */
  login: 'token' | 'own-login';
  ask: AskSettings;
  /**
   * The model of the quick check. The deep review always runs on the version's own model. A quick check
   * runs often and must cost cents against cents of pool fees, so it may run on a smaller model; every
   * answer names the model that gave it. Undefined: the version's own model for both.
   */
  screenModel?: string;
  /**
   * Which roles may look things up, read-only, each lookup logged with the call: the deep review and the
   * heir's writer, by the owner's ruling. The quick check has no entry here: it never gets a tool.
   * Which hosts and whether web search is the leash's to say (src/leash/tools.ts). This setting can switch a
   * role's tools off below what the leash allows; it can never add one.
   */
  lookups: { review: boolean; writer: boolean };
  /**
   * The most time a deep review may spend on its try with lookups. What is left of the review's own limit
   * is kept for the answer without them, so a slow lookup never makes the review late. Undefined: a third
   * of the review's limit. Never more than half, whatever is set.
   */
  lookupTimeoutMs?: number;
}

/**
 * How long the deep review's try with lookups may run, out of a whole limit of `totalMs`. A third by default
 * and never more than half: a lookup that hangs then holds an exit back for a third of the limit at most, and
 * the answer without tools always has at least half of it.
 */
export function lookupBudgetMs(totalMs: number, setMs?: number): number {
  return Math.max(1, Math.round(Math.min(setMs ?? totalMs / 3, totalMs * 0.5)));
}

/**
 * The same for the heir's writer: six tenths. A draft is a long answer and no exit waits for it, so its call
 * with lookups gets the larger part of the time.
 */
export function writerLookupBudgetMs(totalMs: number): number {
  return Math.max(1, Math.round(totalMs * 0.6));
}

const LOOKUP_ROLES = ['review', 'writer'] as const;
/** Reads STAKEOUT_LOOKUPS: "both", "none", or a list of roles (review, writer). Blank means both. */
export function lookupRoles(value: string | undefined): BrainSettings['lookups'] {
  // Read as an owner types it: capitals, spaces and a comma left at the end do not stop the start.
  const v = (value ?? '').trim().toLowerCase();
  if (v === '' || v === 'both') return { review: true, writer: true };
  if (v === 'none') return { review: false, writer: false };
  const named = v.split(',').map((x) => x.trim()).filter((x) => x !== '');
  const unknown = named.filter((x) => !(LOOKUP_ROLES as readonly string[]).includes(x));
  // The quick check is not a choice here: a typed "screen" must stop the start, not be passed over.
  if (unknown.length || named.length === 0) throw new Error(`STAKEOUT_LOOKUPS must be both, none, or a list of: ${LOOKUP_ROLES.join(', ')} (the quick check never looks things up)`);
  return { review: named.includes('review'), writer: named.includes('writer') };
}

/** The models a quick check may run on. */
export const SCREEN_MODELS: readonly string[] = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2'];
/** The quick check's model when STAKEOUT_SCREEN_MODEL is not set. */
export const DEFAULT_SCREEN_MODEL = 'claude-haiku-5-5';

export const DEFAULT_SETTINGS: BrainSettings = {
  bin: 'claude',
  screenTimeoutMs: 90_000,
  reviewTimeoutMs: 300_000,
  login: 'token',
  // No ceiling of its own: the reward's cap is the leash's share (see REWARD_CAP_BPS_OF_LEASH in value.ts).
  ask: { marketCostUsd: 0.5, rewardShare: 0.5 },
  lookups: { review: true, writer: true },
};

/**
 * How hard the version's one model thinks in each check. Fixed in code, not a setting: the quick check and
 * the deep review of a version are the same for the live brain and for a ghost run.
 */
export const EFFORT: Record<Mode, 'low' | 'high'> = { screen: 'low', review: 'high' };

const num = (v: string | undefined, fallback: number): number => {
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
// For settings where zero is a real choice (no reward, a market that costs nothing): a written 0 stays 0.
const numOrZero = (v: string | undefined, fallback: number): number => {
  const n = v === undefined || v.trim() === '' ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** Reads settings from the environment, falling back to the defaults above. */
export function settingsFromEnv(env: Record<string, string | undefined> = process.env): BrainSettings {
  const d = DEFAULT_SETTINGS;
  const login = env.STAKEOUT_CLAUDE_LOGIN;
  if (login !== undefined && login !== 'token' && login !== 'own-login') throw new Error('STAKEOUT_CLAUDE_LOGIN must be token or own-login');
  const screenModel = env.STAKEOUT_SCREEN_MODEL?.trim() || DEFAULT_SCREEN_MODEL;
  if (!SCREEN_MODELS.includes(screenModel)) throw new Error(`STAKEOUT_SCREEN_MODEL must be one of ${SCREEN_MODELS.join(', ')}`);
  // An optional ceiling on top of the leash's cap; 0 means no market. Blank or not a number: no ceiling.
  const ceiling = numOrZero(env.STAKEOUT_MAX_REWARD_USD, Number.NaN);
  return {
    screenModel,
    bin: env.STAKEOUT_CLAUDE_BIN || d.bin,
    screenTimeoutMs: num(env.STAKEOUT_SCREEN_TIMEOUT_MS, d.screenTimeoutMs),
    reviewTimeoutMs: num(env.STAKEOUT_REVIEW_TIMEOUT_MS, d.reviewTimeoutMs),
    login: login ?? d.login,
    lookups: lookupRoles(env.STAKEOUT_LOOKUPS),
    ...(env.STAKEOUT_LOOKUP_TIMEOUT_MS?.trim() ? { lookupTimeoutMs: num(env.STAKEOUT_LOOKUP_TIMEOUT_MS, 0) || undefined } : {}),
    ask: {
      marketCostUsd: numOrZero(env.STAKEOUT_MARKET_COST_USD, d.ask.marketCostUsd),
      rewardShare: numOrZero(env.STAKEOUT_REWARD_SHARE, d.ask.rewardShare),
      ...(Number.isFinite(ceiling) ? { maxRewardUsd: ceiling } : {}),
    },
  };
}
