// What a better answer is worth, and whether it is worth asking a market for one.
//
// The owner's rule: the value of an answer is the money at risk, times the chance the fear is right,
// less the fees lost by leaving. A market is opened only when that value is more than the market costs,
// and what the agent adds to the winners' pot is always less than the value.

export interface AnswerValueInput {
  moneyAtRiskUsd: number; // what the agent has in the venue
  chanceFearIsRight: number; // 0 to 1
  feesLostByLeavingUsd: number; // what leaving on the fear alone would cost in fees not earned
}

export interface AnswerValue {
  valueUsd: number; // may be zero or negative: then knowing more is worth nothing
  working: string; // the sum in plain text
}

const usd = (n: number): string => `$${n.toFixed(2)}`;

/** Throws RangeError on a number that makes no sense, so a bad input never turns into a bid. */
export function answerValue(input: AnswerValueInput): AnswerValue {
  const { moneyAtRiskUsd, chanceFearIsRight, feesLostByLeavingUsd } = input;
  if (!Number.isFinite(moneyAtRiskUsd) || moneyAtRiskUsd < 0) throw new RangeError('money at risk must be a dollar amount of 0 or more');
  if (!Number.isFinite(chanceFearIsRight) || chanceFearIsRight < 0 || chanceFearIsRight > 1) throw new RangeError('the chance must be between 0 and 1');
  if (!Number.isFinite(feesLostByLeavingUsd) || feesLostByLeavingUsd < 0) throw new RangeError('fees lost must be a dollar amount of 0 or more');
  const expectedLossUsd = moneyAtRiskUsd * chanceFearIsRight;
  const valueUsd = expectedLossUsd - feesLostByLeavingUsd;
  const pct = `${+(chanceFearIsRight * 100).toFixed(2)}%`;
  const working =
    `${usd(moneyAtRiskUsd)} at risk x ${pct} chance the fear is right = ${usd(expectedLossUsd)}; ` +
    `less ${usd(feesLostByLeavingUsd)} in fees lost by leaving = ${usd(valueUsd)}`;
  return { valueUsd, working };
}

export interface AskSettings {
  marketCostUsd: number; // what opening and settling one market costs the agent, apart from the reward
  rewardShare: number; // the share of (value - cost) offered as the reward, above 0 and below 1
  maxRewardUsd: number; // the most it ever adds to one pot
}

export interface AskPlan {
  worthAsking: boolean;
  valueUsd: number;
  valueNote: string; // the working, with the comparison against the market's cost
  marketCostUsd: number;
  rewardUsd: number; // 0 unless worthAsking; always less than valueUsd
}

const MIN_REWARD_USD = 0.01;

/**
 * Decides whether to open a market and what to put in its pot. The reward is a share of what is left of the
 * value after the market's cost, rounded down to the cent, so reward + cost stays under the value.
 */
export function planAsk(value: AnswerValue, settings: AskSettings): AskPlan {
  const cost = settings.marketCostUsd;
  const no = (why: string): AskPlan => ({
    worthAsking: false,
    valueUsd: value.valueUsd,
    valueNote: `${value.working}. ${why}`,
    marketCostUsd: cost,
    rewardUsd: 0,
  });
  if (!Number.isFinite(cost) || cost < 0) return no('The cost of a market is not set, so no market.');
  if (!Number.isFinite(value.valueUsd)) return no('The value is not a number, so no market.');
  if (!(value.valueUsd > cost)) return no(`That is not more than the ${usd(cost)} a market costs, so no market.`);
  const share = settings.rewardShare;
  if (!(share > 0 && share < 1)) return no('The reward share must be above 0 and below 1, so no market.');
  if (!(settings.maxRewardUsd > 0)) return no('The reward cap is not set, so no market.');
  const raw = Math.min(settings.maxRewardUsd, (value.valueUsd - cost) * share);
  const rewardUsd = Math.floor(raw * 100) / 100;
  if (!(rewardUsd >= MIN_REWARD_USD)) return no('The reward it could offer rounds to nothing, so no market.');
  if (!(rewardUsd < value.valueUsd)) return no('The reward would not be less than the value, so no market.');
  if (!(rewardUsd + cost < value.valueUsd)) return no('The reward and the cost together would not be less than the value, so no market.');
  return {
    worthAsking: true,
    valueUsd: value.valueUsd,
    valueNote: `${value.working}. That is more than the ${usd(cost)} a market costs. Reward offered: ${usd(rewardUsd)}, less than the value.`,
    marketCostUsd: cost,
    rewardUsd,
  };
}
