// One queue per signing key. Every transaction a key signs goes through it, one at a time, and the next one
// starts only when the one before has its receipt (or has failed). Two parts of the agent that sign with the
// same key (the venue sender here, the market client on the JSON-RPC relay, anything else) share one queue,
// so they can never race each other for a nonce or act on a balance the other is in the middle of changing.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Network } from '../config.js';

/** A task tried to queue another task on the queue it is running on. Nothing of the inner task ran. */
export class QueueMisuse extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueueMisuse';
  }
}

export class KeyQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private readonly turn = new AsyncLocalStorage<{ running: boolean }>();

  /** `label` names the key in error messages, for example "testnet 0.0.5001". It is never a secret. */
  constructor(readonly label: string) {}

  /**
   * Runs `task` once every task queued before it has settled, and settles with its result. `task` must send
   * its transaction AND wait for the receipt before it returns; the queue has no timeout of its own, because
   * a slot freed early could let a second transaction go out while the first may still land.
   *
   * A task that fails does not hold up the ones behind it.
   *
   * A task must not queue another task on the same queue and wait for it: the inner one could never start.
   * That mistake is turned into an error here instead of a silent standstill.
   */
  run<T>(task: () => Promise<T> | T): Promise<T> {
    if (this.turn.getStore()?.running === true) {
      return Promise.reject(
        new QueueMisuse(`a task on the queue of ${this.label} tried to queue another one on it; send it directly from inside the task instead`),
      );
    }
    this.waiting++;
    const result = this.tail.then(async () => {
      const mark = { running: true };
      try {
        return await this.turn.run(mark, task);
      } finally {
        // Work the task started and did not wait for is no longer "inside" once the task has settled.
        mark.running = false;
        this.waiting--;
      }
    });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** How many tasks are queued or running right now. */
  get pending(): number {
    return this.waiting;
  }
}

const queues = new Map<string, KeyQueue>();

/** The one queue of an account on a network. Every caller that asks for the same account gets the same queue. */
export function keyQueue(network: Network, accountId: string): KeyQueue {
  if (!/^\d+\.\d+\.\d+$/.test(accountId)) throw new Error(`not an account id: ${accountId}`);
  const name = `${network} ${accountId}`;
  let queue = queues.get(name);
  if (!queue) {
    queue = new KeyQueue(name);
    queues.set(name, queue);
  }
  return queue;
}

/**
 * `target` with the named methods put through `queue`; everything else is passed on untouched. Use it on
 * another part's sender for the same key, naming exactly the methods that sign and send, so reads stay free.
 */
export function throughQueue<T extends object>(queue: KeyQueue, target: T, methods: readonly (keyof T)[]): T {
  const queued = new Set<PropertyKey>(methods);
  for (const method of methods) {
    if (typeof target[method] !== 'function') throw new Error(`${String(method)} is not a method of the object given`);
  }
  return new Proxy(target, {
    get(inner, prop) {
      const value: unknown = Reflect.get(inner, prop, inner);
      if (typeof value !== 'function') return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (!queued.has(prop)) return fn.bind(inner);
      return (...args: unknown[]) => queue.run(() => fn.apply(inner, args) as Promise<unknown>);
    },
  });
}
