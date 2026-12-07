// The website's data layer (site/shared/data) turns the public log into the placements a page shows. These tests
// read a record the way the browser does: topic rows through the topic store, and each receipt's transaction
// through the same mirror-record reading the site uses, then check what build() makes of them.
import { describe, expect, it } from 'vitest';

const siteData = (name: string) => new URL(`../../site/shared/data/${name}`, import.meta.url).href;
const { build } = await import(siteData('build.js'));
const { TopicStore } = await import(siteData('topics.js'));
const { txEffect } = await import(siteData('chain.js'));

const AGENT = '0.0.7001';
const OWNER = '0.0.7002';
const TOPICS = { calls: '0.0.7101', books: '0.0.7102', governance: '0.0.7103' };
const POOL = '0.0.9283328'; // testnet USDC / WHBAR, known to the site
const POOL_VENUE = `hedera:saucerswap-v2:${POOL}`;
const USDC = '0.0.5449';
const WHBAR = '0.0.15058';
const POSITION_NFT = '0.0.1310436';
const MANAGER = '0.0.1308184';
const NODE = '0.0.3';
const TAVO = '0.0.11739876';
const TAVO_POOL = '0.0.11745612';
const TOKEN_VENUE = `hedera:token:${TAVO}`;

type Transfer = { account: string; amount: number };
type TokenTransfer = { token_id: string; account: string; amount: number };
type NftTransfer = { token_id: string; serial_number: number; receiver_account_id: string | null; sender_account_id: string | null };
type Tx = { second: number; fee: number; transfers: Transfer[]; tokens: TokenTransfer[]; nfts?: NftTransfer[] };

const tsOf = (second: number) => `${second}.000000001`;
const isoOf = (second: number) => new Date(second * 1000).toISOString().replace('.000Z', 'Z');
const txIdOf = (second: number) => `${AGENT}@${second}.000000000`;

/** One transaction as the mirror node's record of it, with the effect the site works out from it. */
function txRecord(tx: Tx, pool: string) {
  const records = [
    {
      nonce: 0,
      scheduled: false,
      result: 'SUCCESS',
      name: 'CONTRACTCALL',
      consensus_timestamp: tsOf(tx.second),
      transaction_id: `${AGENT}-${tx.second}-000000000`,
      charged_tx_fee: tx.fee,
      transfers: tx.transfers,
      token_transfers: tx.tokens,
      nft_transfers: tx.nfts ?? [],
    },
  ];
  const fx = txEffect(records, AGENT, pool);
  expect(fx.ok).toBe(true);
  return fx;
}

/** A pool enter: the HBAR side goes in as WHBAR, the venue keeps its fee out of the value, the rest comes back. */
function poolEnter(second: number, { whbar, usdc, venueFee, fee, serialIn }: { whbar: number; usdc: number; venueFee: number; fee: number; serialIn?: number }): Tx {
  return {
    second,
    fee,
    transfers: [
      { account: AGENT, amount: -(whbar + venueFee + fee) },
      { account: MANAGER, amount: whbar + venueFee },
      { account: NODE, amount: fee },
    ],
    tokens: [
      { token_id: USDC, account: AGENT, amount: -usdc },
      { token_id: USDC, account: POOL, amount: usdc },
      { token_id: WHBAR, account: POOL, amount: whbar },
    ],
    nfts: serialIn === undefined ? [] : [{ token_id: POSITION_NFT, serial_number: serialIn, receiver_account_id: AGENT, sender_account_id: null }],
  };
}

function poolExit(second: number, { whbar, usdc, fee, serialOut }: { whbar: number; usdc: number; fee: number; serialOut: number }): Tx {
  return {
    second,
    fee,
    transfers: [
      { account: AGENT, amount: whbar - fee },
      { account: MANAGER, amount: -whbar },
      { account: NODE, amount: fee },
    ],
    tokens: [
      { token_id: USDC, account: POOL, amount: -usdc },
      { token_id: USDC, account: AGENT, amount: usdc },
      { token_id: WHBAR, account: POOL, amount: -whbar },
    ],
    nfts: [{ token_id: POSITION_NFT, serial_number: serialOut, receiver_account_id: MANAGER, sender_account_id: AGENT }],
  };
}

