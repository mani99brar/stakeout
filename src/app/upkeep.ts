// What the agent does beside deciding: it keeps score against the ghost, the hold line and the
// rule-only twin, keeps the books, checks its own promises, shortens its own leash the moment a
// snap-back condition holds, and asks for the next tier of the leash when its record has earned it.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { LIMITS, NETWORKS } from '../config.js';
import type { Allocation } from '../allocator/allocate.js';
import type { BrainTrace } from '../brain/claude-brain.js';
import { hbarSpent, leaveSteps } from '../actions/fees.js';
import type { ClaudeAnswer } from '../heir/claude.js';
import type { KeptBook } from '../heir/record.js';
import { buildLeashRequest } from '../leash/request.js';
import { MAX_BOOKS_GAP_HOURS, dropOneTier, judgeRecord, requestWhy, tierAbove, tierOf, tierSettings, tierWish, toolsForTier, type TierSettings } from '../leash/tiers.js';
import { ROLE_WORDS, toolsInForce, toolsThatFit, toolWords } from '../leash/tools.js';
import { bookPrices, failedActionLine, inferenceEstimateLine, networkFeeLine, ownerFundingLine, pricedFields, readChargedFee, receiptLines, type BookableReceipt, type BookPricing, type LedgerEntry } from '../log/book-lines.js';
import { booksMessage, statementLine, summaryOf } from '../log/books.js';
import { TEXT_MAX } from '../log/schema.js';
import { courtRulingsOnLog } from '../court/ruling.js';
import { fieldProblems } from '../court/template.js';
import { longerOn } from '../log/governance.js';
import { readGovernance } from '../log/standing.js';
import { booksRecord, checkPromise, incidentBlemish, type Blemish, type BooksLine, type BooksRecord, type PromiseReference } from '../rules/promise.js';
import { afterBrokenPromise, afterCostlyFalseAlarm, afterGuiltyRuling, afterLossStop, isCostlyFalseAlarm, shorterOf } from '../rules/snapback.js';
import { bookFromPositions, capitalLines, scoreMove, type Book, type SeriesPoint, type TokenTable } from '../score/index.js';
import type { ActionReceipt, BooksSnapshot, Evidence, Leash, LogRef, PositionState } from '../types.js';
import { isDollarToken } from '../watch/registry.js';
import type { Agent, Situation } from './agent.js';
import { bigJson, fromBigJson } from './local.js';
import { txKey } from './money-tx.js';

const NATIVE = 'HBAR';
const TINYBAR = 100_000_000;

export class Upkeep {
  private series: SeriesPoint[] | null = null;

  constructor(private readonly agent: Agent) {}

  private get seriesFile(): string {
    return join(this.agent.parts.dataDir, `series.${this.agent.parts.network}.jsonl`);
  }

  private tokens(s: Situation): TokenTable {
    const { usdc, whbar } = NETWORKS[this.agent.parts.network].tokens;
    const table: TokenTable = { [NATIVE]: { decimals: 8 }, [whbar]: { decimals: 8 }, [usdc]: { decimals: 6 } };
    for (const a of s.adapters) for (const t of a.pool.tokens) table[t.id] = { decimals: t.decimals };
    return table;
  }

  /** The book as it stands: the open positions, the idle USDC and the HBAR that belongs to the book. */
  book(s: Situation, positions: PositionState[] = s.positions): Book {
    const { usdc, whbar } = NETWORKS[this.agent.parts.network].tokens;
    const pairs = Object.fromEntries(s.refs.filter((r) => r.tokens.length === 2).map((r) => [r.id, { token0: r.tokens[0]!, token1: r.tokens[1]! }]));
    return bookFromPositions(
      positions,
      pairs,
      [
        { token: usdc, amount: s.idleUsdc },
        { token: NATIVE, amount: s.bookHbar },
      ],
      whbar,
    );
  }

  /** The loss stop's measure: the book's value when the leash in force was armed (signed first, or re-armed by the owner). */
  armed(s: Situation): { since: string; startUsd: number; book: Book } {
    const history = s.gov?.leashHistory ?? [];
    const arming = [...history].reverse().find((l) => l.via === 'first-leash' || l.via === 're-arm');
    let since = arming?.since ?? 'draft';
    // A loss stop that dropped the leash one tier starts the measure again once its sale is done: the agent
    // goes on under the lower tier, and the stop guards the book it has then.
    const rebased = this.agent.state.stopRebasedAt;
    if (rebased && since !== 'draft' && Date.parse(rebased) > Date.parse(since)) since = rebased;
    const have = this.agent.state.armed;
    // A start of $0 kept from an earlier round measures nothing: it is measured again.
    if (have && have.since === since && have.startUsd > 0) return { since, startUsd: have.startUsd, book: fromBigJson<Book>(have.book) };
    const book = this.book(s);
    // A round that could not read every venue, or a book worth nothing yet (the money has not arrived), does
    // not set the measure: the next whole read of a book with money in it does.
    if (s.incomplete.length > 0 || !(s.capitalUsd > 0)) return { since, startUsd: s.capitalUsd, book };
    this.agent.state.armed = { since, startUsd: s.capitalUsd, book: bigJson(book) };
    this.agent.note(`the loss stop is measured from $${s.capitalUsd.toFixed(2)}, the book's value now`);
    return { since, startUsd: s.capitalUsd, book };
  }

  // ---------- (d) the score ----------

  private point(s: Situation): SeriesPoint {
    const priceUsd: Record<string, number> = { [NATIVE]: s.hbarUsd };
    for (const state of s.states) for (const [token, usd] of Object.entries(state.priceUsd)) priceUsd[token] = usd;
    const { usdc, whbar } = NETWORKS[this.agent.parts.network].tokens;
    priceUsd[usdc] ??= 1;
    priceUsd[whbar] ??= s.hbarUsd;
    const pools: SeriesPoint['pools'] = {};
    s.states.forEach((state, i) => {
      const position = s.positions[i];
      if (!state.pool) return;
      const mine = position?.open && position.range?.inRange ? position.range.liquidity : 0n;
      pools[state.venueId] = { sqrtPriceX96: state.pool.sqrtPriceX96, tick: state.pool.tick, liquidity: state.pool.liquidity > mine ? state.pool.liquidity : mine, agentLiquidity: mine };
    });
    return { at: s.at, priceUsd, pools };
  }

