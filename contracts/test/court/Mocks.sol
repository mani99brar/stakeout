// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IArbitrableV2, IArbitratorV2, IDisputeTemplateRegistry, IEvidenceModule} from "../../src/court/KlerosInterfaces.sol";

/// A stand-in for the court. It refuses what the real court refuses for an arbitrable: a payment under
/// the fee and, stricter than the real one, any extra data other than the one it was set up to expect
/// (the real court silently sends such a case to another court). Like the real court it keeps every wei
/// it is sent, and delivers a ruling once.
contract MockArbitrator is IArbitratorV2 {
    struct Dispute {
        address arbitrated;
        uint256 choices;
        uint256 paid;
        bool ruled;
    }

    bytes public expectedExtraData;
    uint256 public cost;
    Dispute[] public disputes;

    event DisputeCreation(uint256 indexed _disputeID, IArbitrableV2 indexed _arbitrable);

    constructor(bytes memory _expectedExtraData, uint256 _cost) {
        expectedExtraData = _expectedExtraData;
        cost = _cost;
    }

    function setCost(uint256 _cost) external {
        cost = _cost;
    }

    function arbitrationCost(bytes calldata _extraData) external view returns (uint256) {
        require(keccak256(_extraData) == keccak256(expectedExtraData), "mock: wrong extra data");
        return cost;
    }

    function createDispute(uint256 _numberOfChoices, bytes calldata _extraData) external payable returns (uint256 id) {
        require(keccak256(_extraData) == keccak256(expectedExtraData), "mock: wrong extra data");
        require(msg.value >= cost, "mock: fee not covered");
        id = disputes.length;
        disputes.push(Dispute(msg.sender, _numberOfChoices, msg.value, false));
        emit DisputeCreation(id, IArbitrableV2(msg.sender));
    }

    /// Mirrors the court's executeRuling: mark as ruled, then call back. A revert in the callback
    /// undoes the mark, so the ruling stays undelivered.
    function giveRuling(uint256 id, uint256 ruling) external {
        Dispute storage d = disputes[id];
        require(!d.ruled, "mock: already ruled");
        d.ruled = true;
        IArbitrableV2(d.arbitrated).rule(id, ruling);
    }

    function currentRuling(uint256) external pure returns (uint256, bool, bool) {
        return (0, true, false);
    }

    function disputeCount() external view returns (uint256) {
        return disputes.length;
    }
}

contract MockTemplateRegistry is IDisputeTemplateRegistry {
    uint256 public templates = 205; // the real registry's counter is far from zero too
    string public lastTag;
    string public lastData;
    string public lastMappings;

    event DisputeTemplate(
        uint256 indexed _templateId, string indexed _templateTag, string _templateData, string _templateDataMappings
    );

    function setDisputeTemplate(string memory _tag, string memory _data, string memory _mappings)
        external
        returns (uint256 templateId)
    {
        templateId = templates++;
        lastTag = _tag;
        lastData = _data;
        lastMappings = _mappings;
        emit DisputeTemplate(templateId, _tag, _data, _mappings);
    }
}

contract MockEvidenceModule is IEvidenceModule {
    uint256 public count;
    uint256 public lastGroup;
    address public lastParty;
    string public lastEvidence;

    event Evidence(uint256 indexed _externalDisputeID, address indexed _party, string _evidence);

    function submitEvidence(uint256 _externalDisputeID, string calldata _evidence) external {
        count++;
        lastGroup = _externalDisputeID;
        lastParty = msg.sender;
        lastEvidence = _evidence;
        emit Evidence(_externalDisputeID, msg.sender, _evidence);
    }
}
