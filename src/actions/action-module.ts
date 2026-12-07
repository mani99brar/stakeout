// The fixed action module: the one path from a published call to a transaction.
//
// A model can only say one of four words about a venue. This module turns the word into the single kind of
// action that word allows, and refuses everything else before any adapter is touched:
//   STAY      collect only
//   PARTIAL   an exit of exactly the call's fraction
//   LEAVE     a full exit, and the loss stop's swaps (sales into USDC only)
//   RE-ENTER  an enter (a first entry too), and before it one swap inside the venue's own pool, between that
//             pool's two tokens, so the wallet holds them in the entry's ratio. A token holding gets no swap:
//             its enter does the buying.
// It also refuses unless the call is on the public log, the action is for the call's venue, and the leash
// check passes. One door stands beside "on the public log": an exit whose call was sent and missed its
// publish deadline may go ahead (see `LateCall`), because an exit that is due does not wait for a slow log. It never chooses a destination: adapters pay the signer's own account and nothing else.
//
// The call and the action are copied on arrival, so what was checked is what is sent. Actions run one at a
// time, each to its end, so two of them can never both pass the "one call, one move" check. What a call has
// already done is kept in a ledger; give it a durable one (./done-ledger.ts) and the check survives a restart.
import type { Action, ActionGuard, ActionReceipt, GuardContext, PublishedCall, VenueAdapter, VenueRef } from '../types.js';
import { NETWORKS } from '../config.js';
import { VenueRefused } from '../venues/ports.js';

export type RefusalCode =
  | 'no-log-reference' // the call is not on the public log
  | 'wrong-venue' // the action is for a different venue than the call
  | 'word-does-not-allow' // the action's kind does not fit the call's word
  | 'fraction-mismatch' // PARTIAL: the exit is not exactly the call's fraction; LEAVE: the exit is not everything
  | 'guard' // the leash check said no
  | 'already-done' // this call already had its one enter, exit, collect or entry swap, or an attempt whose outcome is unknown
  | 'unknown-venue'; // no adapter is registered for the venue

export class ActionRefused extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'ActionRefused';
  }
}

/**
 * Remembers which calls have already been acted on. The default lives in memory; pass a durable one to survive
 * restarts. All three methods are synchronous on purpose: `add` must be safely stored before the send starts.
 *
 * A key reads `<network>:<topic id>:<call seq>:<action kind>`, so one ledger can serve several topics.
 */
export interface DoneLedger {
  has(key: string): boolean;
  add(key: string): void;
  /**
   * Forgets a key that was written before a send which then provably did not happen. A ledger without it
   * keeps the key, so a refused enter or partial exit spends its call and needs a new one.
   */
  delete?(key: string): unknown;
}

/**
 * The key under which the done ledger keeps one kind of action of one call: the network of the venue's adapter,
 * the topic the call was sent to, the call's number and the action's kind.
 */
export function doneLedgerKey(network: VenueRef['network'], topicId: string, callSeq: number, kind: Action['kind']): string {
  return `${network}:${topicId}:${callSeq}:${kind}`;
}

export interface ActionModuleOptions {
  /** Where the record of calls already acted on is kept. In memory by default, so it is lost on a restart. */
  done?: DoneLedger;
  /**
   * Says whether an adapter's error proves that no money moved. By default only an adapter's own refusal
   * does: it is raised before anything is sent. Any other error (a lost connection after sending, a missing
   * receipt, a failed clean-up after the main step) leaves the outcome unknown.
   */
  movedNothing?: (err: unknown) => boolean;
}

/**
 * For an exit whose call was handed to the public log and was not confirmed within its deadline. The log
 * is slow, the exit is due, and the agent reports the late call itself. Only an exit under LEAVE or PARTIAL
 * passes this way; an enter, a swap or a collect never does. `topicId` is the topic the call was sent to,
 * so the "one call, one move" record is kept under the same key as for a call that landed in time.
 */
export interface LateCall {
  topicId: string;
}

const FULL_EXIT_BPS = 10_000;
const NATIVE = 'HBAR';

/**
 * True when the swap gives one token of the venue's own pool and takes the other. Only a liquidity pool
 * qualifies. Native HBAR and the pool's wrapped-HBAR token are one asset, so a swap between those two is not
 * a swap between the pool's two tokens.
 */
function swapsInsideOwnPool(ref: VenueRef, swap: Extract<Action, { kind: 'swap' }>): boolean {
  if (ref.kind !== 'saucerswap-v2-pool' || !Array.isArray(ref.tokens) || ref.tokens.length !== 2) return false;
  const wrapped = NETWORKS[ref.network]?.tokens.whbar;
  const side = (token: string): number => ref.tokens.findIndex((held) => held === token || (token === NATIVE && held === wrapped));
  const give = side(swap.give.token);
  const take = side(swap.min.token);
  return give !== -1 && take !== -1 && give !== take;
}

