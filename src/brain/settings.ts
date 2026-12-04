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
  ask: { marketCostUsd: 0.5, rewardShare: 0.5, maxRewardUsd: 25 },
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
  return {
    screenModel,
    bin: env.STAKEOUT_CLAUDE_BIN || d.bin,
    screenTimeoutMs: num(env.STAKEOUT_SCREEN_TIMEOUT_MS, d.screenTimeoutMs),
    reviewTimeoutMs: num(env.STAKEOUT_REVIEW_TIMEOUT_MS, d.reviewTimeoutMs),
    login: login ?? d.login,
    ask: {
      marketCostUsd: numOrZero(env.STAKEOUT_MARKET_COST_USD, d.ask.marketCostUsd),
      rewardShare: numOrZero(env.STAKEOUT_REWARD_SHARE, d.ask.rewardShare),
      maxRewardUsd: numOrZero(env.STAKEOUT_MAX_REWARD_USD, d.ask.maxRewardUsd),
    },
  };
}
