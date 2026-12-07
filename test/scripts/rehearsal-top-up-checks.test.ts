import { describe, expect, it } from 'vitest';
import {
  additionFailures,
  additionRoundFailures,
  additionStartFailures,
  additionTolerance,
  alreadyOpen,
  firstEntryFailures,
  movedOf,
  roundEvidence,
  swapFirstFailures,
  type AdditionEvidence,
  type Failure,
  type FirstEntryRecord,
  type Moved,
  type PlanEvidence,
  type RoundEvidence,
} from '../../scripts/rehearsal-top-up-checks.js';
import type { RoundReport } from '../../src/app/agent.js';
import type { LogMessage, VenueRef, VenueState } from '../../src/types.js';
import type { PoolActionReceipt } from '../../src/venues/exec.js';
import { mintOutcome, rangeAroundTick, sqrtRatioAtTick } from '../../src/venues/v3-math.js';

// Testnet ids, as in src/config.ts. The pool is USDC (token0, 6 decimals) against wrapped HBAR (token1, 8),
// near the price the testnet pool read on 7 Dec 2026: about 0.766 HBAR per test USDC.
const USDC = '0.0.5449';
const WHBAR = '0.0.15058';
const HBAR = 'HBAR';
const MANAGER = '0.0.1308184';
const ROUTER = '0.0.1414040';
const VENUE = 'hedera:saucerswap-v2:0.0.9283328';
const TICK = 43392;
const RANGE = rangeAroundTick(TICK, 60, 10, true);
const LOWER = sqrtRatioAtTick(RANGE.tickLower);
const UPPER = sqrtRatioAtTick(RANGE.tickUpper);
const PRICE = sqrtRatioAtTick(TICK);
const HBAR_USD = 1 / (Number((PRICE * PRICE * 10n ** 18n) >> 192n) / 1e18 / 100); // dollars per HBAR at TICK

// The first entry and the addition, each about $2, as the pool's own math sizes them at TICK.
const MINT = mintOutcome(PRICE, LOWER, UPPER, 1_000_000n, 77_000_000n);
const ADD = mintOutcome(PRICE, LOWER, UPPER, 1_000_000n, 77_000_000n);
const L1 = MINT.liquidity;
const AFTER = L1 + ADD.liquidity;
const ADDED_USD = Number(ADD.amount0) / 1e6 + (Number(ADD.amount1) / 1e8) * HBAR_USD;

const tx = (n: number): string => `0.0.4800@1765180000.${String(n).padStart(9, '0')}`;
const txOther = (n: number): string => `0.0.4800-1765180000-${String(n).padStart(9, '0')}`;

const first: FirstEntryRecord = { serial: 501, tickLower: RANGE.tickLower, tickUpper: RANGE.tickUpper, liquidity: L1.toString(), callSeq: 3, txId: tx(30) };

const swap: Moved = {
  callSeq: 7,
  action: 'swap',
  venueId: VENUE,
  txId: tx(72),
  consensusAt: '2026-12-08T10:00:00.000Z',
  url: 'https://hashscan.io/testnet/transaction/72',
  steps: [
    { txId: tx(71), feeTinybar: '102000000' },
    { txId: tx(72), feeTinybar: '150000000' },
  ],
  networkFee: '252000000',
  spent: [{ token: USDC, amount: '1000000' }],
  received: [{ token: HBAR, amount: '76000000' }],
  contractSays: [{ token: HBAR, amount: '76000000' }],
};
const enter: Moved = {
  callSeq: 7,
  action: 'enter',
  venueId: VENUE,
  txId: tx(75),
  consensusAt: '2026-12-08T10:01:00.000Z',
  url: 'https://hashscan.io/testnet/transaction/75',
  steps: [
    { txId: tx(74), feeTinybar: '102000000' },
    { txId: tx(75), feeTinybar: '160000000' },
    { txId: tx(76), feeTinybar: '101000000' },
  ],
  networkFee: '363000000',
  venueFee: '103000000',
  spent: [
    { token: USDC, amount: ADD.amount0.toString() },
    { token: HBAR, amount: (ADD.amount1 + 103_000_000n).toString() },
  ],
  received: [],
  position: { serial: 501, tickLower: RANGE.tickLower, tickUpper: RANGE.tickUpper, liquidity: AFTER.toString() },
  contractSays: [
    { token: USDC, amount: ADD.amount0.toString() },
    { token: HBAR, amount: ADD.amount1.toString() },
  ],
};

