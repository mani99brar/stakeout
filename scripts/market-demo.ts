// Runs one question through its whole life on Hedera testnet, with real HBAR from the test faucet:
// open, two bets, close, propose, challenge period, finalize, claim.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_AGENT_KEY=<entry> \
//   STAKEOUT_MARKET_CONTRACT=<0.0.N or 0x…> npx tsx scripts/market-demo.ts
//
// The signing account must be the contract's agent. The two bettors are throwaway keys made in
// memory for this run: each is funded with 1 HBAR, bets, and at the end sends what it has left back
// to the agent. Their keys are never written anywhere and are gone when the script ends.
//
// With --void the run has no bettors: the agent opens a question, proposes VOID, and collects its
// reward back once the question is settled.
//
// Everything the agent does goes through src/market/client.ts, so this run is also the client's
// test against the real network. Testnet only.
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

const HBAR = 100_000_000n; // tinybars
const FUND_EACH = 1n * HBAR;
const BET_YES = (3n * HBAR) / 10n;
const BET_NO = (2n * HBAR) / 10n;
const REWARD = HBAR / 10n;
const MIN_BET = HBAR / 10n;
const MAX_BET = HBAR / 2n;
const voidRun = process.argv.includes('--void');
const BETTING_SEC = Number(process.env.STAKEOUT_MARKET_DEMO_BETTING_SEC ?? (voidRun ? 45 : 150));
const CHALLENGE_SEC = Number(process.env.STAKEOUT_MARKET_DEMO_CHALLENGE_SEC ?? 30);
// Funding, account creation fees, the reward and gas, with room to spare. A void run only pays gas.
const NEEDED = voidRun ? 1n * HBAR : 6n * HBAR;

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

const agent = await signerFromKeyring(network, KEY_NAMES.agent);
const provider = agent.evm.provider!;
const evmTxs: { label: string; hash: string }[] = [];
const nativeTxs: { label: string; id: string }[] = [];
const bettors: { name: string; wallet: Wallet; accountId?: string }[] = [];

