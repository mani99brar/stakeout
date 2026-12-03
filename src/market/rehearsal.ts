// Decisions the market's two scripts make before they send anything, kept here as plain functions
// so they can be tested without a network or a key: which accounts get which role at deployment,
// and which accounts bet in a rehearsal.
import type { Network } from '../config.js';
import type { MarketAnswer } from './abi.js';

type Env = Readonly<Record<string, string | undefined>>;

const named = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

// ---------- deployment: four separate names ----------

export interface DeployPlan {
  /** Keyring entry of the account that pays for the deployment. Paying gives no role. */
  payerKey: string;
  /** Whether the payer was named apart from the agent's own entry. */
  payerNamedApart: boolean;
  /** The agent role: an account (0.0.N or 0x address), or the paying account itself. */
  agent: { account: string } | 'the-payer';
  arbitrator: string; // 0.0.N or 0x address
  owner: string; // 0.0.N or 0x address
}

/**
 * Reads who pays for the deployment and who holds each role. The roles are written into the
 * contract for good, so nothing is guessed: the paying account becomes the agent only when no
 * separate payer was named, and never on mainnet.
 *
 *   STAKEOUT_MARKET_AGENT         the agent's account
 *   STAKEOUT_MARKET_ARBITRATOR    the arbitrator's account or contract
 *   STAKEOUT_MARKET_OWNER         the owner's account
 *   STAKEOUT_MARKET_DEPLOYER_KEY  keyring entry of the paying account (default: the agent's entry)
 */
export function deployPlan(env: Env, network: Network, agentKeyName: string): DeployPlan {
  const agent = named(env.STAKEOUT_MARKET_AGENT);
  const arbitrator = named(env.STAKEOUT_MARKET_ARBITRATOR);
  const owner = named(env.STAKEOUT_MARKET_OWNER);
  const payer = named(env.STAKEOUT_MARKET_DEPLOYER_KEY);
  if (!arbitrator || !owner) throw new Error('set STAKEOUT_MARKET_ARBITRATOR and STAKEOUT_MARKET_OWNER (0.0.N or 0x address)');
  const payerNamedApart = payer !== undefined && payer !== agentKeyName;
  if (!agent) {
    if (network === 'mainnet') throw new Error('on mainnet STAKEOUT_MARKET_AGENT must be named too');
    if (payerNamedApart) {
      throw new Error(
        'STAKEOUT_MARKET_DEPLOYER_KEY names a separate paying account, so STAKEOUT_MARKET_AGENT must be named too: ' +
          'otherwise the paying account would become the agent for good',
      );
    }
  }
  return { payerKey: payer ?? agentKeyName, payerNamedApart, agent: agent ? { account: agent } : 'the-payer', arbitrator, owner };
}

// ---------- rehearsal: what is bet and by whom ----------

export type DemoMode = 'two-sided' | 'lone-winner' | 'no-winner' | 'void';

export interface DemoBet {
  bettor: number; // index into the run's bettors
  yes: boolean;
  amount: bigint; // tinybars
}

export interface DemoPlan {
  mode: DemoMode;
  bettors: number; // how many betting accounts the run needs
  bets: DemoBet[];
  answer: MarketAnswer; // what the agent proposes
  what: string; // one line for the run's output
}

const HBAR = 100_000_000n; // tinybars
/** The rehearsal's stakes: small enough for faucet coins, different enough to tell the sides apart. */
export const DEMO_STAKES = {
  reward: HBAR / 10n,
  minBet: HBAR / 10n,
  maxBet: HBAR / 2n,
  betYes: (3n * HBAR) / 10n,
  betNo: (2n * HBAR) / 10n,
} as const;

