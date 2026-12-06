# Builder feedback: the Bloxchain Protocol

From building [governed/](governed/README.md): Stakeout's leash and heir handover behind an official
`BasicAccount` on Arbitrum Sepolia, 6 December 2026. Packages: `@bloxchain/contracts` 2.0.0, `@bloxchain/sdk`
2.0.2, `viem` 2.58.10. Everything below was met in this build; where we only read it in the source and did not
run into it, it says so.

## What we built, in one paragraph

An agent that may tighten its own spending limits at once, and may only ask for looser ones or for its
successor to take over. The governed account holds that rule: the agent's role can sign a `cut` and can
request a `raise` or a `handover`; the owner cancels, approves after the hold, or approves early by signature;
every other call is rejected. The first run's fifteen transactions on Arbitrum Sepolia show each branch. The
same day we added a relay that carries the agent's request from a Hedera test topic to the account and the
decision back, and a court gate: a contract of ours that holds one narrow role on the account, lets an
unchallenged request pass when its hold ends, and cancels a request a Kleros test court ruled against. One
request was challenged for real: the gate refused to settle it while the case ran, and cancelled it when the
court ruled to stop it.

## What worked well

- **The official addresses ship in the package.** `official-deployed-addresses.json` with
  `resolveOfficialNetwork`, `assertNetworkIsOfficial`, `getOfficialBasicMint` and `basicFactorySendGasLimit`
  made the mint one call, with no address copied from a web page. The same addresses on every network is a
  real convenience.
- **The model fits "review before settle" exactly.** Registering a function with a fixed set of supported
  actions let us register `raise` and `handover` without the request-and-approve action. So the statement
  "nobody can raise the leash at once" is true at the level of the function, whatever roles are granted later
  (only the owner could undo it, by registering the function again).
  That is the strongest property we got from the protocol.
- **The double check** (the function to run and the entry point it arrived through) made a narrow role
  possible: our agent role holds one action on each of five selectors and nothing else.
- **The SDK's safety helpers.** The dry run before every send, `explainError`, `readInnerOutcomes` and
  `txIdFromReceipt` caught our mistakes before they cost a transaction. `MetaTransactionSigner` checking the
  recovered signer against the contract's own digest is a good habit to ship by default.
- **It ran first time on a fork.** A local copy of Arbitrum Sepolia with the real factory and libraries let us
  rehearse the whole flow with throwaway keys. The real run then matched the rehearsal step for step, to
  within a few hundred gas.

## What cost us time

1. **The one-day minimum hold of `BasicAccount`.** The core only asks for a hold above zero; the one-day floor
   is in `account/BasicAccount.sol`. On a test network, in a weekend, that means the "approve after the hold"
   branch cannot be shown as a real transaction, only the cancel and the signed early approval. It hit our
   court gate hardest: its main path, "nobody challenged, so the request passes when the hold ends", could only
   be rehearsed on a local copy with the clock moved. An official account with a short minimum on test
   networks (or a factory parameter that test networks accept) would let builders show the whole flow.
2. **A role-gated read is hard on a public page.** `getTransaction`, `getPendingTransactions`,
   `getFunctionSchema`, `getActiveRolePermissions` and the other views answer only a caller that holds a role
   (`NoPermission(0x0)` otherwise). All of that state is public anyway through events and storage. Our website
   reads a held request by naming the owner's address as `from` in an `eth_call`, which works on public
   endpoints and is documented in the SDK's README (`readAs`, `setReadSender`), but it reads like a workaround.
   Open views, or a short section called "reading an account from a page with no wallet", would help.
3. **Working out the grants for a custom role took reading `EngineBlox.sol`.** Three rules decide everything
   and we found none of them stated together: every call is checked on the execution selector and on the
   handler selector; a role takes one grant per selector, and a second one reverts; one grant may not hold both
   a signing action and its submitting action. A worked example, "a role that may only request function X",
   with the five or six grants it needs, would have saved us about an hour.