/** Each bettor sends what it has left back to the agent. Failures are reported, not fatal. */
async function sweep(): Promise<void> {
  for (const b of bettors) {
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
  const roles = await port.roles();
  console.log(`market     ${market.accountId} ${address}`);
  console.log(`           ${contractUrl(network, market.accountId)}`);
  console.log(`agent      ${agent.accountId} ${agent.evmAddress}`);
  console.log(`arbitrator ${roles.arbitrator}`);
  console.log(`owner      ${roles.owner}`);
  if (roles.agent.toLowerCase() !== agent.evmAddress.toLowerCase()) throw new Error("the signing account is not this market's agent");
  const balanceBefore = await balanceTinybar(network, agent.accountId);
  console.log(`balance    ${hbar(balanceBefore)}`);
  if (balanceBefore < NEEDED) throw new Error(`the agent needs about ${hbar(NEEDED)} for this run`);

  // Before any money moves: ask the node whether an open call from this account would go through.
  const probeCloses = (await port.chainTime()) + 600n;
  await marketContract(agent.evm, address)
    .getFunction('open')
    .staticCall(hexlify(randomBytes(32)), probeCloses, BigInt(CHALLENGE_SEC), MIN_BET, MAX_BET, { value: tinybarToWei(REWARD) });
  console.log('preflight  an open call from the agent would succeed');

  if (!voidRun) step('Two throwaway bettors, 1 HBAR each');
  for (const name of voidRun ? [] : ['bettor A', 'bettor B']) {
    const wallet = new Wallet(hexlify(randomBytes(32)), provider);
    const b: (typeof bettors)[number] = { name, wallet };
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
  // The relay must see both new accounts and their balances before they can send.
  for (const b of bettors) {
    while ((await provider.getBalance(b.wallet.address)) < tinybarToWei(FUND_EACH)) await sleep(2000);
  }

  step('The agent opens a question');
  const opensAt = await port.chainTime();
  const closesAt = opensAt + BigInt(BETTING_SEC);
  const draft: Question = {
    id: `demo-${opensAt}`,
    venueId: `hedera:testnet:market-demo`,
    text: voidRun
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
  console.log(`closes     ${question.closesAt}  (challenge period ${CHALLENGE_SEC}s, largest bet ${hbar(MAX_BET)}, reward ${hbar(REWARD)})`);
  console.log(`rule       leave if YES closes at ${question.rule.leaveIfYesPctAtLeast}% or more`);

  if (!voidRun) {
    step('Bets');
    const [a, b] = bettors as [(typeof bettors)[number], (typeof bettors)[number]];
    const betA = await sendMarketCall(a.wallet, address, 'bet', [key, true], tinybarToWei(BET_YES));
    evmTxs.push({ label: `bettor A bets ${hbar(BET_YES)} on YES`, hash: betA.hash });
    const betB = await sendMarketCall(b.wallet, address, 'bet', [key, false], tinybarToWei(BET_NO));
    evmTxs.push({ label: `bettor B bets ${hbar(BET_NO)} on NO`, hash: betB.hash });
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

  const answer = voidRun ? 'void' : 'yes';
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
  const [a, b] = bettors;
  let expectedPaidOut: bigint;
  if (a && b) {
    const owedA = await port.claimable(key, a.wallet.address);
    const owedB = await port.claimable(key, b.wallet.address);
    console.log(`owed       bettor A ${hbar(owedA)}, bettor B ${hbar(owedB)}, agent ${hbar(await port.claimable(key, agent.evmAddress))}`);
    const claimA = await sendMarketCall(a.wallet, address, 'claim', [key]);
    const paidA = BigInt(eventArgs(a.wallet, address, claimA, 'Claimed').amount as bigint);
    evmTxs.push({ label: `bettor A claims ${hbar(paidA)}`, hash: claimA.hash });
    const agentClaim = await client.claim(question);
    console.log(`paid       bettor A ${hbar(paidA)}; the agent claimed ${hbar(agentClaim.amount)}${agentClaim.tx ? '' : ' (nothing owed, nothing sent)'}`);
    try {
      await marketContract(b.wallet, address).getFunction('claim').staticCall(key);
      throw new Error('the losing bettor could claim');
    } catch (err) {
      if (!isCallException(err)) throw err;
      console.log(`refused    a claim by the losing bettor would revert${err.revert ? ` (${err.revert.name})` : ''}`);
    }
    if (paidA !== BET_YES + BET_NO + REWARD) throw new Error(`the winner was paid ${paidA}, expected ${BET_YES + BET_NO + REWARD}`);
    expectedPaidOut = paidA;
  } else {
    console.log(`owed       agent ${hbar(await port.claimable(key, agent.evmAddress))}`);
    const agentClaim = await client.claim(question);
    if (!agentClaim.tx) throw new Error('the agent was owed its reward back and nothing was sent');
    evmTxs.push({ label: `agent claims its reward back (${hbar(agentClaim.amount)})`, hash: agentClaim.tx.hash });
    console.log(`paid       the agent ${hbar(agentClaim.amount)}`);
    if (agentClaim.amount !== REWARD) throw new Error(`the agent was paid ${agentClaim.amount}, expected ${REWARD}`);
    expectedPaidOut = REWARD;
  }
  state = await client.state(question);
  for (let i = 0; i < 10 && state.paidOut !== expectedPaidOut; i++) {
    await sleep(2000);
    state = await client.state(question);
  }
  const paidIn = state.yesPot + state.noPot + state.reward;
  console.log(`books      paid in ${hbar(paidIn)}, paid out ${hbar(state.paidOut)}, left for this question ${hbar(paidIn - state.paidOut)}`);

  if (!voidRun) step('The bettors return what they have left');
  await sweep();
  bettors.length = 0;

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
} finally {
  if (bettors.length > 0) {
    console.log('\nthe run stopped early; returning the bettors\' balances to the agent');
    await sweep();
  }
  agent.native.close();
}