const feeLines = (m: Moved): AdditionEvidence['books'] => m.steps.map((s) => ({ source: 'network-fee', token: 'HBAR', txId: s.txId, amount: s.feeTinybar }));

function good(): AdditionEvidence {
  return {
    venueId: VENUE,
    usdc: USDC,
    pool: {
      tokens: [
        { id: USDC, label: USDC, decimals: 6, isDollar: true, isHbar: false },
        { id: WHBAR, label: HBAR, decimals: 8, isDollar: false, isHbar: true },
      ],
      feePips: 3000,
      positionManager: MANAGER,
    },
    slippageBps: 50,
    first: { ...first },
    addition: {
      callSeq: 7,
      swap: structuredClone(swap),
      enter: structuredClone(enter),
      before: { liquidity: L1.toString(), unclaimed: [{ token: USDC, amount: '120' }, { token: HBAR, amount: '9000' }] },
      after: { unclaimed: [{ token: USDC, amount: '125' }, { token: HBAR, amount: '9100' }] },
      shown: { roomUsd: Math.round(ADDED_USD * 100) / 100, placedUsd: 2 },
    },
    now: {
      open: [{ serial: 501, tickLower: RANGE.tickLower, tickUpper: RANGE.tickUpper, liquidity: AFTER.toString() }],
      wrappedHbar: '0',
      allowances: [
        { token: USDC, spender: MANAGER, amount: '0' },
        { token: WHBAR, spender: MANAGER, amount: '0' },
        { token: USDC, spender: ROUTER, amount: '0' },
        { token: WHBAR, spender: ROUTER, amount: '0' },
      ],
      hbar: '900000000',
      feeReserve: '200000000',
    },
    topic: {
      calls: [
        { seq: 3, word: 'RE-ENTER', venueId: VENUE, by: 'model' },
        { seq: 5, word: 'STAY', venueId: VENUE, by: 'model' },
        { seq: 7, word: 'RE-ENTER', venueId: VENUE, by: 'model' },
      ],
      receipts: [
        { callSeq: 3, action: 'swap', venueId: VENUE, txId: txOther(29) },
        { callSeq: 3, action: 'enter', venueId: VENUE, txId: txOther(30) },
        { callSeq: 7, action: 'swap', venueId: VENUE, txId: txOther(72) },
        { callSeq: 7, action: 'enter', venueId: VENUE, txId: txOther(75) },
      ],
    },
    books: [
      { source: 'network-fee', token: 'HBAR', txId: tx(30), amount: '170000000' },
      { source: 'venue-fee', token: 'HBAR', txId: tx(30), amount: '103000000' },
      ...feeLines(swap),
      ...feeLines(enter),
      { source: 'venue-fee', token: 'HBAR', txId: tx(75), amount: '103000000' },
    ],
    booksPublishedAt: ['2026-12-08T10:30:00.000Z'],
  };
}

const checks = (failures: Failure[]): string[] => [...new Set(failures.map((f) => f.check))];
/** The good evidence with one thing changed. */
function broken(change: (e: AdditionEvidence) => void): AdditionEvidence {
  const e = good();
  change(e);
  return e;
}

describe('the evidence of an addition that went the long way', () => {
  it('passes every check', () => {
    expect(additionFailures(good())).toEqual([]);
  });
  it('passes the same after a trip through the JSON journal', () => {
    expect(additionFailures(JSON.parse(JSON.stringify(good())) as AdditionEvidence)).toEqual([]);
  });
});

