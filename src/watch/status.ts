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
const MAINTENANCE_ACTIVE = `${STATUS_PAGE}/api/v2/scheduled-maintenances/active.json`;

const CLOSED = new Set(['resolved', 'completed', 'postmortem']);
export const isOpen = (i: StatusIncident): boolean => !CLOSED.has(i.status);

/** True when the incident names this network, or names no network at all. */
export function concerns(i: StatusIncident, network: Network): boolean {
  const names = [i.name, ...(i.components ?? []).map((c) => c.name), ...i.incident_updates.flatMap((u) => (u.affected_components ?? []).map((c) => c.name))].join(' ').toLowerCase();
  const other = network === 'mainnet' ? 'testnet' : 'mainnet';
  if (names.includes(network)) return true;
  return !names.includes(other) && !names.includes('previewnet');
}

/** The entry's own short link when it is a plain https link, otherwise its page on the status site. */
export const incidentUrl = (i: StatusIncident): string =>
  typeof i.shortlink === 'string' && i.shortlink.length <= 200 && /^https:\/\/[^\s<>"'`]+$/.test(i.shortlink) ? i.shortlink : `${STATUS_PAGE}/incidents/${encodeURIComponent(i.id)}`;

/**
 * Recent incidents plus maintenance that is under way or planned, for one network. The incident
 * list is required. A maintenance list that cannot be read is passed to `unread` and left out,
 * so the caller can say the read was partial instead of taking it for "no maintenance".
 */
export async function readStatus(http: Http, network: Network, unread?: (what: string) => void): Promise<StatusIncident[]> {
  const maintenance = (url: string, what: string): Promise<StatusIncident[]> =>
    http
      .getJson<{ scheduled_maintenances?: StatusIncident[] }>(url)
      .then((b) => {
        if (!Array.isArray(b?.scheduled_maintenances)) throw new Error('the answer has no maintenance list');
        return b.scheduled_maintenances;
      })
      .catch((err: Error) => {
        unread?.(`${what} (${err.message})`);
        return [];
      });
  const [a, active, upcoming] = await Promise.all([
    http.getJson<{ incidents?: StatusIncident[] }>(INCIDENTS),
    maintenance(MAINTENANCE_ACTIVE, 'maintenance under way on the status page'),
    maintenance(MAINTENANCE, 'planned maintenance on the status page'),
  ]);
  if (!Array.isArray(a?.incidents)) throw new Error('the status page answered without an incident list');
  const seen = new Set<string>();
  return [...a.incidents, ...active, ...upcoming]
    .map((i) => ({ ...i, id: tidy(i.id, 40), incident_updates: Array.isArray(i.incident_updates) ? i.incident_updates : [] }))
    .filter((i) => {
      if (seen.has(i.id) || !concerns(i, network)) return false;
      seen.add(i.id);
      return true;
    })
    // Outside text is kept short and plain; the free-text body of each update is not kept at all.
    .map((i) => ({
      ...i,
      name: tidy(i.name, 120),
      status: tidy(i.status, 30),
      impact: tidy(i.impact, 30),
      incident_updates: i.incident_updates.map((u) => ({ ...u, id: tidy(u.id, 40), status: tidy(u.status, 30), body: '' })),
    }));
}

function severity(status: string, impact: string): Signal['severity'] {
  if (CLOSED.has(status)) return 'routine';
  if (impact === 'critical' || impact === 'major') return 'alarm';
  return 'unusual';
}

/**
 * Reports each status-page update once: the id is the incident plus the update. Every update
 * inside the window is reported with the status it announced, so an incident that was opened and
 * resolved between two polls still shows its opening.
 */
export function statusWatcher(http: Http, network: Network): Watcher {
  return {
    name: 'hedera-status',
    async poll(w: WatchWindow, unread?: (what: string) => void): Promise<Signal[]> {
      const since = Date.parse(w.since);
      const until = Date.parse(w.until);
      const out: Signal[] = [];
      for (const i of await readStatus(http, network, unread)) {
        const updates = i.incident_updates.length ? i.incident_updates : [{ id: i.status, status: i.status, created_at: i.updated_at ?? i.created_at }];
        for (const u of updates) {
          const at = Date.parse(u.created_at);
          if (!Number.isFinite(at) || at <= since || at > until) continue;
          out.push({
            id: `hedera-status:${i.id}:${u.id}`,
            at: new Date(at).toISOString(),
            watcher: 'hedera-status',
            severity: severity(u.status, i.impact),
            summary: `Hedera status page: "${i.name}" was marked ${u.status.replace(/_/g, ' ')} (impact: ${i.impact}).`,
            evidence: [{ what: `Status page entry "${i.name}"`, url: incidentUrl(i), at: new Date(at).toISOString() }],
          });
        }
      }
      return out;
    },
  };
}