export class ActionModule {
  private readonly adapters = new Map<string, VenueAdapter>();
  private readonly done: DoneLedger;
  private readonly movedNothing: (err: unknown) => boolean;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(adapters: VenueAdapter[], opts: ActionModuleOptions = {}) {
    for (const adapter of adapters) {
      if (this.adapters.has(adapter.ref.id)) throw new Error(`two adapters for venue ${adapter.ref.id}`);
      this.adapters.set(adapter.ref.id, adapter);
    }
    this.done = opts.done ?? new Set<string>();
    this.movedNothing = opts.movedNothing ?? ((err) => err instanceof VenueRefused);
  }

  /**
   * Runs one action under one published call, or throws ActionRefused. Every check runs before the adapter is
   * called, so a refusal moves nothing.
   */
  async execute(publishedCall: PublishedCall, action: Action, guard: ActionGuard, ctx: GuardContext): Promise<ActionReceipt> {
    // Copies: a caller that changes its objects afterwards cannot change what was checked or what is sent.
    const frozenCall = structuredClone(publishedCall);
    const frozenAction = structuredClone(action);
    // One at a time: the next action starts only when this one has settled, whether it worked or not.
    const run = this.queue.then(() => this.executeOne(frozenCall, frozenAction, guard, ctx));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Runs an exit under a call that missed its publish deadline. Everything `execute` checks is checked
   * here too, except that the call's place on the log is not known yet.
   */
  async executeLateExit(call: PublishedCall['call'], late: LateCall, action: Action, guard: ActionGuard, ctx: GuardContext): Promise<ActionReceipt> {
    const frozenCall = structuredClone(call);
    const frozenAction = structuredClone(action);
    const topicId = String(late?.topicId ?? '');
    const run = this.queue.then(() => {
      if (!/^\d+\.\d+\.\d+$/.test(topicId)) throw new ActionRefused('no-log-reference', `call ${frozenCall.seq} names no topic it was sent to`);
      const exitWord = frozenCall.word === 'LEAVE' || frozenCall.word === 'PARTIAL';
      if (frozenAction.kind !== 'exit' || !exitWord) {
        throw new ActionRefused('no-log-reference', `only an exit under LEAVE or PARTIAL may go ahead of a slow log, not ${frozenAction.kind} under ${frozenCall.word}`);
      }
      return this.executeOne({ call: frozenCall, ref: undefined }, frozenAction, guard, ctx, topicId);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async executeOne(
    publishedCall: { call: PublishedCall['call']; ref: PublishedCall['ref'] | undefined },
    action: Action,
    guard: ActionGuard,
    ctx: GuardContext,
    lateTopicId?: string,
  ): Promise<ActionReceipt> {
    const { call, ref } = publishedCall;

    // 1. Words before money: the call must be on the public log.
    const onLog =
      ref !== undefined &&
      ref !== null &&
      /^\d+\.\d+\.\d+$/.test(ref.topicId ?? '') &&
      Number.isInteger(ref.sequenceNumber) &&
      ref.sequenceNumber >= 1 &&
      typeof ref.consensusAt === 'string' &&
      !Number.isNaN(Date.parse(ref.consensusAt));
    if (!onLog && lateTopicId === undefined) throw new ActionRefused('no-log-reference', `call ${call.seq} has no reference to a message on the public log`);
    const topicId = onLog ? ref.topicId : lateTopicId!;

    // 2. The action is for the venue the call names.
    if (action.venueId !== call.venueId) {
      throw new ActionRefused('wrong-venue', `call ${call.seq} is about ${call.venueId}; the action is for ${action.venueId}`);
    }

    // Looked up now because RE-ENTER needs to know what kind of venue this is; a missing adapter is refused
    // below, after the word check, so a wrong kind of action is always named as that.
    const adapter = this.adapters.get(action.venueId);

    // 3. The action is the kind the word allows.
    switch (call.word) {
      case 'STAY':
        if (action.kind !== 'collect') throw new ActionRefused('word-does-not-allow', `STAY allows collecting fees only, not ${action.kind}`);
        break;
      case 'PARTIAL': {
        if (action.kind !== 'exit') throw new ActionRefused('word-does-not-allow', `PARTIAL allows a partial exit only, not ${action.kind}`);
        const fraction = call.fractionBps;
        const valid = fraction !== undefined && Number.isInteger(fraction) && fraction >= 1 && fraction < FULL_EXIT_BPS;
        if (!valid || action.fractionBps !== fraction) {
          throw new ActionRefused('fraction-mismatch', `PARTIAL call ${call.seq} said ${String(fraction)} bps; the exit asks for ${action.fractionBps}`);
        }
        break;
      }
      case 'LEAVE':
        if (action.kind === 'exit') {
          if (action.fractionBps !== FULL_EXIT_BPS) {
            throw new ActionRefused('fraction-mismatch', `LEAVE means everything; the exit asks for ${action.fractionBps} bps`);
          }
          // A LEAVE that also names a share says two things at once; the log must say what the money does.
          if (call.fractionBps !== undefined && call.fractionBps !== FULL_EXIT_BPS) {
            throw new ActionRefused('fraction-mismatch', `LEAVE call ${call.seq} also says ${call.fractionBps} bps; a share belongs to PARTIAL`);
          }
        } else if (action.kind === 'swap') {
          // A swap is the loss stop's sale and nothing else, so only a call the loss-stop rule made carries one.
          const lossStop = call.decidedBy.by === 'rule' && call.decidedBy.rule === 'loss-stop';
          if (!lossStop) throw new ActionRefused('word-does-not-allow', 'a swap is allowed only under a LEAVE made by the loss stop');
        } else {
          throw new ActionRefused('word-does-not-allow', `LEAVE allows a full exit and the loss stop's swaps, not ${action.kind}`);
        }
        break;
      case 'RE-ENTER':
        if (action.kind === 'swap') {
          if (!adapter) throw new ActionRefused('unknown-venue', `no adapter for venue ${action.venueId}`);
          if (adapter.ref.kind === 'token-holding') {
            throw new ActionRefused('word-does-not-allow', 'a token holding is bought by its enter; RE-ENTER carries no swap there');
          }
          if (!swapsInsideOwnPool(adapter.ref, action)) {
            throw new ActionRefused(
              'word-does-not-allow',
              `RE-ENTER allows a swap only between the two tokens of ${action.venueId}'s own pool, not ${action.give.token} for ${action.min.token}`,
            );
          }
        } else if (action.kind !== 'enter') {
          throw new ActionRefused('word-does-not-allow', `RE-ENTER allows an enter and the swap that prepares it, not ${action.kind}`);
        }
        break;
      default:
        throw new ActionRefused('word-does-not-allow', `unknown word ${String((call as { word: unknown }).word)}`);
    }

    if (!adapter) throw new ActionRefused('unknown-venue', `no adapter for venue ${action.venueId}`);

    // 4. One call, one move. The loss stop sells in slices, so its swaps may repeat; nothing else may.
    // An entry gets one swap, and none once its enter has gone out: after that there is nothing left to prepare.
    const keyOf = (kind: Action['kind']): string => doneLedgerKey(adapter.ref.network, topicId, call.seq, kind);
    const doneKey = keyOf(action.kind);
    const entrySwap = action.kind === 'swap' && call.word === 'RE-ENTER';
    const spent = action.kind === 'swap' ? entrySwap && (this.done.has(doneKey) || this.done.has(keyOf('enter'))) : this.done.has(doneKey);
    if (spent) {
      throw new ActionRefused(
        'already-done',
        entrySwap && !this.done.has(doneKey)
          ? `call ${call.seq} already had its enter; a swap after it prepares nothing`
          : `call ${call.seq} already had its ${action.kind}, or an attempt whose outcome is not known; read the position and publish a new call`,
      );
    }

    // 5. The leash.
    const verdict = guard(action, ctx);
    if (!verdict || verdict.ok !== true) {
      throw new ActionRefused('guard', `the leash check refused: ${verdict?.why ?? 'no reason given'}`);
    }

    // The loss stop sells into dollars and never buys: its swap must pay out the network's USDC.
    if (action.kind === 'swap' && call.word === 'LEAVE') {
      const dollar = NETWORKS[adapter.ref.network]?.tokens.usdc;
      if (dollar === undefined || action.min.token !== dollar) {
        throw new ActionRefused('word-does-not-allow', `the loss stop's swap sells for USDC; this one would pay out ${action.min.token}`);
      }
    }

    // An enter, an entry swap or a partial exit that may have gone through must not be repeated under the
    // same call: a second one would move more than the call said. So it is written down before anything is
    // sent, which also covers a crash between the send and the next line, and is taken back only when the
    // adapter's error proves nothing moved. A full exit and a collect are safe to try again, because a second
    // one finds nothing left to take.
    const repeatMovesMore = action.kind === 'enter' || entrySwap || (action.kind === 'exit' && action.fractionBps !== FULL_EXIT_BPS);
    if (repeatMovesMore) this.done.add(doneKey);
    let receipt: ActionReceipt;
    try {
      receipt = await adapter.execute(action, call.seq);
    } catch (err) {
      if (repeatMovesMore && this.movedNothing(err)) this.done.delete?.(doneKey);
      throw err;
    }
    if (action.kind !== 'swap' && !repeatMovesMore) {
      try {
        this.done.add(doneKey);
      } catch {
        // The money has moved and the receipt must reach the caller. A full exit or a collect that is not
        // written down can at worst be tried again, and a second one finds nothing left to take.
      }
    }
    return receipt;
  }
}