describe('each check fails on its own broken evidence', () => {
  it('a second position NFT open in the pool', () => {
    const e = broken((x) => x.now.open.push({ serial: 502, tickLower: RANGE.tickLower, tickUpper: RANGE.tickUpper, liquidity: '1000' }));
    expect(checks(additionFailures(e))).toContain('one-position');
  });
  it('the open position is another serial than the first entry opened', () => {
    const e = broken((x) => {
      x.now.open[0]!.serial = 777;
    });
    expect(checks(additionFailures(e))).toContain('same-serial');
  });
  it('the open position spans another range', () => {
    const e = broken((x) => {
      x.now.open[0]!.tickUpper += 60;
    });
    expect(checks(additionFailures(e))).toContain('same-range');
  });
  it('the liquidity on chain rose by another amount than the receipt says', () => {
    const e = broken((x) => {
      x.now.open[0]!.liquidity = (L1 + 2n * ADD.liquidity).toString();
    });
    expect(checks(additionFailures(e))).toContain('liquidity');
  });
  it('the chain and the receipt agree on a liquidity the amounts paid could not have bought', () => {
    const e = broken((x) => {
      const more = (L1 + 2n * ADD.liquidity).toString();
      x.now.open[0]!.liquidity = more;
      x.addition.enter.position!.liquidity = more;
    });
    expect(checks(additionFailures(e))).toContain('amounts');
  });
  it('a receipt that does not say what went into the position', () => {
    const e = broken((x) => {
      delete x.addition.enter.contractSays;
    });
    expect(checks(additionFailures(e))).toEqual(expect.arrayContaining(['amounts', 'value']));
  });
  it('the position held other liquidity before the addition than the first entry left', () => {
    const e = broken((x) => {
      x.addition.before.liquidity = (L1 + 5n).toString();
    });
    expect(checks(additionFailures(e))).toContain('liquidity');
  });
  it('liquidity that did not rise', () => {
    const e = broken((x) => {
      x.now.open[0]!.liquidity = L1.toString();
      x.addition.enter.position!.liquidity = L1.toString();
    });
    expect(checks(additionFailures(e))).toContain('liquidity');
  });
  it('an addition worth far less than the room the agent sized for it', () => {
    const e = broken((x) => {
      x.addition.shown = { roomUsd: ADDED_USD * 1.5, placedUsd: 2 };
    });
    expect(checks(additionFailures(e))).toContain('value');
  });
  it('passes an addition that falls short of the room by less than the tolerance', () => {
    const e = broken((x) => {
      x.addition.shown = { roomUsd: ADDED_USD + additionTolerance(ADDED_USD, 2, 3000, 50) * 0.9, placedUsd: 2 };
    });
    expect(additionFailures(e)).toEqual([]);
  });
  it('an addition worth more than the room the agent sized for it', () => {
    const e = broken((x) => {
      x.addition.shown = { roomUsd: ADDED_USD * 0.8, placedUsd: 2 };
    });
    expect(checks(additionFailures(e))).toContain('value');
  });
  it('no record of the room the agent sized', () => {
    const e = broken((x) => {
      delete x.addition.shown;
    });
    expect(checks(additionFailures(e))).toContain('value');
  });
  it('earned fees lower after the addition', () => {
    const e = broken((x) => {
      x.addition.after!.unclaimed = [{ token: USDC, amount: '119' }, { token: HBAR, amount: '9100' }];
    });
    expect(checks(additionFailures(e))).toContain('fees-earned');
  });
  it('earned fees not read after the addition', () => {
    const e = broken((x) => {
      delete x.addition.after;
    });
    expect(checks(additionFailures(e))).toContain('fees-earned');
  });
  it('wrapped HBAR left with the agent', () => {
    const e = broken((x) => {
      x.now.wrappedHbar = '12';
    });
    expect(checks(additionFailures(e))).toContain('wrapped-hbar');
  });
  it('an allowance to the position manager left', () => {
    const e = broken((x) => {
      x.now.allowances[0]!.amount = '5';
    });
    expect(checks(additionFailures(e))).toContain('allowances');
  });
  it('no read of the allowance to the position manager', () => {
    const e = broken((x) => {
      x.now.allowances = x.now.allowances.filter((a) => !(a.token === USDC && a.spender === MANAGER));
    });
    expect(checks(additionFailures(e))).toContain('allowances');
  });
  it('less HBAR held than the fee reserve', () => {
    const e = broken((x) => {
      x.now.hbar = '100';
    });
    expect(checks(additionFailures(e))).toContain('hbar-reserve');
  });
  it('a missing venue-fee line', () => {
    const e = broken((x) => {
      x.books = x.books.filter((l) => !(l.source === 'venue-fee' && l.txId === tx(75)));
    });
    expect(checks(additionFailures(e))).toContain('venue-fee');
  });
  it('a venue-fee line of another amount', () => {
    const e = broken((x) => {
      x.books = x.books.map((l) => (l.source === 'venue-fee' && l.txId === tx(75) ? { ...l, amount: '1' } : l));
    });
    expect(checks(additionFailures(e))).toContain('venue-fee');
  });
  it('a missing network-fee line of the addition', () => {
    const e = broken((x) => {
      x.books = x.books.filter((l) => !(l.source === 'network-fee' && l.txId === tx(76)));
    });
    expect(checks(additionFailures(e))).toContain('network-fees');
  });
  it('a missing network-fee line of the swap', () => {
    const e = broken((x) => {
      x.books = x.books.filter((l) => !(l.source === 'network-fee' && l.txId === tx(71)));
    });
    expect(checks(additionFailures(e))).toContain('network-fees');
  });
  it('a network-fee line booked twice', () => {
    const e = broken((x) => {
      x.books.push({ source: 'network-fee', token: 'HBAR', txId: tx(75), amount: '160000000' });
    });
    expect(checks(additionFailures(e))).toContain('network-fees');
  });
  it('no swap receipt on the calls topic', () => {
    const e = broken((x) => {
      x.topic.receipts = x.topic.receipts.filter((r) => !(r.callSeq === 7 && r.action === 'swap'));
    });
    expect(checks(additionFailures(e))).toContain('calls-topic');
  });
  it('the enter under another call on the calls topic', () => {
    const e = broken((x) => {
      x.topic.receipts = x.topic.receipts.map((r) => (r.callSeq === 7 && r.action === 'enter' ? { ...r, callSeq: 5 } : r));
    });
    expect(checks(additionFailures(e))).toContain('calls-topic');
  });
  it('the enter under another call in the receipts kept', () => {
    const e = broken((x) => {
      x.addition.enter.callSeq = 8;
    });
    expect(checks(additionFailures(e))).toContain('enter-under-call');
  });
  it('a call that is not the model\'s RE-ENTER', () => {
    const e = broken((x) => {
      x.topic.calls = x.topic.calls.map((c) => (c.seq === 7 ? { ...c, by: 'rule' } : c));
    });
    expect(checks(additionFailures(e))).toContain('calls-topic');
  });
  it('a third enter receipt for the pool on the calls topic', () => {
    const e = broken((x) => {
      x.topic.receipts.push({ callSeq: 5, action: 'enter', venueId: VENUE, txId: txOther(55) });
    });
    expect(checks(additionFailures(e))).toContain('calls-topic');
  });
  it('no books published after the addition', () => {
    const e = broken((x) => {
      x.booksPublishedAt = ['2026-12-08T09:00:00.000Z'];
    });
    expect(checks(additionFailures(e))).toContain('books-topic');
  });
});

