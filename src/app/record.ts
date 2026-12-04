// What the agent has said so far, read back from its own topic. After a restart this is where the
// agent learns its last call number, which calls have a receipt, which grades it published and which
// questions it still has open. Nothing here is kept on disk: the public log is the record.
import type { HcsLog } from '../log/hcs-log.js';
import type { Call, Grade, LogMessage, LogRef, PublishedCall, Question } from '../types.js';

export type ReceiptOnLog = Extract<LogMessage, { type: 'receipt' }> & { ref: LogRef };
export type IncidentOnLog = Extract<LogMessage, { type: 'incident' }> & { ref: LogRef };
export interface QuestionOnLog {
  question: Question;
  ref: LogRef;
  drill: boolean;
}

/** The words a market's closing call carries, so the call can be matched to its question later. */
export const questionTag = (questionId: string): string => `[question ${questionId}]`;

export class LogRecord {
  calls: PublishedCall[] = [];
  receipts: ReceiptOnLog[] = [];
  incidents: IncidentOnLog[] = [];
  questions: QuestionOnLog[] = [];
  readonly grades = new Map<string, { grade: Grade; hash: string; at: string }>();
  readonly answered = new Set<string>(); // question ids with an answer message
  private readThrough = 0; // the topic's last sequence number already taken in

  /** Takes in everything on the calls topic since the last read. Only the agent's own messages count. */
  async refresh(log: HcsLog, agent: string): Promise<void> {
    const entries = await log.read('calls', this.readThrough);
    for (const { msg, ref, payer } of entries) {
      this.readThrough = Math.max(this.readThrough, ref.sequenceNumber);
      if (payer !== agent) continue;
      this.take(msg, ref);
    }
  }

  /** Records a message the agent has just published, so the next step does not wait for the mirror node. */
  take(msg: LogMessage, ref: LogRef): void {
    switch (msg.type) {
      case 'call':
        if (!this.calls.some((c) => c.ref.sequenceNumber === ref.sequenceNumber && c.ref.topicId === ref.topicId)) this.calls.push({ call: msg.call, ref });
        break;
      case 'receipt':
        if (!this.receipts.some((r) => r.ref.sequenceNumber === ref.sequenceNumber)) this.receipts.push({ ...msg, ref });
        break;
      case 'incident':
        if (!this.incidents.some((r) => r.ref.sequenceNumber === ref.sequenceNumber)) this.incidents.push({ ...msg, ref });
        break;
      case 'question':
        if (!this.questions.some((q) => q.question.id === msg.question.id)) this.questions.push({ question: msg.question, ref, drill: msg.drill === true });
        break;
      case 'answer':
        this.answered.add(msg.questionId);
        break;
      case 'profile':
        this.grades.set(msg.venueId, { grade: msg.grade, hash: msg.hash, at: msg.at });
        break;
      default:
        break;
    }
  }

  /**
   * The number the next call takes: one above the highest on the log. A number that already has a receipt
   * is spent too, even when its call never reached the log (an exit that went ahead of a slow log): a new
   * call must not share a number with money that already moved.
   */
  get nextCallSeq(): number {
    const said = this.calls.reduce((max, c) => Math.max(max, c.call.seq), 0);
    const acted = this.receipts.reduce((max, r) => Math.max(max, r.callSeq), 0);
    return Math.max(said, acted) + 1;
  }

  lastCalls(count: number): Call[] {
    return [...this.calls].sort((a, b) => a.call.seq - b.call.seq).slice(-count).map((c) => c.call);
  }

  hasReceipt(callSeq: number): boolean {
    return this.receipts.some((r) => r.callSeq === callSeq);
  }

  /** Questions with no answer message yet. */
  openQuestions(): QuestionOnLog[] {
    return this.questions.filter((q) => !this.answered.has(q.question.id));
  }

  /** The call that applied a market's stated rule at its close, if one was published. */
  closingCall(questionId: string): PublishedCall | undefined {
    const tag = questionTag(questionId);
    // Only the call at the close opens with these words; a retried half-exit or a retried binding exit does not.
    return this.calls.find((c) => c.call.decidedBy.by === 'rule' && c.call.decidedBy.rule === 'market' && c.call.reason.startsWith(`Plain rule (market) ${tag}`));
  }
}
