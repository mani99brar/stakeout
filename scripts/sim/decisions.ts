// The rows of decisions.csv: each call the agent published, with the check of the model that decided it and
// that check's cost, and each round's whole model cost counted once.
import type { AnswerRecord } from '../../src/app/answers.js';
import type { Call } from '../../src/types.js';
import { modelCostUsd } from './answers.js';

export interface DecisionRow {
  at: string;
  venueId: string;
  asked: string; // why the model was asked that round, or '' when it was not
  word: string;
  fractionBps: number | '';
  kind: string;
  decidedBy: string; // 'model', or 'rule:<name>'
  check: 'quick' | 'deep' | ''; // the check whose word the call carries; '' when a rule decided
  model: string; // the model that check ran on
  reason: string;
  checkCostUsd: number | ''; // what that one check cost
  roundCostUsd: number | ''; // every check of the round, each call once; on the round's first row only
}

type Rec = Pick<AnswerRecord, 'at' | 'asked' | 'check' | 'model' | 'answeredBy' | 'venueId' | 'outcome' | 'word' | 'reason' | 'seconds' | 'attempts'> & { costUsd?: number };

/**
 * The check that decided a call. The call carries the model its word came from (src/brain/claude-brain.ts stamps
 * it) and the word and reason that check gave; when a deep review replaced the quick check's word, the call
 * carries the deep review's (src/app/agent.ts withDeepReview). A quick RE-ENTER that the deep review did not
 * back is turned into STAY with a note on the quick check's reason, so it is the quick check's.
 */
export function decidingRecord(call: Call, records: Rec[]): Rec | undefined {
  const by = call.decidedBy as { by: string; model?: string };
  if (by.by !== 'model') return undefined;
  const mine = records.filter((r) => r.at === call.at && r.venueId === call.venueId && r.outcome === 'answered');
  const deepFirst = (list: Rec[]): Rec | undefined => list.find((r) => r.check === 'deep') ?? list[0];
  const sameModel = mine.filter((r) => !by.model || r.model === by.model);
  return (
    deepFirst(sameModel.filter((r) => r.word === call.word && r.reason === call.reason)) ??
    deepFirst(sameModel.filter((r) => r.reason !== null && call.reason.startsWith(r.reason))) ??
    deepFirst(sameModel)
  );
}

/**
 * One row per published call, in order, and one more for each round in which the model was asked but no call
 * was published, so that the round cost column always adds up to the run's model cost.
 */
export function decisionRows(calls: Call[], records: Rec[]): DecisionRow[] {
  const rows: DecisionRow[] = [];
  const costed = new Set<string>();
  const roundCost = (at: string): number | '' => {
    if (costed.has(at)) return '';
    costed.add(at);
    return modelCostUsd(records.filter((r) => r.at === at));
  };
  const askedAt = (at: string): string => records.find((r) => r.at === at)?.asked ?? '';
  for (const c of calls) {
    const rec = decidingRecord(c, records);
    const by = c.decidedBy as { by: string; rule?: string; model?: string };
    rows.push({
      at: c.at,
      venueId: c.venueId,
      asked: askedAt(c.at),
      word: c.word,
      fractionBps: c.fractionBps ?? '',
      kind: c.kind,
      decidedBy: by.by === 'rule' ? `rule:${by.rule}` : by.by,
      check: rec?.check ?? '',
      model: rec ? rec.answeredBy || rec.model : by.by === 'model' ? (by.model ?? '') : '',
      reason: c.reason,
      checkCostUsd: rec ? (rec.costUsd ?? 0) : '',
      roundCostUsd: records.some((r) => r.at === c.at) ? roundCost(c.at) : '',
    });
  }
  for (const at of [...new Set(records.map((r) => r.at))]) {
    if (costed.has(at)) continue;
    rows.push({ at, venueId: '', asked: askedAt(at), word: '', fractionBps: '', kind: '', decidedBy: '', check: '', model: '', reason: 'the model was asked; no call was published this round', checkCostUsd: '', roundCostUsd: roundCost(at) });
  }
  return rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
