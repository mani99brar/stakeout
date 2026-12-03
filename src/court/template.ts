// The dispute template: the text a juror reads on the case page.
//
// One template is registered per case. It is fixed text from dispute-template.json with three fields
// placed in it: the request's id, the link to its public record, and the promise as the challenger
// quotes it. Two more values are fixed at deployment: the policy link, and the name of the agent's public
// log, so that jurors can tell a real request from a look-alike posted somewhere else. The contract does the joining on-chain, so this file's job is to cut the text into the four
// parts the contract stores, and to mirror the contract's rules so a bad field is caught before any
// money is sent.
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const TEMPLATE_FILE = new URL('./dispute-template.json', import.meta.url);

const FIELD_MARKS = ['%REQUEST_ID%', '%REQUEST_URL%', '%PROMISE%'] as const;
const POLICY_MARK = '%POLICY_URI%';
const LOG_MARK = '%PUBLIC_LOG%';
const MAX_PUBLIC_LOG_CHARS = 200;

export type TemplateParts = [string, string, string, string];

export interface CaseFields {
  requestId: string;
  requestUrl: string;
  promise: string;
}

/** The same limits the contract enforces, in bytes. */
export const FIELD_LIMITS = { requestId: 64, requestUrl: 256, promise: 1024, evidence: 8192 } as const;

/** The template file as one compact line of JSON, marks still in place. */
export function loadTemplateText(): string {
  return JSON.stringify(JSON.parse(readFileSync(TEMPLATE_FILE, 'utf8')));
}

/**
 * How the template names the agent's public log: the Hedera topic its requests are posted on and the
 * account that posts them. Both are public ids; a juror checks a linked record against them.
 */
export function publicLogText(network: string, topicId: string, agentAccount: string): string {
  if (network !== 'mainnet' && network !== 'testnet') throw new Error(`the Hedera network must be mainnet or testnet, got ${network}`);
  for (const [what, id] of [['log topic', topicId], ['agent account', agentAccount]] as const) {
    if (!/^0\.0\.[1-9]\d*$/.test(id)) throw new Error(`the ${what} must be a Hedera id such as 0.0.1234, got ${id}`);
  }
  return `topic ${topicId} on Hedera ${network}, written by account ${agentAccount}`;
}

/**
 * Cuts the template into the four parts the contract stores, after filling in the policy link and the
 * name of the agent's public log. Each field mark must appear exactly once, in the order id, link, promise.
 */
export function splitTemplate(templateText: string, policyUri: string, publicLog: string): TemplateParts {
  if (!isMultiaddr(policyUri)) throw new Error(`policy link must be an IPFS path such as /ipfs/<cid>, got ${policyUri}`);
  if (!isPlainText(policyUri, false)) throw new Error('policy link holds a character the template cannot carry');
  if (count(templateText, POLICY_MARK) !== 1) throw new Error(`template must hold ${POLICY_MARK} exactly once`);
  // A function, so the link goes in exactly as given: a plain string would have its $ sequences rewritten.
  if (publicLog.trim().length === 0 || publicLog.length > MAX_PUBLIC_LOG_CHARS || !isPlainText(publicLog, true))
    throw new Error("the name of the agent's public log must be short plain text");
  if (count(templateText, LOG_MARK) !== 1) throw new Error(`template must hold ${LOG_MARK} exactly once`);
  let rest = templateText.replace(POLICY_MARK, () => policyUri).replace(LOG_MARK, () => publicLog);
  if (/[^\x20-\x7e]/.test(rest)) throw new Error('template text must be printable ASCII');
  const parts: string[] = [];
  for (const mark of FIELD_MARKS) {
    if (count(rest, mark) !== 1) throw new Error(`template must hold ${mark} exactly once`);
    const at = rest.indexOf(mark);
    parts.push(rest.slice(0, at));
    rest = rest.slice(at + mark.length);
  }
  parts.push(rest);
  for (const mark of FIELD_MARKS) {
    if (parts.some((p) => p.includes(mark))) throw new Error(`template marks are out of order at ${mark}`);
  }
  return parts as TemplateParts;
}

/** Joins parts and fields exactly as the contract does. */
export function composeTemplate(parts: TemplateParts, fields: CaseFields): string {
  return parts[0] + fields.requestId + parts[1] + fields.requestUrl + parts[2] + fields.promise + parts[3];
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

/** Returns every reason the contract would refuse these fields. Empty means it will accept them. */
export function fieldProblems(fields: CaseFields): string[] {
  const problems: string[] = [];
  const rule = 'printable ASCII only, without " \\ { }';
  if (fields.requestId.length === 0 || fields.requestId.length > FIELD_LIMITS.requestId)
    problems.push(`request id must be 1 to ${FIELD_LIMITS.requestId} characters`);
  if (!isPlainText(fields.requestId, false)) problems.push(`request id: ${rule}, and no spaces`);
  if (fields.requestUrl.length > FIELD_LIMITS.requestUrl)
    problems.push(`request link must be at most ${FIELD_LIMITS.requestUrl} characters`);
  if (!/^https:\/\/./.test(fields.requestUrl)) problems.push('request link must start with https://');
  if (!isPlainText(fields.requestUrl, false)) problems.push(`request link: ${rule}, and no spaces`);
  if (fields.promise.length === 0 || fields.promise.length > FIELD_LIMITS.promise)
    problems.push(`promise must be 1 to ${FIELD_LIMITS.promise} characters`);
  if (!isPlainText(fields.promise, true)) problems.push(`promise: ${rule}, on one line`);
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

function count(text: string, mark: string): number {
  return text.split(mark).length - 1;
}
