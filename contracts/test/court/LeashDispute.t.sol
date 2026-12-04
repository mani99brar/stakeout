// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {LeashDispute} from "../../src/court/LeashDispute.sol";
import {IArbitrableV2, IArbitratorV2, IDisputeTemplateRegistry, IEvidenceModule} from "../../src/court/KlerosInterfaces.sol";
import {MockArbitrator, MockTemplateRegistry, MockEvidenceModule} from "./Mocks.sol";

/// A challenger that refuses every payment.
contract RefusesMoney {
    function file(LeashDispute target, string calldata id) external payable returns (uint256) {
        return target.challenge{value: msg.value}(
            LeashDispute.Filing(
                id, "7", "1796342279.373162104", "a promise", "2026-12-05T08:00:00.000000000Z", "2026-12-06T08:00:00.000000000Z", "{}"
            )
        );
    }

    function collect(LeashDispute target) external {
        target.withdraw();
    }
}

/// A challenger that tries to collect twice from inside its own payout.
contract Reenters {
    LeashDispute private target;
    bool public secondCallFailed;

    function file(LeashDispute _target, string calldata id) external payable returns (uint256) {
        target = _target;
        return _target.challenge{value: msg.value}(
            LeashDispute.Filing(
                id, "7", "1796342279.373162104", "a promise", "2026-12-05T08:00:00.000000000Z", "2026-12-06T08:00:00.000000000Z", "{}"
            )
        );
    }

    function collect() external {
        target.withdraw();
    }

    receive() external payable {
        try target.withdraw() {} catch {
            secondCallFailed = true;
        }
    }
}

