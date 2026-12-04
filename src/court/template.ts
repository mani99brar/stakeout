// The dispute template: the text a juror reads on the case page.
//
// One template is registered per case. It is fixed text from dispute-template.json with six fields of the
// filing placed in it: the request's id, where its message sits on the agent's log (sequence number and
// consensus timestamp, each ending a link), the promise as the challenger quotes it, when the request came
// into force, and when the promise's window ends. Everything else is fixed when the contract is deployed:
// the policy link, the judging rules for each kind of promise, and the names and links of the agent's
// public log, so that jurors can tell a real request from a look-alike posted somewhere else.
//
// The contract does the joining on-chain, so this file's job is to cut the text into the seven parts the
// contract stores, to mirror the contract's rules so a bad field is caught before any money is sent, and
// to check the finished page against what the court's site requires.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { NETWORKS, type Network } from '../config.js';
import { kindGuidesMarkdown } from './guides.js';

const TEMPLATE_FILE = new URL('./dispute-template.json', import.meta.url);

/** The marks of the six case fields, in the order the contract joins them. */
const FIELD_MARKS = ['%REQUEST_ID%', '%MESSAGE_NUMBER%', '%MESSAGE_TIME%', '%PROMISE%', '%IN_FORCE%', '%DEADLINE%'] as const;
const POLICY_MARK = '%POLICY_URI%';
const GUIDES_MARK = '%KIND_GUIDES%';
const ANY_MARK = /%[A-Z_]+%/;

export type TemplateParts = [string, string, string, string, string, string, string];

export interface CaseFields {
  requestId: string; // the request's id on the agent's public log
  messageNumber: string; // sequence number of the request's message on the governance topic
  messageTime: string; // that message's consensus timestamp, "seconds.nanoseconds"
  promise: string; // the promise line, quoted from that message
  inForceAt: string; // when the request came into force, "YYYY-MM-DDTHH:MM:SS.nnnnnnnnnZ"
  deadline: string; // when the promise's window ends, in the same form
}

/** The same limits the contract enforces, in bytes. A time is always exactly `time` bytes long. */
export const FIELD_LIMITS = { requestId: 64, messageNumber: 20, promise: 1024, evidence: 8192, time: 30 } as const;

const MESSAGE_NUMBER = /^[1-9]\d{0,19}$/;
const CONSENSUS_TIME = /^\d{1,12}\.\d{9}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/;

/**
 * The agent's public log, as a deployment names it on every case page: the Hedera network, the three
 * topics, and the accounts whose messages count. All are public ids.
 */
export interface PublicLog {
  network: Network;
  agent: string; // 0.0.N, the account the agent posts from
  owner: string; // 0.0.N, whose bypass ends a waiting period
  arbitrator: string; // 0.0.N, whose rulings count on Hedera
  governanceTopic: string; // leash, requests, challenges, bypasses, rulings
  callsTopic: string; // calls, receipts, incidents
  booksTopic: string; // the hourly books
}

const HEDERA_ID = /^0\.0\.[1-9]\d*$/;

/** Checks the names of a public log. Throws, naming the field, on anything that is not a Hedera id. */
export function checkPublicLog(log: PublicLog): PublicLog {
  if (log.network !== 'mainnet' && log.network !== 'testnet') throw new Error(`the Hedera network must be mainnet or testnet, got ${String(log.network)}`);
  const ids: [string, string][] = [
    ['agent account', log.agent],
    ['owner account', log.owner],
    ['arbitrator account', log.arbitrator],
    ['governance topic', log.governanceTopic],
    ['calls topic', log.callsTopic],
    ['books topic', log.booksTopic],
  ];
  for (const [what, id] of ids) {
    if (typeof id !== 'string' || !HEDERA_ID.test(id)) throw new Error(`the ${what} must be a Hedera id such as 0.0.1234, got ${String(id)}`);
  }
  const topics = [log.governanceTopic, log.callsTopic, log.booksTopic];
  if (new Set(topics).size !== 3) throw new Error('the governance, calls and books topics must be three different topics');
  return log;
}

