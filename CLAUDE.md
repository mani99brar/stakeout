# Working in this repository

Read [SPEC.md](SPEC.md), [POLICY.md](POLICY.md) and `src/types.ts` before changing anything.

- **Money safety.** Sign transactions on Hedera testnet only. Mainnet is read-only in development. Real money
  moves only through the fixed action module, after the owner starts it.
- **Keys.** Keys come from the OS keyring through `src/keys.ts`. Never print, log, echo or return a key, and
  never put one in a file, a test or a prompt.
- **Shared files.** `src/types.ts`, `src/config.ts`, `src/keys.ts`, `src/hedera.ts`, `package.json`, the
  lockfile and `tsconfig.json` are shared contracts. Propose a change to them; do not edit them in a feature
  branch.
- **Amounts.** `bigint` in the token's smallest unit. HBAR is tinybars everywhere except the JSON-RPC wire.
- **Models decide, code moves.** A model may only return one of the four words with reasons. It never sees a
  key and never names a destination.
- **Checks.** `npx tsc --noEmit` and `npx vitest run` must pass. Contracts: `forge test` in `contracts/`.
- **Tests.** A fake must refuse what the real service refuses. Tests that need a network are named
  `*.live.test.ts` and are skipped unless `STAKEOUT_LIVE=1`.
