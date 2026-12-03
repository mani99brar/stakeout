// A fake of the two Hedera services the log touches: the consensus service that accepts topic
// messages, and the mirror node REST API that serves them back. It refuses what the real ones
// refuse: a message to a topic with a submit key from any other account, a `sequencenumber`
// filter below 1 (HTTP 400), and more than 100 rows per page.
import type { Submitter, SubmitResult } from '../../src/log/hcs-log.js';
import type { FetchLike, MirrorRow } from '../../src/log/mirror.js';

const CHUNK = 1024;

interface FakeTopicState {
  submitKeyHolder?: string; // the only account that may write, when set
  rows: MirrorRow[];
  memo?: string;
  adminKey?: string;
}

interface FakeAccount {
  memo: string;
  key: string; // compressed secp256k1 public key, hex
  evmAddress?: string; // the account's own address; without one the mirror node shows the id written as an address
}

/** The address every account also answers to: zeros, then the account number. */
const longZeroOf = (accountId: string): string => '0x' + BigInt(accountId.split('.')[2]!).toString(16).padStart(40, '0');

export class FakeHedera {
  readonly topics = new Map<string, FakeTopicState>();
  readonly accounts = new Map<string, FakeAccount>();
  /** Records listed under a transaction id in its dashed form ("0.0.7-1796342000-000000001"). */
  readonly transactions = new Map<string, unknown[]>();
  readonly requests: string[] = []; // every mirror path asked for, for assertions
  private clockNs = 1_796_342_400_000_000_000n; // 4 Dec 2026 00:00:00 UTC
  private validStart = 0;
  failNext: number[] = []; // HTTP statuses the mirror answers with before it recovers
  hiddenRows = 0; // newest rows the mirror has not ingested yet (mirror lag)

  createTopic(id: string, submitKeyHolder?: string, info: { memo?: string; adminKey?: string } = {}): void {
    this.topics.set(id, { rows: [], ...(submitKeyHolder ? { submitKeyHolder } : {}), ...info });
  }

  /** Moves the consensus clock forward. */
  advance(ms: number): void {
    this.clockNs += BigInt(ms) * 1_000_000n;
  }

  get now(): string {
    return `${this.clockNs / 1_000_000_000n}.${(this.clockNs % 1_000_000_000n).toString().padStart(9, '0')}`;
  }

  /** One transaction: at most 1024 bytes, with whatever chunk info the sender claims. */
  submitRow(payer: string, topicId: string, bytes: Uint8Array, chunk?: { number: number; total: number; first: { account_id: string; transaction_valid_start: string } }): MirrorRow {
    const topic = this.topics.get(topicId);
    if (!topic) throw new Error('INVALID_TOPIC_ID');
    if (topic.submitKeyHolder && topic.submitKeyHolder !== payer) throw new Error('INVALID_SIGNATURE');
    if (bytes.length > CHUNK) throw new Error('MESSAGE_SIZE_TOO_LARGE');
    if (bytes.length === 0) throw new Error('INVALID_TOPIC_MESSAGE');
    this.clockNs += 1_000_000n;
    const first = chunk?.first ?? { account_id: payer, transaction_valid_start: this.nextValidStart() };
    const row: MirrorRow = {
      consensus_timestamp: this.now,
      sequence_number: topic.rows.length + 1,
      payer_account_id: payer,
      topic_id: topicId,
      message: Buffer.from(bytes).toString('base64'),
      chunk_info: { number: chunk?.number ?? 1, total: chunk?.total ?? 1, initial_transaction_id: { ...first, nonce: 0, scheduled: false } },
    };
    topic.rows.push(row);
    return row;
  }

  nextValidStart(): string {
    this.validStart += 1;
    return `1796342000.${this.validStart.toString().padStart(9, '0')}`;
  }

  /** A whole message, split into 1024-byte chunks the way the SDK does it. */
  submit(payer: string, topicId: string, payload: Uint8Array): MirrorRow[] {
    const total = Math.max(1, Math.ceil(payload.length / CHUNK));
    const first = { account_id: payer, transaction_valid_start: this.nextValidStart() };
    const rows: MirrorRow[] = [];
    for (let n = 1; n <= total; n++) {
      rows.push(this.submitRow(payer, topicId, payload.slice((n - 1) * CHUNK, n * CHUNK), { number: n, total, first }));
    }
    return rows;
  }

  /** A Submitter for one account. `delayMs` makes the network slow to confirm; `recordFails` breaks the record query. */
  submitter(accountId: string, opts: { delayMs?: number | (() => number); recordFails?: boolean } = {}): Submitter {
    return {
      accountId,
      submit: async (topicId, payload): Promise<SubmitResult> => {
        const delay = typeof opts.delayMs === 'function' ? opts.delayMs() : (opts.delayMs ?? 0);
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        const rows = this.submit(accountId, topicId, payload);
        const last = rows[rows.length - 1]!;
        return {
          sequenceNumber: last.sequence_number,
          txIds: rows.map((_row, i) => `${accountId}@${i}`),
          consensusAt: async () => {
            if (opts.recordFails) throw new Error('record query failed');
            return last.consensus_timestamp;
          },
        };
      },
    };
  }

  // ---------- the mirror node ----------

