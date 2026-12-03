// What the agent says when the model cannot answer: a labelled rule decision that changes nothing.
// It never guesses a judgement. The plain rules (range, loss stop, slow log) keep running elsewhere.
import { isLater } from '../leash/value.js';
import type { VersionedDecision } from '../heir/version.js';
import type { DecisionInput, PositionState } from '../types.js';
import type { Mode } from './prompt.js';

export type FailureCause =
  | 'timeout'
  | 'usage-limit'
  | 'not-logged-in'
  | 'refused' // the provider declined the request
  | 'cli-error' // the CLI reported an error, or exited without a result
  | 'spawn-failed' // the CLI could not be started
  | 'tools-present' // the child reported a tool, a server or a tool call it must not have
  | 'settings-present' // the child reported a command, skill or plugin that only a user's settings could bring
  | 'other-model' // a model other than the configured one answered
  | 'no-answer' // no structured answer came back
  | 'invalid-answer' // the answer failed a check
  | 'internal';

const CAUSE_WORDS: Record<FailureCause, string> = {
  timeout: 'it did not answer in time',
  'usage-limit': 'the usage limit was reached',
  'not-logged-in': 'it has no login',
  refused: 'the request was declined',
  'cli-error': 'the model process reported an error',
  'spawn-failed': 'the model process could not start',
  'tools-present': 'the model process did not start in its no-tools shape',
  'settings-present': 'the model process started with a customization it must not have',
  'other-model': 'a different model answered than the one configured',
  'no-answer': 'no answer came back',
  'invalid-answer': 'its answer failed a check and was dropped',
  internal: 'the request could not be built',
};

/**
 * The venue a rule decision is filed under: where the most money is now, else the first venue the leash lists.
 * Only the newest record of each position counts, so a position that has closed since is not where the money is.
 */
export function fallbackVenue(input: DecisionInput): string {
  const newest = new Map<string, PositionState>();
  for (const p of input.positions ?? []) {
    if (!p || typeof p.venueId !== 'string') continue;
    const seen = newest.get(p.venueId);
    if (!seen || isLater(p.at, seen.at)) newest.set(p.venueId, p);
  }
  const open = [...newest.values()].filter((p) => p.open);
  if (open.length) {
    open.sort((a, b) => (finite(b.valueUsd) - finite(a.valueUsd)) || (a.venueId < b.venueId ? -1 : a.venueId > b.venueId ? 1 : 0));
    return open[0]!.venueId;
  }
  return input.leash?.allowedVenues?.[0] ?? input.profiles?.[0]?.venue?.id ?? 'none';
}
const finite = (n: number): number => (Number.isFinite(n) ? n : 0);

export function ruleDecision(input: DecisionInput, mode: Mode, cause: FailureCause): VersionedDecision {
  const unusual = (input.signals ?? []).some((s) => s?.severity !== 'routine');
  return {
    venueId: fallbackVenue(input),
    word: 'STAY',
    reason:
      `The model could not answer (${CAUSE_WORDS[cause]}). No judgement was made and nothing changes on its account; ` +
      'the plain rules alone are running.',
    kind: 'allocation',
    evidence: [],
    decidedBy: { by: 'rule', rule: 'model-unavailable' },
    // A quick check that could not run leaves unusual signals unread: ask for the deep review.
    ...(mode === 'screen' && unusual ? { needsDeepReview: true } : {}),
  };
}