  /**
   * The price series from its file. A line that does not read as a point (one cut short by a full disk or a
   * power cut, or the line an append then wrote onto it) is skipped: the series only keeps score, and the loss
   * stop and the caps never read it. The file is then written again with the good lines only, through a
   * temporary file and a rename, so that the next append starts on a line of its own. A dry run writes nothing.
   */
  private loadSeries(): SeriesPoint[] {
    if (this.series) return this.series;
    const file = this.seriesFile;
    if (!existsSync(file)) return (this.series = []);
    const text = readFileSync(file, 'utf8');
    const points: SeriesPoint[] = [];
    const good: string[] = [];
    let skipped = 0;
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let point: SeriesPoint | null = null;
      try {
        point = fromBigJson<SeriesPoint>(line);
      } catch {
        // Not JSON: counted below.
      }
      if (point && typeof point === 'object' && typeof point.at === 'string') {
        points.push(point);
        good.push(line);
      } else {
        skipped += 1;
      }
    }
    this.series = points;
    if (skipped === 0 && (text === '' || text.endsWith('\n'))) return points;
    const what = skipped > 0 ? `${skipped} line(s) of ${basename(file)} could not be read and are dropped` : `the last line of ${basename(file)} has no line end`;
    if (this.agent.parts.dryRun) {
      this.agent.note(`${what}; a dry run leaves the file as it is`);
      return points;
    }
    try {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, good.map((l) => l + '\n').join(''), 'utf8');
      renameSync(tmp, file);
      this.agent.note(`${what}; the file is written again with the ${good.length} good line(s)`);
    } catch (err) {
      this.agent.note(`${what}; the file could not be written again (${err instanceof Error ? err.message : String(err)}), and the series goes on from the good lines`);
    }
    return points;
  }

  /** The price series kept so far, oldest first. */
  seriesSoFar(): readonly SeriesPoint[] {
    return this.loadSeries();
  }

  /** The decimals of every token the series and the books may hold. */
  tokenTable(s: Situation): TokenTable {
    return this.tokens(s);
  }

  /** One more point of the price series, each round. */
  async keepScore(s: Situation): Promise<void> {
    if (this.agent.parts.dryRun || s.states.length === 0) return;
    const series = this.loadSeries();
    const point = this.point(s);
    const last = series[series.length - 1];
    if (last && Date.parse(last.at) >= Date.parse(point.at)) return;
    series.push(point);
    mkdirSync(this.agent.parts.dataDir, { recursive: true });
    try {
      appendFileSync(this.seriesFile, bigJson(point) + '\n');
    } catch (err) {
      // The append may have written part of its line. The series is read from the file again next time, which
      // drops that part before anything is added after it.
      this.series = null;
      throw err;
    }
  }

  /** The capital lines for the books: now, held, left untouched (the ghost) and run by the plain rules alone. */
  capital(s: Situation): BooksSnapshot['capital'] {
    return this.capitalWorked(s).capital;
  }

  /** The capital lines, and whether they were worked out: false when they only repeat the book's own value. */
  private capitalWorked(s: Situation): { capital: BooksSnapshot['capital']; worked: boolean } {
    const flat = { startUsd: s.capitalUsd, nowUsd: s.capitalUsd, holdUsd: s.capitalUsd, ghostUsd: s.capitalUsd, twinUsd: s.capitalUsd };
    if (!s.leash) return { capital: flat, worked: false };
    const armed = this.armed(s);
    const from = armed.since === 'draft' ? 0 : Date.parse(armed.since);
    const series = this.loadSeries().filter((p) => Date.parse(p.at) >= from);
    try {
      const { usdc } = NETWORKS[this.agent.parts.network].tokens;
      const dollarTokens = Object.keys(this.tokens(s)).filter((t) => t !== usdc && isDollarToken(this.agent.parts.network, t));
      const lines = capitalLines({
        start: armed.book,
        series,
        tokens: this.tokens(s),
        nowUsd: s.capitalUsd,
        twin: { lossStopPct: s.leash.lossStopPct, network: this.agent.parts.network, dollarTokens, saleCostBps: LIMITS.twinSaleCostBps },
      });
      return { capital: { ...lines, startUsd: armed.startUsd }, worked: true };
    } catch (err) {
      this.agent.note(`the score lines could not be worked out this hour (${err instanceof Error ? err.message : String(err)}); the books show the book's own value for each`);
      return { capital: { ...flat, startUsd: armed.startUsd }, worked: false };
    }
  }

  // ---------- the tier ladder ----------

  private tiers(): TierSettings {
    return this.agent.parts.tiers ?? tierSettings(this.agent.parts.network, process.env);
  }

  /**
   * The leash after a cut: one tier down, by the agent's own leash message. On the lowest tier there is no tier
   * to drop to, and the cut's older rule stands (`lowest`).
   */
  private afterCut(leash: Leash, lowest: Leash): { leash: Leash; dropped: boolean } {
    try {
      const lower = dropOneTier(leash, this.tiers());
      if (lower) return { leash: lower, dropped: true };
    } catch {
      // A leash the ladder cannot read is cut by the older rule.
    }
    return { leash: lowest, dropped: false };
  }

  /** What a cut says it does, for the notes. */
  private cutWords(cut: { leash: Leash; dropped: boolean }, lowest: string): string {
    return cut.dropped ? `the leash drops one tier, to $${cut.leash.maxTotalUsd} in all, and the agent earns the tier back by its record` : lowest;
  }

  /** What follows a loss stop under this leash, for the stop's public reason. Undefined on the lowest tier: exit-only. */
  stopThen(leash: Leash): string | undefined {
    const cut = this.afterCut(leash, leash);
    return cut.dropped ? `going on one tier lower, with $${cut.leash.maxTotalUsd} in all, once the sale is done` : undefined;
  }

  /**
   * The loss stop's sale is done. When the stop dropped the leash one tier (its cut is on the log and the leash
   * is not exit-only), the stop is measured from the book's value now.
   */
  stopSaleDone(s: Situation, since: string): void {
    const { state } = this.agent;
    if (s.leash && !s.leash.exitOnly && state.snapBacks.includes(`loss-stop:${since}`)) {
      state.stopRebasedAt = s.at;
      this.agent.note('the loss stop dropped the leash one tier and its sale is done: the stop is measured from the book as it stands now');
    }
  }

  /** The fees every open position has earned and not collected, in dollars. */
  private allUnclaimedUsd(s: Situation): number {
    return s.positions.filter((p) => p.open).reduce((sum, p) => sum + this.unclaimedUsd(s, p), 0);
  }

  unclaimedUsd(s: Situation, position: PositionState): number {
    const state = s.states.find((v) => v.venueId === position.venueId);
    let usd = 0;
    for (const u of position.unclaimed) {
      const price = u.token === NATIVE ? s.hbarUsd : (state?.priceUsd[u.token] ?? 0);
      const decimals = this.tokens(s)[u.token]?.decimals ?? 8;
      usd += (Number(u.amount) / 10 ** decimals) * price;
    }
    return usd;
  }

  /** A rough figure for what a position earns in fees per hour, from the grading's own estimate. */
  feesPerHourUsd(s: Situation, venueId: string): number {
    const profile = s.profiles.find((p) => p.venue.id === venueId) as { estimates?: { feeAprPct?: number } } | undefined;
    const value = s.positions.find((p) => p.venueId === venueId)?.valueUsd ?? 0;
    const apr = profile?.estimates?.feeAprPct;
    return typeof apr === 'number' && Number.isFinite(apr) && apr > 0 ? (value * apr) / 100 / 8760 : 0;
  }

  // ---------- (l) the books ----------

  /** Adds a line to the books. True when the line is in the books now: just stored, or there already. */
  private async add(line: LedgerEntry): Promise<boolean> {
    const books = this.agent.parts.books;
    if (!books || this.agent.parts.dryRun) return false;
    try {
      await books.add(line);
      return true;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (why.includes('already in the books')) return true;
      this.agent.note(`a book line was refused: ${why}`);
      return false;
    }
  }

  /**
   * The prices the books value lines at this round. HBAR is valued at the network's exchange rate only, never at a
   * pool's price; without that rate HBAR lines are booked at $0 and say so. Other tokens take the venues' prices.
   */
  pricing(s: Situation | null): BookPricing {
    const network = this.agent.parts.network;
    if (!s) return { network };
    return {
      network,
      ...(s.networkHbarUsd !== undefined ? { usdPerHbar: s.networkHbarUsd } : {}),
      priceUsd: bookPrices({ network, usdPerHbar: s.networkHbarUsd, venuePrices: s.states.map((v) => v.priceUsd) }),
      decimals: this.tokens(s),
    };
  }

  async bookLines(lines: LedgerEntry[]): Promise<void> {
    for (const line of lines) await this.add(line);
  }

  async bookReceipt(s: Situation | null, receipt: ActionReceipt): Promise<void> {
    for (const line of receiptLines(receipt, this.pricing(s))) await this.add(line);
  }

  /**
   * The lines of a send that went through with no receipt, built from the chain's record of its transaction: the
   * lines its receipt would have given, each with `label` at the end of its note (the start of a note says when a
   * line has no price). `withFee` false leaves its network fee out, because a line of the books already holds it.
   */
  async bookFromChain(s: Situation, receipt: BookableReceipt, label: string, withFee: boolean): Promise<void> {
    for (const line of receiptLines(receipt, this.pricing(s))) {
      if (!withFee && line.side === 'cost' && line.source === 'network-fee') continue;
      const note = line.note ? `${line.note.slice(0, TEXT_MAX - label.length - 2)}; ${label}` : label;
      await this.add({ ...line, note });
    }
  }

  async bookFailure(_s: Situation, txId: string, what: string): Promise<void> {
    this.agent.state.pendingFees.push({ txId, what: `failed: ${what}` });
    this.agent.save();
  }

  /** The model's calls ran on the owner's plan: shown in the books as an estimate, outside the totals. */
  async bookModelCall(s: Situation, trace: BrainTrace): Promise<void> {
    if (trace.attempts === 0) return;
    await this.add(
      inferenceEstimateLine({
        at: s.at,
        usd: trace.costUsd,
        basis: `one ${trace.mode} by ${trace.model || 'the model'} (${trace.seconds.toFixed(0)} s${trace.cause ? `, not used: ${trace.cause}` : ''}); the figure is what the CLI itself reported for the call`,
      }),
    );
  }

  /** Looks up the fees of transactions sent since the last time, and books each. A fee not on the mirror node yet stays pending. */
  private async bookPendingFees(s: Situation): Promise<void> {
    const { parts, state } = this.agent;
    for (const txId of parts.logTxIds.splice(0)) state.pendingFees.push({ txId, what: 'a message on the public log' });
    if (!parts.feeMirror || !parts.books) return;
    // The fee of an exit or a collect whose receipt was lost waits while its send is in doubt: if it went through,
    // it is booked with what the send moved, from the chain's record of it, and labelled so. Once the send's fate
    // is known any other way, or the owner resolves it, its fee is booked here as before.
    const inDoubt = new Set([state.unsettled, ...(state.unsettledMore ?? [])].flatMap((m) => (m?.txId ? [txKey(m.txId)] : [])));
    const still: typeof state.pendingFees = [];
    for (const pending of state.pendingFees) {
      if (inDoubt.has(txKey(pending.txId))) {
        still.push(pending);
        continue;
      }
      try {
        const fee = await this.feeOf(pending.txId);
        if (!fee) {
          still.push(pending);
          continue;
        }
        const failed = pending.what.startsWith('failed: ');
        const url = `${NETWORKS[parts.network].hashscan}/transaction/${fee.id}`;
        // A fee is booked only at the network's rate. Without it the fee waits: a line booked at $0 stays at $0.
        if (s.networkHbarUsd === undefined) {
          still.push(pending);
          continue;
        }
        const base = { at: fee.at, txId: pending.txId, url, tinybar: fee.tinybar, usdPerHbar: s.networkHbarUsd };
        // A fee stays pending until its line is in the books: a cost is never dropped because a write failed.
        const booked = await this.add(failed ? failedActionLine({ ...base, what: pending.what.slice(8) }) : networkFeeLine({ ...base, note: pending.what }));
        if (!booked) still.push(pending);
      } catch {
        still.push(pending);
      }
    }
    state.pendingFees = still;
  }

  /** The fee the network charged for a transaction, by its Hedera id or its EVM hash. */
  private async feeOf(txId: string): Promise<{ tinybar: bigint; at: string; id: string } | undefined> {
    const mirror = this.agent.parts.feeMirror!;
    if (/^0x[0-9a-fA-F]{64}$/.test(txId)) {
      const result = (await mirror.get(`/api/v1/contracts/results/${txId}`).catch(() => undefined)) as { timestamp?: string } | undefined;
      if (!result?.timestamp) return undefined;
      const body = (await mirror.get(`/api/v1/transactions?timestamp=${result.timestamp}`)) as { transactions?: { charged_tx_fee?: number; consensus_timestamp?: string }[] };
      const tx = body.transactions?.[0];
      if (!tx || tx.charged_tx_fee === undefined) return undefined;
      return { tinybar: BigInt(tx.charged_tx_fee), at: new Date(Number(result.timestamp.split('.')[0]) * 1000).toISOString(), id: txId };
    }
    const fee = await readChargedFee(mirror, txId);
    return fee ? { tinybar: fee.tinybar, at: fee.consensusAt, id: txId } : undefined;
  }

  /** Money the owner sent the agent is capital, never revenue. Each such transfer is booked once. */
  private async bookOwnerFunding(s: Situation): Promise<void> {
    const { parts, state } = this.agent;
    if (!parts.feeMirror || !parts.roles || !parts.agentAccount) return;
    const { usdc } = NETWORKS[parts.network].tokens;
    const since = state.fundingSeenThrough ?? '0.000000000';
    type Tx = { consensus_timestamp: string; transaction_id: string; result: string; transfers?: { account: string; amount: number }[]; token_transfers?: { account: string; amount: number; token_id: string }[] };
    let body: { transactions?: Tx[] };
    try {
      body = (await parts.feeMirror.get(`/api/v1/transactions?account.id=${parts.agentAccount}&transactiontype=CRYPTOTRANSFER&order=asc&limit=100&timestamp=gt:${since}`)) as { transactions?: Tx[] };
    } catch {
      return;
    }
    for (const tx of body.transactions ?? []) {
      state.fundingSeenThrough = tx.consensus_timestamp;
      if (tx.result !== 'SUCCESS') continue;
      const owner = parts.roles.owner;
      const at = new Date(Number(tx.consensus_timestamp.split('.')[0]) * 1000).toISOString();
      const m = /^(\d+\.\d+\.\d+)-(\d+)-(\d+)$/.exec(tx.transaction_id);
      const txId = m ? `${m[1]}@${m[2]}.${m[3]}` : tx.transaction_id;
      const url = `${NETWORKS[parts.network].hashscan}/transaction/${tx.consensus_timestamp}`;
      const hbarIn = (tx.transfers ?? []).find((t) => t.account === parts.agentAccount && t.amount > 0)?.amount ?? 0;
      const ownerPaidHbar = (tx.transfers ?? []).some((t) => t.account === owner && t.amount < 0);
      if (hbarIn > 0 && ownerPaidHbar) {
        await this.add(ownerFundingLine({ at, txId, url, from: owner, ...pricedFields({ token: 'HBAR', amount: BigInt(hbarIn) }, this.pricing(s), 'HBAR from the owner') }));
      }
      const usdcIn = (tx.token_transfers ?? []).find((t) => t.account === parts.agentAccount && t.token_id === usdc && t.amount > 0)?.amount ?? 0;
      const ownerPaidUsdc = (tx.token_transfers ?? []).some((t) => t.account === owner && t.token_id === usdc && t.amount < 0);
      if (usdcIn > 0 && ownerPaidUsdc) {
        await this.add(ownerFundingLine({ at, txId, url, token: 'USDC', amount: BigInt(usdcIn), usd: usdcIn / 1e6, from: owner, note: 'USDC from the owner' }));
      }
    }
  }

  // ---------- (j) snap-backs: what shortens the leash at once ----------

  /**
   * Publishes the shorter leash a cause decided, once. What is sent is kept on disk before it is sent. When a
   * send's fate is not known (the process stopped, or the publish threw although the message landed), the next
   * try looks for that cut on the log first: found, the cause is done and nothing more is cut. A cause never
   * costs a second tier. Not found, the cut is sent again, worked out from the leash in force now. A cause is
   * also kept for the tier gate's clean test, whether or not its cut reaches the log.
   */
  private async shorten(s: Situation, cause: string, shorter: Leash, why: string): Promise<LogRef | null> {
    const { state, parts } = this.agent;
    if (state.snapBacks.includes(cause) || !s.leash) return null;
    this.blemish(s, cause, why);
    const owed = (state.cutOwed ??= []);
    let kept = owed.find((c) => c.cause === cause);
    if (!kept) {
      kept = { cause, at: s.at, tries: [] };
      owed.push(kept);
    }
    const done = (): void => {
      state.snapBacks.push(cause);
      state.cutOwed = (state.cutOwed ?? []).filter((c) => c.cause !== cause);
      this.agent.save();
    };
    const landed = s.gov?.leashHistory.find((l) => l.via === 'cut' && l.signedBy === parts.agentAccount && kept.tries.some((t) => l.leash.version > t.over && sameCaps(l.leash, t.leash)));
    if (landed) {
      this.agent.note(`the shorter leash for this cause is on the log already (version ${landed.leash.version}): nothing more is cut for it`);
      done();
      return landed.logRef;
    }
    kept.tries = [...kept.tries, { over: s.leash.version, leash: shorter }].slice(-5);
    this.agent.save();
    this.agent.note(`shortening the leash at once: ${why}`);
    try {
      const ref = await this.agent.publish({ v: 1, type: 'leash', leash: shorter });
      // The shorter leash is the one the rest of this round runs under: its guard, its entries, its requests.
      s.leash = shorter;
      // This cut is not the cut of any other cause still owed: theirs are looked for after it.
      for (const other of state.cutOwed ?? []) if (other.cause !== cause) other.tries = other.tries.map((t) => ({ ...t, over: Math.max(t.over, shorter.version) }));
      done();
      return ref;
    } catch (err) {
      this.agent.note(`the shorter leash could not be published; it is tried again next round: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** Keeps what the agent found that cuts the leash, once per cause, for the tier gate's clean test. */
  private blemish(s: Situation, cause: string, what: string): void {
    const { state } = this.agent;
    if ((state.tierBlemishes ?? []).some((b) => b.cause === cause)) return;
    state.tierBlemishes = [...(state.tierBlemishes ?? []), { cause, at: s.at, what: what.slice(0, 200) }].slice(-200);
  }

  /**
   * Every round: a cut that was decided and is not known to be on the log is tried again. It is one tier down
   * from the leash in force now; on the lowest tier, the caps it decided the first time. A cut decided before
   * the owner last re-armed is dropped: the re-arm settled it.
   */
  private async owedCuts(s: Situation, armedSince: string): Promise<void> {
    const { state } = this.agent;
    for (const owed of [...(state.cutOwed ?? [])]) {
      const first = owed.tries[0];
      if (!first || (armedSince !== 'draft' && Date.parse(owed.at) < Date.parse(armedSince))) {
        state.cutOwed = (state.cutOwed ?? []).filter((c) => c !== owed);
        continue;
      }
      if (!s.leash || s.leash.exitOnly) return;
      const cut = this.afterCut(s.leash, { ...shorterOf(s.leash, first.leash), version: s.leash.version + 1 });
      const ref = await this.shorten(s, owed.cause, cut.leash, `a cut decided at ${owed.at} is not on the log yet (${owed.cause}), so ${this.cutWords(cut, 'the leash is cut as it was decided then')}`);
      const alarm = /^false-alarm:(\d+)$/.exec(owed.cause);
      if (ref && alarm && !(state.falseAlarmCuts ?? []).some((c) => c.seq === Number(alarm[1]))) (state.falseAlarmCuts ??= []).push({ seq: Number(alarm[1]), ref });
    }
  }

  /** The loss stop fired this round: one tier down, or exit-only on the lowest tier. */
  async afterStop(s: Situation): Promise<void> {
    if (!s.leash || s.leash.exitOnly) return;
    const cut = this.afterCut(s.leash, afterLossStop(s.leash));
    await this.shorten(s, `loss-stop:${this.armed(s).since}`, cut.leash, `the loss stop fired, so ${this.cutWords(cut, 'the agent may leave and never enter until the owner re-arms')}`);
  }

  /** Checked every round: a ruling against the agent. */
  async snapBacks(s: Situation): Promise<void> {
    if (!s.leash || !s.gov || this.agent.parts.dryRun || s.leash.exitOnly) return;
    // The arming the owner made, not the loss stop's own measure: a ruling is settled only by the owner's re-arm.
    const armedSince = [...s.gov.leashHistory].reverse().find((l) => l.via === 'first-leash' || l.via === 're-arm')?.since ?? 'draft';
    await this.owedCuts(s, armedSince);
    if (!s.leash || s.leash.exitOnly) return;
    const { state } = this.agent;
    // A ruling that already cut the leash is passed over, so a later ruling is still acted on: the leash is
    // not exit-only after a drop, and nothing else would skip the older one. So is one whose cut is owed: it
    // was tried just above.
    const handled = (cause: string): boolean => state.snapBacks.includes(cause) || (state.cutOwed ?? []).some((c) => c.cause === cause);
    for (const p of s.gov.proposals) {
      if (p.how !== 'ruled-against' || p.payer !== this.agent.parts.agentAccount) continue;
      if (armedSince !== 'draft' && p.decidedAt && Date.parse(p.decidedAt) < Date.parse(armedSince)) continue; // before the owner last re-armed
      if (handled(`ruling:${p.proposal.id}`)) continue;
      const cut = this.afterCut(s.leash, afterGuiltyRuling(s.leash));
      await this.shorten(s, `ruling:${p.proposal.id}`, cut.leash, `the arbitrator ruled against ${p.proposal.id}, so ${this.cutWords(cut, 'the leash is exit-only until the owner re-arms')}`);
      return;
    }
    // A court's ruling that the agent broke the promise of a request already in force: the log's own rules
    // only act on a ruling while a request is challenged, so these are read from the governance topic here.
    for (const r of (await this.courtRulings()) ?? []) {
      if (r.outcome !== 'broke') continue;
      if (armedSince !== 'draft' && Date.parse(r.ref.consensusAt) < Date.parse(armedSince)) continue;
      if (handled(`ruling:${r.proposalId}`)) continue;
      const cut = this.afterCut(s.leash, afterGuiltyRuling(s.leash));
      await this.shorten(s, `ruling:${r.proposalId}`, cut.leash, `the court ruled that the agent broke the promise of ${r.proposalId} (dispute ${r.disputeId}), so ${this.cutWords(cut, 'the leash is exit-only until the owner re-arms')}`);
      return;
    }
  }

  /** The court rulings on the governance topic about the agent's own requests. */
  private async courtRulings(): Promise<ReturnType<typeof courtRulingsOnLog> | null> {
    const { parts } = this.agent;
    if (!parts.log || !parts.roles) return [];
    try {
      const mine = new Set((await parts.log.read('approvals')).flatMap((e) => (e.msg.type === 'proposal' && e.payer === parts.agentAccount ? [e.msg.proposal.id] : [])));
      return courtRulingsOnLog(await parts.log.read('approvals'), parts.roles.arbitrator).filter((r) => mine.has(r.proposalId));
    } catch (err) {
      this.agent.note(`court rulings could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** Keeps the book before and after an exit, so the exit can be scored against the ghost an hour later. */
  rememberExit(s: Situation, receipt: ActionReceipt, fractionBps: number): void {
    try {
      const before = this.book(s);
      const share = BigInt(10_000 - fractionBps);
      const after: Book = {
        placements: before.placements.flatMap((p) => {
          if (p.venueId !== receipt.venueId) return [p];
          if (p.kind !== 'pool') return [];
          const liquidity = (p.liquidity * share) / 10_000n;
          return liquidity > 0n ? [{ ...p, liquidity, fees0: 0n, fees1: 0n }] : [];
        }),
        idle: [...before.idle, ...receipt.received],
      };
      const usdPerHbar = s.networkHbarUsd ?? s.hbarUsd;
      const costUsd = receipt.networkFee.token === NATIVE ? (Number(receipt.networkFee.amount) / TINYBAR) * usdPerHbar : 0;
      this.agent.state.exits.push({ seq: receipt.callSeq, at: s.at, before: bigJson(before), after: bigJson(after), costUsd });
      // An exit that falls off the list is never scored: the tier gate reads it as a figure it cannot read.
      for (const lost of this.agent.state.exits.slice(0, -50)) this.keepTierExit({ seq: lost.seq, at: lost.at, savedUsd: null });
      this.agent.state.exits = this.agent.state.exits.slice(-50);
      if (this.agent.has('heir')) this.keepHeirBook({ seq: receipt.callSeq, at: s.at, venueId: receipt.venueId, kind: 'exit', before: bigJson(before), after: bigJson(after), costUsd });
    } catch (err) {
      this.keepTierExit({ seq: receipt.callSeq, at: s.at, savedUsd: null });
      this.agent.note(`exit under call #${receipt.callSeq} will not be scored: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * An exit booked from the chain with no receipt: the book before it was never kept, so it cannot be scored
   * against staying put, and the tier gate reads it as an exit it cannot score.
   */
  unscoredExit(seq: number, at: string, costUsd: number): void {
    this.keepTierExit({ seq, at, savedUsd: null, costUsd });
  }

  /**
   * Keeps an exit for the tier gate, once per call: what it saved against staying put, or null when it could
   * not be scored. An exit with no score fails the record while it is inside the window; it is never read as
   * an exit that lost nothing.
   */
  private keepTierExit(exit: NonNullable<Agent['state']['tierExits']>[number]): void {
    const state = this.agent.state;
    state.tierExits = [...(state.tierExits ?? []).filter((e) => e.seq !== exit.seq), exit].slice(-400);
  }

  // ---------- the heir's record ----------

  private keepHeirBook(book: NonNullable<Agent['state']['heirBooks']>[number]): void {
    const state = this.agent.state;
    state.heirBooks = [...(state.heirBooks ?? []), book].slice(-400);
  }

  /**
   * Keeps the book at each STAY the model said this round on money that is placed, so the heir's record can
   * weigh it, an hour on, against the exit it did not make. A round that could not read every venue keeps none.
   */
  rememberStays(s: Situation): void {
    if (this.agent.parts.dryRun || s.incomplete.length > 0) return;
    for (const msg of this.agent.report.said) {
      if (msg.type !== 'call' || msg.call.word !== 'STAY' || msg.call.decidedBy.by !== 'model') continue;
      const { call } = msg;
      if (!s.positions.some((p) => p.venueId === call.venueId && p.open)) continue;
      try {
        this.keepHeirBook({ seq: call.seq, at: s.at, venueId: call.venueId, kind: 'stay', before: bigJson(this.book(s)), costUsd: this.leaveCostUsd(s, call.venueId) });
      } catch (err) {
        this.agent.note(`call #${call.seq} will not be in the heir's record: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** What leaving a placement would cost, as an estimate: the network fees of the exit, and a held token's sale fee. */
  private leaveCostUsd(s: Situation, venueId: string): number {
    const token = s.refs.find((r) => r.id === venueId)?.kind === 'token-holding';
    const rate = { hbarUsd: s.hbarUsd, ...(s.networkHbarUsd !== undefined ? { networkHbarUsd: s.networkHbarUsd } : {}) };
    const feesUsd = (Number(hbarSpent(leaveSteps(token ? 'token' : 'pool', false), rate)) / TINYBAR) * (s.networkHbarUsd ?? s.hbarUsd);
    const valueUsd = s.positions.find((p) => p.venueId === venueId)?.valueUsd ?? 0;
    return feesUsd + (token ? valueUsd * 0.003 : 0); // a held token is sold through a pool, at the common 0.3%
  }

  /** The kept books, read back. */
  heirBooks(): KeptBook[] {
    return (this.agent.state.heirBooks ?? []).map((b) => ({
      seq: b.seq,
      at: b.at,
      venueId: b.venueId,
      kind: b.kind,
      before: fromBigJson<Book>(b.before),
      ...(b.after !== undefined ? { after: fromBigJson<Book>(b.after) } : {}),
      costUsd: b.costUsd,
    }));
  }

  /** The heir's writer ran on the owner's plan: shown in the books as an estimate, outside the totals. */
  async bookWriterCall(s: Situation, answer: ClaudeAnswer, what: string): Promise<void> {
    await this.add(
      inferenceEstimateLine({
        at: s.at,
        usd: answer.costUsd,
        basis: `the heir's writer by ${answer.models.join(', ') || 'the model'} (${(answer.durationMs / 1000).toFixed(0)} s, ${what}); the figure is what the CLI itself reported for the call`,
      }),
    );
  }

  /** Hourly: an exit with no public record behind it that cost more than the set amount halves the caps. */
  private async falseAlarms(s: Situation): Promise<void> {
    if (!s.leash) return;
    const { state, record, parts } = this.agent;
    const waiting: typeof state.exits = [];
    for (const exit of state.exits) {
      if (Date.parse(s.at) - Date.parse(exit.at) < parts.tune.hourlyMs) {
        waiting.push(exit);
        continue;
      }
      const published = record.calls.find((c) => c.call.seq === exit.seq);
      if (!published) {
        this.keepTierExit({ seq: exit.seq, at: exit.at, savedUsd: null });
        this.agent.note(`exit #${exit.seq} is not scored: its call is not on the public record`);
        continue;
      }
      try {
        const series = this.loadSeries().filter((p) => Date.parse(p.at) >= Date.parse(exit.at));
        if (series.length < 2) {
          waiting.push(exit);
          continue;
        }
        const score = scoreMove({ before: fromBigJson<Book>(exit.before), after: fromBigJson<Book>(exit.after), series, tokens: this.tokens(s), costUsd: exit.costUsd });
        // Every scored exit is kept for the tier gate: what an exit lost against staying put counts against the record.
        this.keepTierExit({ seq: exit.seq, at: exit.at, savedUsd: score.savedUsd, costUsd: exit.costUsd });
        if (isCostlyFalseAlarm({ call: published.call, savedUsd: score.savedUsd, maxCostUsd: parts.tune.costlyFalseAlarmUsd })) {
          const cut = this.afterCut(s.leash, afterCostlyFalseAlarm(s.leash));
          const ref = await this.shorten(s, `false-alarm:${exit.seq}`, cut.leash, `exit #${exit.seq} cited no public record and cost $${(-score.savedUsd).toFixed(2)} against staying put, so ${this.cutWords(cut, 'every cap is halved')}`);
          // The cut is the public record of the costly false alarm: a promise of a clean record reads it.
          if (ref) (state.falseAlarmCuts ??= []).push({ seq: exit.seq, ref });
        }
      } catch (err) {
        if (!(state.tierExits ?? []).some((e) => e.seq === exit.seq)) this.keepTierExit({ seq: exit.seq, at: exit.at, savedUsd: null });
        this.agent.note(`exit #${exit.seq} could not be scored: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    state.exits = waiting;
  }

  /**
   * Hourly: every promise behind a grant that is in force is checked against the public record. The time
   * read through is taken first, then every topic is read again, so no list misses a message the check
   * thinks it covers. Broken: the leash goes back, with the records the answer rests on put on the log.
   * Not settled by code (a record it needs is missing for good): the owner, who is the arbitrator, is told
   * once, and nothing is cut.
   */
  private async promises(s: Situation): Promise<void> {
    const { parts, record, state } = this.agent;
    if (!s.leash || !s.gov || !parts.log || !parts.agentAccount) return;
    if (!s.gov.proposals.some((p) => p.proposal.kind === 'leash' && p.state === 'in-force' && p.payer === parts.agentAccount && p.proposal.promise)) return;
    const readThrough = await parts.log.horizon();
    await record.refresh(parts.log, parts.agentAccount);
    const gov = parts.roles ? await readGovernance(parts.log, parts.roles, parts.challengePeriodMs) : s.gov;
    const granted = gov.proposals.filter((p) => p.proposal.kind === 'leash' && p.state === 'in-force' && p.payer === parts.agentAccount && p.proposal.promise);
    const rulings = await this.courtRulings();
    const blemishes: Blemish[] = [
      ...record.incidents.map((i) => incidentBlemish(i, i.ref)),
      ...gov.proposals.filter((p) => p.how === 'ruled-against' && p.decidedAt).map((p): Blemish => ({ at: p.decidedAt!, kind: 'guilty-ruling', ...(p.ruling ? { ref: p.ruling.ref } : {}) })),
      ...(rulings ?? []).filter((r) => r.outcome === 'broke').map((r): Blemish => ({ at: r.ref.consensusAt, kind: 'guilty-ruling', ref: r.ref })),
      ...(state.falseAlarmCuts ?? []).map((c): Blemish => ({ at: c.ref.consensusAt, kind: 'costly-false-alarm', ref: c.ref })),
    ];
    if (!rulings) this.agent.note('promises that rest on court rulings stay pending this hour: the rulings could not be read');
    const books: BooksRecord[] = (await parts.log.read('books')).flatMap((e) =>
      e.msg.type === 'books' && e.payer === parts.agentAccount ? [booksRecord(e.msg, e.ref, this.keptSnapshot(e.msg.hash))] : [],
    );
    for (const grant of granted) {
      const check = checkPromise(grant.proposal.promise!, {
        readThrough,
        ...(grant.decidedAt ? { startAt: grant.decidedAt } : {}),
        calls: record.calls,
        receipts: record.receipts,
        blemishes,
        // The false alarms are known from this agent's own files; a fresh data folder would not hold the older ones.
        blemishesRead: ['incident', ...(rulings ? (['guilty-ruling'] as const) : []), ...(state.falseAlarmCuts !== undefined || state.exits.length === 0 ? (['costly-false-alarm'] as const) : [])],
        books,
      });
      if (check.state === 'pending' && check.needsArbitrator) {
        if ((state.arbitratorAsked ??= []).includes(grant.proposal.id)) continue;
        try {
          await this.agent.publish({
            v: 1,
            type: 'incident',
            what: `The promise of ${grant.proposal.id} cannot be settled by code: ${check.why}${check.needs ? ` It needs: ${check.needs}` : ''} The owner, as arbitrator, decides; nothing is cut on it.`.slice(0, 1500),
            at: s.at,
            evidence: this.referenceLinks(check.references),
          });
          state.arbitratorAsked.push(grant.proposal.id);
          this.agent.save();
        } catch (err) {
          this.agent.note(`the note to the arbitrator about ${grant.proposal.id} did not reach the log: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (check.state !== 'broken') continue;
      // Back to the leash from before that grant, or tighter where something else cut it since.
      const index = gov.leashHistory.findIndex((l) => l.via === 'proposal' && l.proposalId === grant.proposal.id);
      const before = index > 0 ? gov.leashHistory[index - 1] : undefined;
      const cause = `promise:${grant.proposal.id}`;
      if (state.snapBacks.includes(cause)) continue;
      if (!before || before.leash.version >= s.leash.version) {
        // No older leash to go back to: nothing is cut, and the gate's clean test still reads the broken promise.
        this.blemish(s, cause, `the promise of ${grant.proposal.id} was broken (${check.why})`);
        continue;
      }
      // One event costs one tier. What breaks a promise (a loss stop, a ruling, a costly false alarm) cuts the
      // leash by itself; when no money cap of the leash in force is above the leash from before the grant any
      // more, the room that grant gave is gone already and nothing more is cut.
      const stillLonger = longerOn(s.leash, before.leash).filter((f) => f.startsWith('max'));
      if (stillLonger.length === 0) {
        this.blemish(s, cause, `the promise of ${grant.proposal.id} was broken (${check.why})`);
        await this.agent
          .publish({ v: 1, type: 'incident', what: `The promise of ${grant.proposal.id} was broken: ${check.why} The leash is already no longer than it was before that grant, so nothing more is cut.`.slice(0, 1500), at: s.at, evidence: this.referenceLinks(check.references) })
          .then(() => {
            state.snapBacks.push(cause);
            this.agent.note(`the promise of ${grant.proposal.id} was broken (${check.why}); the leash is already no longer than before that grant, so nothing more is cut`);
            this.agent.save();
          })
          .catch((err: unknown) => this.agent.note(`the records behind the broken promise did not reach the log: ${err instanceof Error ? err.message : String(err)}`));
        continue;
      }
      await this.agent
        .publish({ v: 1, type: 'incident', what: `The promise of ${grant.proposal.id} was broken: ${check.why}`.slice(0, 1500), at: s.at, evidence: this.referenceLinks(check.references) })
        .catch((err: unknown) => this.agent.note(`the records behind the broken promise did not reach the log: ${err instanceof Error ? err.message : String(err)}`));
      const cut = this.afterCut(s.leash, afterBrokenPromise(s.leash, before.leash));
      await this.shorten(s, cause, cut.leash, `the promise of ${grant.proposal.id} was broken (${check.why}), so ${this.cutWords(cut, 'the leash goes back to what it was before that grant')}`);
      return;
    }
  }

  /** The records a promise answer rests on, as links anyone can open. */
  private referenceLinks(refs: PromiseReference[]): Evidence[] {
    const hashscan = NETWORKS[this.agent.parts.network].hashscan;
    return refs.slice(-50).flatMap((r) => {
      const url = r.url ?? (r.topicId && r.sequenceNumber !== undefined ? `${hashscan}/topic/${r.topicId}/message/${r.sequenceNumber}` : undefined);
      return url ? [{ what: r.what.slice(0, 300), url }] : [];
    });
  }

  /** Where the snapshot behind each published books message is kept, by its hash. */
  private snapshotFile(hash: string): string {
    return join(this.agent.parts.dataDir, 'books-snapshots', this.agent.parts.network, `${hash.replace(/[^a-zA-Z0-9]/g, '_')}.json`);
  }

  /** The snapshot that was published under this hash, if this agent kept it. */
  private keptSnapshot(hash: string): (Omit<BooksSnapshot, 'entries'> & { entries: BooksLine[] }) | undefined {
    const file = this.snapshotFile(hash);
    if (!existsSync(file)) return undefined;
    try {
      return fromBigJson(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      return undefined;
    }
  }

  /**
   * The books on the books topic: a little under every hour, so that no two records are more than an hour
   * apart, and again in the next round when a publish fails. The snapshot behind each message is kept on
   * disk by its hash, so a promise can be checked against the very lines that were published.
   */
  private async publishBooks(s: Situation): Promise<void> {
    const { parts, state } = this.agent;
    if (!parts.books || !parts.log || parts.dryRun) return;
    const every = Math.floor((parts.tune.hourlyMs * 55) / 60);
    if (state.lastBooksAt && Date.parse(s.at) - Date.parse(state.lastBooksAt) < every) return;
    const periodStart = state.booksPeriodStart ?? '2020-01-01T00:00:00.000Z';
    try {
      const lines = this.capitalWorked(s);
      const snapshot = await parts.books.snapshot({ at: s.at, periodStart, capital: lines.capital });
      // The snapshot's entries, not the file's: the snapshot has put every payer to the team list again.
      const statement = statementLine(summaryOf(snapshot.entries));
      this.agent.note(`books: ${statement}`);
      const msg = booksMessage(snapshot, statement);
      const file = this.snapshotFile(msg.hash);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, JSON.stringify(bigJson(snapshot)));
      await this.agent.publish(msg);
      state.booksPeriodStart ??= periodStart;
      state.lastBooksAt = s.at;
      // The tier gate reads the same capital lines the books just published. A round that could not read every
      // venue, or could not work the lines out, leaves no sample.
      if (s.leash && lines.worked && s.incomplete.length === 0) {
        const sample = { at: s.at, since: this.armed(s).since, nowUsd: lines.capital.nowUsd, holdUsd: lines.capital.holdUsd, unclaimedUsd: this.allUnclaimedUsd(s) };
        state.tierSamples = [...(state.tierSamples ?? []), sample].slice(-600);
      }
    } catch (err) {
      this.agent.note(`the books could not be published; tried again next round: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Asks for the next tier of the ladder, and only when the record of the window has earned it: the book beat
   * holding, it is net positive, and no cut fell in the window. At most one request waits at a time, each asks
   * for exactly the next tier, and each carries a promise anyone can check. After a cut the same record earns
   * the lost tier back: no re-arm is needed for that. An exit-only leash asks for nothing; only the owner re-arms.
   *
   * A lookup tool is asked for in the same request and on the same record, never apart from it: the tools the
   * version in the seat asks for and the leash does not give (its ghost run used the deep review's), as far as
   * the tier asked for may carry them and the leash's lists have room.
   */
  async leashRequests(s: Situation, _allocation: Allocation): Promise<void> {
    const { parts, state } = this.agent;
    if (!s.leash || !s.gov?.leash || parts.dryRun || s.leash.exitOnly) return;
    // A leash cut this round is newer than the one this round read from the log: nothing is asked on top of it.
    if (s.gov.leash.leash.version !== s.leash.version) return;
    const mine = s.gov.proposals.filter((p) => p.proposal.kind === 'leash' && p.payer === parts.agentAccount);
    if (mine.some((p) => p.state === 'waiting' || p.state === 'challenged')) return;
    const settings = this.tiers();
    const windowMs = settings.windowHours * parts.tune.hourlyMs;
    const now = Date.parse(s.at);
    // One request a window, and the record is judged once an hour.
    if (state.leashRequestAt && now - Date.parse(state.leashRequestAt) < windowMs) return;
    if (state.tierCheckedAt && now - Date.parse(state.tierCheckedAt) < parts.tune.hourlyMs) return;
    if (s.incomplete.length > 0 || !parts.books) return; // the book is not whole this round, or no books are kept
    // Money that moved this round is in the books already and not in the book as this round read it: fees just
    // collected would count twice (as collected, and as still waiting). The record is judged in the next round.
    if (this.agent.report.moved.length > 0) return;
    state.tierCheckedAt = s.at;
    try {
      const to = tierAbove(s.leash, settings);
      if (!to) return;
      const lines = this.capitalWorked(s);
      if (!lines.worked) return;
      // The clean test reads the cuts on the log, and what the agent itself found that cuts the leash: a cut
      // whose message never reached the log counts all the same.
      const cuts = [
        ...s.gov.leashHistory.filter((l) => l.via === 'cut' || l.via === 'exit-only').map((l) => ({ at: l.since, what: l.via === 'cut' ? 'a cut to the leash' : "the owner's exit-only order" })),
        ...(state.tierBlemishes ?? []).map((b) => ({ at: b.at, what: b.what })),
      ];
      // The network fees of earlier rounds go into the books before the record is judged. One that is still
      // missing fails the record: its cost belongs to the window. This round's own messages are not waited for.
      const earlier = new Set(state.pendingFees.map((f) => f.txId));
      await this.bookPendingFees(s);
      const feesNotBooked = state.pendingFees.filter((f) => earlier.has(f.txId)).length;
      const verdict = judgeRecord({
        now: s.at,
        windowMs,
        maxGapMs: MAX_BOOKS_GAP_HOURS * parts.tune.hourlyMs,
        armedSince: this.armed(s).since,
        leashSince: s.gov.leash.since,
        samples: state.tierSamples ?? [],
        live: { nowUsd: lines.capital.nowUsd, holdUsd: lines.capital.holdUsd, unclaimedUsd: this.allUnclaimedUsd(s) },
        lines: parts.books.all(),
        scoredExits: (state.tierExits ?? []).map((e) => ({ ...e, savedUsd: e.savedUsd ?? NaN })),
        unscoredExits: state.exits,
        cuts,
        feesNotBooked,
      });
      if (!verdict.ok) {
        this.agent.note(`no request for tier ${to.n} this hour: ${verdict.why.join('; ')}`);
        return;
      }
      // The tools owed to the version in the seat, as far as this tier may ask for them. The others wait.
      const mayAsk = toolsForTier(to.n, this.agent.has('heir') ? this.agent.heir.toolsOwed(s) : undefined);
      // A list that is full takes no more. The tool stays owed and the caps are still asked for.
      const tools = { ...toolsThatFit(toolsInForce(s.leash), mayAsk.ask), notYet: mayAsk.notYet };
      for (const t of tools.noRoom) this.agent.note(`the tool ${t.entry} for ${ROLE_WORDS[t.role]} is owed and not asked for: the leash's list for ${ROLE_WORDS[t.role]} is full`);
      for (const t of tools.notYet) this.agent.note(`the tool ${t.entry} for ${ROLE_WORDS[t.role]} is owed and not asked for yet: a request for tier ${t.tier} is the first that may carry it`);
      let why = requestWhy({ from: tierOf(s.leash, settings), to, leashTotalUsd: s.leash.maxTotalUsd, figures: verdict.figures, holdsUsd: s.capitalUsd });
      // The reason names the tools where it has the room; the requested leash names them either way.
      const toolsWhy = tools.ask ? ` Also asks for ${toolWords(tools.ask)}: read-only, tried in the ghost run of the version in the seat.` : '';
      if (why.length + toolsWhy.length <= 500) why += toolsWhy;
      const proposal = buildLeashRequest(
        s.leash,
        {
          ...tierWish(s.leash, to),
          ...(tools.ask ? { addTools: tools.ask } : {}),
          why,
          promise: { kind: 'no-loss-stop', withinHours: 24 },
        },
        { now: s.at },
      );
      // A request a court could not quote is not made: its id and promise line must pass the contract's checks.
      const problems = fieldProblems({ requestId: proposal.id, promise: proposal.promise ?? '' });
      if (problems.length > 0) throw new Error(`a court could not quote this request: ${problems.join('; ')}`);
      await this.agent.publish({ v: 1, type: 'proposal', proposal });
      state.leashRequestAt = s.at;
      this.agent.note(`asked for tier ${to.n}${tools.ask ? ` and for ${toolWords(tools.ask)}` : ''}: ${proposal.body.kind === 'leash' ? proposal.body.why : ''}`);
      this.agent.save();
    } catch (err) {
      this.agent.note(`no leash request was made: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---------- the hourly step ----------

  async hourly(s: Situation): Promise<void> {
    const { parts, state } = this.agent;
    if (parts.dryRun) return;
    await this.publishBooks(s);
    const last = state.lastHourlyAt ? Date.parse(state.lastHourlyAt) : 0;
    if (Date.parse(s.at) - last < parts.tune.hourlyMs) return;
    state.lastHourlyAt = s.at;
    await this.bookPendingFees(s);
    await this.bookOwnerFunding(s);
    if (s.leash) {
      await this.promises(s);
      await this.falseAlarms(s);
    }
    if (this.agent.has('heir')) {
      await this.agent.heir.draftNext(s);
      await this.agent.heir.startNext(s);
    }
    this.agent.save();
  }
}

/** True when two leashes give the same money caps and the same exit-only switch. */
function sameCaps(a: Leash, b: Leash): boolean {
  const grades = ['A', 'B', 'C', 'D'] as const;
  return a.maxTotalUsd === b.maxTotalUsd && a.maxMovingUsd === b.maxMovingUsd && a.exitOnly === b.exitOnly && a.dataBudgetUsdPerDay === b.dataBudgetUsdPerDay && grades.every((g) => a.maxUsdByGrade[g] === b.maxUsdByGrade[g]);
}
