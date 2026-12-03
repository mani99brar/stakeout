// Stand-ins for the parts the heir is handed: a public log and a Brain. They refuse what the real ones refuse.
import { canonical } from '../../src/heir/canon.js';
import { GENESIS } from '../../src/heir/genesis.js';
import { type BrainVersion, makeVersion } from '../../src/heir/version.js';
import type { Brain, Decision, DecisionInput, Leash, LogMessage, LogRef, PublicLog, Word } from '../../src/types.js';

type Topic = 'calls' | 'books' | 'approvals';
type Entry = { msg: LogMessage; ref: LogRef; payer: string };

/** A consensus topic takes at most 20 chunks of 1024 bytes per message. */
const MAX_MESSAGE_BYTES = 20 * 1024;

export class FakeLog implements PublicLog {
  readonly topics: Record<Topic, Entry[]> = { calls: [], books: [], approvals: [] };
  failNext = 0; // how many of the next publishes fail, as a slow or unreachable log would
  payer = '0.0.1001'; // the agent's account
  private clock = Date.parse('2026-12-04T00:00:00Z');

  private topicFor(msg: LogMessage): Topic {
    if (msg.type === 'books') return 'books';
    if (msg.type === 'leash' || msg.type === 'bypass' || msg.type === 'approval') return 'approvals';
    return 'calls';
  }

  async publish(msg: LogMessage): Promise<LogRef> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('log unreachable');
    }
    if (msg.v !== 1) throw new Error('unknown message version');
    const bytes = Buffer.byteLength(canonical(msg), 'utf8'); // also refuses anything that cannot be written down
    if (bytes > MAX_MESSAGE_BYTES) throw new Error(`message of ${bytes} bytes is too large for the topic`);
    const topic = this.topicFor(msg);
    const list = this.topics[topic];
    this.clock += 1000;
    const ref: LogRef = {
      topicId: `0.0.${{ calls: 7001, books: 7002, approvals: 7003 }[topic]}`,
      sequenceNumber: list.length + 1,
      consensusAt: new Date(this.clock).toISOString(),
      url: `https://hashscan.io/testnet/topic/fake/${topic}/${list.length + 1}`,
    };
    list.push({ msg: structuredClone(msg), ref, payer: this.payer });
    return ref;
  }

  async read(topic: Topic, sinceSequence = 0): Promise<Entry[]> {
    return this.topics[topic].filter((e) => e.ref.sequenceNumber > sinceSequence);
  }

  /** Publishes as another account, for messages only the owner or an outsider would send. */
  async publishAs(payer: string, msg: LogMessage): Promise<LogRef> {
    const mine = this.payer;
    this.payer = payer;
    try {
      return await this.publish(msg);
    } finally {
      this.payer = mine;
    }
  }

  all(): LogMessage[] {
    return [...this.topics.calls, ...this.topics.books, ...this.topics.approvals].map((e) => e.msg);
  }
}

export type Script = (input: DecisionInput, how: 'screen' | 'review') => Partial<Decision> & { word: Word };

/** A Brain that answers from a script, stamped as the given version. */
export class FakeBrain implements Brain {
  calls: { how: 'screen' | 'review'; input: DecisionInput }[] = [];
  constructor(
    readonly version: BrainVersion,
    private readonly script: Script,
  ) {}

  private answer(input: DecisionInput, how: 'screen' | 'review'): Decision {
    this.calls.push({ how, input });
    const venueId = input.positions[0]?.venueId ?? input.leash.allowedVenues[0] ?? 'none';
    return {
      venueId,
      reason: 'scripted',
      kind: 'security',
      evidence: [],
      decidedBy: { by: 'model', model: this.version.model, promptHash: this.version.config.promptHash },
      ...this.script(input, how),
    };
  }
  async screen(input: DecisionInput): Promise<Decision> {
    return this.answer(input, 'screen');
  }
  async review(input: DecisionInput): Promise<Decision> {
    return this.answer(input, 'review');
  }
}

export const live: BrainVersion = makeVersion(GENESIS);

export const candidate: BrainVersion = makeVersion({
  ...GENESIS,
  promptTemplate: GENESIS.promptTemplate.replace('lean out.', 'lean out, and say which record you lean on.'),
  thresholds: { ...GENESIS.thresholds, reenterAfterHours: 36 },
});

export const VENUE = 'hedera:saucerswap-v2:USDC-HBAR-1500';

export const leash: Leash = {
  version: 3,
  network: 'testnet',
  allowedVenues: [VENUE],
  maxTotalUsd: 500,
  maxUsdByGrade: { A: 500, B: 300, C: 100, D: 0 },
  maxMovingUsd: 500,
  securityFloor: 60,
  dataBudgetUsdPerDay: 0,
  paidSources: [],
  lossStopPct: 6,
  exitOnly: false,
};

export function inputAt(now: string, open = true): DecisionInput {
  return {
    now,
    policy: 'Leave when a record shows the money can be taken.',
    leash,
    profiles: [],
    positions: [
      {
        venueId: VENUE,
        at: now,
        open,
        holdings: open ? [{ token: '0.0.5449', amount: 250_000_000n }, { token: 'HBAR', amount: 354_108_000_000n }] : [],
        unclaimed: [],
        valueUsd: open ? 500 : 0,
      },
    ],
    venues: [{ venueId: VENUE, at: now, priceUsd: { '0.0.5449': 1, HBAR: 0.07 }, tvlUsd: 1_000_000 }],
    signals: [],
    lastCalls: [],
  };
}

export function liveDecision(word: Word, extra: Partial<Decision> = {}): Decision {
  return {
    venueId: VENUE,
    word,
    reason: 'live answer',
    kind: 'security',
    evidence: [],
    decidedBy: { by: 'model', model: live.model, promptHash: live.config.promptHash },
    ...extra,
  };
}

/** A clock a test can move. */
export function clockAt(iso: string): { now: () => Date; advance: (ms: number) => void } {
  let t = Date.parse(iso);
  return { now: () => new Date(t), advance: (ms) => void (t += ms) };
}
