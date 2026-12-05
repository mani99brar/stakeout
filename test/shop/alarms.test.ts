// The alarms the agent keeps for the shop: which signals are kept, from when and for how long one stands,
// and how a later report of the same thing renews the venue's alarm.
import { describe, expect, it } from 'vitest';
import { KEPT_ALARMS_MAX, keepAlarms, standingFor, type KeptAlarm } from '../../src/shop/alarms.js';
import type { Signal } from '../../src/types.js';

const VENUE = 'hedera:saucerswap-v2:0.0.9283328';
const HOUR = 3_600_000;
const T0 = '2026-12-05T10:05:00.000Z';
const at = (ms: number): string => new Date(Date.parse(T0) + ms).toISOString();

const signal = (over: Partial<Signal> = {}): Signal => ({
  id: 'swap-activity:0.0.9283328:2026-12-05T10:00:00.000Z',
  at: '2026-12-05T10:03:12.000Z',
  watcher: 'swap-activity',
  venueId: VENUE,
  severity: 'unusual',
  summary: 'In the 60 minutes to 2026-12-05T10:05:00.000Z, the pool took 10 swaps, paid for by 3 accounts.',
  evidence: [{ what: "The pool's Swap events in that time on the mirror node", url: 'https://testnet.mirrornode.hedera.com/api/v1/contracts/0.0.9283328/results/logs' }],
  ...over,
});

describe('the alarms kept for the shop', () => {
  it('keeps a signal that is not routine and names a venue, as the watcher wrote it, with the round that reported it', () => {
    const { kept, dropped } = keepAlarms([], [signal(), signal({ id: 'r', severity: 'routine' }), signal({ id: 'net', severity: 'alarm', venueId: undefined })], T0, 6);
    expect(dropped).toEqual([]);
    expect(kept).toEqual([{ ...signal(), reportedAt: T0 }]);
  });

  it('stands from the round that reported it for the hours given, then is let go', () => {
    const { kept } = keepAlarms([], [signal()], T0, 6);
    expect(standingFor(kept, VENUE, new Date(at(6 * HOUR - 1)), 6)).toEqual([
      {
        watcher: 'swap-activity',
        severity: 'unusual',
        reportedAt: T0,
        standsUntil: at(6 * HOUR),
        summary: signal().summary,
        evidence: signal().evidence,
        id: signal().id,
        at: signal().at,
        venueId: VENUE,
      },
    ]);
    expect(standingFor(kept, VENUE, new Date(at(6 * HOUR)), 6)).toEqual([]);
    expect(standingFor(kept, 'hedera:saucerswap-v2:0.0.1', new Date(T0), 6)).toEqual([]);
    // The next round after that time drops it from the list on disk.
    expect(keepAlarms(kept, [], at(6 * HOUR - 1), 6).kept).toHaveLength(1);
    expect(keepAlarms(kept, [], at(6 * HOUR), 6).kept).toEqual([]);
    // With no wait at all, nothing stands.
    expect(standingFor(keepAlarms([], [signal()], T0, 0).kept, VENUE, new Date(T0), 0)).toEqual([]);
  });

  it("is renewed by the same watcher's next report, a new signal that stands from its own round", () => {
    const first = keepAlarms([], [signal()], T0, 6).kept;
    const renewal = signal({ id: 'swap-activity:0.0.9283328:2026-12-05T11:00:00.000Z', summary: 'In the 60 minutes to 2026-12-05T11:05:00.000Z, ...' });
    const both = keepAlarms(first, [renewal], at(HOUR), 6).kept;
    expect(standingFor(both, VENUE, new Date(at(HOUR)), 6).map((a) => a.id)).toEqual([renewal.id, signal().id]);
    // Past the first one's time the venue still has the renewal standing, until six hours after it.
    expect(standingFor(both, VENUE, new Date(at(6 * HOUR)), 6).map((a) => [a.id, a.standsUntil])).toEqual([[renewal.id, at(7 * HOUR)]]);
    expect(standingFor(both, VENUE, new Date(at(7 * HOUR)), 6)).toEqual([]);
  });

  it('does not renew a signal by seeing the same one again', () => {
    const first = keepAlarms([], [signal()], T0, 6).kept;
    expect(keepAlarms(first, [signal({ at: at(HOUR) })], at(HOUR), 6).kept).toEqual(first);
  });

  it('drops what cannot be read back from disk, rather than selling it', () => {
    const whole: KeptAlarm = { ...signal(), venueId: VENUE, severity: 'alarm', reportedAt: T0 };
    const damaged = [null, 'x', { ...whole, id: 7 }, { ...whole, reportedAt: 'yesterday' }, { ...whole, severity: 'routine' }, { ...whole, evidence: [{ what: 'no link' }] }];
    expect(keepAlarms([...damaged, whole], [], T0, 6).kept).toEqual([whole]);
    expect(keepAlarms({ not: 'a list' }, [], T0, 6).kept).toEqual([]);
  });

  it('keeps a bounded list: the oldest unusual ones go first, then the oldest alarms, and they are named', () => {
    const many = Array.from({ length: KEPT_ALARMS_MAX + 3 }, (_, i) => signal({ id: `s-${String(i).padStart(3, '0')}`, severity: i < 2 ? 'alarm' : 'unusual' }));
    const { kept, dropped } = keepAlarms([], many, T0, 6);
    expect(kept).toHaveLength(KEPT_ALARMS_MAX);
    expect(dropped).toEqual(['s-002', 's-003', 's-004']);
    expect(kept.slice(0, 2).map((a) => a.id)).toEqual(['s-000', 's-001']);
  });
});