/** The links a case page builds from a public log. A filing only adds a number or a timestamp at the end of two of them. */
export function logLinks(log: PublicLog) {
  const { hashscan, mirror } = NETWORKS[log.network];
  const topicRecords = (topic: string): string => `${mirror}/api/v1/topics/${topic}/messages`;
  return {
    account: `${hashscan}/account/${log.agent}`,
    topicPage: (topic: string): string => `${hashscan}/topic/${topic}`,
    topicRecords: (topic: string): string => `${topicRecords(topic)}?order=asc&limit=100`,
    /** The mirror node's record of one governance message, by sequence number. */
    requestRecord: (messageNumber: string): string => `${topicRecords(log.governanceTopic)}/${messageNumber}`,
    /** The same message on HashScan, by its consensus timestamp. */
    requestPage: (messageTime: string): string => `${hashscan}/transaction/${messageTime}`,
  };
}

/**
 * The template file as one compact line of JSON, with the judging rules for the seven kinds of promise
 * written in and the other marks still in place.
 */
export function loadTemplateText(): string {
  const template = JSON.parse(readFileSync(TEMPLATE_FILE, 'utf8')) as { description: string };
  if (count(template.description, GUIDES_MARK) !== 1) throw new Error(`the template's description must hold ${GUIDES_MARK} exactly once`);
  template.description = template.description.replace(GUIDES_MARK, () => kindGuidesMarkdown());
  return JSON.stringify(template);
}

/**
 * Cuts the template into the seven parts the contract stores, after filling in the policy link and the
 * names and links of the agent's public log. Each field mark must appear exactly once, in the order the
 * contract joins the fields.
 */
export function splitTemplate(templateText: string, policyUri: string, log: PublicLog): TemplateParts {
  if (!isMultiaddr(policyUri)) throw new Error(`policy link must be an IPFS path such as /ipfs/<cid>, got ${policyUri}`);
  if (!isPlainText(policyUri, false)) throw new Error('policy link holds a character the template cannot carry');
  if (count(templateText, POLICY_MARK) !== 1) throw new Error(`template must hold ${POLICY_MARK} exactly once`);
  checkPublicLog(log);
  const { hashscan, mirror } = NETWORKS[log.network];
  const fixed: [string, string][] = [
    [POLICY_MARK, policyUri],
    ['%NETWORK%', log.network],
    ['%AGENT%', log.agent],
    ['%OWNER%', log.owner],
    ['%ARBITRATOR%', log.arbitrator],
    ['%GOV_TOPIC%', log.governanceTopic],
    ['%CALLS_TOPIC%', log.callsTopic],
    ['%BOOKS_TOPIC%', log.booksTopic],
    ['%HASHSCAN%', hashscan],
    ['%MIRROR%', mirror],
  ];
  let rest = templateText;
  for (const [mark, value] of fixed) {
    if (!rest.includes(mark)) throw new Error(`template must hold ${mark}`);
    // split and join, so the value goes in exactly as given: a replacement string would have its $ sequences rewritten.
    rest = rest.split(mark).join(value);
  }
  if (/[^\x20-\x7e]/.test(rest)) throw new Error('template text must be printable ASCII');
  const parts: string[] = [];
  for (const mark of FIELD_MARKS) {
    if (count(rest, mark) !== 1) throw new Error(`template must hold ${mark} exactly once`);
    const at = rest.indexOf(mark);
    parts.push(rest.slice(0, at));
    rest = rest.slice(at + mark.length);
  }
  parts.push(rest);
  const leftover = parts.map((p) => ANY_MARK.exec(p)?.[0]).find((m) => m !== undefined);
  if (leftover) throw new Error(`template marks are out of order, or one is unknown: ${leftover}`);
  return parts as TemplateParts;
}

/** Joins parts and fields exactly as the contract does. */
export function composeTemplate(parts: TemplateParts, fields: CaseFields): string {
  return (
    parts[0] + fields.requestId + parts[1] + fields.messageNumber + parts[2] + fields.messageTime + parts[3] + fields.promise +
    parts[4] + fields.inForceAt + parts[5] + fields.deadline + parts[6]
  );
}

/**
 * The contract's text rule: printable ASCII, without the characters that could end a JSON string
 * (" and \) or open a Mustache tag ({ and }). The court's page renders the template with Mustache and
 * then parses it as JSON, and shows a blank case if either step fails.
 */
export function isPlainText(value: string, allowSpaces: boolean): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
    if (c === 0x22 || c === 0x5c || c === 0x7b || c === 0x7d) return false;
    if (c === 0x20 && !allowSpaces) return false;
  }
  return true;
}

