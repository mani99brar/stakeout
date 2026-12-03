// Watches the total supply of a venue's tokens. The mirror node does not keep supply history
// that can be asked for by time, so the watcher remembers the last figure it saw and compares.
// A signal's id is the token plus the two figures, so the same jump is reported once however
// often it is polled.
import type { Signal } from '../types.js';
import { toBig } from './http.js';
import type { Mirror } from './mirror.js';
import type { Watcher, WatchTarget, WatchWindow } from './watcher.js';

export interface SupplyMemory {
  get(tokenId: string): bigint | undefined;
  set(tokenId: string, supply: bigint): void;
}

export interface SupplyOptions {
  memory?: SupplyMemory;
  unusualPct?: number; // a change this large between two polls is worth a look (default 2)
  alarmPct?: number; // a rise this large between two polls is an alarm (default 20)
}

export function supplyWatcher(mirror: Mirror, targets: WatchTarget[], opts: SupplyOptions = {}): Watcher {
  const name = 'token-supply';
  const store = new Map<string, bigint>();
  const memory: SupplyMemory = opts.memory ?? { get: (id) => store.get(id), set: (id, v) => void store.set(id, v) };
  const unusualPct = opts.unusualPct ?? 2;
  const alarmPct = opts.alarmPct ?? 20;
  const tokens = [...new Set(targets.flatMap((t) => t.tokens))];

  return {
    name,
    async poll(w: WatchWindow): Promise<Signal[]> {
      const out: Signal[] = [];
      for (const tokenId of tokens) {
        const now = toBig((await mirror.token(tokenId, undefined, 0)).total_supply);
        const before = memory.get(tokenId);
        memory.set(tokenId, now);
        if (before === undefined || before === now) continue;
        const diff = now - before;
        // Percent change with two decimals, in integer maths so large supplies stay exact.
        const changePct = before === 0n ? Infinity : Number(((diff < 0n ? -diff : diff) * 10_000n) / before) / 100;
        if (changePct < unusualPct) continue;
        const rose = diff > 0n;
        const severity: Signal['severity'] = rose && changePct >= alarmPct ? 'alarm' : 'unusual';
        for (const target of targets.filter((t) => t.tokens.includes(tokenId))) {
          out.push({
            id: `${name}:${tokenId}:${before}-${now}:${target.venue.id}`,
            at: w.until,
            watcher: name,
            venueId: target.venue.id,
            severity,
            summary: `The supply of token ${tokenId} ${rose ? 'rose' : 'fell'} ${Number.isFinite(changePct) ? `${changePct}%` : 'from zero'} between two looks (${before} -> ${now} in its smallest unit).${rose ? ' New tokens dilute every holder and can be sold into this venue.' : ''}`,
            evidence: [
              { what: `Token ${tokenId} on the mirror node (total_supply)`, url: mirror.tokenApiUrl(tokenId), at: w.until },
              { what: `Token ${tokenId} on the explorer`, url: mirror.tokenUrl(tokenId) },
            ],
          });
        }
      }
      return out;
    },
  };
}
