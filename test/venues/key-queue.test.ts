import { describe, expect, it } from 'vitest';
import type { Signer } from '../../src/hedera.js';
import { createMarketClient } from '../../src/market/client.js';
import type { Question } from '../../src/types.js';
import { HederaSender, KeyQueue, MirrorChain, keyQueue, throughQueue } from '../../src/venues/index.js';
import { FakeMarket } from '../market/fake-market.js';

/** A promise the test settles by hand, standing in for a transaction waiting for its receipt. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('one queue per key', () => {
  it('runs tasks one at a time, in the order they were queued, each to its end', async () => {
    const queue = new KeyQueue('testnet 0.0.5001');
    const gates = [deferred<string>(), deferred<string>(), deferred<string>()];
    const events: string[] = [];
    const runs = gates.map((gate, i) =>
      queue.run(async () => {
        events.push(`start ${i}`);
        const value = await gate.promise;
        events.push(`end ${i}`);
        return value;
      }),
    );
    await tick();
    expect(events).toEqual(['start 0']);
    expect(queue.pending).toBe(3);
    gates[2]!.resolve('c'); // a later task being ready does not let it jump ahead
    gates[1]!.resolve('b');
    await tick();
    expect(events).toEqual(['start 0']);
    gates[0]!.resolve('a');
    expect(await Promise.all(runs)).toEqual(['a', 'b', 'c']);
    expect(events).toEqual(['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2']);
    expect(queue.pending).toBe(0);
  });

  it('gives a failure to its own caller and lets the next task run', async () => {
    const queue = new KeyQueue('testnet 0.0.5001');
    const first = queue.run(async () => {
      throw new Error('transaction failed: CONTRACT_REVERT_EXECUTED');
    });
    const thrown = queue.run(() => {
      throw new Error('could not even build it');
    });
    const third = queue.run(async () => 'sent');
    await expect(first).rejects.toThrow('CONTRACT_REVERT_EXECUTED');
    await expect(thrown).rejects.toThrow('could not even build it');
    expect(await third).toBe('sent');
    expect(queue.pending).toBe(0);
  });

  it('holds its turn for as long as the task takes: there is no timeout that frees it early', async () => {
    const queue = new KeyQueue('testnet 0.0.5001');
    const slow = deferred();
    let secondStarted = false;
    const first = queue.run(() => slow.promise);
    const second = queue.run(async () => {
      secondStarted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(secondStarted).toBe(false);
    slow.resolve();
    await Promise.all([first, second]);
    expect(secondStarted).toBe(true);
  });

  it('turns a task that queues on its own queue into an error instead of a standstill', async () => {
    const queue = new KeyQueue('testnet 0.0.5001');
    const other = new KeyQueue('testnet 0.0.5002');
    const outcome = await queue.run(async () => {
      const nested = await queue.run(async () => 'never').catch((err: Error) => err.message);
      const elsewhere = await other.run(async () => 'another key is free');
      return { nested, elsewhere };
    });
    expect(outcome.nested).toMatch(/tried to queue another one/);
    expect(outcome.elsewhere).toBe('another key is free');
    // The queue is whole afterwards.
    expect(await queue.run(async () => 'next')).toBe('next');
  });

  it('lets work a task started and left behind queue normally once the task is over', async () => {
    const queue = new KeyQueue('testnet 0.0.5001');
    const later = deferred();
    let leftBehind: Promise<string> | undefined;
    await queue.run(async () => {
      leftBehind = later.promise.then(() => queue.run(async () => 'queued after the task ended'));
    });
    later.resolve();
    expect(await leftBehind).toBe('queued after the task ended');
  });

  it('hands every caller the same queue for the same account on the same network', () => {
    expect(keyQueue('testnet', '0.0.5001')).toBe(keyQueue('testnet', '0.0.5001'));
    expect(keyQueue('testnet', '0.0.5001')).not.toBe(keyQueue('testnet', '0.0.5002'));
    expect(keyQueue('testnet', '0.0.5001')).not.toBe(keyQueue('mainnet', '0.0.5001'));
    expect(() => keyQueue('testnet', '0xabc')).toThrow(/not an account id/);
  });
});

describe('putting another sender for the same key through the queue', () => {
  /** Shaped like the market contract port: reads beside methods that sign and send. */
  class FakePort {
    readonly address = '0x00000000000000000000000000000000000b2d15';
    readonly log: string[] = [];
    gate = deferred();
    async question(id: string): Promise<string> {
      this.log.push(`read ${id}`);
      return 'open';
    }
    async open(args: { questionId: string }): Promise<{ hash: string }> {
      this.log.push(`open ${args.questionId} sent`);
      await this.gate.promise;
      this.log.push(`open ${args.questionId} receipt`);
      return { hash: this.hashOf(args.questionId) };
    }
    async claim(id: string): Promise<{ hash: string }> {
      this.log.push(`claim ${id} sent`);
      return { hash: this.hashOf(id) };
    }
    private hashOf(id: string): string {
      return `0xhash-${id}`;
    }
  }

  it('queues the named methods, leaves reads and fields alone, and keeps the object\'s own state', async () => {
    const queue = new KeyQueue('testnet 0.0.5001');
    const port = new FakePort();
    const queued = throughQueue(queue, port, ['open', 'claim']);
    expect(queued.address).toBe(port.address);

    const venueTx = deferred();
    const venue = queue.run(() => venueTx.promise); // a venue transaction of the same key, still waiting for its receipt
    const opened = queued.open({ questionId: 'q1' });
    const claimed = queued.claim('q0');
    expect(await queued.question('q1')).toBe('open'); // a read does not wait
    await tick();
    expect(port.log).toEqual(['read q1']);

    venueTx.resolve();
    await venue;
    await tick();
    expect(port.log).toEqual(['read q1', 'open q1 sent']); // the claim waits for the open's receipt
    port.gate.resolve();
    expect(await opened).toEqual({ hash: '0xhash-q1' });
    expect(await claimed).toEqual({ hash: '0xhash-q0' });
    expect(port.log).toEqual(['read q1', 'open q1 sent', 'open q1 receipt', 'claim q0 sent']);
  });

  it('carries the market client: its sends wait their turn on the key, its reads and checks do not', async () => {
    const AGENT = '0x00000000000000000000000000000000000a6e17';
    const market = new FakeMarket({ agent: AGENT, arbitrator: '0x000000000000000000000000000000000000a4b1', owner: '0x0000000000000000000000000000000000000b0b' });
    const queue = new KeyQueue('testnet 0.0.5001');
    // Exactly as the running agent wires it: the four methods of the port that sign and send.
    const port = throughQueue(queue, market.as(AGENT), ['open', 'proposeAnswer', 'finalize', 'claim']);
    const client = createMarketClient(port, { contractId: '0.0.777' });
    const iso = (seconds: bigint): string => new Date(Number(seconds) * 1000).toISOString();
    const question: Question = {
      id: 'q-1',
      venueId: 'hedera:saucerswap-v2:USDC-HBAR-1500',
      text: 'Will withdrawals from this venue be halted before the close?',
      opensAt: iso(market.now),
      closesAt: iso(market.now + 3600n),
      settlesBy: 'the venue contract on HashScan',
      holdingCall: 'PARTIAL',
      rule: { yesMeans: 'danger', leaveIfYesPctAtLeast: 60 },
      answerValueUsd: 40,
      valueNote: 'test',
      rewardUsd: 5,
    };

    const venueTx = deferred();
    const venue = queue.run(() => venueTx.promise); // an exit of the same key, still waiting for its receipt
    const opening = client.open(question, { rewardTinybar: 5_000_000_000n, minBetTinybar: 100_000_000n, maxBetTinybar: 10_000_000_000n, challengePeriodSec: 14_400, hbarUsd: 0.1 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(market.sent).toEqual([]); // the checks ran, the send is waiting
    venueTx.resolve();
    await venue;
    const opened = await opening;
    expect(market.sent.map((call) => call.fn)).toEqual(['open']);
    expect(opened.question.market).toMatchObject({ chain: 'hedera', contract: '0.0.777' });
    expect((await client.pots(opened.question)).reward).toBe(5_000_000_000n);
  });

  it('will not wrap a name that is not a method', () => {
    const queue = new KeyQueue('testnet 0.0.5001');
    expect(() => throughQueue(queue, new FakePort(), ['address'])).toThrow(/not a method/);
  });
});