/**
 * The two fields of a case that come from the request itself: its id and its promise line. `requestUrl`
 * is accepted and not read: a filing once carried the request's link whole, and now carries the message's
 * number and timestamp, which end the two links on the page.
 */
export interface QuotedRequest {
  requestId: string;
  promise: string;
  requestUrl?: string;
}

/**
 * Returns every reason the contract would refuse a request's id or promise line. Empty means a court case
 * can quote both. This is the check for whoever writes a request; a whole filing goes to filingProblems().
 */
export function fieldProblems(fields: QuotedRequest): string[] {
  const problems: string[] = [];
  const rule = 'printable ASCII only, without " \\ { }';
  if (fields.requestId.length === 0 || fields.requestId.length > FIELD_LIMITS.requestId)
    problems.push(`request id must be 1 to ${FIELD_LIMITS.requestId} characters`);
  if (!isPlainText(fields.requestId, false)) problems.push(`request id: ${rule}, and no spaces`);
  if (fields.promise.length === 0 || fields.promise.length > FIELD_LIMITS.promise)
    problems.push(`promise must be 1 to ${FIELD_LIMITS.promise} characters`);
  if (!isPlainText(fields.promise, true)) problems.push(`promise: ${rule}, on one line`);
  return problems;
}

/** Returns every reason the contract would refuse the six fields of a filing. Empty means it will accept them. */
export function filingProblems(fields: CaseFields): string[] {
  const problems = fieldProblems(fields);
  if (!MESSAGE_NUMBER.test(fields.messageNumber))
    problems.push(`message number must be the request's sequence number on the topic: 1 to ${FIELD_LIMITS.messageNumber} digits, no leading zero`);
  if (!CONSENSUS_TIME.test(fields.messageTime))
    problems.push('message time must be a consensus timestamp such as 1796342279.373162104: seconds, a dot, nine digits');
  const shape = 'a UTC time to the nanosecond such as 2026-12-03T23:58:11.036870747Z';
  if (!TIME.test(fields.inForceAt)) problems.push(`in-force time must be ${shape}`);
  if (!TIME.test(fields.deadline)) problems.push(`deadline must be ${shape}`);
  // Both are in one fixed form, so the later time is the larger text. The contract compares them the same way.
  else if (TIME.test(fields.inForceAt) && !(fields.deadline > fields.inForceAt)) problems.push('deadline must be later than the in-force time');
  return problems;
}

// ---------- what the court's page requires of a rendered template ----------
// Mirrors DisputeDetailsSchema in kleros/kleros-v2 (kleros-sdk/src/dataMappings/utils/disputeDetailsSchema.ts).

export function isMultiaddr(value: string): boolean {
  return /^\/(?:ip4|ip6|dns4|dns6|dnsaddr|tcp|udp|utp|tls|ws|wss|p2p-circuit|p2p-webrtc-star|p2p-webrtc-direct|p2p-websocket-star|onion|ipfs)(\/[^\s/]+)+$|^ipfs:\/\/[a-zA-Z0-9]+\/[a-zA-Z0-9]+(\.[a-zA-Z0-9]+)?$/.test(
    value,
  );
}

const answerSchema = z.object({
  id: z.string().regex(/^0x[0-9a-fA-F]+$/),
  title: z.string(),
  description: z.string(),
  reserved: z.boolean().optional(),
});

export const disputeDetailsSchema = z.object({
  title: z.string(),
  description: z.string(),
  question: z.string(),
  answers: z.array(answerSchema),
  policyURI: z.string().refine(isMultiaddr, { message: 'policy URI is not a valid multiaddr' }),
  attachment: z.object({ label: z.string(), uri: z.string() }).optional(),
  frontendUrl: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  arbitratorChainID: z.string(),
  arbitratorAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  category: z.string().optional(),
  lang: z.string().optional(),
  specification: z.string().optional(),
  aliases: z.record(z.string(), z.string()).optional(),
  version: z.string(),
});

export type DisputeDetails = z.infer<typeof disputeDetailsSchema>;

/**
 * Checks a composed template the way the court's page will read it: no Mustache tag left to render, valid
 * JSON, the required fields, and exactly the two answers this case offers. Throws with the reason.
 */
