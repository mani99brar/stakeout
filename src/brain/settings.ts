// The brain's settings. Model names come from here, never from the prompt or the code that calls it.
import type { AskSettings } from './value.js';

export interface BrainSettings {
  bin: string; // the claude CLI
  screenModel: string; // quick check, every few minutes
  reviewModel: string; // deep review, on anything unusual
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
  hoursOutIfLeaving: number; // how long a cautious exit keeps money out; set it from the thresholds' re-entry wait
}

export const DEFAULT_SETTINGS: BrainSettings = {
  bin: 'claude',
  screenModel: 'sonnet',
  reviewModel: 'opus',
  screenTimeoutMs: 90_000,
  reviewTimeoutMs: 300_000,
  login: 'token',
  ask: { marketCostUsd: 0.5, rewardShare: 0.5, maxRewardUsd: 25 },
  hoursOutIfLeaving: 4,
};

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
  return {
    bin: env.STAKEOUT_CLAUDE_BIN || d.bin,
    screenModel: env.STAKEOUT_SCREEN_MODEL || d.screenModel,
    reviewModel: env.STAKEOUT_REVIEW_MODEL || d.reviewModel,
    screenTimeoutMs: num(env.STAKEOUT_SCREEN_TIMEOUT_MS, d.screenTimeoutMs),
    reviewTimeoutMs: num(env.STAKEOUT_REVIEW_TIMEOUT_MS, d.reviewTimeoutMs),
    login: login ?? d.login,
    ask: {
      marketCostUsd: numOrZero(env.STAKEOUT_MARKET_COST_USD, d.ask.marketCostUsd),
      rewardShare: numOrZero(env.STAKEOUT_REWARD_SHARE, d.ask.rewardShare),
      maxRewardUsd: numOrZero(env.STAKEOUT_MAX_REWARD_USD, d.ask.maxRewardUsd),
    },
    hoursOutIfLeaving: numOrZero(env.STAKEOUT_HOURS_OUT_IF_LEAVING, d.hoursOutIfLeaving),
  };
}
