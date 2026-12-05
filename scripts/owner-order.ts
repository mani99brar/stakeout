// Owner command: the owner's orders on the public log.
//
//   owner-order.ts exit-only <note>          the emergency order: the agent takes everything out and
//                                            enters nothing until re-armed
//   owner-order.ts re-arm <note>             ends exit-only; the loss stop is measured afresh
//   owner-order.ts policy                    puts the fingerprint (sha256) of POLICY.md, or of the file
//                                            STAKEOUT_POLICY_FILE names, on the governance topic; the agent
//                                            enters nothing until it matches the policy it runs under
//   owner-order.ts resolved <note>           ends a hold: the agent held entries and sales after a send
//                                            whose fate it could not learn; say in the note what was found
//   owner-order.ts bypass <proposal id> <note>     lets a waiting proposal through before its
//                                                  challenge period ends
//   owner-order.ts end-market <question id> <note>  ends the challenge period of a market's answer early:
//                                                  on the market contract (STAKEOUT_MARKET_CONTRACT) and,
//                                                  as a labelled bypass, on the log. The agent publishes the
//                                                  answer only once both agree
//   owner-order.ts end-ghost-run <run id> <note>   ends an heir's ghost run early
//   owner-order.ts draft-heir <note>         asks the agent to draft the next version of its judgement at its
//                                            next hourly pass, without the day's wait or the count of scored
//                                            calls. The note is your direction for the draft: the writer is
//                                            shown it (its first 1000 characters) and must try it, inside the
//                                            policy, the leash and the four words. Of several pending orders
//                                            the latest is used. A direction is tried even when every
//                                            scored call was right; a blank note is not. Each order is applied
//                                            once; with no scored call of the live version it is refused with a
//                                            note, and a refused order's direction is not kept: send it again.
//                                            The draft only goes on trial: it takes the seat only through the
//                                            public handover
//   owner-order.ts state                     prints what is in force and signs nothing
//
//   STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
//     STAKEOUT_OWNER_KEY=<keyring entry> STAKEOUT_OWNER_ACCOUNT=0.0.A STAKEOUT_ARBITRATOR_ACCOUNT=0.0.B \
//     STAKEOUT_AGENT_ACCOUNT=0.0.C npx tsx scripts/owner-order.ts exit-only "stop now"
//
// Every order is a labelled public message; there is no silent way to give one.
// Cost: one log message, under $0.01, paid by the owner's account; end-market also sends one contract call.
import type { LogMessage } from '../src/types.js';
import { readPolicy } from '../src/app/wire.js';
import { NETWORKS } from '../src/config.js';
import { questionKey } from '../src/market/client.js';
import { sendMarketCall } from '../src/market/evm.js';
import { ownerDesk, refuseOptions } from './owner-lib.js';

refuseOptions(process.argv.slice(2));
const [what, ...rest] = process.argv.slice(2);
const usage = 'usage: owner-order.ts exit-only <note> | re-arm <note> | resolved <note> | draft-heir <note> | policy | bypass <proposal id> <note> | end-market <question id> <note> | end-ghost-run <run id> <note> | state';
if (!what || !['exit-only', 're-arm', 'resolved', 'draft-heir', 'policy', 'bypass', 'end-market', 'end-ghost-run', 'state'].includes(what)) throw new Error(usage);

const desk = await ownerDesk();
try {
  if (what === 'state') {
    await desk.show();
  } else {
    const at = new Date().toISOString();
    let msg: LogMessage;
    if (what === 'policy') {
      const { hash } = readPolicy(process.env);
      msg = { v: 1, type: 'policy', hash, at };
    } else if (what === 'exit-only' || what === 're-arm' || what === 'resolved' || what === 'draft-heir') {
      const note = rest.join(' ');
      if (!note) throw new Error(usage);
      msg = { v: 1, type: 'approval', what, note, at };
    } else if (what === 'end-market') {
      const [questionId, ...words] = rest;
      const note = words.join(' ');
      if (!questionId || !note) throw new Error(usage);
      const contractId = process.env.STAKEOUT_MARKET_CONTRACT?.trim();
      if (!contractId) throw new Error('STAKEOUT_MARKET_CONTRACT names the market contract');
      const asked = (await desk.log.read('calls')).find((e) => e.msg.type === 'question' && e.msg.question.id === questionId && e.payer === desk.roles.agent);
      if (!asked || asked.msg.type !== 'question') throw new Error(`the agent published no question ${questionId}`);
      const entity = (await (await fetch(`${NETWORKS[desk.network].mirror}/api/v1/contracts/${contractId}`)).json()) as { evm_address?: string };
      if (!entity.evm_address) throw new Error(`no contract ${contractId} on ${desk.network}`);
      // 1. On the contract.
      const receipt = await sendMarketCall(desk.signer.evm, entity.evm_address, 'bypass', [questionKey(asked.msg.question)]);
      console.log(`ended the challenge period of ${questionId} on ${contractId}: ${receipt.hash}`);
      // 2. The same on the log, below.
      msg = { v: 1, type: 'bypass', target: 'challenge-period', proposalId: `market-answer:${questionId}`, note, at };
    } else {
      const [id, ...words] = rest;
      const note = words.join(' ');
      if (!id || !note) throw new Error(usage);
      msg = { v: 1, type: 'bypass', target: what === 'bypass' ? 'challenge-period' : 'ghost-run', proposalId: id, note, at };
    }
    const ref = await desk.log.publish(msg);
    await desk.log.waitUntilReadable(ref, 60_000);
    console.log(`${what} by ${desk.signer.accountId} on ${desk.network}: message #${ref.sequenceNumber}`);
    console.log(ref.url);
    await desk.show();
  }
} finally {
  desk.close();
}
