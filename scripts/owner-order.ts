// Owner command: the owner's orders on the public log.
//
//   owner-order.ts exit-only <note>          the emergency order: the agent takes everything out and
//                                            enters nothing until re-armed
//   owner-order.ts re-arm <note>             ends exit-only; the loss stop is measured afresh
//   owner-order.ts policy                    puts the fingerprint (sha256) of POLICY.md, or of the file
//                                            STAKEOUT_POLICY_FILE names, on the governance topic; the agent
//                                            only watches until it matches the policy it runs under
//   owner-order.ts resolved <note>           ends a hold: the agent held every money move after a send
//                                            whose fate it could not learn; say in the note what was found
//   owner-order.ts bypass <proposal id> <note>     lets a waiting proposal through before its
//                                                  challenge period ends
//   owner-order.ts end-ghost-run <run id> <note>   ends an heir's ghost run early
//   owner-order.ts state                     prints what is in force and signs nothing
//
//   STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
//     STAKEOUT_OWNER_KEY=<keyring entry> STAKEOUT_OWNER_ACCOUNT=0.0.A STAKEOUT_ARBITRATOR_ACCOUNT=0.0.B \
//     STAKEOUT_AGENT_ACCOUNT=0.0.C npx tsx scripts/owner-order.ts exit-only "stop now"
//
// Every order is a labelled public message; there is no silent way to give one.
// Cost: one log message, under $0.01, paid by the owner's account.
import type { LogMessage } from '../src/types.js';
import { readPolicy } from '../src/app/wire.js';
import { ownerDesk, refuseOptions } from './owner-lib.js';

refuseOptions(process.argv.slice(2));
const [what, ...rest] = process.argv.slice(2);
const usage = 'usage: owner-order.ts exit-only <note> | re-arm <note> | resolved <note> | policy | bypass <proposal id> <note> | end-ghost-run <run id> <note> | state';
if (!what || !['exit-only', 're-arm', 'resolved', 'policy', 'bypass', 'end-ghost-run', 'state'].includes(what)) throw new Error(usage);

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
    } else if (what === 'exit-only' || what === 're-arm' || what === 'resolved') {
      const note = rest.join(' ');
      if (!note) throw new Error(usage);
      msg = { v: 1, type: 'approval', what, note, at };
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
