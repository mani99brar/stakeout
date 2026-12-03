// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {LeashDispute} from "../../src/court/LeashDispute.sol";
import {IArbitratorV2, IDisputeTemplateRegistry, IEvidenceModule} from "../../src/court/KlerosInterfaces.sol";
import {TemplateFixture} from "./TemplateFixture.sol";

interface IKlerosCoreView {
    function arbitrationCost(bytes calldata extraData) external view returns (uint256);
    function courts(uint256 id)
        external
        view
        returns (
            uint96 parent,
            bool hiddenVotes,
            uint256 minStake,
            uint256 alpha,
            uint256 feeForJuror,
            uint256 jurorsForCourtJump,
            bool disabled
        );
    function disputes(uint256 id)
        external
        view
        returns (uint96 courtID, address arbitrated, uint8 period, bool ruled, uint256 lastPeriodChange);
    function getNumberOfVotes(uint256 id) external view returns (uint256);
}

interface ITemplateCounter {
    function templates() external view returns (uint256);
}

/// Files a case against the real court on a local copy of Arbitrum Sepolia. Nothing is sent to the
/// network. The test is skipped when the RPC cannot be reached; set ARBITRUM_SEPOLIA_RPC to use another.
contract LeashDisputeForkTest is Test {
    address constant CORE = 0xE8442307d36e9bf6aB27F1A009F95CE8E11C3479;
    address constant REGISTRY = 0xe763d31Cb096B4bc7294012B78FC7F148324ebcb;
    address constant EVIDENCE = 0xA88A9a25cE7f1d8b3941dA3b322Ba91D009E1397;

    bytes32 constant DISPUTE_REQUEST_TOPIC = keccak256("DisputeRequest(address,uint256,uint256,uint256,string)");
    bytes32 constant DISPUTE_TEMPLATE_TOPIC = keccak256("DisputeTemplate(uint256,string,string,string)");
    bytes32 constant EVIDENCE_TOPIC = keccak256("Evidence(uint256,address,string)");

    uint256 constant BOND = 0.002 ether;
    uint256 constant DEPOSIT = 0.0005 ether;
    string constant EVIDENCE_JSON = '{"name":"Challenge","description":"https://hashscan.io/mainnet/transaction/1"}';

    bool forked;
    address agentSide = makeAddr("agentSide");
    address challenger = makeAddr("challenger");

    function setUp() public {
        string memory rpc = vm.envOr("ARBITRUM_SEPOLIA_RPC", string("https://sepolia-rollup.arbitrum.io/rpc"));
        try vm.createSelectFork(rpc) {
            forked = block.chainid == 421614 && CORE.code.length > 0;
        } catch {
            forked = false;
        }
    }

    LeashDispute ld;
    uint256 fee;
    uint256 nextTemplate;
    uint256 constant EXTRA = 12345;

    function test_fork_filingCreatesADisputeInCourt8() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        IKlerosCoreView core = IKlerosCoreView(CORE);
        bytes memory extraData = abi.encode(uint256(8), uint256(3), uint256(1));

        // The fee is what proves the extra data reaches court 8 and not the general court.
        (,,,, uint256 feeForJuror,,) = core.courts(8);
        fee = core.arbitrationCost(extraData);
        assertEq(fee, feeForJuror * 3, "extra data is read as court 8, three jurors");

        ld = new LeashDispute(
            IArbitratorV2(CORE),
            IDisputeTemplateRegistry(REGISTRY),
            IEvidenceModule(EVIDENCE),
            extraData,
            agentSide,
            BOND,
            DEPOSIT,
            1 days,
            TemplateFixture.parts(),
            TemplateFixture.MAPPINGS
        );
        vm.deal(agentSide, 1 ether);
        vm.deal(challenger, 1 ether);
        vm.prank(agentSide);
        ld.postBond{value: BOND}();

        nextTemplate = ITemplateCounter(REGISTRY).templates();
        uint256 coreBefore = CORE.balance;

        vm.recordLogs();
        vm.prank(challenger);
        uint256 id = ld.challenge{value: fee + DEPOSIT + EXTRA}(
            TemplateFixture.SAMPLE_ID, TemplateFixture.SAMPLE_URL, TemplateFixture.SAMPLE_PROMISE, EVIDENCE_JSON
        );
        _checkLogs(id, vm.getRecordedLogs());

        // The court holds the dispute, in court 8, with three votes, for exactly the fee.
        (uint96 courtId, address arbitrated, uint8 period, bool ruled,) = core.disputes(id);
        assertEq(courtId, 8);
        assertEq(arbitrated, address(ld));
        assertEq(period, 0);
        assertFalse(ruled);
        assertEq(core.getNumberOfVotes(id), 3);
        assertEq(CORE.balance - coreBefore, fee, "the court received the fee and nothing more");
        assertEq(ld.owed(challenger), EXTRA);
        assertEq(address(ld).balance, BOND + DEPOSIT + EXTRA);

        // The template was registered under the id the contract then announced.
        assertEq(ITemplateCounter(REGISTRY).templates(), nextTemplate + 1);
        (,,,,,,,, uint256 templateId,,) = ld.cases(id);
        assertEq(templateId, nextTemplate);

        // The court's ruling callback, as the court itself would make it.
        vm.prank(CORE);
        ld.rule(id, 2);
        assertEq(ld.owed(challenger), EXTRA + BOND + DEPOSIT);
        vm.prank(challenger);
        ld.withdraw();
        assertEq(address(ld).balance, 0);
    }

    function _checkLogs(uint256 id, Vm.Log[] memory logs) internal view {
        uint256 externalId = ld.externalDisputeId(TemplateFixture.SAMPLE_ID);
        uint256 seen;
        for (uint256 i = 0; i < logs.length; i++) {
            Vm.Log memory l = logs[i];
            if (l.emitter == address(ld) && l.topics[0] == DISPUTE_REQUEST_TOPIC) {
                assertEq(l.topics[1], bytes32(uint256(uint160(CORE))));
                assertEq(l.topics[2], bytes32(id));
                (uint256 ext, uint256 tid, string memory uri) = abi.decode(l.data, (uint256, uint256, string));
                assertEq(ext, externalId);
                assertEq(tid, nextTemplate);
                assertEq(bytes(uri).length, 0);
                seen |= 1;
            }
            if (l.emitter == REGISTRY && l.topics[0] == DISPUTE_TEMPLATE_TOPIC) {
                assertEq(l.topics[1], bytes32(nextTemplate));
                (string memory data, string memory mappings) = abi.decode(l.data, (string, string));
                assertEq(keccak256(bytes(data)), TemplateFixture.SAMPLE_TEMPLATE_HASH);
                assertEq(mappings, "[]");
                seen |= 2;
            }
            if (l.emitter == EVIDENCE && l.topics[0] == EVIDENCE_TOPIC) {
                assertEq(l.topics[1], bytes32(externalId));
                assertEq(l.topics[2], bytes32(uint256(uint160(address(ld)))));
                assertEq(abi.decode(l.data, (string)), EVIDENCE_JSON);
                seen |= 4;
            }
        }
        assertEq(seen, 7, "DisputeRequest, the registered template and the evidence, all in the filing transaction");
    }
}
