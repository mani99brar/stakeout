// The parts of each contract's interface the court scripts call. The LeashDispute list is checked
// against the compiled contract by the tests, so it cannot drift from the Solidity source unnoticed.

export const LEASH_DISPUTE_ABI = [
  'function arbitrator() view returns (address)',
  'function templateRegistry() view returns (address)',
  'function evidenceModule() view returns (address)',
  'function agentSide() view returns (address)',
  'function bondPerCase() view returns (uint256)',
  'function challengerDeposit() view returns (uint256)',
  'function bondWithdrawalDelay() view returns (uint256)',
  'function arbitratorExtraData() view returns (bytes)',
  'function templatePart(uint256) view returns (string)',
  'function templateDataMappings() view returns (string)',
  'function freeBond() view returns (uint256)',
  'function lockedBond() view returns (uint256)',
  'function owed(address) view returns (uint256)',
  'function filingCost() view returns (uint256 total, uint256 arbitrationFee, uint256 deposit)',
  'function requestStatus(string requestId) view returns (uint8 state, bool hasCase, uint256 disputeId)',
  'function externalDisputeId(string requestId) view returns (uint256)',
  'function cases(uint256) view returns (address challenger, uint8 outcome, uint64 filedAt, uint64 ruledAt, uint256 bond, uint256 deposit, uint256 arbitrationFee, uint256 ruling, uint256 templateId, bytes32 requestKey, string requestId)',
  'function postBond() payable',
  'function challenge((string requestId, string messageNumber, string messageTime, string promiseText, string inForceAt, string deadline, string evidence) f) payable returns (uint256 disputeId)',
  'function withdraw()',
  'event DisputeRequest(address indexed _arbitrator, uint256 indexed _arbitratorDisputeID, uint256 _externalDisputeID, uint256 _templateId, string _templateUri)',
  'event Ruling(address indexed _arbitrator, uint256 indexed _disputeID, uint256 _ruling)',
  'event Challenged(uint256 indexed disputeId, bytes32 indexed requestKey, address indexed challenger, string requestId, uint256 templateId, uint256 arbitrationFee)',
] as const;

// KlerosCore 0.10.0 as deployed on Arbitrum Sepolia. Read-only: the scripts never send to the court directly.
export const KLEROS_CORE_ABI = [
  'function version() view returns (string)',
  'function paused() view returns (bool)',
  'function arbitrationCost(bytes extraData) view returns (uint256)',
  'function courts(uint256) view returns (uint96 parent, bool hiddenVotes, uint256 minStake, uint256 alpha, uint256 feeForJuror, uint256 jurorsForCourtJump, bool disabled)',
  'function isSupported(uint96 courtId, uint256 disputeKitId) view returns (bool)',
  'function disputes(uint256) view returns (uint96 courtID, address arbitrated, uint8 period, bool ruled, uint256 lastPeriodChange)',
  'function currentRuling(uint256 disputeId) view returns (uint256 ruling, bool tied, bool overridden)',
] as const;

export const TEMPLATE_REGISTRY_ABI = ['function templates() view returns (uint256)'] as const;