function hbarForUsdc(second: number, { hbar, usdc, fee }: { hbar: number; usdc: number; fee: number }): Tx {
  return {
    second,
    fee,
    transfers: [
      { account: AGENT, amount: -(hbar + fee) },
      { account: MANAGER, amount: hbar },
      { account: NODE, amount: fee },
    ],
    tokens: [
      { token_id: WHBAR, account: POOL, amount: hbar },
      { token_id: USDC, account: POOL, amount: -usdc },
      { token_id: USDC, account: AGENT, amount: usdc },
    ],
  };
}

function usdcForTavo(second: number, { usdc, tavo, fee }: { usdc: number; tavo: number; fee: number }): Tx {
  return {
    second,
    fee,
    transfers: [
      { account: AGENT, amount: -fee },
      { account: NODE, amount: fee },
    ],
    tokens: [
      { token_id: USDC, account: AGENT, amount: -usdc },
      { token_id: USDC, account: TAVO_POOL, amount: usdc },
      { token_id: TAVO, account: TAVO_POOL, amount: -tavo },
      { token_id: TAVO, account: AGENT, amount: tavo },
    ],
  };
}

/** A record of calls and receipts, written to the calls topic in order and read back as the browser reads it. */
class Record {
  private messages: { second: number; msg: unknown }[] = [];
  private txs = new Map<string, unknown>();
  private second = 1_765_100_000;

  call(seq: number, word: string, venueId: string, kind: string, moves: { action: string; tx: Tx }[]) {
    this.second += 60;
    this.messages.push({
      second: this.second,
      msg: {
        v: 1,
        type: 'call',
        call: {
          seq,
          at: isoOf(this.second - 30),
          venueId,
          word,
          reason: `call ${seq}`,
          kind,
          evidence: [],
          decidedBy: { by: 'model', model: 'test-model', promptHash: 'prompt-hash' },
          policyHash: 'policy-hash',
          leashVersion: 1,
        },
      },
    });
    for (const m of moves) {
      this.second += 60;
      const tx = m.tx;
      tx.second = this.second;
      const txId = txIdOf(tx.second);
      this.txs.set(txId, txRecord(tx, venueId === TOKEN_VENUE ? TAVO_POOL : POOL));
      this.messages.push({ second: this.second, msg: { v: 1, type: 'receipt', callSeq: seq, action: m.action, venueId, txId, consensusAt: isoOf(tx.second) } });
    }
    return this;
  }

  /** The session object build() reads, with the given open position tokens and account. */
  session({ openSerials = [] as number[], heldTokens = [] as { token: string; amount: bigint }[] } = {}) {
    const store = (topicId: string, list: { second: number; msg: unknown }[]) => {
      const s = new TopicStore(null, topicId);
      s.merge(list.map((m, i) => ({ ts: tsOf(m.second), seq: i + 1, payer: AGENT, topic: topicId, message: Buffer.from(JSON.stringify(m.msg)).toString('base64') })));
      s.loaded = true;
      return s;
    };
    return {
      setName: 'test',
      set: { label: 'Test record', network: 'testnet', kind: 'staged', agent: AGENT, owner: OWNER, topics: TOPICS, challengeHours: 4, arbitrator: OWNER, ended: false },
      hasIds: true,
      unknownSet: false,
      mirror: { stats: { requests: 0, failures: 0, lastError: null } },
      stores: { calls: store(TOPICS.calls, this.messages), books: store(TOPICS.books, []), governance: store(TOPICS.governance, []) },
      account: { account: AGENT, tinybar: 1_000_000_000n, tokens: heldTokens, balanceTs: null },
      accountError: null,
      positions: { serials: openSerials, open: openSerials.map((serial) => ({ serial })), closed: [], gifts: [], unread: [] },
      positionsError: null,
      worked: new Map(),
      poolOfSerial: new Map(openSerials.map((serial) => [serial, POOL])),
      pools: new Map(),
      hbar: null,
      tokens: new Map(),
      txs: this.txs,
      txErrors: new Map(),
      horizon: null,
      phase: 'full',
      firstScreenRequests: 0,
      requestsByPhase: {},
      tokenPools: { [TAVO]: TAVO_POOL },
      sharedWith: [],
    };
  }
}

