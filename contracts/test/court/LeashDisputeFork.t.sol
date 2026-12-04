// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm, console2} from "forge-std/Test.sol";
import {LeashDispute} from "../../src/court/LeashDispute.sol";
import {IArbitratorV2, IDisputeTemplateRegistry, IEvidenceModule} from "../../src/court/KlerosInterfaces.sol";
import {TemplateFixture} from "./TemplateFixture.sol";

interface IKlerosCore {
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
    function getTimesPerPeriod(uint96 courtId) external view returns (uint256[4] memory);
    function currentRuling(uint256 id) external view returns (uint256 ruling, bool tied, bool overridden);
    function draw(uint256 id, uint256 iterations) external returns (uint256);
    function passPeriod(uint256 id) external;
    function executeRuling(uint256 id) external;
}

interface ISortitionModule {
    function phase() external view returns (uint8);
    function minStakingTime() external view returns (uint256);
    function rng() external view returns (address);
    function passPhase() external;
}

interface IDisputeKitClassic {
    function castCommit(uint256 coreDisputeId, uint256[] calldata voteIds, bytes32 commit) external;
    function castVote(
        uint256 coreDisputeId,
        uint256[] calldata voteIds,
        uint256 choice,
        uint256 salt,
        string calldata justification
    ) external;
}

interface ITemplateCounter {
    function templates() external view returns (uint256);
}

