// Amount maths for the lending adapter. Token amounts stay bigint from end to end; a plain number
// appears only in dollar figures and percentages, which are for display and scoring.

export const BPS = 10_000n;
export const RAY = 10n ** 27n; // Aave's fixed-point unit for rates
export const MAX_UINT256 = (1n << 256n) - 1n;
/** Aave's oracle quotes dollars with 8 decimals. */
export const ORACLE_UNIT = 10n ** 8n;

/** True for a whole number of basis points from 1 to 10 000. */
export function isFractionBps(bps: unknown): bps is number {
  return typeof bps === 'number' && Number.isInteger(bps) && bps >= 1 && bps <= 10_000;
}

/** The share of `balance` that `bps` basis points stand for, rounded down. */
export function fractionOf(balance: bigint, bps: number): bigint {
  if (balance < 0n) throw new RangeError('balance is negative');
  if (!isFractionBps(bps)) throw new RangeError(`fraction must be a whole number of basis points from 1 to 10000, got ${String(bps)}`);
  return (balance * BigInt(bps)) / BPS;
}

/** Borrowed share of the reserve in basis points: debt / (debt + what is still there to withdraw). */
export function utilisationBps(totalDebt: bigint, available: bigint): number {
  if (totalDebt < 0n || available < 0n) throw new RangeError('negative reserve figure');
  const whole = totalDebt + available;
  return whole === 0n ? 0 : Number((totalDebt * BPS) / whole);
}

/** A yearly rate in ray (1e27 = 100%) as a percentage with six decimals. Simple rate, not compounded. */
export function rayToPct(rateRay: bigint): number {
  if (rateRay < 0n) throw new RangeError('rate is negative');
  return Number((rateRay * 100_000_000n) / RAY) / 1e6;
}

/** Dollar price of one whole token from the oracle's 8-decimal quote. */
export function oraclePriceUsd(price: bigint): number {
  return Number(price) / Number(ORACLE_UNIT);
}

/** Dollar value of `amount` (smallest units, `decimals` places) at the oracle's quote, to the micro-dollar. */
export function usdValue(amount: bigint, decimals: number, price: bigint): number {
  if (amount < 0n || price < 0n) throw new RangeError('negative amount or price');
  const microUsd = (amount * price * 1_000_000n) / (ORACLE_UNIT * 10n ** BigInt(decimals));
  return Number(microUsd) / 1e6;
}

/** Aave quotes the supply cap in whole tokens; 0 means no cap. Returns smallest units, or null for no cap. */
export function capInUnits(capWholeTokens: bigint, decimals: number): bigint | null {
  return capWholeTokens === 0n ? null : capWholeTokens * 10n ** BigInt(decimals);
}

export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
