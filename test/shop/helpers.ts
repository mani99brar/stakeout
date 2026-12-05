// Test doubles for the shop.
//
// The facilitator here is the reference Hedera facilitator from @x402/hedera with its real
// verification rules, wired to a ledger held in memory instead of the network. It refuses what
// a real facilitator refuses: a wrong amount, a wrong payee, a bad signature, a replay, an empty wallet.
import { createServer, type Server } from 'node:http';
import { x402Facilitator } from '@x402/core/facilitator';
import type { FacilitatorClient } from '@x402/core/server';
import type { Network as X402Network, PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { PrivateKey, Transaction, TransferTransaction, toFacilitatorHederaSigner, type PublicKey } from './sdk.js';
import { ExactHederaScheme as FacilitatorScheme } from '@x402/hedera/exact/facilitator';
import type { Express } from 'express';
import type { RiskProfile } from '../../src/types.js';
import type { LedgerEntry } from '../../src/log/book-lines.js';
import type { ProfileSource } from '../../src/shop/reads.js';

export const FEE_PAYER = '0.0.7001';
export const SELLER = '0.0.5001';
export const TESTNET: X402Network = 'hedera:testnet';

export interface Wallet {
  accountId: string;
  key: PrivateKey;
}

export function newWallet(accountId: string): Wallet {
  return { accountId, key: PrivateKey.generateECDSA() };
}

export interface Ledger {
  balances: Map<string, bigint>; // tinybars
  keys: Map<string, PublicKey>;
  submitted: string[]; // transaction ids that reached "consensus", in order
  failNextSubmit?: string; // set to a status name to make the next submit fail at consensus
  facilitator: FacilitatorClient;
  calls: { verify: number; settle: number };
  /** Lets a test hold a settle open: replace it with a function returning a promise. */
  beforeSettle: () => Promise<void>;
  open(wallet: Wallet, tinybars: bigint): void;
}

export function makeLedger(): Ledger {
  const balances = new Map<string, bigint>([
    [SELLER, 0n],
    [FEE_PAYER, 1_000_000_000n],
  ]);
  const keys = new Map<string, PublicKey>();
  const submitted: string[] = [];
  const calls = { verify: 0, settle: 0 };

  const ledger: Ledger = {
    balances,
    keys,
    submitted,
    calls,
    beforeSettle: async () => {},
    open(wallet, tinybars) {
      balances.set(wallet.accountId, tinybars);
      keys.set(wallet.accountId, wallet.key.publicKey);
    },
    facilitator: undefined as unknown as FacilitatorClient,
  };

  const decode = (base64: string): TransferTransaction => {
    const tx = Transaction.fromBytes(Buffer.from(base64, 'base64'));
    if (!(tx instanceof TransferTransaction)) throw new Error('expected TransferTransaction');
    return tx;
  };

  const signer = toFacilitatorHederaSigner({
    getAddresses: () => [FEE_PAYER],
    async signAndSubmitTransaction(base64) {
      const tx = decode(base64);
      const id = tx.transactionId!.toString();
      if (submitted.includes(id)) throw new Error('DUPLICATE_TRANSACTION');
      if (ledger.failNextSubmit) {
        const status = ledger.failNextSubmit;
        delete ledger.failNextSubmit;
        throw new Error(status);
      }
      const moves = [...tx.hbarTransfers].map(([account, hbar]) => [account.toString(), BigInt(hbar.toTinybars().toString())] as const);
      for (const [account, amount] of moves) {
        if ((balances.get(account) ?? 0n) + amount < 0n) throw new Error('INSUFFICIENT_PAYER_BALANCE');
      }
      for (const [account, amount] of moves) balances.set(account, (balances.get(account) ?? 0n) + amount);
      submitted.push(id);
      return { transactionId: id };
    },
    async verifyPayerSignature({ payer, transaction }) {
      const key = keys.get(payer);
      if (!key) return { ok: false, reason: 'unknown payer' };
      return { ok: key.verifyTransaction(decode(transaction)) };
    },
    async preflightTransfer({ payer, payTo, amount }) {
      if (!balances.has(payTo)) return { ok: false, reason: 'pay_to_missing' };
      if ((balances.get(payer) ?? 0n) < BigInt(amount)) return { ok: false, reason: 'insufficient_balance' };
      return { ok: true };
    },
    async resolveAccount(id) {
      return { exists: balances.has(id), isAlias: false };
    },
  });

  const core = new x402Facilitator().register(TESTNET, new FacilitatorScheme(signer));
  ledger.facilitator = {
    async verify(payload: PaymentPayload, requirements: PaymentRequirements) {
      calls.verify++;
      return core.verify(payload, requirements);
    },
    async settle(payload: PaymentPayload, requirements: PaymentRequirements) {
      calls.settle++;
      await ledger.beforeSettle();
      return core.settle(payload, requirements);
    },
    async getSupported() {
      return core.getSupported() as Awaited<ReturnType<FacilitatorClient['getSupported']>>;
    },
  };
  return ledger;
}

// ---------- profiles ----------

export function profile(overrides: Partial<RiskProfile> & { id?: string; chain?: RiskProfile['venue']['chain'] } = {}): RiskProfile {
  const { id = 'hedera:saucerswap-v2:USDC-HBAR-1500', chain = 'hedera', ...rest } = overrides;
  return {
    venue: {
      id,
      chain,
      network: 'testnet',
      kind: 'saucerswap-v2-pool',
      name: `Test venue ${id}`,
      tokens: ['0.0.5449', '0.0.15058'],
      exposure: 'moving',
    },
    at: '2026-12-04T00:00:00.000Z',
    grade: 'B',
    scores: { security: 78, price: 55, profit: 60, sentiment: 50 },
    summary: 'A test venue with one token whose supply a contract controls.',
    factors: [
      {
        key: 'token-admin-keys',
        finding: 'One token can be minted by its wrapping contract.',
        concern: 'low',
        evidence: [{ what: 'Token record', url: 'https://hashscan.io/testnet/token/0.0.15058' }],
      },
    ],
    hasStake: false,
    stakeNote: 'I have no money there; this is a read, not a stake.',
    ...rest,
  };
}

export function stubProfiles(list: RiskProfile[]): ProfileSource {
  return {
    get: async (venueId) => list.find((p) => p.venue.id === venueId),
    list: async () => list,
  };
}

export function bookRecorder(): { entries: LedgerEntry[]; sink: (entry: LedgerEntry) => void } {
  const entries: LedgerEntry[] = [];
  return { entries, sink: (entry) => void entries.push(entry) };
}

// ---------- a local server ----------

/** Listens on the first free port of a range this project keeps for the shop's tests (4412-4419 unless given). */
export async function listen(app: Express, ports: { from: number; to: number } = { from: 4412, to: 4419 }): Promise<{ url: string; close: () => Promise<void> }> {
  for (let port = ports.from; port <= ports.to; port++) {
    const server = await new Promise<Server | undefined>((resolve, reject) => {
      // Each test gets a fresh server on a reused port, so no connection may outlive its test.
      const s = createServer((req, res) => {
        res.setHeader('connection', 'close');
        app(req, res);
      });
      s.once('error', (err: NodeJS.ErrnoException) => (err.code === 'EADDRINUSE' ? resolve(undefined) : reject(err)));
      s.listen(port, '127.0.0.1', () => resolve(s));
    });
    if (server) {
      return {
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      };
    }
  }
  throw new Error(`no free port between ${ports.from} and ${ports.to}`);
}