/** build(), after checking that every message was read: a message the schema drops would make a test pass on nothing. */
function built(S: unknown, calls: number) {
  const d = build(S);
  expect(d.error).toBeUndefined();
  expect(d.health.skipped).toEqual([]);
  expect(d.calls.state).toBe('ok');
  expect(d.calls.count).toBe(calls);
  for (const c of d.calls.list) for (const r of c.receipts) expect(r.state).toBe('ok');
  return d;
}

// Two entries into the same pool position, then a LEAVE. The first enter mints position 77 and the venue keeps
// 0.25 HBAR; the second, under another call after a swap, adds to it with no new position token and the venue keeps
// 0.30 HBAR.
const FIRST = { whbar: 1_000_000_000, usdc: 2_000_000, venueFee: 25_000_000, fee: 40_000_000, serialIn: 77 };
const SECOND = { whbar: 400_000_000, usdc: 1_000_000, venueFee: 30_000_000, fee: 35_000_000 };
const twoEnters = () =>
  new Record()
    .call(1, 'RE-ENTER', POOL_VENUE, 'allocation', [{ action: 'enter', tx: poolEnter(0, FIRST) }])
    .call(2, 'RE-ENTER', POOL_VENUE, 'allocation', [
      { action: 'swap', tx: hbarForUsdc(0, { hbar: 200_000_000, usdc: 500_000, fee: 20_000_000 }) },
      { action: 'enter', tx: poolEnter(0, SECOND) },
    ]);

