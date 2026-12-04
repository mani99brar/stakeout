// profileExternal(protocol): a read of a large protocol on another chain, built only from
// DefiLlama's free lists. It is a read with no stake: Stakeout has no money there, and nothing
// here looks at the protocol's contracts or keys. The profile says so in its own words.
import type { Chain, Evidence, RiskFactor, RiskProfile, Scores, Thresholds, VenueKind } from '../types.js';
import { HACKS_PAGE, hackDay, hacksFor, protocolPage, PROTOCOLS_URL, type DefiLlama, type LlamaHack, type LlamaProtocol } from '../watch/sources/defillama.js';
import { drained, NO_STAKE_NOTE, recoveryUnknown, type GradedProfile, type ScoreLine } from './score.js';
import { checkThresholds, DEFAULT_THRESHOLDS, gradeFor, nearCutOff, weightedScore } from './thresholds.js';

const CHAINS: [string, Chain][] = [
  ['Ethereum', 'ethereum'],
  ['Base', 'base'],
  ['Arbitrum', 'arbitrum'],
  ['Hedera', 'hedera'],
];
const STEADY_CATEGORIES = new Set(['RWA', 'Basis Trading', 'Stablecoin Issuer']);
const DAY_MS = 86_400_000;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const usd = (n: number): string => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : `$${Math.round(n).toLocaleString('en-US')}`);

function pickChain(p: LlamaProtocol): Chain | undefined {
  let best: { chain: Chain; tvl: number } | undefined;
  for (const [name, chain] of CHAINS) {
    if (!p.chains.includes(name)) continue;
    const tvl = p.chainTvls?.[name] ?? 0;
    if (!best || tvl > best.tvl) best = { chain, tvl };
  }
  return best?.chain;
}

