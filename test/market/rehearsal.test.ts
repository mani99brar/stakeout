import { describe, expect, it } from 'vitest';
import { owedToAgent, owedToBettor, type Stake } from '../../src/market/payout.js';
import {
  bettorKeyNames,
  bettorNeedTinybar,
  checkBettors,
  DEMO_STAKES,
  demoModeFromArgs,
  demoPlan,
  deployPlan,
  type DemoMode,
} from '../../src/market/rehearsal.js';

const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const AGENT = '0x00000000000000000000000000000000000a6e17';

describe('who pays for the deployment and who holds each role', () => {
  const roles = { STAKEOUT_MARKET_ARBITRATOR: '0.0.200', STAKEOUT_MARKET_OWNER: '0.0.300' };

  it('takes the agent, the arbitrator, the owner and the paying key as four separate names', () => {
    const plan = deployPlan({ ...roles, STAKEOUT_MARKET_AGENT: '0.0.100', STAKEOUT_MARKET_DEPLOYER_KEY: 'funding-entry' }, 'testnet', 'agent-entry');
    expect(plan).toEqual({
      payerKey: 'funding-entry',
      payerNamedApart: true,
      agent: { account: '0.0.100' },
      arbitrator: '0.0.200',
      owner: '0.0.300',
    });
  });

  it("pays with the agent's own entry when no payer is named", () => {
    const plan = deployPlan({ ...roles, STAKEOUT_MARKET_AGENT: '0.0.100' }, 'testnet', 'agent-entry');
    expect(plan.payerKey).toBe('agent-entry');
    expect(plan.payerNamedApart).toBe(false);
  });

  it('lets the paying account be the agent only on testnet and only when it is the agent\'s own entry', () => {
    expect(deployPlan(roles, 'testnet', 'agent-entry').agent).toBe('the-payer');
    expect(deployPlan({ ...roles, STAKEOUT_MARKET_DEPLOYER_KEY: 'agent-entry' }, 'testnet', 'agent-entry').agent).toBe('the-payer');
    // A separate payer with no agent named would make the funding account the agent for good.
    expect(() => deployPlan({ ...roles, STAKEOUT_MARKET_DEPLOYER_KEY: 'funding-entry' }, 'testnet', 'agent-entry')).toThrow(
      /STAKEOUT_MARKET_AGENT must be named too/,
    );
    expect(() => deployPlan(roles, 'mainnet', 'agent-entry')).toThrow(/on mainnet STAKEOUT_MARKET_AGENT must be named/);
  });

  it('needs the arbitrator and the owner by name, and treats a blank value as not named', () => {
    expect(() => deployPlan({ STAKEOUT_MARKET_OWNER: '0.0.300' }, 'testnet', 'agent-entry')).toThrow(/ARBITRATOR and STAKEOUT_MARKET_OWNER/);
    expect(() => deployPlan({ STAKEOUT_MARKET_ARBITRATOR: '0.0.200', STAKEOUT_MARKET_OWNER: '  ' }, 'testnet', 'agent-entry')).toThrow(
      /ARBITRATOR and STAKEOUT_MARKET_OWNER/,
    );
    expect(() => deployPlan({ ...roles, STAKEOUT_MARKET_AGENT: ' ', STAKEOUT_MARKET_DEPLOYER_KEY: 'funding-entry' }, 'testnet', 'agent-entry')).toThrow(
      /must be named too/,
    );
  });
});