export function checkComposedTemplate(composed: string, court: { chainId: number; arbitrator: string }): DisputeDetails {
  if (composed.includes('{{')) throw new Error('composed template holds a Mustache tag');
  let parsed: unknown;
  try {
    parsed = JSON.parse(composed);
  } catch (e) {
    throw new Error(`composed template is not valid JSON: ${(e as Error).message}`);
  }
  const details = disputeDetailsSchema.parse(parsed);
  const ids = details.answers.map((a) => BigInt(a.id));
  if (ids.length !== 2 || ids[0] !== 1n || ids[1] !== 2n) throw new Error('template must offer exactly answers 0x1 and 0x2');
  if (details.arbitratorChainID !== String(court.chainId)) throw new Error('template names another chain');
  if (details.arbitratorAddress.toLowerCase() !== court.arbitrator.toLowerCase())
    throw new Error('template names another arbitrator');
  return details;
}

// ---------- the page against the limits around it ----------

/**
 * The limits a case page has to stay inside. The court's site publishes no size limit for a template, so
 * the sizes here are this project's own ceilings, set where the costs they stand for stay small:
 * - `templateBytes`: the whole template with every field at its longest. The contract reads it from
 *   storage and the registry writes it into an event at every filing, so its size is gas at every filing.
 *   At about 12,600 bytes, the largest filing used 2.7 million gas against a local copy of the chain, a
 *   twelfth of a block; the ceiling leaves room to grow without that changing much.
 * - `titleChars` and `answerTitleChars`: the title heads the case and lists of cases; an answer's title is a button.
 * - `initcodeBytes`: the most a contract creation may carry (EIP-3860). The template travels in it.
 */
export const PAGE_LIMITS = { templateBytes: 16_000, titleChars: 100, answerTitleChars: 40, initcodeBytes: 49_152 } as const;

/** The longest values the contract accepts, for measuring the largest page a filing can produce. */
export const LONGEST_FIELDS: CaseFields = {
  requestId: 'r'.repeat(FIELD_LIMITS.requestId),
  messageNumber: '9'.repeat(FIELD_LIMITS.messageNumber),
  messageTime: `${'9'.repeat(12)}.${'9'.repeat(9)}`,
  promise: 'p'.repeat(FIELD_LIMITS.promise),
  inForceAt: '9999-12-31T23:59:59.999999998Z',
  deadline: '9999-12-31T23:59:59.999999999Z',
};

/** Every `<https://...>` link in a piece of Markdown, as the court's page would make it clickable. */
export function linksIn(markdown: string): string[] {
  return [...markdown.matchAll(/<(https:\/\/[^<>\s]+)>/g)].map((m) => m[1]!);
}

/**
 * Checks the fixed parts of a page against PAGE_LIMITS and against what a juror needs from it: with the
 * longest fields it still fits and still parses the way the court's site parses it, its links are whole
 * web addresses, and each field of a filing shows on the page word for word. Returns every problem found.
 */
export function pageProblems(parts: TemplateParts, court: { chainId: number; arbitrator: string }): string[] {
  const problems: string[] = [];
  const composed = composeTemplate(parts, LONGEST_FIELDS);
  const bytes = Buffer.byteLength(composed, 'utf8');
  if (bytes > PAGE_LIMITS.templateBytes) problems.push(`the template with the longest fields is ${bytes} bytes, over ${PAGE_LIMITS.templateBytes}`);
  let details: DisputeDetails;
  try {
    details = checkComposedTemplate(composed, court);
  } catch (e) {
    return [...problems, `the court's page would not show it: ${(e as Error).message}`];
  }
  if (details.title.length > PAGE_LIMITS.titleChars) problems.push(`the title is ${details.title.length} characters, over ${PAGE_LIMITS.titleChars}`);
  for (const answer of details.answers) {
    if (answer.title.length > PAGE_LIMITS.answerTitleChars) problems.push(`the answer "${answer.title}" is over ${PAGE_LIMITS.answerTitleChars} characters`);
  }
  for (const [name, value] of Object.entries(LONGEST_FIELDS)) {
    if (!details.description.includes(value)) problems.push(`the page does not show the ${name} as filed`);
  }
  const links = linksIn(details.description);
  if (links.length === 0) problems.push('the page holds no link a juror can open');
  for (const link of links) {
    try {
      new URL(link);
    } catch {
      problems.push(`not a whole web address: ${link}`);
    }
  }
  return problems;
}

function count(text: string, mark: string): number {
  return text.split(mark).length - 1;
}