contract LeashDisputeTest is Test {
    uint256 constant FEE = 0.00081 ether;
    uint256 constant BOND = 0.002 ether;
    uint256 constant DEPOSIT = 0.0005 ether;
    uint256 constant DELAY = 1 days;

    string constant ID = "leash-2026-12-05-01";
    string constant NUMBER = "7";
    string constant TIME = "1796342279.373162104";
    string constant IN_FORCE = "2026-12-05T08:00:00.000000000Z";
    string constant DEADLINE = "2026-12-06T08:00:00.000000000Z";
    string constant PROMISE = "For 24 hours I will hold no more than $100 in any venue graded C.";
    string constant EVIDENCE = '{"name":"Challenge","description":"See https://hashscan.io/mainnet/transaction/1"}';

    MockArbitrator arb;
    MockTemplateRegistry registry;
    MockEvidenceModule evidence;
    LeashDispute ld;
    bytes extraData;

    address agentSide = makeAddr("agentSide");
    address challenger = makeAddr("challenger");
    address stranger = makeAddr("stranger");

    event DisputeRequest(
        IArbitratorV2 indexed _arbitrator,
        uint256 indexed _arbitratorDisputeID,
        uint256 _externalDisputeID,
        uint256 _templateId,
        string _templateUri
    );
    event Ruling(IArbitratorV2 indexed _arbitrator, uint256 indexed _disputeID, uint256 _ruling);
    event Evidence(uint256 indexed _externalDisputeID, address indexed _party, string _evidence);

    function setUp() public {
        extraData = abi.encode(uint256(8), uint256(3), uint256(1));
        arb = new MockArbitrator(extraData, FEE);
        registry = new MockTemplateRegistry();
        evidence = new MockEvidenceModule();
        ld = _deploy(extraData);
        vm.deal(agentSide, 10 ether);
        vm.deal(challenger, 10 ether);
        vm.deal(stranger, 10 ether);
        vm.prank(agentSide);
        ld.postBond{value: BOND}();
    }

    function _parts() internal pure returns (string[7] memory p) {
        p[0] = "<id:";
        p[1] = "|number:";
        p[2] = "|time:";
        p[3] = "|promise:";
        p[4] = "|in-force:";
        p[5] = "|deadline:";
        p[6] = ">";
    }

    /// A well-formed filing about request `id`.
    function _filing(string memory id) internal pure returns (LeashDispute.Filing memory) {
        return LeashDispute.Filing(id, NUMBER, TIME, PROMISE, IN_FORCE, DEADLINE, EVIDENCE);
    }

    /// The well-formed filing about ID with one field replaced: 1 request id, 2 message number, 3 promise,
    /// 4 evidence, 5 message time, 6 in-force time, 7 deadline. The numbers are the contract's BadField numbers.
    function _with(uint8 field, string memory value) internal pure returns (LeashDispute.Filing memory f) {
        f = _filing(ID);
        if (field == 1) f.requestId = value;
        else if (field == 2) f.messageNumber = value;
        else if (field == 3) f.promiseText = value;
        else if (field == 4) f.evidence = value;
        else if (field == 5) f.messageTime = value;
        else if (field == 6) f.inForceAt = value;
        else f.deadline = value;
    }

    function _deploy(bytes memory _extraData) internal returns (LeashDispute) {
        return new LeashDispute(
            IArbitratorV2(address(arb)),
            IDisputeTemplateRegistry(address(registry)),
            IEvidenceModule(address(evidence)),
            _extraData,
            agentSide,
            BOND,
            DEPOSIT,
            DELAY,
            _parts(),
            "[]"
        );
    }

    function _file(string memory id) internal returns (uint256) {
        vm.prank(challenger);
        return ld.challenge{value: FEE + DEPOSIT}(_filing(id));
    }

    /// Every wei the contract holds is accounted for under exactly one heading.
    function _assertBooks(address[3] memory accounts) internal view {
        uint256 owedTotal;
        for (uint256 i = 0; i < accounts.length; i++) {
            owedTotal += ld.owed(accounts[i]);
        }
        assertEq(
            address(ld).balance, ld.freeBond() + ld.lockedBond() + ld.lockedDeposits() + owedTotal, "books balance"
        );
    }

    function _books() internal view {
        _assertBooks([agentSide, challenger, stranger]);
    }

    function _outcome(uint256 id) internal view returns (LeashDispute.Outcome outcome, uint256 ruling) {
        (, outcome,,,,,, ruling,,,) = ld.cases(id);
    }

    // ---------- setup guards ----------

    function test_constructor_rejectsShortExtraData() public {
        // 44 bytes: the packed form some guides show, which the court would read as "general court".
        bytes memory packed = abi.encodePacked(uint96(8), uint256(3));
        vm.expectRevert(LeashDispute.BadExtraData.selector);
        _deploy(packed);
    }

    function test_constructor_rejectsZeroAddressesAndAmounts() public {
        vm.expectRevert(LeashDispute.ZeroAddress.selector);
        new LeashDispute(
            IArbitratorV2(address(0)),
            IDisputeTemplateRegistry(address(registry)),
            IEvidenceModule(address(evidence)),
            extraData,
            agentSide,
            BOND,
            DEPOSIT,
            DELAY,
            _parts(),
            "[]"
        );
        vm.expectRevert(LeashDispute.ZeroAddress.selector);
        new LeashDispute(
            IArbitratorV2(address(arb)),
            IDisputeTemplateRegistry(address(registry)),
            IEvidenceModule(address(evidence)),
            extraData,
            address(0),
            BOND,
            DEPOSIT,
            DELAY,
            _parts(),
            "[]"
        );
        vm.expectRevert(LeashDispute.ZeroAmount.selector);
        new LeashDispute(
            IArbitratorV2(address(arb)),
            IDisputeTemplateRegistry(address(registry)),
            IEvidenceModule(address(evidence)),
            extraData,
            agentSide,
            0,
            DEPOSIT,
            DELAY,
            _parts(),
            "[]"
        );
        vm.expectRevert(LeashDispute.ZeroAmount.selector);
        new LeashDispute(
            IArbitratorV2(address(arb)),
            IDisputeTemplateRegistry(address(registry)),
            IEvidenceModule(address(evidence)),
            extraData,
            agentSide,
            BOND,
            0,
            DELAY,
            _parts(),
            "[]"
        );
    }

    // ---------- the bond ----------

    function test_postBond_addsToFreeBond() public {
        assertEq(ld.freeBond(), BOND);
        vm.prank(stranger);
        ld.postBond{value: 1 wei}();
        assertEq(ld.freeBond(), BOND + 1);
        _books();
    }

    function test_postBond_rejectsZero() public {
        vm.expectRevert(LeashDispute.ZeroAmount.selector);
        ld.postBond{value: 0}();
    }

    function test_plainTransfer_isRefused() public {
        vm.prank(stranger);
        (bool ok,) = address(ld).call{value: 1 ether}("");
        assertFalse(ok);
    }

    // ---------- filing ----------

    function test_challenge_createsDisputeWithTemplateAndEvidence() public {
        uint256 externalId = ld.externalDisputeId(ID);

        vm.expectEmit(true, true, true, true, address(ld));
        emit DisputeRequest(IArbitratorV2(address(arb)), 0, externalId, 205, "");
        vm.expectEmit(true, true, true, true, address(evidence));
        emit Evidence(externalId, address(ld), EVIDENCE);
        uint256 id = _file(ID);

        // The very first dispute of a fresh arbitrator has id 0, and it must still count as a real case.
        assertEq(id, 0);
        (address arbitrated, uint256 choices, uint256 paid,) = arb.disputes(0);
        assertEq(arbitrated, address(ld));
        assertEq(choices, 2);
        assertEq(paid, FEE, "exactly the fee reaches the court");
        assertEq(address(arb).balance, FEE);

        assertEq(registry.lastTag(), "LeashDispute");
        assertEq(
            registry.lastData(),
            string.concat(
                string.concat("<id:", ID, "|number:", NUMBER, "|time:", TIME, "|promise:", PROMISE),
                string.concat("|in-force:", IN_FORCE, "|deadline:", DEADLINE, ">")
            ),
            "template is the seven parts around the six fields, in order"
        );
        assertEq(registry.lastMappings(), "[]");
        assertEq(evidence.lastGroup(), externalId);
        assertEq(evidence.count(), 1);

        (
            address who,
            LeashDispute.Outcome outcome,
            uint64 filedAt,
            uint64 ruledAt,
            uint256 bond,
            uint256 deposit,
            uint256 fee,
            ,
            uint256 templateId,
            bytes32 key,
            string memory requestId
        ) = ld.cases(0);
        assertEq(who, challenger);
        assertEq(uint8(outcome), uint8(LeashDispute.Outcome.Pending));
        assertEq(filedAt, block.timestamp);
        assertEq(ruledAt, 0);
        assertEq(bond, BOND);
        assertEq(deposit, DEPOSIT);
        assertEq(fee, FEE);
        assertEq(templateId, 205);
        assertEq(key, keccak256(bytes(ID)));
        assertEq(requestId, ID);

        assertEq(ld.freeBond(), 0);
        assertEq(ld.lockedBond(), BOND);
        assertEq(ld.lockedDeposits(), DEPOSIT);
        (LeashDispute.RequestState state, bool hasCase, uint256 disputeId) = ld.requestStatus(ID);
        assertEq(uint8(state), uint8(LeashDispute.RequestState.InCourt));
        assertTrue(hasCase);
        assertEq(disputeId, 0);
        _books();
    }

    function test_requestStatus_unknownRequestHasNoCase() public {
        _file(ID); // dispute 0 exists, and an unknown request's disputeId also reads 0
        (LeashDispute.RequestState state, bool hasCase,) = ld.requestStatus("never-filed");
        assertEq(uint8(state), uint8(LeashDispute.RequestState.Open));
        assertFalse(hasCase);
    }

    function test_filingCost_readsTheCourtsFee() public {
        (uint256 total, uint256 fee, uint256 deposit) = ld.filingCost();
        assertEq(fee, FEE);
        assertEq(deposit, DEPOSIT);
        assertEq(total, FEE + DEPOSIT);
        arb.setCost(FEE * 2);
        (total,,) = ld.filingCost();
        assertEq(total, FEE * 2 + DEPOSIT);
    }

    function test_challenge_rejectsUnderpayment() public {
        vm.prank(challenger);
        vm.expectRevert(abi.encodeWithSelector(LeashDispute.Underpaid.selector, FEE + DEPOSIT - 1, FEE + DEPOSIT));
        ld.challenge{value: FEE + DEPOSIT - 1}(_filing(ID));
    }

    function test_challenge_creditsOverpaymentAndForwardsOnlyTheFee() public {
        vm.prank(challenger);
        ld.challenge{value: FEE + DEPOSIT + 0.01 ether}(_filing(ID));
        assertEq(address(arb).balance, FEE, "the court never gets the extra");
        assertEq(ld.owed(challenger), 0.01 ether);
        _books();

        uint256 before = challenger.balance;
        vm.prank(challenger);
        ld.withdraw();
        assertEq(challenger.balance, before + 0.01 ether);
        assertEq(ld.owed(challenger), 0);
        _books();
    }

    function test_challenge_usesTheFeeInForceAtFiling() public {
        // The fee rises after the challenger looked it up: yesterday's amount no longer covers it.
        arb.setCost(FEE + 1);
        vm.prank(challenger);
        vm.expectRevert(abi.encodeWithSelector(LeashDispute.Underpaid.selector, FEE + DEPOSIT, FEE + 1 + DEPOSIT));
        ld.challenge{value: FEE + DEPOSIT}(_filing(ID));

        // The fee falls: the lower fee is forwarded and the difference comes back.
        arb.setCost(FEE - 100);
        uint256 id = _file(ID);
        (,, uint256 paid,) = arb.disputes(id);
        assertEq(paid, FEE - 100);
        assertEq(ld.owed(challenger), 100);
        (,,,,,, uint256 recordedFee,,,,) = ld.cases(id);
        assertEq(recordedFee, FEE - 100);
        _books();
    }

    function test_challenge_needsFreeBond() public {
        _file(ID);
        vm.prank(challenger);
        vm.expectRevert(abi.encodeWithSelector(LeashDispute.BondTooLow.selector, 0, BOND));
        ld.challenge{value: FEE + DEPOSIT}(_filing("another-request"));
    }

    function test_challenge_oneCaseAtATimePerRequest() public {
        vm.prank(agentSide);
        ld.postBond{value: BOND}();
        _file(ID);
        vm.prank(stranger);
        vm.expectRevert(LeashDispute.RequestInCourt.selector);
        ld.challenge{value: FEE + DEPOSIT}(_filing(ID));
    }

    function _expectBad(uint8 field, string memory value) internal {
        vm.expectRevert(abi.encodeWithSelector(LeashDispute.BadField.selector, field));
        ld.challenge{value: FEE + DEPOSIT}(_with(field, value));
    }

    function test_challenge_rejectsUnsafeFields() public {
        vm.startPrank(challenger);

        _expectBad(1, "");
        _expectBad(1, "has space");
        _expectBad(1, 'quote"');
        _expectBad(1, string(new bytes(65)));
        _expectBad(1, _repeat("a", 65));

        _expectBad(3, "");
        _expectBad(3, 'ends the string" , "question": "x');
        _expectBad(3, "back\\slash");
        _expectBad(3, "mustache {{disputeID}}");
        _expectBad(3, "closing }");
        _expectBad(3, "new\nline");
        _expectBad(3, unicode"non-ascii é");
        _expectBad(3, string(abi.encodePacked("del", bytes1(0x7f))));
        _expectBad(3, _repeat("a", 1025));

        _expectBad(4, "");
        _expectBad(4, _repeat("a", 8193));
        vm.stopPrank();

        // The longest allowed values pass.
        vm.prank(challenger);
        ld.challenge{value: FEE + DEPOSIT}(
            LeashDispute.Filing(
                _repeat("a", 64), _repeat("9", 20), "999999999999.999999999", _repeat("a b", 341), IN_FORCE, DEADLINE, "x"
            )
        );
    }

    /// The message number and the three times end links or stand as dates on the case page, so each
    /// has one exact shape and nothing else is taken.
    function test_challenge_rejectsMalformedNumbersAndTimes() public {
        vm.startPrank(challenger);

        _expectBad(2, "");
        _expectBad(2, "0");
        _expectBad(2, "07");
        _expectBad(2, "7a");
        _expectBad(2, "7 ");
        _expectBad(2, "-7");
        _expectBad(2, "7/../../x");
        _expectBad(2, _repeat("9", 21));

        _expectBad(5, "");
        _expectBad(5, "1796342279");
        _expectBad(5, "1796342279.37316210");
        _expectBad(5, "1796342279.3731621044");
        _expectBad(5, ".373162104");
        _expectBad(5, "1796342279-373162104");
        _expectBad(5, "17963x2279.373162104");
        _expectBad(5, "1796342279.373162104?x=1");
        _expectBad(5, "1234567890123.373162104");

        _expectBad(6, "");
        _expectBad(6, "2026-12-05T08:00:00Z");
        _expectBad(6, "2026-12-05 08:00:00.000000000Z");
        _expectBad(6, "2026-12-05T08:00:00.000000000z");
        _expectBad(6, "2026/12/05T08:00:00.000000000Z");
        _expectBad(6, "2026-12-05T08:00:00.00000000aZ");
        _expectBad(6, "2026-12-05T08:00:00.000000000Z ");
        _expectBad(6, "2026-12-05T08:00:00.000000000+");

        _expectBad(7, "");
        _expectBad(7, "tomorrow");
        _expectBad(7, "2026-12-06T08:00:00.0000000000");
        // A window must have some length: the deadline is later than the in-force time.
        _expectBad(7, IN_FORCE);
        _expectBad(7, "2026-12-05T07:59:59.999999999Z");
        vm.stopPrank();

        // One nanosecond later is a window.
        vm.prank(challenger);
        ld.challenge{value: FEE + DEPOSIT}(_with(7, "2026-12-05T08:00:00.000000001Z"));
    }

    function testFuzz_isPlainText_neverPassesAnUnsafeByte(bytes calldata raw, bool allowSpaces) public view {
        bool safe = true;
        for (uint256 i = 0; i < raw.length; i++) {
            uint8 ch = uint8(raw[i]);
            if (ch < 0x20 || ch > 0x7e || ch == 0x22 || ch == 0x5c || ch == 0x7b || ch == 0x7d) safe = false;
            if (ch == 0x20 && !allowSpaces) safe = false;
        }
        assertEq(ld.isPlainText(string(raw), allowSpaces), safe);
    }

    function test_externalDisputeId_isPerRequestAndPerContract() public {
        uint256 a = ld.externalDisputeId(ID);
        assertEq(a, uint256(keccak256(abi.encode(block.chainid, address(ld), keccak256(bytes(ID))))));
        assertTrue(a != ld.externalDisputeId("another-request"));
        LeashDispute other = _deploy(extraData);
        assertTrue(a != other.externalDisputeId(ID));
        assertGt(a, type(uint128).max, "not a small counter that another contract could also use");
    }

    // ---------- rulings ----------

    function test_rule_broke_bondAndDepositGoToChallenger() public {
        uint256 id = _file(ID);
        skip(1 hours);

        vm.expectEmit(true, true, true, true, address(ld));
        emit Ruling(IArbitratorV2(address(arb)), id, 2);
        arb.giveRuling(id, 2);

        (LeashDispute.Outcome outcome, uint256 ruling) = _outcome(id);
        assertEq(uint8(outcome), uint8(LeashDispute.Outcome.Broke));
        assertEq(ruling, 2);
        (,,, uint64 ruledAt,,,,,,,) = ld.cases(id);
        assertEq(ruledAt, block.timestamp);
        assertEq(ld.owed(challenger), BOND + DEPOSIT);
        assertEq(ld.owed(agentSide), 0);
        assertEq(ld.freeBond(), 0);
        assertEq(ld.lockedBond(), 0);
        assertEq(ld.lockedDeposits(), 0);
        _books();

        uint256 before = challenger.balance;
        vm.prank(challenger);
        ld.withdraw();
        assertEq(challenger.balance, before + BOND + DEPOSIT);
        assertEq(address(ld).balance, 0);

        // Final: a promise found broken cannot be taken to court again.
        vm.prank(agentSide);
        ld.postBond{value: BOND}();
        vm.prank(challenger);
        vm.expectRevert(LeashDispute.RequestAlreadyBroken.selector);
        ld.challenge{value: FEE + DEPOSIT}(_filing(ID));
        (LeashDispute.RequestState state,,) = ld.requestStatus(ID);
        assertEq(uint8(state), uint8(LeashDispute.RequestState.Broken));
    }

    function test_rule_kept_depositGoesToAgentSideAndBondIsFree() public {
        uint256 id = _file(ID);
        arb.giveRuling(id, 1);

        (LeashDispute.Outcome outcome, uint256 ruling) = _outcome(id);
        assertEq(uint8(outcome), uint8(LeashDispute.Outcome.Kept));
        assertEq(ruling, 1);
        assertEq(ld.owed(agentSide), DEPOSIT);
        assertEq(ld.owed(challenger), 0);
        assertEq(ld.freeBond(), BOND, "the bond stands for the next case");
        assertEq(ld.lockedBond(), 0);
        _books();

        uint256 before = agentSide.balance;
        vm.prank(agentSide);
        ld.withdraw();
        assertEq(agentSide.balance, before + DEPOSIT);
        assertEq(address(ld).balance, BOND);
        (LeashDispute.RequestState state,,) = ld.requestStatus(ID);
        assertEq(uint8(state), uint8(LeashDispute.RequestState.Open));
    }

    /// "Kept" speaks for the time up to the filing only. An early case, whoever files it, must not put
    /// a later breach of the same promise out of reach.
    function test_rule_kept_thenALaterCaseCanStillFindThePromiseBroken() public {
        // The agent's side files against itself at once and gets an honest "kept".
        vm.prank(agentSide);
        uint256 first = ld.challenge{value: FEE + DEPOSIT}(_filing(ID));
        arb.giveRuling(first, 1);
        assertEq(ld.owed(agentSide), DEPOSIT, "its own deposit comes back to it; only the court fee is spent");

        // Later the promise is broken, and a real challenger can still file.
        skip(6 hours);
        uint256 second = _file(ID);
        assertTrue(second != first);
        arb.giveRuling(second, 2);

        (LeashDispute.Outcome firstOutcome,) = _outcome(first);
        (LeashDispute.Outcome secondOutcome,) = _outcome(second);
        assertEq(uint8(firstOutcome), uint8(LeashDispute.Outcome.Kept), "the first case keeps its record");
        assertEq(uint8(secondOutcome), uint8(LeashDispute.Outcome.Broke));
        assertEq(ld.owed(challenger), BOND + DEPOSIT);
        (LeashDispute.RequestState state, bool hasCase, uint256 latest) = ld.requestStatus(ID);
        assertEq(uint8(state), uint8(LeashDispute.RequestState.Broken));
        assertTrue(hasCase);
        assertEq(latest, second);
        _books();
    }

    function test_rule_refused_everythingHeldGoesBack() public {
        uint256 id = _file(ID);
        arb.giveRuling(id, 0);

        (LeashDispute.Outcome outcome, uint256 ruling) = _outcome(id);
        assertEq(uint8(outcome), uint8(LeashDispute.Outcome.Refused));
        assertEq(ruling, 0);
        assertEq(ld.owed(challenger), DEPOSIT, "the deposit comes back; the court keeps its fee");
        assertEq(ld.owed(agentSide), 0);
        assertEq(ld.freeBond(), BOND);
        assertEq(ld.lockedBond(), 0);
        assertEq(ld.lockedDeposits(), 0);
        _books();

        // No decision was made, so the request can go to court again, as a new case in the same evidence group.
        uint256 second = _file(ID);
        assertEq(second, 1);
        assertEq(evidence.lastGroup(), ld.externalDisputeId(ID));
        (, bool hasCase, uint256 latest) = ld.requestStatus(ID);
        assertTrue(hasCase);
        assertEq(latest, 1);
        (outcome,) = _outcome(0);
        assertEq(uint8(outcome), uint8(LeashDispute.Outcome.Refused), "the first case keeps its record");
        arb.giveRuling(second, 2);
        assertEq(ld.owed(challenger), DEPOSIT + BOND + DEPOSIT);
        _books();
    }

    function test_rule_numberOutsideTheChoices_isTreatedAsRefused() public {
        uint256 id = _file(ID);
        arb.giveRuling(id, 3);
        (LeashDispute.Outcome outcome, uint256 ruling) = _outcome(id);
        assertEq(uint8(outcome), uint8(LeashDispute.Outcome.Refused));
        assertEq(ruling, 3, "the number is kept as delivered");
        assertEq(ld.owed(challenger), DEPOSIT);
        assertEq(ld.freeBond(), BOND);
        _books();
    }

    function testFuzz_rule_anyNumberSettlesAndConservesMoney(uint256 ruling, uint96 extra) public {
        vm.deal(challenger, uint256(extra) + 1 ether);
        vm.prank(challenger);
        uint256 id = ld.challenge{value: FEE + DEPOSIT + extra}(_filing(ID));
        arb.giveRuling(id, ruling);
        assertEq(ld.lockedBond(), 0);
        assertEq(ld.lockedDeposits(), 0);
        assertEq(ld.freeBond() + ld.owed(challenger) + ld.owed(agentSide), BOND + DEPOSIT + extra);
        _books();
    }

    function test_rule_onlyTheArbitrator() public {
        uint256 id = _file(ID);
        address[3] memory callers = [stranger, agentSide, challenger];
        for (uint256 i = 0; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(LeashDispute.ArbitratorOnly.selector);
            ld.rule(id, 2);
        }
        (LeashDispute.Outcome outcome,) = _outcome(id);
        assertEq(uint8(outcome), uint8(LeashDispute.Outcome.Pending));
    }

    function test_rule_unknownDispute() public {
        _file(ID);
        vm.prank(address(arb));
        vm.expectRevert(LeashDispute.UnknownDispute.selector);
        ld.rule(7, 1);
    }

    function test_rule_twice_isRefusedAndPaysOnce() public {
        uint256 id = _file(ID);
        vm.prank(address(arb));
        ld.rule(id, 2);

        vm.prank(address(arb));
        vm.expectRevert(LeashDispute.AlreadyRuled.selector);
        ld.rule(id, 2);
        vm.prank(address(arb));
        vm.expectRevert(LeashDispute.AlreadyRuled.selector);
        ld.rule(id, 1);

        assertEq(ld.owed(challenger), BOND + DEPOSIT);
        assertEq(ld.owed(agentSide), 0);
        (LeashDispute.Outcome outcome,) = _outcome(id);
        assertEq(uint8(outcome), uint8(LeashDispute.Outcome.Broke));
        _books();
    }

    function test_rule_isNotBlockedByAChallengerThatRefusesMoney() public {
        RefusesMoney blocker = new RefusesMoney();
        uint256 id = blocker.file{value: FEE + DEPOSIT}(ld, ID);

        arb.giveRuling(id, 2); // delivered all the same
        (LeashDispute.Outcome outcome,) = _outcome(id);
        assertEq(uint8(outcome), uint8(LeashDispute.Outcome.Broke));
        assertEq(ld.owed(address(blocker)), BOND + DEPOSIT);

        vm.expectRevert(LeashDispute.TransferFailed.selector);
        blocker.collect(ld);
        assertEq(ld.owed(address(blocker)), BOND + DEPOSIT, "still owed");
    }

    // ---------- collecting ----------

    function test_withdraw_nothingOwed() public {
        vm.prank(stranger);
        vm.expectRevert(LeashDispute.NothingOwed.selector);
        ld.withdraw();
    }

    function test_withdraw_cannotBeReentered() public {
        Reenters r = new Reenters();
        uint256 id = r.file{value: FEE + DEPOSIT}(ld, ID);
        vm.prank(agentSide);
        ld.postBond{value: BOND}(); // more money in the contract than the attacker is owed
        arb.giveRuling(id, 2);

        r.collect();
        assertTrue(r.secondCallFailed());
        assertEq(address(r).balance, BOND + DEPOSIT);
        assertEq(address(ld).balance, BOND);
        assertEq(ld.freeBond(), BOND);
    }

    // ---------- taking the bond back ----------

    function test_bondWithdrawal_onlyAgentSide() public {
        vm.prank(stranger);
        vm.expectRevert(LeashDispute.AgentSideOnly.selector);
        ld.announceBondWithdrawal(BOND);
        vm.prank(agentSide);
        ld.announceBondWithdrawal(BOND);
        skip(DELAY);
        vm.prank(stranger);
        vm.expectRevert(LeashDispute.AgentSideOnly.selector);
        ld.withdrawBond();
    }

    function test_bondWithdrawal_waitsOutTheDelay() public {
        vm.prank(agentSide);
        vm.expectRevert(LeashDispute.NothingAnnounced.selector);
        ld.withdrawBond();

        vm.prank(agentSide);
        ld.announceBondWithdrawal(BOND);
        skip(DELAY - 1);
        vm.prank(agentSide);
        vm.expectRevert(abi.encodeWithSelector(LeashDispute.TooEarly.selector, block.timestamp + 1));
        ld.withdrawBond();

        skip(1);
        uint256 before = agentSide.balance;
        vm.prank(agentSide);
        ld.withdrawBond();
        assertEq(agentSide.balance, before + BOND);
        assertEq(ld.freeBond(), 0);
        assertEq(address(ld).balance, 0);

        vm.prank(agentSide);
        vm.expectRevert(LeashDispute.NothingAnnounced.selector);
        ld.withdrawBond();
    }

    function test_bondWithdrawal_announcedBeforeAChallenge_cannotTakeLockedBond() public {
        vm.prank(agentSide);
        ld.postBond{value: 1 wei}(); // BOND + 1 free
        vm.prank(agentSide);
        ld.announceBondWithdrawal(BOND + 1);

        uint256 id = _file(ID); // filed during the wait: locks BOND
        skip(DELAY);

        uint256 before = agentSide.balance;
        vm.prank(agentSide);
        ld.withdrawBond();
        assertEq(agentSide.balance, before + 1, "only the part no case holds");
        assertEq(ld.lockedBond(), BOND);
        assertEq(address(ld).balance, BOND + DEPOSIT);
        _books();

        // The challenger still wins the whole locked bond.
        arb.giveRuling(id, 2);
        vm.prank(challenger);
        ld.withdraw();
        assertEq(address(ld).balance, 0);
    }

    function test_bondWithdrawal_announcementLapses() public {
        uint256 window = ld.BOND_WITHDRAWAL_WINDOW();
        vm.prank(agentSide);
        ld.announceBondWithdrawal(BOND);
        uint256 lapsesAt = block.timestamp + DELAY + window;

        // Still good on the last second of the window.
        vm.warp(lapsesAt);
        uint256 snapshot = vm.snapshotState();
        vm.prank(agentSide);
        ld.withdrawBond();
        assertEq(ld.freeBond(), 0);
        vm.revertToState(snapshot);

        // One second later the old announcement no longer works: a fresh one, with a fresh wait, is needed.
        skip(1);
        vm.prank(agentSide);
        vm.expectRevert(abi.encodeWithSelector(LeashDispute.AnnouncementLapsed.selector, lapsesAt));
        ld.withdrawBond();
        assertEq(ld.freeBond(), BOND);

        vm.prank(agentSide);
        ld.announceBondWithdrawal(BOND);
        vm.prank(agentSide);
        vm.expectRevert(abi.encodeWithSelector(LeashDispute.TooEarly.selector, block.timestamp + DELAY));
        ld.withdrawBond();
    }

    function test_bondWithdrawal_announcingZeroCancels() public {
        vm.prank(agentSide);
        ld.announceBondWithdrawal(BOND);
        vm.prank(agentSide);
        ld.announceBondWithdrawal(0);
        skip(DELAY);
        vm.prank(agentSide);
        vm.expectRevert(LeashDispute.NothingAnnounced.selector);
        ld.withdrawBond();
        assertEq(ld.freeBond(), BOND);
    }

    function test_bondWithdrawal_newAnnouncementRestartsTheWait() public {
        vm.prank(agentSide);
        ld.announceBondWithdrawal(1);
        skip(DELAY);
        vm.prank(agentSide);
        ld.announceBondWithdrawal(BOND); // a larger amount cannot ride on the old wait
        vm.prank(agentSide);
        vm.expectRevert(abi.encodeWithSelector(LeashDispute.TooEarly.selector, block.timestamp + DELAY));
        ld.withdrawBond();
    }

    // ---------- helpers ----------

    function _repeat(string memory unit, uint256 times) internal pure returns (string memory out) {
        bytes memory u = bytes(unit);
        bytes memory b = new bytes(u.length * times);
        for (uint256 i = 0; i < b.length; i++) {
            b[i] = u[i % u.length];
        }
        out = string(b);
    }
}