/** One plan per payout case of the contract. */
export function demoPlan(mode: DemoMode): DemoPlan {
  const { betYes, betNo } = DEMO_STAKES;
  switch (mode) {
    case 'two-sided':
      return {
        mode,
        bettors: 2,
        bets: [
          { bettor: 0, yes: true, amount: betYes },
          { bettor: 1, yes: false, amount: betNo },
        ],
        answer: 'yes',
        what: 'both sides are bet on and YES wins: the YES bettor takes its bet, the NO pot and the reward',
      };
    case 'lone-winner':
      return {
        mode,
        bettors: 1,
        bets: [{ bettor: 0, yes: true, amount: betYes }],
        answer: 'yes',
        what: 'only the winning side is bet on: the bettor takes its bet back and the reward',
      };
    case 'no-winner':
      return {
        mode,
        bettors: 1,
        bets: [{ bettor: 0, yes: false, amount: betNo }],
        answer: 'yes',
        what: 'nobody bet on the winning side: the bet is refunded and the reward returns to the agent',
      };
    case 'void':
      return { mode, bettors: 0, bets: [], answer: 'void', what: 'no bets and a VOID answer: the reward returns to the agent' };
  }
}

/** Picks the run from the command line: no flag is the two-sided run. At most one mode flag. */
export function demoModeFromArgs(args: readonly string[]): DemoMode {
  const flags: Record<string, DemoMode> = { '--lone-winner': 'lone-winner', '--no-winner': 'no-winner', '--void': 'void' };
  const unknown = args.filter((a) => !(a in flags));
  if (unknown.length > 0) throw new Error(`unknown argument ${unknown.join(' ')}; the modes are ${Object.keys(flags).join(', ')}`);
  if (args.length > 1) throw new Error(`choose one mode, got ${args.join(' ')}`);
  const flag = args[0];
  return flag === undefined ? 'two-sided' : flags[flag]!;
}

/**
 * The keyring entries of the accounts that bet, from STAKEOUT_MARKET_BETTOR_KEYS (entry names
 * separated by commas). An empty list means none were named, and the run makes throwaway accounts
 * instead, which costs an account-creation fee each. More names than the run needs is fine: the
 * first ones are used. The agent's own entry is refused: the agent never bets in its own markets.
 */
export function bettorKeyNames(env: Env, needed: number, agentKeyName: string): string[] {
  const raw = named(env.STAKEOUT_MARKET_BETTOR_KEYS);
  if (raw === undefined || needed === 0) return [];
  const names = raw.split(',').map((n) => n.trim());
  if (names.some((n) => n === '')) throw new Error('STAKEOUT_MARKET_BETTOR_KEYS has an empty entry name');
  if (new Set(names).size !== names.length) throw new Error('STAKEOUT_MARKET_BETTOR_KEYS names the same entry twice');
  if (names.includes(agentKeyName)) throw new Error("STAKEOUT_MARKET_BETTOR_KEYS names the agent's own entry: the agent never bets in its own markets");
  if (names.length < needed) {
    throw new Error(`this run needs ${needed} betting account${needed === 1 ? '' : 's'}, and STAKEOUT_MARKET_BETTOR_KEYS names ${names.length}`);
  }
  return names.slice(0, needed);
}

/** What one betting account must hold before the run: its bets, and gas for each bet and one claim at the limits the relay checks. */
export function bettorNeedTinybar(betsTinybar: readonly bigint[], gasPriceTinybar: bigint, gas: { bet: bigint; claim: bigint }): bigint {
  const staked = betsTinybar.reduce((sum, b) => sum + b, 0n);
  return staked + gasPriceTinybar * (gas.bet * BigInt(betsTinybar.length) + gas.claim);
}

export interface BettorAccount {
  name: string; // how the run's output calls it
  address: string; // 0x form
  balanceTinybar: bigint;
  needTinybar: bigint;
}

/**
 * Refuses a set of existing accounts that cannot run the rehearsal: a bettor that is the agent
 * (the contract would refuse its bet), one account used twice, or a balance too small for its bets
 * and gas. Nothing is funded here: an account that is short is the operator's to top up.
 */
export function checkBettors(agentAddress: string, bettors: readonly BettorAccount[]): void {
  const seen = new Set<string>();
  for (const b of bettors) {
    const address = b.address.toLowerCase();
    if (address === agentAddress.toLowerCase()) throw new Error(`${b.name} is the agent's own account: the agent never bets in its own markets`);
    if (seen.has(address)) throw new Error(`${b.name} is the same account as another bettor (${b.address})`);
    seen.add(address);
    if (b.balanceTinybar < b.needTinybar) {
      throw new Error(`${b.name} (${b.address}) holds ${b.balanceTinybar} tinybars and needs ${b.needTinybar} for its bets and gas; top it up first`);
    }
  }
}