describe('the tolerance on what the addition placed', () => {
  it('grows with the swap fee and the allowed price move, and holds a cent for rounding', () => {
    expect(additionTolerance(2, 2, 3000, 50)).toBeCloseTo(4 * (0.003 + 0.015) + 0.01, 9);
    expect(additionTolerance(2, 2, 0, 0)).toBeCloseTo(0.01, 9);
  });
});

// ---------- the round of the addition, from its report ----------

const said = (seq: number, word: string, by: 'model' | 'rule' = 'model'): RoundEvidence['calls'][number] => ({ seq, word, venueId: VENUE, by });
const addRound = (): RoundEvidence => ({ calls: [said(7, 'RE-ENTER')], moved: [structuredClone(swap), structuredClone(enter)] });

describe('the round of the addition', () => {
  it('passes a swap and an enter into the first entry\'s position under the model\'s RE-ENTER', () => {
    expect(additionRoundFailures(VENUE, USDC, addRound(), first)).toEqual([]);
  });
  it('no swap receipt', () => {
    const r = addRound();
    r.moved = r.moved.filter((m) => m.action !== 'swap');
    expect(checks(additionRoundFailures(VENUE, USDC, r, first))).toContain('swap-receipt');
  });
  it('the enter under another call than the swap', () => {
    const r = addRound();
    r.calls.push(said(8, 'RE-ENTER'));
    r.moved[1]!.callSeq = 8;
    expect(checks(additionRoundFailures(VENUE, USDC, r, first))).toContain('enter-under-call');
  });
  it('the enter under a call that is not the model\'s RE-ENTER', () => {
    const r = addRound();
    r.calls = [said(7, 'RE-ENTER', 'rule')];
    expect(checks(additionRoundFailures(VENUE, USDC, r, first))).toContain('model-word');
  });
  it('a swap that sold HBAR, not USDC', () => {
    const r = addRound();
    r.moved[0]!.spent = [{ token: HBAR, amount: '76000000' }];
    r.moved[0]!.received = [{ token: USDC, amount: '1000000' }];
    expect(checks(additionRoundFailures(VENUE, USDC, r, first))).toContain('swap-sells-usdc');
  });
  it('an enter into another position', () => {
    const r = addRound();
    r.moved[1]!.position = { ...r.moved[1]!.position!, serial: 502 };
    expect(checks(additionRoundFailures(VENUE, USDC, r, first))).toContain('enter-serial');
  });
  it('a second enter in the round', () => {
    const r = addRound();
    r.moved.push({ ...structuredClone(enter), txId: tx(90) });
    expect(checks(additionRoundFailures(VENUE, USDC, r, first))).toContain('enter-receipt');
  });
});

