// The rule-only twin: the same starting book, run by the plain rules alone over the same series.
// It shows what the agent's judgement added, or cost, on top of rules anyone could write down.
//
// The twin calls the very rule functions the live agent uses. It knows two moves:
//   range      a pool placement is out of range at a point: its tokens and fees go to the idle pile
//   loss stop  the book is at or under the stop: everything is pulled and the moving side is sold for
//              the dollar token at that point's prices, less a stated sale cost
// The plain rules have no re-entry, so once the twin has pulled a placement it stays out, and once its
// stop has fired it holds dollars to the end. It acts only at the points of the series, never between.
import { NETWORKS, type Network } from '../config.js';
import { lossStopRule, rangeRule } from '../rules/plain.js';
import { sumByToken } from '../rules/sale.js';
import type { Decision, PositionState, TokenAmount } from '../types.js';
import {
  amountsUsd,
  bookValueUsd,
  checkSeries,
  placementInRange,
  placementTokens,
  poolPointOf,
  priceOf,
  type Book,
  type Placement,
  type SeriesPoint,
  type TokenTable,
} from './book.js';
import { positionAmounts } from './clmath.js';
import { stepFees, type Line, type LinePoint } from './ghost.js';

export interface TwinOptions {
  lossStopPct: number | null; // the leash's stop; null = switched off
  network: Network; // the network the book is on; the stop sells into its USDC
  dollarTokens: string[]; // other tokens that count as dollars and are not sold
  // What the stop sale loses to the pool fee and price impact, in basis points of the amount sold.
  saleCostBps: number;
  startUsd?: number; // the value the stop is measured from; default: the book's value at the first point
  moveCostUsd?: number; // network fees charged for each pull and each sale; default 0
}

export interface TwinEvent {
  at: string;
  rule: 'range' | 'loss-stop';
  // The rule's own decision for a venue. Null for a stop that found no open placement and only sold
  // tokens the twin was already holding.
  decision: Decision | null;
}

export interface TwinLine extends Line {
  events: TwinEvent[];
  stopFired: boolean;
  costUsd: number; // network fees charged so far, already taken off the line
}

function asPosition(p: Placement, point: SeriesPoint, tokens: TokenTable): PositionState {
  if (p.kind === 'holding') {
    return { venueId: p.venueId, at: point.at, open: true, holdings: p.holdings, unclaimed: [], valueUsd: amountsUsd(p.holdings, point, tokens) };
  }
  const { amount0, amount1 } = positionAmounts(poolPointOf(point, p.venueId).sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity);
  const holdings = [
    { token: p.token0, amount: amount0 },
    { token: p.token1, amount: amount1 },
  ];
  const unclaimed = [
    { token: p.token0, amount: p.fees0 },
    { token: p.token1, amount: p.fees1 },
  ];
  return {
    venueId: p.venueId,
    at: point.at,
    open: true,
    holdings,
    unclaimed,
    valueUsd: amountsUsd([...holdings, ...unclaimed], point, tokens),
    range: { tokenSerial: 0, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity, inRange: placementInRange(p, point) },
  };
}

const PRICE_SCALE = 1_000_000_000_000; // dollar prices are read to twelve decimal places
const BPS_SCALE = 100; // the sale cost is read to a hundredth of a basis point

/**
 * What a sale at the point's dollar prices brings in, in the dollar token's smallest unit, rounded down.
 * The float prices are turned into fixed-point integers once, so the result does not wobble with float
 * rounding. This prices a simulation only; real sales take their minimum from the pool (see rules/sale).
 */
function simulatedSale(sell: TokenAmount, point: SeriesPoint, tokens: TokenTable, usdc: string, saleCostBps: number): bigint {
  const fixed = (usd: number): bigint => BigInt(Math.round(usd * PRICE_SCALE));
  const sellPrice = fixed(priceOf(point, sell.token));
  const usdcPrice = fixed(priceOf(point, usdc));
  if (usdcPrice === 0n) throw new Error(`the dollar token ${usdc} has no price at ${point.at}`);
  const sellDecimals = tokens[sell.token]?.decimals;
  const usdcDecimals = tokens[usdc]?.decimals;
  if (sellDecimals === undefined || usdcDecimals === undefined) throw new Error(`decimals not known for ${sell.token} or ${usdc}`);
  const keep = BigInt(10_000 * BPS_SCALE - Math.round(saleCostBps * BPS_SCALE));
  const numerator = sell.amount * sellPrice * 10n ** BigInt(usdcDecimals) * keep;
  const denominator = usdcPrice * 10n ** BigInt(sellDecimals) * BigInt(10_000 * BPS_SCALE);
  return numerator / denominator;
}