describe('the rehearsal plans', () => {
  it('reads one mode from the command line and refuses anything else', () => {
    expect(demoModeFromArgs([])).toBe('two-sided');
    expect(demoModeFromArgs(['--lone-winner'])).toBe('lone-winner');
    expect(demoModeFromArgs(['--no-winner'])).toBe('no-winner');
    expect(demoModeFromArgs(['--void'])).toBe('void');
    expect(() => demoModeFromArgs(['--void', '--lone-winner'])).toThrow(/choose one mode/);
    expect(() => demoModeFromArgs(['--lone'])).toThrow(/unknown argument/);
  });

  it('has one plan for each payout case, with bets the market would accept', () => {
    const owed = (mode: DemoMode): { bettors: bigint[]; agent: bigint } => {
      const plan = demoPlan(mode);
      const stakes: Stake[] = Array.from({ length: plan.bettors }, () => ({ yes: 0n, no: 0n }));
      for (const bet of plan.bets) {
        expect(bet.amount).toBeGreaterThanOrEqual(DEMO_STAKES.minBet);
        expect(bet.amount).toBeLessThanOrEqual(DEMO_STAKES.maxBet);
        stakes[bet.bettor]![bet.yes ? 'yes' : 'no'] += bet.amount;
      }
      const paidIn = { yes: stakes.reduce((s, x) => s + x.yes, 0n), no: stakes.reduce((s, x) => s + x.no, 0n), reward: DEMO_STAKES.reward };
      return { bettors: stakes.map((s) => owedToBettor(s, paidIn, plan.answer)), agent: owedToAgent(paidIn, plan.answer) };
    };
    const { reward, betYes, betNo } = DEMO_STAKES;
    expect(owed('two-sided')).toEqual({ bettors: [betYes + betNo + reward, 0n], agent: 0n });
    expect(owed('lone-winner')).toEqual({ bettors: [betYes + reward], agent: 0n });
    expect(owed('no-winner')).toEqual({ bettors: [betNo], agent: reward });
    expect(owed('void')).toEqual({ bettors: [], agent: reward });
  });
});

describe('which accounts bet in a rehearsal', () => {
  it('uses existing keyring entries when they are named, in order', () => {
    expect(bettorKeyNames({ STAKEOUT_MARKET_BETTOR_KEYS: 'first, second' }, 2, 'agent-entry')).toEqual(['first', 'second']);
    expect(bettorKeyNames({ STAKEOUT_MARKET_BETTOR_KEYS: 'first,second' }, 1, 'agent-entry')).toEqual(['first']);
  });

  it('names none when the variable is unset or blank, or the run has no bettors', () => {
    expect(bettorKeyNames({}, 2, 'agent-entry')).toEqual([]);
    expect(bettorKeyNames({ STAKEOUT_MARKET_BETTOR_KEYS: ' ' }, 2, 'agent-entry')).toEqual([]);
    expect(bettorKeyNames({ STAKEOUT_MARKET_BETTOR_KEYS: 'first' }, 0, 'agent-entry')).toEqual([]);
  });

  it("refuses too few names, a repeated name, an empty name and the agent's own entry", () => {
    expect(() => bettorKeyNames({ STAKEOUT_MARKET_BETTOR_KEYS: 'first' }, 2, 'agent-entry')).toThrow(/needs 2 betting accounts/);
    expect(() => bettorKeyNames({ STAKEOUT_MARKET_BETTOR_KEYS: 'first,first' }, 2, 'agent-entry')).toThrow(/same entry twice/);
    expect(() => bettorKeyNames({ STAKEOUT_MARKET_BETTOR_KEYS: 'first,,second' }, 2, 'agent-entry')).toThrow(/empty entry name/);
    expect(() => bettorKeyNames({ STAKEOUT_MARKET_BETTOR_KEYS: 'first,agent-entry' }, 2, 'agent-entry')).toThrow(/agent's own entry/);
  });

  it('works out what an account must hold: its bets, and gas for each bet and one claim', () => {
    const gas = { bet: 200_000n, claim: 250_000n };
    expect(bettorNeedTinybar([30_000_000n], 170n, gas)).toBe(30_000_000n + 170n * 450_000n);
    expect(bettorNeedTinybar([30_000_000n, 20_000_000n], 170n, gas)).toBe(50_000_000n + 170n * 650_000n);
  });

  it("refuses the agent's own account, one account twice and a short balance", () => {
    const ok = { name: 'bettor A', address: A, balanceTinybar: 200n, needTinybar: 100n };
    expect(() => checkBettors(AGENT, [ok, { ...ok, name: 'bettor B', address: B }])).not.toThrow();
    expect(() => checkBettors(AGENT, [{ ...ok, address: AGENT.toUpperCase().replace('0X', '0x') }])).toThrow(/agent's own account/);
    expect(() => checkBettors(AGENT, [ok, { ...ok, name: 'bettor B' }])).toThrow(/same account as another bettor/);
    expect(() => checkBettors(AGENT, [{ ...ok, balanceTinybar: 99n }])).toThrow(/holds 99 tinybars and needs 100/);
  });
});