// ---------- the first entry ----------

const minted: Moved = {
  ...structuredClone(enter),
  callSeq: 3,
  txId: tx(30),
  position: { serial: 501, tickLower: RANGE.tickLower, tickUpper: RANGE.tickUpper, liquidity: L1.toString() },
};
const firstRound = (): RoundEvidence => ({ calls: [said(3, 'RE-ENTER')], moved: [{ ...structuredClone(swap), callSeq: 3, txId: tx(29) }, structuredClone(minted)] });
const openAfterFirst = [{ serial: 501, tickLower: RANGE.tickLower, tickUpper: RANGE.tickUpper, liquidity: L1.toString() }];

describe('the first entry', () => {
  it('refuses to start while a position of the agent\'s own is open, and names it', () => {
    const failures = alreadyOpen([{ serial: 412, tickLower: 0, tickUpper: 60, liquidity: '10' }]);
    expect(checks(failures)).toEqual(['nothing-open-before']);
    expect(failures[0]!.why).toContain('#412');
    expect(alreadyOpen([])).toEqual([]);
  });
  it('counts a position the round minted under the model\'s RE-ENTER', () => {
    expect(firstEntryFailures(VENUE, firstRound(), openAfterFirst)).toEqual([]);
  });
  it('does not count an open position when the round moved no enter', () => {
    const r = firstRound();
    r.moved = [];
    expect(checks(firstEntryFailures(VENUE, r, openAfterFirst))).toContain('enter-receipt');
  });
  it('does not count an enter under a call that is not the model\'s RE-ENTER', () => {
    const r = firstRound();
    r.calls = [said(3, 'RE-ENTER', 'rule')];
    expect(checks(firstEntryFailures(VENUE, r, openAfterFirst))).toContain('enter-under-call');
  });
  it('does not count a position other than the one the receipt names', () => {
    expect(checks(firstEntryFailures(VENUE, firstRound(), [{ ...openAfterFirst[0]!, serial: 412 }]))).toContain('enter-serial');
  });
  it('does not count a position that holds more than the mint put in', () => {
    expect(checks(firstEntryFailures(VENUE, firstRound(), [{ ...openAfterFirst[0]!, liquidity: (L1 + 1n).toString() }]))).toContain('enter-liquidity');
  });
  it('does not count two open positions', () => {
    expect(checks(firstEntryFailures(VENUE, firstRound(), [...openAfterFirst, { ...openAfterFirst[0]!, serial: 412 }]))).toContain('one-position');
  });
});

describe('before the addition', () => {
  it('passes the first entry\'s position as it left it', () => {
    expect(additionStartFailures(first, openAfterFirst)).toEqual([]);
  });
  it('refuses a second position NFT', () => {
    expect(checks(additionStartFailures(first, [...openAfterFirst, { ...openAfterFirst[0]!, serial: 412 }]))).toContain('one-position');
  });
  it('refuses a position whose liquidity something else changed', () => {
    expect(checks(additionStartFailures(first, [{ ...openAfterFirst[0]!, liquidity: (L1 * 2n).toString() }]))).toContain('liquidity');
  });
});

// ---------- the money left free for the addition, through the agent's own planner ----------