/** The dollar value over time of the starting book run by the plain rules alone. */
export function twinLine(start: Book, series: SeriesPoint[], tokens: TokenTable, opts: TwinOptions): TwinLine {
  checkSeries(series);
  if (!Number.isFinite(opts.saleCostBps) || opts.saleCostBps < 0 || opts.saleCostBps >= 10_000) {
    throw new Error(`saleCostBps must be 0 or more and under 10000: ${opts.saleCostBps}`);
  }
  const moveCostUsd = opts.moveCostUsd ?? 0;
  if (!Number.isFinite(moveCostUsd) || moveCostUsd < 0) throw new Error(`moveCostUsd must be zero or more: ${moveCostUsd}`);
  const usdc = NETWORKS[opts.network].tokens.usdc;
  const usdcDecimals = tokens[usdc]?.decimals;
  if (usdcDecimals === undefined) throw new Error(`decimals not known for the dollar token ${usdc}`);
  const steady = new Set([usdc, ...opts.dollarTokens]);
  const startUsd = opts.startUsd ?? bookValueUsd(start, series[0]!, tokens);

  let book = start;
  let earned: TokenAmount[] = [];
  let feesKnown = true;
  let stopFired = false;
  let costUsd = 0;
  const events: TwinEvent[] = [];
  const points: LinePoint[] = [];

  for (let i = 0; i < series.length; i++) {
    const point = series[i]!;
    if (i > 0) {
      const step = stepFees(book, series[i - 1]!, point);
      book = step.book;
      earned = sumByToken([...earned, ...step.earned]);
      feesKnown &&= step.known;
    }

    if (!stopFired) {
      const positions = book.placements.map((p) => asPosition(p, point, tokens));
      const stop = lossStopRule({
        leash: { lossStopPct: opts.lossStopPct },
        startUsd,
        bookUsd: bookValueUsd(book, point, tokens) - costUsd,
        positions,
        network: opts.network,
        dollarTokens: opts.dollarTokens,
        pools: [], // the twin sells at the series' prices below, not through a quoted pool
        idle: book.idle,
      });
      if (stop) {
        stopFired = true;
        for (const decision of stop.decisions) events.push({ at: point.at, rule: 'loss-stop', decision });
        if (stop.decisions.length === 0) events.push({ at: point.at, rule: 'loss-stop', decision: null });
        costUsd += moveCostUsd * book.placements.length;
        // Pull everything, then sell every token that is not a dollar.
        const all = sumByToken([...book.placements.flatMap((p) => placementTokens(p, point)), ...book.idle]);
        const kept = all.filter((t) => steady.has(t.token));
        let boughtUsdc = 0n;
        for (const sell of all.filter((t) => !steady.has(t.token) && t.amount > 0n)) {
          boughtUsdc += simulatedSale(sell, point, tokens, usdc, opts.saleCostBps);
          costUsd += moveCostUsd;
        }
        book = { placements: [], idle: sumByToken([...kept, { token: usdc, amount: boughtUsdc }]) };
      } else {
        const stay: Placement[] = [];
        const pulled: TokenAmount[] = [];
        book.placements.forEach((p, n) => {
          const decision = p.kind === 'pool' ? rangeRule({ position: positions[n]! }) : null;
          if (!decision) {
            stay.push(p);
            return;
          }
          events.push({ at: point.at, rule: 'range', decision });
          pulled.push(...placementTokens(p, point));
          costUsd += moveCostUsd;
        });
        if (pulled.length > 0) book = { placements: stay, idle: sumByToken([...book.idle, ...pulled]) };
      }
    }

    points.push({ at: point.at, valueUsd: bookValueUsd(book, point, tokens) - costUsd, feesUsd: amountsUsd(earned, point, tokens) });
  }
  return { points, feesKnown, end: book, events, stopFired, costUsd };
}