  readonly fetch: FetchLike = async (url) => {
    const { pathname, searchParams } = new URL(url);
    this.requests.push(pathname + (searchParams.size ? `?${searchParams.toString().replaceAll('%3A', ':')}` : ''));
    const status = this.failNext.shift();
    if (status !== undefined) return { ok: false, status, json: async () => ({ _status: { messages: [{ message: 'busy' }] } }) };
    const answer = (code: number, body: unknown) => ({ ok: code >= 200 && code < 300, status: code, json: async () => body });
    const invalid = (param: string) => answer(400, { _status: { messages: [{ message: `Invalid parameter: ${param}` }] } });

    if (pathname === '/api/v1/blocks') {
      return answer(200, { blocks: [{ number: 1, timestamp: { from: this.now, to: this.now } }] });
    }

    // An account is found by its id or by either of its addresses, as on the real node. A name that
    // is neither an id nor a 20-byte address is refused with 400, and an unknown one is 404.
    const account = /^\/api\/v1\/accounts\/([^/]+)$/.exec(pathname);
    if (account) {
      const name = account[1]!.toLowerCase();
      if (!/^\d+\.\d+\.\d+$/.test(name) && !/^0x[0-9a-f]{40}$/.test(name)) return invalid('idOrAliasOrEvmAddress');
      const hit = [...this.accounts.entries()].find(([id, a]) => id === name || a.evmAddress?.toLowerCase() === name || longZeroOf(id) === name);
      if (!hit) return answer(404, { _status: { messages: [{ message: 'Not found' }] } });
      const [id, found] = hit;
      return answer(200, { account: id, evm_address: found.evmAddress?.toLowerCase() ?? longZeroOf(id), memo: found.memo, key: { _type: 'ECDSA_SECP256K1', key: found.key } });
    }

    const transaction = /^\/api\/v1\/transactions\/(\d+\.\d+\.\d+-\d+-\d+)$/.exec(pathname);
    if (transaction) {
      const records = this.transactions.get(transaction[1]!);
      return records ? answer(200, { transactions: records }) : answer(404, { _status: { messages: [{ message: 'Not found' }] } });
    }

    const info = /^\/api\/v1\/topics\/(\d+\.\d+\.\d+)$/.exec(pathname);
    if (info) {
      const topic = this.topics.get(info[1]!);
      if (!topic) return answer(404, { _status: { messages: [{ message: 'Not found' }] } });
      const holder = topic.submitKeyHolder ? this.accounts.get(topic.submitKeyHolder) : undefined;
      return answer(200, {
        topic_id: info[1],
        memo: topic.memo ?? '',
        admin_key: topic.adminKey ? { _type: 'ECDSA_SECP256K1', key: topic.adminKey } : null,
        submit_key: holder ? { _type: 'ECDSA_SECP256K1', key: holder.key } : null,
      });
    }

    const one = /^\/api\/v1\/topics\/(\d+\.\d+\.\d+)\/messages\/(\d+)$/.exec(pathname);
    if (one) {
      const visible = this.visibleRows(one[1]!);
      const row = visible.find((r) => r.sequence_number === Number(one[2]));
      if (Number(one[2]) < 1) return invalid('sequencenumber');
      return row ? answer(200, row) : answer(404, { _status: { messages: [{ message: 'Not found' }] } });
    }

    const list = /^\/api\/v1\/topics\/(\d+\.\d+\.\d+)\/messages$/.exec(pathname);
    if (!list) return answer(404, { _status: { messages: [{ message: 'Not found' }] } });

    let rows = this.visibleRows(list[1]!);
    for (const filter of searchParams.getAll('sequencenumber')) {
      const m = /^(?:(gt|gte|lt|lte|eq|ne):)?(-?\d+)$/.exec(filter);
      if (!m || Number(m[2]) < 1) return invalid('sequencenumber'); // the real node refuses 0, with any operator
      const value = Number(m[2]);
      const op = m[1] ?? 'eq';
      rows = rows.filter((r) => compare(r.sequence_number, op, value));
    }
    for (const filter of searchParams.getAll('timestamp')) {
      const m = /^(gt|gte|lt|lte):(\d+\.\d{9})$/.exec(filter);
      if (!m) return invalid('timestamp');
      rows = rows.filter((r) => compare(Number(BigInt(r.consensus_timestamp.replace('.', '')) - BigInt(m[2]!.replace('.', ''))), m[1]!, 0));
    }
    const order = searchParams.get('order') ?? 'asc';
    if (order !== 'asc' && order !== 'desc') return invalid('order');
    const asked = Number(searchParams.get('limit') ?? '25');
    if (!Number.isInteger(asked) || asked < 1) return invalid('limit');
    const limit = Math.min(asked, 100);
    if (order === 'desc') rows = [...rows].reverse();
    const page = rows.slice(0, limit);
    let next: string | null = null;
    if (page.length === limit) {
      const params = new URLSearchParams(searchParams);
      params.delete('timestamp');
      params.set('timestamp', `${order === 'asc' ? 'gt' : 'lt'}:${page[page.length - 1]!.consensus_timestamp}`);
      next = `${pathname}?${params.toString().replaceAll('%3A', ':')}`;
    }
    return answer(200, { messages: page, links: { next } });
  };

  private visibleRows(topicId: string): MirrorRow[] {
    const rows = this.topics.get(topicId)?.rows ?? []; // an unknown topic is an empty list, as on the real node
    return this.hiddenRows > 0 ? rows.slice(0, Math.max(0, rows.length - this.hiddenRows)) : rows;
  }
}

function compare(left: number, op: string, right: number): boolean {
  switch (op) {
    case 'gt':
      return left > right;
    case 'gte':
      return left >= right;
    case 'lt':
      return left < right;
    case 'lte':
      return left <= right;
    case 'ne':
      return left !== right;
    default:
      return left === right;
  }
}