const poolRef: VenueRef = { id: VENUE, chain: 'hedera', network: 'testnet', kind: 'saucerswap-v2-pool', name: 'USDC/HBAR', tokens: [USDC, WHBAR], exposure: 'moving' };
const poolState: VenueState = {
  venueId: VENUE,
  at: '2026-12-08T09:59:00.000Z',
  priceUsd: { [USDC]: 1, [WHBAR]: HBAR_USD, [HBAR]: HBAR_USD },
  tvlUsd: 38_000,
  pool: { tick: TICK, sqrtPriceX96: PRICE, liquidity: 121_959_361_581n, tickSpacing: 60, feePips: 3000 },
};
const planEvidence = (extra: Partial<PlanEvidence> = {}): PlanEvidence => ({
  venue: poolRef,
  state: poolState,
  wallet: [
    { token: HBAR, amount: 1_100_000_000n },
    { token: USDC, amount: 2_500_000n },
  ],
  feeReserveTinybar: 200_000_000n,
  usdc: USDC,
  capUsd: 4,
  placedUsd: 2,
  bookHbar: 0n,
  position: openAfterFirst[0]!,
  ...extra,
});

describe('the money left free for the addition', () => {
  it('is USDC, and the agent\'s planner swaps part of it before the addition', () => {
    expect(swapFirstFailures(planEvidence())).toEqual([]);
  });
  it('is not, when the book\'s own HBAR pays its half', () => {
    expect(checks(swapFirstFailures(planEvidence({ bookHbar: 100_000_000n })))).toContain('free-money');
  });
  it('is not enough, when the agent holds no USDC to give', () => {
    const failures = swapFirstFailures(planEvidence({ wallet: [{ token: HBAR, amount: 1_100_000_000n }] }));
    expect(failures.length).toBeGreaterThan(0);
  });
  it('leaves no room when the position fills the cap', () => {
    expect(checks(swapFirstFailures(planEvidence({ placedUsd: 4 })))).toContain('room');
  });
});

// ---------- from the round's report to the evidence the journal keeps ----------

describe('the evidence taken from a round\'s report', () => {
  it('keeps every amount of a receipt as a string, so the journal can hold it', () => {
    const receipt: PoolActionReceipt = {
      callSeq: 7,
      action: 'enter',
      venueId: VENUE,
      txId: tx(75),
      consensusAt: '2026-12-08T10:01:00.000Z',
      url: 'u',
      received: [],
      spent: [{ token: USDC, amount: ADD.amount0 }],
      networkFee: { token: HBAR, amount: 363_000_000n },
      steps: [{ what: 'add', txId: tx(75), url: 'u', consensusAt: '2026-12-08T10:01:00.000Z', feeTinybar: 160_000_000n, gasUsed: 1 }],
      venueFee: { token: HBAR, amount: 103_000_000n },
      position: { tokenSerial: 501, tickLower: RANGE.tickLower, tickUpper: RANGE.tickUpper, liquidity: AFTER },
      contractSays: [{ token: USDC, amount: ADD.amount0 }],
    };
    const kept = JSON.parse(JSON.stringify(movedOf(receipt))) as Moved;
    expect(kept.networkFee).toBe('363000000');
    expect(kept.venueFee).toBe('103000000');
    expect(kept.steps).toEqual([{ txId: tx(75), feeTinybar: '160000000' }]);
    expect(kept.position).toEqual({ serial: 501, tickLower: RANGE.tickLower, tickUpper: RANGE.tickUpper, liquidity: AFTER.toString() });
    expect(kept.contractSays).toEqual([{ token: USDC, amount: ADD.amount0.toString() }]);
  });
  it('reads the calls the round said and what it moved', () => {
    const call = (seq: number, word: 'RE-ENTER' | 'STAY', by: 'model' | 'rule'): LogMessage => ({
      v: 1,
      type: 'call',
      call: {
        seq,
        at: '2026-12-08T09:59:00.000Z',
        venueId: VENUE,
        word,
        reason: 'r',
        kind: 'allocation',
        evidence: [],
        decidedBy: by === 'model' ? { by: 'model', model: 'm', promptHash: 'p' } : { by: 'rule', rule: 'range' },
      },
    }) as unknown as LogMessage;
    const report = { said: [call(7, 'RE-ENTER', 'model'), call(8, 'STAY', 'rule')], moved: [] } as unknown as Pick<RoundReport, 'said' | 'moved'>;
    expect(roundEvidence(report).calls).toEqual([said(7, 'RE-ENTER'), said(8, 'STAY', 'rule')]);
  });
});