describe('the venue sender and the queue', () => {
  // A signing client that says it is on testnet, notes when it is first used, and fails every use.
  function watchedSigner(accountId: string): { signer: Signer; used: () => boolean } {
    let used = false;
    const native = new Proxy({}, {
      get: (_target, prop) => {
        if (prop === 'ledgerId') return { toString: () => 'testnet' };
        used = true;
        throw new Error('the signer was used');
      },
    });
    return { signer: { network: 'testnet', accountId, evmAddress: '0x' + 'a1'.repeat(20), native, evm: {} } as unknown as Signer, used: () => used };
  }
  const chain = new MirrorChain('testnet', { fetchFn: (async () => new Response('{}', { status: 404 })) as typeof fetch, pause: async () => {} });

  it('uses the queue of its account, shared by every sender built for that account', () => {
    const a = new HederaSender(watchedSigner('0.0.6101').signer, chain);
    const b = new HederaSender(watchedSigner('0.0.6101').signer, chain);
    const c = new HederaSender(watchedSigner('0.0.6102').signer, chain);
    expect(a.queue).toBe(keyQueue('testnet', '0.0.6101'));
    expect(b.queue).toBe(a.queue);
    expect(c.queue).not.toBe(a.queue);
    const own = new KeyQueue('a queue given by the caller');
    expect(new HederaSender(watchedSigner('0.0.6101').signer, chain, { queue: own }).queue).toBe(own);
  });

  it('refuses, without signing, when it is called from inside a task that already holds the key\'s turn', async () => {
    const { signer, used } = watchedSigner('0.0.6104');
    const sender = new HederaSender(signer, chain);
    // The mistake: a whole venue action wrapped in the queue its own transactions go through.
    const err = await sender.queue.run(() => sender.associateTokens(['0.0.5449'])).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'VenueRefused', code: 'queue-misuse' }); // a refusal: nothing moved, and it says so
    expect(used()).toBe(false);
  });

  it('signs nothing while another transaction of the same key is still waiting for its receipt', async () => {
    const { signer, used } = watchedSigner('0.0.6103');
    const sender = new HederaSender(signer, chain);
    const marketTx = deferred();
    const market = sender.queue.run(() => marketTx.promise); // another part's transaction from the same key
    const associate = sender.associateTokens(['0.0.5449']).catch((err: Error) => err);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(used()).toBe(false);
    marketTx.resolve();
    await market;
    expect(await associate).toMatchObject({ name: 'TxFailed' }); // its turn came, and the fake client failed the send
    expect(used()).toBe(true);
  });
});