4. **A request cannot be relayed without approving it.** The signed paths are request-and-approve, approve and
   cancel. There is no signed "request only" that a broadcaster submits and that then waits on hold. Our agent
   lives on another chain, so to open a request it has to send a transaction itself and hold gas on the
   account's network. A `SIGN_META_REQUEST` action would let a gasless or cross-chain agent ask.
5. **Silence means no.** A held request that nobody approves stays on hold for ever. Our own rule is the
   opposite: a request comes into force unless someone challenges it. To get that, a contract of ours (the
   court gate) holds the approving role and lets anyone trigger the approval after the hold. It worked with no
   change to the account, because a role can be held by a contract, and that is a real strength. A registered
   option "runs by itself after the hold unless cancelled" would cover the optimistic pattern without a helper
   contract.
6. **A mined transaction is not a successful one.** When the inner call fails, the outer transaction still
   succeeds and the record says `FAILED`. The README says so and `waitForTransactionAndAssertInner` exists,
   which is good. Two things follow that are worth a warning in the quick start: explorers show a green tick
   on a failed action, and a gas estimate can settle on a limit that is enough for the outer call and too low
   for the inner one. We read that risk in the code and set every gas limit by hand, so we did not see it
   happen.
7. **The mint uses 16.15 million gas.** That is fine on Arbitrum. It is above the per-transaction limit of
   Hedera (15 million), the network our agent lives on. We first tried to build there: the protocol's four
   libraries estimate fine on Hedera testnet (it runs the Cancun opcodes they need; the artifacts say "osaka"
   but contain no opcode Hedera refuses), and `Account.initialize` could be split across transactions. We
   stopped because Hedera is not an official network. Hedera support, or a lighter first-time set-up, would
   have let the leash live beside the agent with no relay.
8. **Grants on the built-in entry points cannot be taken back.** Their schemas have `isGrantRevocable: false`,
   so a role that was once granted `executeWithTimeLock` keeps it; only removing the wallet from the role undoes
   it. That is a sound default for the three system roles. For a custom role it makes trial and error
   permanent, and it deserves a line in the role guide. We met it for real with the court gate's role: its
   grants on `approveTimeLockExecution` and `cancelTimeLockExecution` stay on the account for good, and the
   owner's undo is to take the gate's wallet out of the role.

## Small things in the SDK (2.0.2)

- `ROLES.OWNER_ROLE` (and its siblings) is not a role hash: it is 134 characters, the hex of the text of the
  hash. `EngineBlox.OWNER_ROLE` is the right value. Easy to pick the wrong one from autocomplete.
- The README imports `ExecutionType` from the package; it is not exported.
- The README's `createMetaTxParams` example has five arguments; the function takes six (the `action` is
  missing).
- `GuardController.sol` mentions `getAllowedTargets` in a comment; the view is `getFunctionWhitelistTargets`.
- The package is ES modules only. `require('@bloxchain/sdk')` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`,
  which does not tell a CommonJS project what to do.
- The object thrown by a failed write is a plain object, not an `Error`, so an uncaught failure prints a very
  long dump and no stack. An `Error` subclass carrying the same fields would be kinder.
- The first two arguments of the configuration encoders (`encodeRegisterFunction`, `encodeAddFunctionToRole`
  and the others: a client and a definitions address) look required and are not used: the encoders give the
  same bytes with neither.

## What we would build next with it

- The agent's request arriving from its own chain without us: today a relay we run carries it. A
  trust-minimised message bridge between the two networks, or the protocol on Hedera, would remove the relay.
- A court gate that binds the agent. Ours shows the idea and has gaps we list in
  [governed/README.md](governed/README.md#limits): in the demo the agent's own wallet holds the court
  contract's agent-side seat and its bond, the hold is the whole window for challenges, and the gate approves
  even when the court cannot take a case. The next version gives that seat to a wallet the agent does not
  control, refuses to approve while a challenge is impossible, and opens a fresh window after each ruling.
- A per-target grant would help that gate: today a grant names a function, so the gate's role would also
  cover any other target the owner later lists for the same function (read in the source; our account lists
  one target).
