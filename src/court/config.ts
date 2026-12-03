// Where the one court case runs: Kleros v2's test court on Arbitrum Sepolia. Everything else Stakeout does
// is on Hedera. The addresses are Kleros's published "Arbitrum Sepolia - Official Testnet" deployment
// (docs.kleros.io/reference/contracts/deployment-addresses); the deploy script re-checks them on the chain.

export const ARBITRUM_SEPOLIA = {
  chainId: 421614,
  rpc: 'https://sepolia-rollup.arbitrum.io/rpc',
  explorer: 'https://sepolia.arbiscan.io',
  klerosCore: '0xE8442307d36e9bf6aB27F1A009F95CE8E11C3479',
  disputeTemplateRegistry: '0xe763d31Cb096B4bc7294012B78FC7F148324ebcb',
  evidenceModule: '0xA88A9a25cE7f1d8b3941dA3b322Ba91D009E1397',
  courtWeb: 'https://v2-testnet.kleros.builders',
} as const;

/** The court the case goes to, and how it is asked for. */
export const COURT = {
  id: 8n, // "Agentic Commerce Court"
  jurors: 3n,
  disputeKit: 1n, // Classic, the only kit this court supports
  // The court's own published policy. The dispute template must name a policy by IPFS path; until the
  // juror brief in this folder is pinned to IPFS, cases point at this one and carry their rules in the
  // template text itself.
  policyUri: '/ipfs/QmYoUzD34KVAP5VX1iXyMmGhVKgR1LgxfpemhakqxFScW5',
} as const;

/** Defaults for a new LeashDispute contract, in wei. The court's fee for three jurors was 0.00081 ETH when this was written. */
export const DEPLOY_DEFAULTS = {
  bondPerCaseWei: 2_000_000_000_000_000n, // 0.002 ETH: more than the fee, so a winning challenger is made whole
  challengerDepositWei: 500_000_000_000_000n, // 0.0005 ETH
  bondWithdrawalDelaySeconds: 24n * 3600n, // longer than a request's four-hour challenge period
} as const;

/** The mappings string registered with every template. "[]" runs no lookups; the template needs none. */
export const TEMPLATE_DATA_MAPPINGS = '[]';

export const caseUrl = (disputeId: bigint): string => `${ARBITRUM_SEPOLIA.courtWeb}/#/cases/${disputeId}/overview`;
export const txUrl = (hash: string): string => `${ARBITRUM_SEPOLIA.explorer}/tx/${hash}`;
export const addressUrl = (address: string): string => `${ARBITRUM_SEPOLIA.explorer}/address/${address}`;
