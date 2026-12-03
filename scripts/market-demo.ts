// Runs one question through its whole life on Hedera testnet, with real HBAR from the test faucet:
// open, bets, close, propose, challenge period, finalize, claim.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_AGENT_KEY=<entry> \
//   STAKEOUT_MARKET_CONTRACT=<0.0.N or 0x…> STAKEOUT_MARKET_BETTOR_KEYS=<entry>,<entry> \
//   npx tsx scripts/market-demo.ts [--lone-winner | --no-winner | --void]
//
// The signing account must be the contract's agent. One run shows one payout case:
//   (no flag)      both sides are bet on and YES wins: the YES bettor takes its bet, the NO pot and the reward.
//   --lone-winner  one bettor, on the winning side: it takes its bet back and the reward.
//   --no-winner    one bettor, on the losing side: its bet is refunded and the reward returns to the agent.
//   --void         no bettors: the agent proposes VOID and collects its reward back.
//
// Who bets. STAKEOUT_MARKET_BETTOR_KEYS names keyring entries of accounts that already exist, one
// per bettor the run needs. They bet from their own balance, claim into it and keep it: nothing is
// moved between them and the agent. Each must hold its bet plus gas; an account that is short is
// refused before anything is sent.
//
// A run that stops early. This script cannot pick a stopped run up again. A stake already bet stays
// in the contract until the question is settled, or until anyone calls expire() seven days after
// betting closed with no answer proposed; then the account that bet can claim it with a direct call
// to claim(). An existing account still has its key for that. A throwaway account does not: its
// key is gone when the script ends.
//
// Without that variable the run makes throwaway keys in memory instead: each is funded with 1 HBAR
// by the agent, bets, and at the end sends what it has left back. Creating each such account costs
// a fee of about 1 HBAR, so prefer existing accounts when test coins are short.
//
// Every payout is checked against the payout rule in src/market/payout.ts, and everything the agent
// does goes through src/market/client.ts, so this run is also their test against the real network.
// Testnet only.
import { randomBytes } from 'node:crypto';
import { AccountId, Hbar, TransferTransaction } from '@hiero-ledger/sdk';
import { hexlify, isCallException, Wallet } from 'ethers';
import { netFromEnv, tinybarToWei, weiToTinybar } from '../src/config.js';
import { signerFromKeyring } from '../src/hedera.js';
import { KEY_NAMES } from '../src/keys.js';
import type { Question } from '../src/types.js';
import { createMarketClient, marketVerdict, questionKey } from '../src/market/client.js';
import { ethersMarketPort, eventArgs, GAS_LIMIT, marketContract, relayGasPrice, sendAndWait, sendMarketCall } from '../src/market/evm.js';
import { balanceTinybar, contractUrl, nativeTxRecord, resolveAccount, txRecord } from '../src/market/mirror.js';
import { owedToAgent, owedToBettor, type Stake } from '../src/market/payout.js';
import { bettorKeyNames, bettorNeedTinybar, checkBettors, demoModeFromArgs, demoPlan, DEMO_STAKES } from '../src/market/rehearsal.js';

const HBAR = 100_000_000n; // tinybars
const FUND_EACH = 1n * HBAR; // what a throwaway bettor is given
const CREATION_ALLOWANCE = (3n * HBAR) / 2n; // room for the fee of creating one throwaway account
const { reward: REWARD, minBet: MIN_BET, maxBet: MAX_BET } = DEMO_STAKES;
const plan = demoPlan(demoModeFromArgs(process.argv.slice(2)));
const BETTING_SEC = Number(process.env.STAKEOUT_MARKET_DEMO_BETTING_SEC ?? (plan.bets.length === 0 ? 45 : 150));
const CHALLENGE_SEC = Number(process.env.STAKEOUT_MARKET_DEMO_CHALLENGE_SEC ?? 30);

