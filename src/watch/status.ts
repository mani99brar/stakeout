// Hedera's public status page (a standard Statuspage JSON API): incidents and maintenance.
import type { Network } from '../config.js';
import type { Signal } from '../types.js';
import type { Http } from './http.js';
import { tidy } from './offchain.js';
import type { Watcher, WatchWindow } from './watcher.js';

export interface StatusIncident {
  id: string;
  name: string;
  status: string; // investigating | identified | monitoring | resolved | scheduled | in_progress | completed ...
  impact: string; // none | minor | major | critical | maintenance
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  shortlink?: string;
  scheduled_for?: string | null;
  incident_updates: { id: string; status: string; body: string; created_at: string; affected_components?: { name: string }[] | null }[];
  components?: { name: string }[];
}

export const STATUS_PAGE = 'https://status.hedera.com';
const INCIDENTS = `${STATUS_PAGE}/api/v2/incidents.json`;
const MAINTENANCE = `${STATUS_PAGE}/api/v2/scheduled-maintenances/upcoming.json`;

const CLOSED = new Set(['resolved', 'completed', 'postmortem']);
export const isOpen = (i: StatusIncident): boolean => !CLOSED.has(i.status);

/** True when the incident names this network, or names no network at all. */
export function concerns(i: StatusIncident, network: Network): boolean {
  const names = [i.name, ...(i.components ?? []).map((c) => c.name), ...i.incident_updates.flatMap((u) => (u.affected_components ?? []).map((c) => c.name))].join(' ').toLowerCase();
  const other = network === 'mainnet' ? 'testnet' : 'mainnet';
  if (names.includes(network)) return true;
  return !names.includes(other) && !names.includes('previewnet');
}

export const incidentUrl = (i: StatusIncident): string => i.shortlink ?? `${STATUS_PAGE}/incidents/${i.id}`;

/** Recent incidents plus upcoming maintenance, for one network. */
export async function readStatus(http: Http, network: Network): Promise<StatusIncident[]> {
  const [a, b] = await Promise.all([
    http.getJson<{ incidents: StatusIncident[] }>(INCIDENTS),
    http.getJson<{ scheduled_maintenances: StatusIncident[] }>(MAINTENANCE).catch(() => ({ scheduled_maintenances: [] as StatusIncident[] })),
  ]);
  const seen = new Set<string>();
  return [...a.incidents, ...b.scheduled_maintenances]
    .filter((i) => {
      if (seen.has(i.id) || !concerns(i, network)) return false;
      seen.add(i.id);
      return true;
    })
    .map((i) => ({ ...i, name: tidy(i.name, 120), status: tidy(i.status, 30), impact: tidy(i.impact, 30) }));
}

function severity(i: StatusIncident): Signal['severity'] {
  if (!isOpen(i)) return 'routine';
  if (i.impact === 'critical' || i.impact === 'major') return 'alarm';
  return 'unusual';
}

/** Reports each status-page update once: the id is the incident plus its latest update. */
export function statusWatcher(http: Http, network: Network): Watcher {
  return {
    name: 'hedera-status',
    async poll(w: WatchWindow): Promise<Signal[]> {
      const out: Signal[] = [];
      for (const i of await readStatus(http, network)) {
        const latest = [...i.incident_updates].sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at))[0];
        const at = latest?.created_at ?? i.updated_at ?? i.created_at;
        if (Date.parse(at) <= Date.parse(w.since) || Date.parse(at) > Date.parse(w.until)) continue;
        out.push({
          id: `hedera-status:${i.id}:${latest?.id ?? i.status}`,
          at: new Date(at).toISOString(),
          watcher: 'hedera-status',
          severity: severity(i),
          summary: `Hedera status page: "${i.name}" is ${i.status.replace(/_/g, ' ')} (impact: ${i.impact}).`,
          evidence: [{ what: `Status page entry "${i.name}"`, url: incidentUrl(i), at: new Date(at).toISOString() }],
        });
      }
      return out;
    },
  };
}