export async function profileExternal(slug: string, llama: DefiLlama, thresholds: Thresholds = DEFAULT_THRESHOLDS, now: () => number = Date.now): Promise<GradedProfile> {
  checkThresholds(thresholds);
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(slug)) throw new Error(`not a DefiLlama protocol slug: ${slug}`);
  const protocols = await llama.protocols();
  const p = protocols.find((x) => x.slug === slug);
  if (!p) throw new Error(`DefiLlama lists no protocol with the slug "${slug}"`);
  const chain = pickChain(p);
  if (!chain) throw new Error(`${p.name} is not on a chain this agent knows (${p.chains.slice(0, 5).join(', ')})`);
  const nowMs = now();
  const page: Evidence = { what: `${p.name} on DefiLlama`, url: protocolPage(p.slug) };
  const listApi: Evidence = { what: 'DefiLlama protocol list (the figures used)', url: PROTOCOLS_URL };
  const tvl = p.tvl ?? 0;
  const factors: RiskFactor[] = [];
  const basis: ScoreLine[] = [];
  let security = 100;
  let sentiment = 100;
  let blocking = false;
  const take = (score: 'security' | 'sentiment', points: number, why: string): void => {
    if (points <= 0) return;
    if (score === 'security') security -= points;
    else sentiment -= points;
    basis.push({ score, points, why });
  };

  // What is not read is the first thing said, and it costs points: unknown is not safe.
  take('security', 15, 'keys and contracts were not read');
  factors.push({
    key: 'contract-control',
    finding: 'Not read. This profile is built from DefiLlama\'s public lists only: nobody here looked at this protocol\'s admin keys, upgrade rights or pause switches, so who can take or lock money in it is unknown to this read.',
    concern: 'medium',
    evidence: [page],
  });

  // DefiLlama's `audits` field is a status code (its list holds only the values 0 to 3), not a
  // count of audits. A higher code costs fewer points, and the finding quotes it as a code.
  const audits = Number(p.audits ?? 0);
  const auditCode = p.audits != null && Number.isFinite(audits) ? `"${audits}"` : 'empty';
  const ageDays = p.listedAt ? (nowMs - p.listedAt * 1000) / DAY_MS : undefined;
  const auditPoints = audits >= 2 ? 0 : audits === 1 ? 5 : 12;
  const agePoints = ageDays === undefined ? 5 : ageDays >= 730 ? 0 : ageDays >= 365 ? 4 : ageDays >= 90 ? 10 : 18;
  take('security', auditPoints, `audit status code ${auditCode}`);
  take('security', agePoints, 'time on record');

  // A hacks list that could not be read is an unknown history, never a clean one.
  let hacksDown = false;
  const allHacks = await llama.hacks().catch((): LlamaHack[] => {
    hacksDown = true;
    return [];
  });
  if (hacksDown) take('security', 5, 'the hacks list could not be read');
  const hacks = hacksFor(allHacks, [p]).sort((a, b) => b.date - a.date);
  let hackPoints = 0;
  const hackLines: string[] = [];
  for (const h of hacks) {
    const age = (nowMs - h.date * 1000) / DAY_MS;
    hackPoints += age <= 180 ? 25 : age <= 365 ? 15 : age <= 730 ? 8 : 3;
    if (age <= 90) take('sentiment', 40, `hack on ${hackDay(h)}`);
    else if (age <= 365) take('sentiment', 15, `hack on ${hackDay(h)}`);
    hackLines.push(`${h.name}: ${usd(h.amount ?? 0)} on ${hackDay(h)} (${h.technique ?? h.classification ?? 'exploit'}).`);
  }
  // Only a hack recorded against this same protocol, with a known locked value, can mark it drained.
  // A sibling under the same parent is listed above as history and blamed for nothing more.
  blocking = drained(p, hacks, nowMs) !== undefined;
  const unknownRecovery = recoveryUnknown(p, hacks, nowMs);
  if (unknownRecovery) hackLines.push('DefiLlama gives no figure for what is locked there now, so whether it recovered is unknown.');
  hackPoints = Math.min(30, hackPoints);
  take('security', hackPoints, 'hacks on record');
  factors.push({
    key: 'history',
    finding:
      (hackLines.length
        ? `${hackLines.join(' ')}${blocking ? ` DefiLlama shows ${usd(tvl)} locked there today: it was drained and has not recovered.` : ''}`
        : hacksDown
          ? 'DefiLlama\'s hacks list could not be read this time, so past exploits are unknown.'
          : 'No exploit is recorded against it in DefiLlama\'s hacks list; the list is not complete.') +
      ` DefiLlama's audit status field for it is ${auditCode} (a status code that runs from 0 to 3, not a number of audits)${ageDays !== undefined ? `, and DefiLlama has tracked it for ${Math.round(ageDays / 30)} months` : ''}.`,
    concern: blocking ? 'blocking' : hackPoints >= 15 || unknownRecovery ? 'high' : hackPoints > 0 || auditPoints >= 12 || hacksDown ? 'medium' : auditPoints + agePoints > 0 ? 'low' : 'none',
    evidence: [{ what: 'DefiLlama hacks list', url: HACKS_PAGE }, page],
  });

  const sizePoints = tvl >= 1e9 ? 0 : tvl >= 1e8 ? 3 : tvl >= 1e7 ? 8 : tvl >= 1e6 ? 15 : 25;
  take('security', sizePoints, 'value locked');
  const c7 = p.change_7d;
  const c1 = p.change_1d;
  if (c7 != null && c7 < -2) take('sentiment', Math.min(40, -c7 * 2), `value locked ${c7.toFixed(1)}% in 7 days`);
  if (c1 != null && c1 < -10) take('sentiment', 20, `value locked ${c1.toFixed(1)}% in a day`);
  factors.push({
    key: 'depth',
    finding: `${p.tvl == null ? 'DefiLlama gives no locked-value figure for it, so it is sized as empty; it is listed' : `${usd(tvl)} is locked in it`} across ${p.chains.length} chain${p.chains.length === 1 ? '' : 's'}${c7 != null ? `, ${c7 >= 0 ? '+' : ''}${c7.toFixed(1)}% in 7 days` : ''}${c1 != null ? ` and ${c1 >= 0 ? '+' : ''}${c1.toFixed(1)}% in a day` : ''}. A fall can be money leaving or the price of what is locked falling; this figure does not tell them apart.`,
    concern: (c7 ?? 0) <= -25 ? 'high' : (c7 ?? 0) <= -10 ? 'medium' : sizePoints >= 15 ? 'medium' : 'low',
    evidence: [page, listApi],
  });

  // The category only shades the price score. The venue itself is always marked "moving": "steady"
  // is reserved for placements whose every asset was checked to be a dollar token, and nothing
  // here reads which asset a deposit would hold.
  const steady = STEADY_CATEGORIES.has(p.category ?? '');
  const price = steady ? 85 : 50;
  factors.push({
    key: 'peg',
    finding: `Price: ${steady ? 'mostly steady' : 'moving'}. This is a coarse label from its DefiLlama category ("${p.category ?? 'none'}"); which asset a deposit would hold, and how that asset moves, was not read.`,
    concern: 'medium',
    evidence: [page],
  });

  const fees7d = await llama.fees7d(p.slug);
  const feeYield = fees7d !== undefined && tvl > 0 ? ((fees7d * 52) / tvl) * 100 : undefined;
  const profit = feeYield === undefined ? 30 : Math.round(20 + 80 * (1 - Math.exp(-Math.max(0, feeYield) / 30)));
  factors.push({
    key: 'activity',
    finding:
      feeYield === undefined
        ? 'Chance of profit (estimate): no fee figure for it could be read from DefiLlama (it tracks none, or the figure was unavailable), so nothing can be estimated.'
        : `Chance of profit (estimate): users paid it ${usd(fees7d!)} in fees over 7 days, about ${feeYield.toFixed(1)}% a year of the value locked. That is everything users paid, before the protocol's own cut, and says nothing about what one deposit would earn.`,
    concern: feeYield === undefined ? 'medium' : 'low',
    evidence: [{ what: 'DefiLlama fees for the protocol', url: llama.feesUrl(p.slug) }, page],
  });

  const scores: Scores = { security: clamp(Math.round(security), 0, 100), price, profit, sentiment: clamp(Math.round(sentiment), 0, 100) };
  if (blocking) scores.security = Math.min(scores.security, 10);
  basis.push({ score: 'price', points: 100 - price, why: 'category label' }, { score: 'profit', points: 100 - profit, why: 'fees against value locked' });
  const weighted = weightedScore(scores, thresholds);
  const grade = blocking ? 'D' : gradeFor(weighted, thresholds);
  const kind: VenueKind = p.category === 'Lending' ? 'lending' : 'other';
  const order = ['blocking', 'high', 'medium', 'low', 'none'];
  const profile: RiskProfile = {
    venue: { id: `${chain}:protocol:${p.slug}`, chain, network: 'mainnet', kind, name: `${p.name} (${p.category ?? 'protocol'})`, tokens: [], exposure: 'moving' },
    at: new Date(nowMs).toISOString(),
    grade,
    scores,
    summary:
      `Grade ${grade} for ${p.name}, read from DefiLlama's public lists only: ${weighted} of 100 (security ${scores.security}, price ${price}, profit ${profit}, sentiment ${scores.sentiment}). ` +
      'Its keys and contracts were not read, so treat this as a first look and not as a security review. ' +
      NO_STAKE_NOTE,
    factors: factors.sort((a, b) => order.indexOf(a.concern) - order.indexOf(b.concern)),
    hasStake: false,
    stakeNote: NO_STAKE_NOTE,
  };
  // A read like this has no finding that waits to be judged, so it is never "unsure"; a score
  // near a line is noted and nothing more. An unread hacks list makes the read not current.
  const recoveryOpen = !blocking && unknownRecovery ? [{ id: `recovery-unknown:${p.slug}`, what: `Whether ${p.name} recovered from its exploit is unknown.` }] : [];
  return {
    ...profile,
    weighted,
    forcedD: blocking,
    unsure: recoveryOpen.length > 0,
    ...(recoveryOpen.length ? { needsJudging: recoveryOpen } : {}),
    nearLine: !blocking && nearCutOff(weighted, thresholds),
    current: !hacksDown,
    ...(hacksDown ? { notCurrent: ['source defillama-hacks'], staleScores: ['security', 'sentiment'] as (keyof Scores)[] } : {}),
    basis,
    estimates: { tvlUsd: Math.round(tvl), ...(c7 != null ? { change7dPct: Math.round(c7 * 10) / 10 } : {}) },
    sourcesDown: hacksDown ? ['defillama-hacks'] : [],
  };
}