const hbar = (tinybar: bigint): string => {
  const sign = tinybar < 0n ? '-' : '';
  const abs = tinybar < 0n ? -tinybar : tinybar;
  return `${sign}${abs / HBAR}.${(abs % HBAR).toString().padStart(8, '0')} HBAR`;
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const iso = (s: bigint): string => new Date(Number(s) * 1000).toISOString();
const step = (text: string): void => console.log(`\n== ${text}`);

const network = netFromEnv();
if (network !== 'testnet') throw new Error('the demo runs on testnet only');
const contractInput = process.env.STAKEOUT_MARKET_CONTRACT;
if (!contractInput) throw new Error('set STAKEOUT_MARKET_CONTRACT to the deployed market (0.0.N or 0x address)');
// Which entries bet is settled before any key is read.
const bettorKeys = bettorKeyNames(process.env, plan.bettors, KEY_NAMES.agent);

interface Bettor {
  name: string;
  wallet: Wallet;
  accountId?: string;
  throwaway: boolean; // made for this run and funded by the agent; swept back at the end
  close?: () => void;
}

const agent = await signerFromKeyring(network, KEY_NAMES.agent);
const provider = agent.evm.provider!;
const evmTxs: { label: string; hash: string }[] = [];
const nativeTxs: { label: string; id: string }[] = [];
const bettors: Bettor[] = [];
let swept = false;

/** Each throwaway bettor sends what it has left back to the agent. Existing accounts keep their balance. */
async function sweep(): Promise<void> {
  swept = true;
  for (const b of bettors) {
    if (!b.throwaway) continue;
    try {
      const gasPrice = await relayGasPrice(provider);
      const balance = await provider.getBalance(b.wallet.address);
      const spare = weiToTinybar(balance - GAS_LIMIT.transfer * gasPrice);
      if (spare <= 0n) continue;
      const receipt = await sendAndWait(b.wallet, { to: agent.evmAddress, value: tinybarToWei(spare), gasLimit: GAS_LIMIT.transfer });
      evmTxs.push({ label: `${b.name} returns ${hbar(spare)} to the agent`, hash: receipt.hash });
    } catch (err) {
      console.log(`could not return ${b.name}'s balance: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * What the contract owes `account`, read again for a while if it is not the figure expected: the
 * node answers from state that can trail a fresh transaction by a few seconds, and a stale zero
 * must not make a winner skip its claim.
 */
async function claimableOnceSettled(questionId: string, account: string, expected: bigint): Promise<bigint> {
  let owed = await port.claimable(questionId, account);
  for (let i = 0; i < 10 && owed !== expected; i++) {
    await sleep(2000);
    owed = await port.claimable(questionId, account);
  }
  return owed;
}

async function waitForChainTime(target: bigint, what: string): Promise<void> {
  for (;;) {
    const now = await port.chainTime();
    if (now >= target) return;
    console.log(`   waiting for ${what}: ${target - now}s to go`);
    await sleep(Math.min(Number(target - now) * 1000 + 2000, 15_000));
  }
}

const market = await resolveAccount(network, contractInput);
if (market.kind !== 'contract') throw new Error(`${contractInput} is not a contract`);
const address = market.evmAddress;
const port = ethersMarketPort(agent.evm, address);
const client = createMarketClient(port, { contractId: market.accountId });

try {
  step('Setup');
  console.log(`run        ${plan.mode}: ${plan.what}`);
  const roles = await port.roles();
  console.log(`market     ${market.accountId} ${address}`);
  console.log(`           ${contractUrl(network, market.accountId)}`);
  console.log(`agent      ${agent.accountId} ${agent.evmAddress}`);
  console.log(`arbitrator ${roles.arbitrator}`);
  console.log(`owner      ${roles.owner}`);
  if (roles.agent.toLowerCase() !== agent.evmAddress.toLowerCase()) throw new Error("the signing account is not this market's agent");

  const gasPriceTinybar = weiToTinybar(await relayGasPrice(provider)) + 1n; // rounded up
  const betsOf = (i: number): bigint[] => plan.bets.filter((b) => b.bettor === i).map((b) => b.amount);
  const useThrowaways = plan.bettors > 0 && bettorKeys.length === 0;

  // The agent pays the reward and the gas of open, propose, finalize and one claim. Throwaway
  // bettors are funded by the agent as well, and each costs an account-creation fee.
  const agentGas = GAS_LIMIT.open + GAS_LIMIT.proposeAnswer + GAS_LIMIT.finalize + GAS_LIMIT.claim;
  const needed = REWARD + gasPriceTinybar * agentGas + (useThrowaways ? BigInt(plan.bettors) * (FUND_EACH + CREATION_ALLOWANCE) : 0n);
  const balanceBefore = await balanceTinybar(network, agent.accountId);
  console.log(`balance    ${hbar(balanceBefore)} (this run needs about ${hbar(needed)})`);
  if (balanceBefore < needed) throw new Error(`the agent needs about ${hbar(needed)} for this run`);

  if (bettorKeys.length > 0) {
    step(`${bettorKeys.length === 1 ? 'One existing account bets' : `${bettorKeys.length} existing accounts bet`}, from the keyring`);
    for (const [i, entry] of bettorKeys.entries()) {
      const name = `bettor ${String.fromCharCode(65 + i)}`;
      let signer;
      try {
        signer = await signerFromKeyring(network, entry);
      } catch (err) {
        throw new Error(
          `${name} (keyring entry ${entry}) could not be loaded: ${err instanceof Error ? err.message : String(err)}. ` +
            'A key with no account yet must be funded once before it can bet.',
        );
      }
      bettors.push({ name, wallet: signer.evm, accountId: signer.accountId, throwaway: false, close: () => signer.native.close() });
    }
    const accounts = [];
    for (const [i, b] of bettors.entries()) {
      const balanceTiny = weiToTinybar(await provider.getBalance(b.wallet.address));
      const needTiny = bettorNeedTinybar(betsOf(i), gasPriceTinybar, { bet: GAS_LIMIT.bet, claim: GAS_LIMIT.claim });
      console.log(`${b.name}   ${b.accountId} ${b.wallet.address} holds ${hbar(balanceTiny)}, needs ${hbar(needTiny)}`);
      accounts.push({ name: b.name, address: b.wallet.address, balanceTinybar: balanceTiny, needTinybar: needTiny });
    }
    // Refuses the agent's own account, one account twice and a short balance, before anything is sent.
    checkBettors(agent.evmAddress, accounts);
  }

  // Before any money moves: ask the node whether an open call from this account would go through.
  const probeCloses = (await port.chainTime()) + 600n;
  await marketContract(agent.evm, address)
    .getFunction('open')
    .staticCall(hexlify(randomBytes(32)), probeCloses, BigInt(CHALLENGE_SEC), MIN_BET, MAX_BET, { value: tinybarToWei(REWARD) });
  console.log('preflight  an open call from the agent would succeed');

  if (useThrowaways) {
    step(`${plan.bettors === 1 ? 'One throwaway bettor' : `${plan.bettors} throwaway bettors`}, ${hbar(FUND_EACH)} each`);
    for (let i = 0; i < plan.bettors; i++) {
      const name = `bettor ${String.fromCharCode(65 + i)}`;
      const wallet = new Wallet(hexlify(randomBytes(32)), provider);
      const b: Bettor = { name, wallet, throwaway: true };
      bettors.push(b);
      const tx = await new TransferTransaction()
        .addHbarTransfer(agent.accountId, Hbar.fromTinybars((-FUND_EACH).toString()))
        .addHbarTransfer(AccountId.fromEvmAddress(0, 0, wallet.address), Hbar.fromTinybars(FUND_EACH.toString()))
        .setMaxTransactionFee(new Hbar(3)) // creating the new account is part of this fee
        .execute(agent.native);
      const receipt = await tx.getReceipt(agent.native);
      nativeTxs.push({ label: `fund ${name}`, id: tx.transactionId.toString() });
      b.accountId = (await resolveAccount(network, wallet.address, 60_000)).accountId;
      console.log(`${name}   ${b.accountId} ${wallet.address} funded (${receipt.status.toString()})`);
    }
    // The relay must see the new accounts and their balances before they can send.
    for (const b of bettors) {
      while ((await provider.getBalance(b.wallet.address)) < tinybarToWei(FUND_EACH)) await sleep(2000);
    }
  }

  step('The agent opens a question');
  const opensAt = await port.chainTime();
  const closesAt = opensAt + BigInt(BETTING_SEC);
  const draft: Question = {
    id: `demo-${opensAt}`,
    venueId: `hedera:testnet:market-demo`,
    text:
      plan.answer === 'void'
        ? 'Demo on testnet: a question with no answer, opened to be voided.'
        : 'Demo on testnet: is the answer to this demo question YES? (It is: the answer was fixed when the question was written.)',
    opensAt: iso(opensAt),
    closesAt: iso(closesAt),
    settlesBy: 'the text of this question',
    holdingCall: 'PARTIAL',
    rule: { yesMeans: 'danger', leaveIfYesPctAtLeast: 60 },
    answerValueUsd: 1,
    valueNote: 'A rehearsal with test coins: the value is nominal.',
    rewardUsd: 0.005, // the 0.1 HBAR reward at the $0.05 used below
  };
  // The live testnet price is not needed for a rehearsal; $0.05 is close to the network's own rate.
  const opened = await client.open(draft, {
    rewardTinybar: REWARD,
    minBetTinybar: MIN_BET,
    maxBetTinybar: MAX_BET,
    challengePeriodSec: CHALLENGE_SEC,
    hbarUsd: 0.05,
  });
  const question = opened.question;
  const key = questionKey(question);
  evmTxs.push({ label: 'agent opens the question', hash: opened.tx.hash });
  console.log(`question   ${question.id}`);
  console.log(`market id  ${key}`);
  console.log(`closes     ${question.closesAt}  (challenge period ${CHALLENGE_SEC}s, bets from ${hbar(MIN_BET)} to ${hbar(MAX_BET)}, reward ${hbar(REWARD)})`);
  console.log(`rule       leave if YES closes at ${question.rule.leaveIfYesPctAtLeast}% or more`);

  const stakes: Stake[] = bettors.map(() => ({ yes: 0n, no: 0n }));
  if (plan.bets.length > 0) {
    step('Bets');
    for (const bet of plan.bets) {
      const b = bettors[bet.bettor]!;
      const sent = await sendMarketCall(b.wallet, address, 'bet', [key, bet.yes], tinybarToWei(bet.amount));
      evmTxs.push({ label: `${b.name} bets ${hbar(bet.amount)} on ${bet.yes ? 'YES' : 'NO'}`, hash: sent.hash });
      stakes[bet.bettor]![bet.yes ? 'yes' : 'no'] += bet.amount;
    }
    const openPots = await client.pots(question);
    console.log(`pots       YES ${hbar(openPots.yes)}  NO ${hbar(openPots.no)}  reward ${hbar(openPots.reward)}`);
    console.log(`verdict    ${JSON.stringify(marketVerdict(question, openPots))}`);
    try {
      await client.propose(question, 'yes', [{ what: 'too early', url: contractUrl(network, market.accountId) }]);
      throw new Error('the client let the agent propose while betting was open');
    } catch (err) {
      if (!(err instanceof Error) || !/betting on question/.test(err.message)) throw err;
      console.log(`refused    ${err.message}`);
    }
  }

  step('Betting closes');
  await waitForChainTime(closesAt, 'the close');
  const pots = await client.pots(question);
  const verdict = marketVerdict(question, pots);
  console.log(`pots       YES ${hbar(pots.yes)}  NO ${hbar(pots.no)}  (closed: ${pots.bettingClosed})`);
  console.log(`verdict    ${JSON.stringify(verdict)}`);
  // Anyone may bet in a public market. The payouts below are worked out from the pots as they closed,
  // so a stranger's bet changes the figures and not the check.
  const paidIn = { yes: pots.yes, no: pots.no, reward: pots.reward };
  const ownYes = stakes.reduce((sum, x) => sum + x.yes, 0n);
  const ownNo = stakes.reduce((sum, x) => sum + x.no, 0n);
  const strangersBet = pots.yes !== ownYes || pots.no !== ownNo;
  if (strangersBet) console.log(`note       another account bet in this market too: this run put ${hbar(ownYes)} on YES and ${hbar(ownNo)} on NO`);

  const answer = plan.answer;
  step(`The agent proposes ${answer.toUpperCase()}`);
  const proposed = await client.propose(question, answer, [
    { what: 'This market is a rehearsal with test coins; its answer was fixed when the question was written.', url: contractUrl(network, market.accountId) },
  ]);
  evmTxs.push({ label: `agent proposes ${answer.toUpperCase()}`, hash: proposed.tx.hash });
  console.log(`proposal   ${JSON.stringify(proposed.proposal)}`);
  try {
    await client.finalize(question);
    throw new Error('the client finalized inside the challenge period');
  } catch (err) {
    // The client's own refusal says "runs until"; the error thrown just above must not match.
    if (!(err instanceof Error) || !/runs until/.test(err.message)) throw err;
    console.log(`refused    ${err.message}`);
  }

  step('The challenge period ends unchallenged');
  await waitForChainTime(BigInt(Date.parse(proposed.proposal.challengeEndsAt) / 1000), 'the end of the challenge period');
  const finalized = await client.finalize(question);
  evmTxs.push({ label: 'agent finalizes', hash: finalized.tx.hash });
  let state = await client.state(question);
  while (state.phase !== 'final') {
    await sleep(2000); // the mirror trails the receipt by a few seconds
    state = await client.state(question);
  }
  console.log(`final      answer ${state.answer}, refunded ${state.refunded}`);

  step('Claims');
  // What the payout rule says each account is owed, worked out from the closing pots and this run's
  // own bets. A mismatch is reported after every claim has been sent, so no stake is left behind.
  const expected = stakes.map((s) => owedToBettor(s, paidIn, answer));
  const expectedAgent = owedToAgent(paidIn, answer);
  const problems: string[] = [];
  let expectedPaidOut = 0n;
  for (const [i, b] of bettors.entries()) {
    const owed = await claimableOnceSettled(key, b.wallet.address, expected[i]!);
    if (owed !== expected[i]) problems.push(`the contract owes ${b.name} ${owed}, and the payout rule says ${expected[i]}`);
    if (owed === 0n) {
      const refusal = await marketContract(b.wallet, address)
        .getFunction('claim')
        .staticCall(key)
        .then(
          () => null,
          (err: unknown) => err,
        );
      if (refusal === null) problems.push(`${b.name} is owed nothing and could claim`);
      else if (!isCallException(refusal)) throw refusal;
      else if (refusal.revert && refusal.revert.name !== 'NothingToClaim') {
        problems.push(`${b.name}'s claim would fail with ${refusal.revert.name}, expected NothingToClaim`);
      } else console.log(`refused    ${b.name} is owed nothing; its claim would revert${refusal.revert ? ` (${refusal.revert.name})` : ''}`);
      continue;
    }
    const claim = await sendMarketCall(b.wallet, address, 'claim', [key]);
    const paid = BigInt(eventArgs(b.wallet, address, claim, 'Claimed').amount as bigint);
    evmTxs.push({ label: `${b.name} claims ${hbar(paid)}`, hash: claim.hash });
    if (paid !== owed) problems.push(`${b.name} was paid ${paid}, and the contract said it was owed ${owed}`);
    console.log(`paid       ${b.name} ${hbar(paid)} (staked ${hbar(stakes[i]!.yes + stakes[i]!.no)})`);
    expectedPaidOut += paid;
  }
  const agentOwed = await claimableOnceSettled(key, agent.evmAddress, expectedAgent);
  if (agentOwed !== expectedAgent) problems.push(`the contract owes the agent ${agentOwed}, and the payout rule says ${expectedAgent}`);
  let agentClaim = await client.claim(question);
  // The client reads what is owed for itself; give a trailing node the same patience here.
  for (let i = 0; i < 5 && agentOwed > 0n && !agentClaim.tx; i++) {
    await sleep(2000);
    agentClaim = await client.claim(question);
  }
  if (agentClaim.amount !== agentOwed) problems.push(`the agent was paid ${agentClaim.amount}, and the contract said it was owed ${agentOwed}`);
  if (agentClaim.tx) evmTxs.push({ label: `agent claims its reward back (${hbar(agentClaim.amount)})`, hash: agentClaim.tx.hash });
  console.log(`paid       the agent ${hbar(agentClaim.amount)}${agentClaim.tx ? '' : ' (nothing owed, nothing sent)'}`);
  expectedPaidOut += agentClaim.amount;

  state = await client.state(question);
  // With a stranger's bet in the pot, their claim may or may not have landed; the total is then not checked.
  for (let i = 0; i < 10 && !strangersBet && state.paidOut !== expectedPaidOut; i++) {
    await sleep(2000);
    state = await client.state(question);
  }
  if (!strangersBet && state.paidOut !== expectedPaidOut) problems.push(`the contract records ${state.paidOut} paid out, expected ${expectedPaidOut}`);
  const total = state.yesPot + state.noPot + state.reward;
  console.log(`books      paid in ${hbar(total)}, paid out ${hbar(state.paidOut)}, left for this question ${hbar(total - state.paidOut)}`);
  if (problems.length > 0) throw new Error(`the payouts did not follow the rule:\n  ${problems.join('\n  ')}`);

  if (useThrowaways) {
    step('The throwaway bettors return what they have left');
    await sweep();
  }

  step('Transactions');
  let totalGas = 0n;
  for (const t of nativeTxs) {
    const r = await nativeTxRecord(network, t.id);
    console.log(`${t.label}: ${r.result}, fee ${hbar(r.feeTinybar)}\n   ${r.url}`);
  }
  for (const t of evmTxs) {
    const r = await txRecord(network, t.hash);
    totalGas += r.gasUsed;
    console.log(`${t.label}: ${r.result}, ${r.gasUsed} gas\n   ${t.hash}\n   ${r.url}`);
  }
  await sleep(6000);
  const balanceAfter = await balanceTinybar(network, agent.accountId);
  console.log(`\ngas used by all EVM transactions: ${totalGas}`);
  console.log(`agent ${agent.accountId}: ${hbar(balanceBefore)} before, ${hbar(balanceAfter)} after, net ${hbar(balanceAfter - balanceBefore)}`);
  for (const b of bettors) {
    if (!b.throwaway && b.accountId) console.log(`${b.name} ${b.accountId}: ${hbar(await balanceTinybar(network, b.accountId))} now`);
  }
} finally {
  if (!swept && bettors.some((b) => b.throwaway)) {
    console.log("\nthe run stopped early; returning the throwaway bettors' balances to the agent");
    await sweep();
  }
  for (const b of bettors) b.close?.();
  agent.native.close();
}
