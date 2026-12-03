// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// The parts of the public Kleros v2 interfaces that LeashDispute uses, as deployed on Arbitrum Sepolia
// (KlerosCore 0.10.0). Signatures and event shapes follow kleros/kleros-v2,
// contracts/src/arbitration/interfaces. Newer releases changed DisputeRequest to three arguments; the
// testnet court and its indexer read the five-argument form below.

interface IArbitratorV2 {
    /// Creates a dispute. Must be called by the arbitrable contract itself. All of msg.value becomes
    /// juror fees: paying more than arbitrationCost buys more jurors and is not refunded.
    function createDispute(uint256 _numberOfChoices, bytes calldata _extraData)
        external
        payable
        returns (uint256 disputeID);

    /// The fee, in the chain's native coin, for a dispute with this extra data.
    function arbitrationCost(bytes calldata _extraData) external view returns (uint256 cost);

    /// The ruling as it stands. It can still change while an appeal is possible.
    function currentRuling(uint256 _disputeID) external view returns (uint256 ruling, bool tied, bool overridden);
}

interface IArbitrableV2 {
    /// Must be emitted in the same transaction as createDispute, or the court's indexer cannot link
    /// the case to its template.
    event DisputeRequest(
        IArbitratorV2 indexed _arbitrator,
        uint256 indexed _arbitratorDisputeID,
        uint256 _externalDisputeID,
        uint256 _templateId,
        string _templateUri
    );

    event Ruling(IArbitratorV2 indexed _arbitrator, uint256 indexed _disputeID, uint256 _ruling);

    /// Called by the arbitrator once, when the ruling is final. 0 means "refuse to arbitrate".
    function rule(uint256 _disputeID, uint256 _ruling) external;
}

interface IDisputeTemplateRegistry {
    /// Registers a template and returns its id. Open to anyone; ids are one global counter.
    function setDisputeTemplate(
        string memory _templateTag,
        string memory _templateData,
        string memory _templateDataMappings
    ) external returns (uint256 templateId);
}

interface IEvidenceModule {
    /// Emits Evidence(_externalDisputeID, msg.sender, _evidence). The court shows evidence by this group id.
    function submitEvidence(uint256 _externalDisputeID, string calldata _evidence) external;
}