/// Walks one whole case against the real court on a local copy of Arbitrum Sepolia: deploy, post the
/// bond, file with the fee, and the court's ruling for each of the three outcomes. Nothing is sent to
/// the network. The tests are skipped when the RPC cannot be reached; set ARBITRUM_SEPOLIA_RPC to use
/// another.
///
/// The copy is taken at one fixed block, so the tests see the same court, the same staked juror and the
/// same sortition state on every run. Set ARBITRUM_SEPOLIA_FORK_BLOCK to try another block, or to 0 for
/// the chain as it is now.
///
/// The case is the sample in TemplateFixture: the leash request the agent posted in its rehearsal on
/// Hedera testnet, with the template text exactly as a deployment would store it.
///
/// What is real and what is simulated:
///   - test_fork_wholeCase_* files with the real court, registry and evidence module, and then makes
///     the ruling callback itself, as the court's address (the fork's impersonation). No juror and no
///     waiting period is involved.
///   - test_fork_realCourt_* goes further: the real court draws its real jurors, the periods pass by
///     moving the fork's clock, and the court's own executeRuling makes the callback. Two things are
///     still simulated: the random number (the court asks Chainlink, which a fork cannot answer) and
///     the jurors' votes, which the test casts from the drawn jurors' addresses.
contract LeashDisputeForkTest is Test {
    address constant CORE = 0xE8442307d36e9bf6aB27F1A009F95CE8E11C3479;
    address constant REGISTRY = 0xe763d31Cb096B4bc7294012B78FC7F148324ebcb;
    address constant EVIDENCE = 0xA88A9a25cE7f1d8b3941dA3b322Ba91D009E1397;
    address constant SORTITION = 0xbAA5068F0bD1417046250A3eDe2B1F27e31383BD;
    address constant DISPUTE_KIT = 0x0c38f115D001d3b5bBec5e8D44f78C7B61A27D94;

    bytes32 constant DISPUTE_REQUEST_TOPIC = keccak256("DisputeRequest(address,uint256,uint256,uint256,string)");
    bytes32 constant DISPUTE_TEMPLATE_TOPIC = keccak256("DisputeTemplate(uint256,string,string,string)");
    bytes32 constant EVIDENCE_TOPIC = keccak256("Evidence(uint256,address,string)");
    bytes32 constant DRAW_TOPIC = keccak256("Draw(address,uint256,uint256,uint256)");

    /// A block of 4 Dec 2026, with court 8 as the scripts expect it: version 0.10.0, 0.00027 ETH a juror.
    uint256 constant FORK_BLOCK = 334834038;

    uint256 constant BOND = 0.002 ether;
    uint256 constant DEPOSIT = 0.0005 ether;
    uint256 constant SALT = 20261204;
    string constant EVIDENCE_JSON =
        '{"name":"Challenge to leash request leash-v2-22a80c385454","description":"The calls topic: <https://hashscan.io/testnet/topic/0.0.11720549>"}';

    IKlerosCore constant core = IKlerosCore(CORE);

    bool forked;
    address agentSide = makeAddr("agentSide");
    address challenger = makeAddr("challenger");

    LeashDispute ld;
    uint256 fee;
    uint256 nextTemplate;

    function setUp() public {
        string memory rpc = vm.envOr("ARBITRUM_SEPOLIA_RPC", string("https://sepolia-rollup.arbitrum.io/rpc"));
        uint256 forkBlock = vm.envOr("ARBITRUM_SEPOLIA_FORK_BLOCK", FORK_BLOCK);
        if (forkBlock == 0) {
            try vm.createSelectFork(rpc) {
                forked = true;
            } catch {}
        } else {
            try vm.createSelectFork(rpc, forkBlock) {
                forked = true;
            } catch {}
        }
        forked = forked && block.chainid == 421614 && CORE.code.length > 0;
        if (!forked) return;

        bytes memory extraData = abi.encode(uint256(8), uint256(3), uint256(1));
        // The fee is what proves the extra data reaches court 8 and not the general court.
        (,,,, uint256 feeForJuror,,) = core.courts(8);
        fee = core.arbitrationCost(extraData);
        assertEq(fee, feeForJuror * 3, "extra data is read as court 8, three jurors");

        ld = _deploy(extraData);
        vm.deal(agentSide, 1 ether);
        vm.deal(challenger, 1 ether);
        vm.prank(agentSide);
        ld.postBond{value: BOND}();
    }

    function _deploy(bytes memory extraData) internal returns (LeashDispute) {
        return new LeashDispute(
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
    }

    // ---------- the walk, with the ruling callback made as the court's address ----------

    /// One request goes to court three times: refused, then kept, then broke. A refusal and a "kept"
    /// both leave the request open to a new case; "broke" closes it.
    function test_fork_wholeCase_refusedThenKeptThenBroke() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        uint256 agentStart = agentSide.balance;
        uint256 challengerStart = challenger.balance;

        // Refused: the bond is unlocked and the deposit comes back. Only the court's fee is spent.
        uint256 first = _fileSampleAndCheck();
        vm.prank(CORE);
        ld.rule(first, 0);
        _assertOutcome(first, LeashDispute.Outcome.Refused, 0);
        assertEq(ld.owed(challenger), DEPOSIT);
        assertEq(ld.owed(agentSide), 0);
        assertEq(ld.freeBond(), BOND);
        _assertRequest(LeashDispute.RequestState.Open, first);

        // Kept: the deposit goes to the agent's side, the bond is unlocked, the request stays open.
        uint256 second = _fileSampleAndCheck();
        assertGt(second, first);
        vm.prank(CORE);
        ld.rule(second, 1);
        _assertOutcome(second, LeashDispute.Outcome.Kept, 1);
        assertEq(ld.owed(challenger), DEPOSIT);
        assertEq(ld.owed(agentSide), DEPOSIT);
        assertEq(ld.freeBond(), BOND);
        _assertRequest(LeashDispute.RequestState.Open, second);

        // Broke: the bond and the deposit go to the challenger, and the request is closed for good.
        uint256 third = _fileSampleAndCheck();
        vm.prank(CORE);
        ld.rule(third, 2);
        _assertOutcome(third, LeashDispute.Outcome.Broke, 2);
        assertEq(ld.owed(challenger), DEPOSIT + BOND + DEPOSIT);
        assertEq(ld.owed(agentSide), DEPOSIT);
        assertEq(ld.freeBond(), 0);
        _assertRequest(LeashDispute.RequestState.Broken, third);
        _assertOutcome(first, LeashDispute.Outcome.Refused, 0);
        _assertOutcome(second, LeashDispute.Outcome.Kept, 1);

        // The court cannot rule twice, and nobody else can rule at all.
        vm.prank(CORE);
        vm.expectRevert(LeashDispute.AlreadyRuled.selector);
        ld.rule(third, 1);
        vm.prank(challenger);
        vm.expectRevert(LeashDispute.ArbitratorOnly.selector);
        ld.rule(third, 1);
        vm.prank(challenger);
        vm.expectRevert(LeashDispute.RequestAlreadyBroken.selector);
        ld.challenge{value: fee + DEPOSIT}(TemplateFixture.sampleFiling(EVIDENCE_JSON));

        // Everyone collects, and the contract is left empty: three court fees are all that was spent.
        vm.prank(challenger);
        ld.withdraw();
        vm.prank(agentSide);
        ld.withdraw();
        assertEq(address(ld).balance, 0);
        assertEq(challenger.balance, challengerStart - 3 * fee + BOND - DEPOSIT);
        assertEq(agentSide.balance, agentStart + DEPOSIT);
    }

    /// The largest filing the contract accepts: every field at its longest and 8192 bytes of evidence.
    function test_fork_filingAtTheLongestFields() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        LeashDispute.Filing memory f = LeashDispute.Filing(
            _repeat("r", 64),
            _repeat("9", 20),
            "999999999999.999999999",
            _repeat("p", 1024),
            "9999-12-31T23:59:59.999999998Z",
            "9999-12-31T23:59:59.999999999Z",
            _repeat("e", 8192)
        );
        vm.prank(challenger);
        uint256 gasBefore = gasleft();
        uint256 id = ld.challenge{value: fee + DEPOSIT}(f);
        uint256 used = gasBefore - gasleft();
        console2.log("gas: challenge with the longest fields", used);
        assertLt(used, 8_000_000, "a filing stays far inside a block");
        (uint96 courtId, address arbitrated,,,) = core.disputes(id);
        assertEq(courtId, 8);
        assertEq(arbitrated, address(ld));
    }

    // ---------- the walk through the court's own periods ----------

    /// The real court delivers each of the three outcomes: no juror votes (the court's own result is
    /// then 0, a refusal), the jurors vote 1 (kept), the jurors vote 2 (broke).
    function test_fork_realCourt_deliversRefusedKeptAndBroke() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _mockRandomness();

        uint256 first = _fileSampleAndCheck();
        _courtDecides(first, 0, false);
        _assertOutcome(first, LeashDispute.Outcome.Refused, 0);
        assertEq(ld.owed(challenger), DEPOSIT);
        assertEq(ld.freeBond(), BOND);

        uint256 second = _fileSampleAndCheck();
        _courtDecides(second, 1, true);
        _assertOutcome(second, LeashDispute.Outcome.Kept, 1);
        assertEq(ld.owed(agentSide), DEPOSIT);
        assertEq(ld.freeBond(), BOND);

        uint256 third = _fileSampleAndCheck();
        _courtDecides(third, 2, true);
        _assertOutcome(third, LeashDispute.Outcome.Broke, 2);
        assertEq(ld.owed(challenger), DEPOSIT + BOND + DEPOSIT);
        _assertRequest(LeashDispute.RequestState.Broken, third);

        // The court will not deliver a ruling twice.
        vm.expectRevert();
        core.executeRuling(third);
    }

    /// A fork cannot get a random number from Chainlink, so the court's request is answered here.
    function _mockRandomness() internal {
        address rng = ISortitionModule(SORTITION).rng();
        vm.mockCall(rng, abi.encodeWithSignature("requestRandomness(uint256)"), "");
        vm.mockCall(rng, abi.encodeWithSignature("receiveRandomness(uint256)"), abi.encode(uint256(keccak256("stakeout"))));
    }

    /// Takes dispute `id` through the court's periods to its ruling callback. With `vote`, every drawn
    /// juror commits and reveals `choice`; without, nobody votes and the periods run their full length.
    function _courtDecides(uint256 id, uint256 choice, bool vote) internal {
        ISortitionModule sortition = ISortitionModule(SORTITION);
        uint256[4] memory times = core.getTimesPerPeriod(8);

        // Sortition: staking -> generating -> drawing. Anyone may move it along.
        for (uint256 i = 0; i < 3 && sortition.phase() != 2; i++) {
            if (sortition.phase() == 0) skip(sortition.minStakingTime());
            sortition.passPhase();
        }
        assertEq(sortition.phase(), 2, "sortition is drawing");

        vm.recordLogs();
        assertEq(core.draw(id, 30), 3, "three jurors drawn");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        address[3] memory jurors;
        uint256 drawn;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != CORE || logs[i].topics[0] != DRAW_TOPIC) continue;
            (, uint256 voteId) = abi.decode(logs[i].data, (uint256, uint256));
            jurors[voteId] = address(uint160(uint256(logs[i].topics[1])));
            drawn++;
        }
        assertEq(drawn, 3);

        // Evidence -> commit.
        skip(times[0]);
        core.passPeriod(id);
        _assertPeriod(id, 1);
        if (vote) {
            for (uint256 v = 0; v < 3; v++) {
                vm.prank(jurors[v]);
                IDisputeKitClassic(DISPUTE_KIT).castCommit(id, _one(v), keccak256(abi.encodePacked(choice, SALT)));
            }
        } else {
            skip(times[1]);
        }
        // Commit -> vote: at once when every commit is in, as the deployed court allows.
        core.passPeriod(id);
        _assertPeriod(id, 2);
        if (vote) {
            for (uint256 v = 0; v < 3; v++) {
                vm.prank(jurors[v]);
                IDisputeKitClassic(DISPUTE_KIT).castVote(id, _one(v), choice, SALT, "fork test");
            }
        } else {
            skip(times[2]);
        }
        // Vote -> appeal -> execution. Nobody funds an appeal.
        core.passPeriod(id);
        _assertPeriod(id, 3);
        (uint256 standing, bool tied,) = core.currentRuling(id);
        assertEq(standing, choice);
        assertEq(tied, !vote);
        skip(times[3]);
        core.passPeriod(id);
        _assertPeriod(id, 4);

        // The court's own call into LeashDispute.rule, made by whoever asks for it.
        (,,, bool ruled,) = core.disputes(id);
        assertFalse(ruled);
        vm.prank(makeAddr("anyone"));
        core.executeRuling(id);
        (,,, ruled,) = core.disputes(id);
        assertTrue(ruled);
    }

    // ---------- helpers ----------

    /// Files the sample case and checks what the court, the registry and the evidence module recorded.
    function _fileSampleAndCheck() internal returns (uint256 id) {
        if (ld.freeBond() < BOND) {
            vm.prank(agentSide);
            ld.postBond{value: BOND - ld.freeBond()}();
        }
        nextTemplate = ITemplateCounter(REGISTRY).templates();
        uint256 coreBefore = CORE.balance;

        vm.recordLogs();
        vm.prank(challenger);
        uint256 gasBefore = gasleft();
        id = ld.challenge{value: fee + DEPOSIT}(TemplateFixture.sampleFiling(EVIDENCE_JSON));
        console2.log("gas: challenge for the sample case", gasBefore - gasleft());
        _checkLogs(id, vm.getRecordedLogs());

        // The court holds the dispute, in court 8, with three votes, for exactly the fee.
        (uint96 courtId, address arbitrated, uint8 period, bool ruled,) = core.disputes(id);
        assertEq(courtId, 8);
        assertEq(arbitrated, address(ld));
        assertEq(period, 0);
        assertFalse(ruled);
        assertEq(core.getNumberOfVotes(id), 3);
        assertEq(CORE.balance - coreBefore, fee, "the court received the fee and nothing more");

        // The template was registered under the id the contract then announced.
        assertEq(ITemplateCounter(REGISTRY).templates(), nextTemplate + 1);
        (,,,,,,,, uint256 templateId,,) = ld.cases(id);
        assertEq(templateId, nextTemplate);
        _assertRequest(LeashDispute.RequestState.InCourt, id);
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

    function _assertOutcome(uint256 id, LeashDispute.Outcome expected, uint256 expectedRuling) internal view {
        (, LeashDispute.Outcome outcome,, uint64 ruledAt,,,, uint256 ruling,,,) = ld.cases(id);
        assertEq(uint8(outcome), uint8(expected));
        assertEq(ruling, expectedRuling);
        assertGt(ruledAt, 0);
    }

    function _assertRequest(LeashDispute.RequestState expected, uint256 latest) internal view {
        (LeashDispute.RequestState state, bool hasCase, uint256 disputeId) = ld.requestStatus(TemplateFixture.SAMPLE_ID);
        assertEq(uint8(state), uint8(expected));
        assertTrue(hasCase);
        assertEq(disputeId, latest);
    }

    function _assertPeriod(uint256 id, uint8 expected) internal view {
        (,, uint8 period,,) = core.disputes(id);
        assertEq(period, expected);
    }

    function _one(uint256 value) internal pure returns (uint256[] memory list) {
        list = new uint256[](1);
        list[0] = value;
    }

    function _repeat(string memory unit, uint256 times) internal pure returns (string memory out) {
        bytes memory u = bytes(unit);
        bytes memory b = new bytes(u.length * times);
        for (uint256 i = 0; i < b.length; i++) {
            b[i] = u[i % u.length];
        }
        out = string(b);
    }
}