describe('a placement that received a second enter', () => {
  it('keeps every enter: what went in, the summed venue fee, every link and every call, through to the exit', () => {
    const rec = twoEnters().call(3, 'LEAVE', POOL_VENUE, 'price', [{ action: 'exit', tx: poolExit(0, { whbar: 1_420_000_000, usdc: 2_900_000, fee: 45_000_000, serialOut: 77 }) }]);
    const d = built(rec.session(), 3);
    const [c1, c2, c3] = d.calls.list;
    const enter1 = c1.receipts[0];
    const [swap, enter2] = c2.receipts;
    const exit = c3.receipts[0];

    expect(d.closed.list).toHaveLength(1);
    const pl = d.closed.list[0];
    expect(pl.venueId).toBe(POOL_VENUE);
    expect(pl.serial).toBe(77);

    // what went in: both enters, summed per token
    expect(pl.wentIn.map((a: { symbol: string; raw: string }) => [a.symbol, a.raw])).toEqual([
      ['USDC', '3000000'],
      ['HBAR', '1400000000'],
    ]);
    expect(pl.wentInWhy).toBeNull();

    // the venue's fee: both enters' fees added up, neither the first alone nor the last alone
    expect(enter1.venueFee.raw).toBe('25000000');
    expect(enter2.venueFee.raw).toBe('30000000');
    expect(pl.venueFee).toMatchObject({ symbol: 'HBAR', raw: '55000000', decimals: 8 });

    // the links: the first entry's first, then the addition's, then the exit's; the swap is not part of the placement
    expect(pl.entryLinks).toEqual([enter1.link, enter2.link]);
    expect(pl.links).toEqual([enter1.link, enter2.link, exit.link]);
    expect(pl.links).not.toContainEqual(swap.link);

    // the calls: the one that opened it, the one that added, the one that took it out
    expect(pl.openedBy.seq).toBe(1);
    expect(pl.openedAt).toBe(enter1.consensusAt);
    expect(pl.addedBy.map((c: { seq: number }) => c.seq)).toEqual([2]);
    expect(pl.addedBy[0]).toMatchObject({ seq: 2, word: 'RE-ENTER', link: c2.links.message });
    expect(pl.closedBy.seq).toBe(3);
    expect(pl.heldMs).toBe(Date.parse(exit.consensusAt) - Date.parse(enter1.consensusAt));

    // the sentences: the first enter opened the position; the second was an addition to it
    expect(enter1.positionTokens).toEqual([{ token: POSITION_NFT, serial: 77, dir: 'in' }]);
    expect(enter2.positionTokens).toEqual([]);
    expect(enter1.sentence).toBe(`Put ${enter1.pool.put.map((a: { text: string }) => a.text).join(' and ')} into the USDC / HBAR pool; the venue charged ${enter1.venueFee.text} to open the position.`);
    expect(enter2.sentence).toBe(`Put ${enter2.pool.put.map((a: { text: string }) => a.text).join(' and ')} into the USDC / HBAR pool; the venue charged ${enter2.venueFee.text} for the addition.`);
    expect(enter1.sentence).toBe('Put 2 USDC and 10 HBAR into the USDC / HBAR pool; the venue charged 0.25 HBAR to open the position.');
    expect(enter2.sentence).toBe('Put 1 USDC and 4 HBAR into the USDC / HBAR pool; the venue charged 0.3 HBAR for the addition.');
    expect(pl.sentence).toBe('In: 3 USDC and 14 HBAR. Out by call 3 (LEAVE): 14.2 HBAR and 2.9 USDC.');

    // the timeline's closing entry carries every link too
    const closing = d.timeline.list.find((e: { kind: string }) => e.kind === 'closed');
    expect(closing.links).toEqual(pl.links);
  });

  it('names the adding call beside the opening one on the position still open', () => {
    const d = built(twoEnters().session({ openSerials: [77] }), 2);
    expect(d.closed.list).toEqual([]);
    expect(d.now.positions).toHaveLength(1);
    const pos = d.now.positions[0];
    expect(pos.serial).toBe(77);
    expect(pos.openedBy.seq).toBe(1);
    expect(pos.addedBy.map((c: { seq: number }) => c.seq)).toEqual([2]);
    expect(pos.openedAt).toBe(d.calls.list[0].receipts[0].consensusAt);
  });

  it('lists no adding call for a placement entered once', () => {
    const rec = new Record().call(1, 'RE-ENTER', POOL_VENUE, 'allocation', [{ action: 'enter', tx: poolEnter(0, FIRST) }]);
    const d = built(rec.session({ openSerials: [77] }), 1);
    expect(d.now.positions[0].openedBy.seq).toBe(1);
    expect(d.now.positions[0].addedBy).toEqual([]);
    expect(d.calls.list[0].receipts[0].sentence).toBe('Put 2 USDC and 10 HBAR into the USDC / HBAR pool; the venue charged 0.25 HBAR to open the position.');
  });

  it('keeps every call that bought more of a held token', () => {
    const rec = new Record()
      .call(1, 'RE-ENTER', TOKEN_VENUE, 'allocation', [{ action: 'enter', tx: usdcForTavo(0, { usdc: 1_000_000, tavo: 5_000_000, fee: 10_000_000 }) }])
      .call(2, 'RE-ENTER', TOKEN_VENUE, 'allocation', [{ action: 'enter', tx: usdcForTavo(0, { usdc: 2_000_000, tavo: 9_000_000, fee: 10_000_000 }) }]);
    const d = built(rec.session({ heldTokens: [{ token: TAVO, amount: 14_000_000n }] }), 2);
    const pos = d.now.positions.find((p: { kind: string }) => p.kind === 'token');
    expect(pos.openedBy.seq).toBe(1);
    expect(pos.addedBy.map((c: { seq: number }) => c.seq)).toEqual([2]);
  });

  it('still builds when an addition follows a collect whose opening enter is not on the record read so far', () => {
    // The newest page of a long topic can hold a collect and an addition while the enter that opened the position
    // is on an older page not read yet.
    const collect: Tx = {
      second: 0,
      fee: 30_000_000,
      transfers: [
        { account: AGENT, amount: 50_000_000 - 30_000_000 },
        { account: MANAGER, amount: -50_000_000 },
        { account: NODE, amount: 30_000_000 },
      ],
      tokens: [
        { token_id: USDC, account: POOL, amount: -100_000 },
        { token_id: USDC, account: AGENT, amount: 100_000 },
        { token_id: WHBAR, account: POOL, amount: -50_000_000 },
      ],
    };
    const rec = new Record()
      .call(5, 'STAY', POOL_VENUE, 'price', [{ action: 'collect', tx: collect }])
      .call(6, 'RE-ENTER', POOL_VENUE, 'allocation', [{ action: 'enter', tx: poolEnter(0, SECOND) }]);
    const d = built(rec.session({ openSerials: [77] }), 2);
    const pos = d.now.positions[0];
    expect(pos.openedBy).toBeNull();
    expect(pos.addedBy.map((c: { seq: number }) => c.seq)).toEqual([6]);
    expect(d.calls.list[1].receipts[0].sentence).toBe('Put 1 USDC and 4 HBAR into the USDC / HBAR pool; the venue charged 0.3 HBAR for the addition.');
  });
});
