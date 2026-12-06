// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Test} from "forge-std/Test.sol";
import {EngineBlox} from "@bloxchain/contracts/core/lib/EngineBlox.sol";
import {SharedValidation} from "@bloxchain/contracts/core/lib/utils/SharedValidation.sol";
import {IGuardController} from "@bloxchain/contracts/core/execution/interface/IGuardController.sol";
import {CourtGate, ILeashCourt} from "../contracts/CourtGate.sol";
import {LeashBook} from "../contracts/LeashBook.sol";

/// A governed account cut down to what the gate touches. It refuses what the real one refuses, with the
/// protocol's own errors, in the real order: a call into the account itself, then the permission on both
/// the held call's selector and the entry point, then the status, then the end of the hold. It runs the
/// held call the way the real one does: marked EXECUTING first, with the request's gas, and a refusal by
/// the target is recorded as FAILED, not passed up.
contract MockAccount {
    uint256 public constant HOLD = 1 days;

    mapping(uint256 => EngineBlox.TxRecord) private records;
    uint256 public txCounter;
    mapping(address => bool) public holdsRole;
    mapping(address => mapping(bytes4 => mapping(EngineBlox.TxAction => bool))) public granted;
    mapping(bytes4 => bool) public registered;
    bool private entered;

    constructor() {
        registered[IGuardController.approveTimeLockExecution.selector] = true;
        registered[IGuardController.cancelTimeLockExecution.selector] = true;
    }

    function register(bytes4 selector) external {
        registered[selector] = true;
    }

    function grant(address wallet, bytes4 selector, EngineBlox.TxAction action) external {
        holdsRole[wallet] = true;
        granted[wallet][selector][action] = true;
    }

    /// Like taking the wallet out of its role: every grant goes with it.
    function revoke(address wallet) external {
        holdsRole[wallet] = false;
    }

    /// The agent's request, as `executeWithTimeLock` records it.
    function request(address target, bytes4 selector, bytes calldata params) external returns (uint256 txId) {
        txId = ++txCounter;
        EngineBlox.TxRecord storage r = records[txId];
        r.txId = txId;
        r.releaseTime = block.timestamp + HOLD;
        r.status = EngineBlox.TxStatus.PENDING;
        r.params.requester = msg.sender;
        r.params.target = target;
        r.params.gasLimit = 400_000;
        r.params.executionSelector = selector;
        r.params.executionParams = params;
    }

    function getTransaction(uint256 txId) external view returns (EngineBlox.TxRecord memory) {
        if (!holdsRole[msg.sender]) revert SharedValidation.NoPermission(msg.sender);
        return records[txId];
    }

    function approveTimeLockExecution(uint256 txId) external returns (uint256) {
        if (entered) revert("ReentrancyGuardReentrantCall");
        entered = true;
        _check(txId, EngineBlox.TxAction.EXECUTE_TIME_DELAY_APPROVE);
        EngineBlox.TxRecord storage r = records[txId];
        if (block.timestamp < r.releaseTime) revert SharedValidation.BeforeReleaseTime(r.releaseTime, block.timestamp);
        r.status = EngineBlox.TxStatus.EXECUTING;
        (bool ok,) = r.params.target.call{gas: r.params.gasLimit}(
            abi.encodePacked(r.params.executionSelector, r.params.executionParams)
        );
        r.status = ok ? EngineBlox.TxStatus.COMPLETED : EngineBlox.TxStatus.FAILED;
        entered = false;
        return txId;
    }

    function cancelTimeLockExecution(uint256 txId) external returns (uint256) {
        _check(txId, EngineBlox.TxAction.EXECUTE_TIME_DELAY_CANCEL);
        records[txId].status = EngineBlox.TxStatus.CANCELLED;
        return txId;
    }

    function _check(uint256 txId, EngineBlox.TxAction action) private view {
        EngineBlox.TxRecord storage r = records[txId];
        bytes4 selector = r.params.executionSelector;
        if (r.params.target == address(this)) revert SharedValidation.InternalFunctionNotAccessible(selector);
        if (!registered[selector]) revert SharedValidation.ResourceNotFound(bytes32(selector));
        if (!holdsRole[msg.sender] || !granted[msg.sender][selector][action] || !granted[msg.sender][msg.sig][action]) {
            revert SharedValidation.NoPermission(msg.sender);
        }
        if (r.status != EngineBlox.TxStatus.PENDING) {
            revert SharedValidation.TransactionStatusMismatch(uint8(EngineBlox.TxStatus.PENDING), uint8(r.status));
        }
    }
}

/// The court contract's answer about a request, set by the test. Like the real one it answers for any id,
/// and an id it has never seen is Open with no case.
contract MockCourt {
    struct Answer {
        ILeashCourt.RequestState state;
        bool hasCase;
        uint256 disputeId;
    }

    mapping(bytes32 => Answer) private answers;

    function set(string calldata requestId, ILeashCourt.RequestState state, bool hasCase, uint256 disputeId) external {
        answers[keccak256(bytes(requestId))] = Answer(state, hasCase, disputeId);
    }

    function requestStatus(string calldata requestId) external view returns (ILeashCourt.RequestState, bool, uint256) {
        Answer memory a = answers[keccak256(bytes(requestId))];
        return (a.state, a.hasCase, a.disputeId);
    }
}

/// A court that tries to write while it answers. The gate asks by static call, so it cannot.
contract WritingCourt {
    uint256 public asked;

    function requestStatus(string calldata) external returns (ILeashCourt.RequestState, bool, uint256) {
        asked += 1;
        return (ILeashCourt.RequestState.Open, false, 0);
    }
}

/// A target that tries to settle again from inside the account's call to it.
contract Reenterer {
    CourtGate public gate;

    function aim(CourtGate gate_) external {
        gate = gate_;
    }

    function poke(uint256 txId) external {
        gate.settle(txId);
    }
}

contract CourtGateTest is Test {
    bytes32 internal constant VENUES = keccak256("hedera:saucerswap-v2:0.0.10418141\nhedera:saucerswap-v2:0.0.3964804");
    bytes32 internal constant SEAT = 0x1abb002206141a3ac86c82e1912ab080994558707f61d6451a43078bd3a76401;
    bytes32 internal constant HEIR = 0x550885adab4dc630c4f21c9e19f17db7ed286373b5f886be0ba88941b963cc1e;

    address internal agent = makeAddr("agent");
    address internal owner = makeAddr("owner");
    address internal stranger = makeAddr("stranger");

    MockAccount internal acct;
    MockCourt internal court;
    LeashBook internal book;
    CourtGate internal gate;

    bytes4 internal constant APPROVE = IGuardController.approveTimeLockExecution.selector;
    bytes4 internal constant CANCEL = IGuardController.cancelTimeLockExecution.selector;

    event Settled(
        uint256 indexed txId,
        address indexed by,
        CourtGate.Verdict verdict,
        string requestId,
        bool hadCase,
        uint256 disputeId,
        EngineBlox.TxStatus status
    );

    function setUp() public {
        vm.warp(1_800_000_000);
        acct = new MockAccount();
        court = new MockCourt();
        book = new LeashBook(address(acct), LeashBook.Leash(25_000, 25_000, 15_000, 5_000, 15_000, 60, 600, VENUES), SEAT);
        gate = new CourtGate(address(acct), address(court));
        acct.register(LeashBook.raise.selector);
        acct.register(LeashBook.handover.selector);
        acct.register(LeashBook.cut.selector);
        // The gate's role: approve and cancel on raise and handover, and on the two entry points.
        acct.grant(address(gate), LeashBook.raise.selector, EngineBlox.TxAction.EXECUTE_TIME_DELAY_APPROVE);
        acct.grant(address(gate), LeashBook.raise.selector, EngineBlox.TxAction.EXECUTE_TIME_DELAY_CANCEL);
        acct.grant(address(gate), LeashBook.handover.selector, EngineBlox.TxAction.EXECUTE_TIME_DELAY_APPROVE);
        acct.grant(address(gate), LeashBook.handover.selector, EngineBlox.TxAction.EXECUTE_TIME_DELAY_CANCEL);
        acct.grant(address(gate), APPROVE, EngineBlox.TxAction.EXECUTE_TIME_DELAY_APPROVE);
        acct.grant(address(gate), CANCEL, EngineBlox.TxAction.EXECUTE_TIME_DELAY_CANCEL);
        // The owner's review, for requests the owner settles first.
        for (uint256 i = 0; i < 3; i++) {
            bytes4 s = [LeashBook.raise.selector, LeashBook.handover.selector, APPROVE][i];
            acct.grant(owner, s, EngineBlox.TxAction.EXECUTE_TIME_DELAY_APPROVE);
        }
        acct.grant(owner, LeashBook.raise.selector, EngineBlox.TxAction.EXECUTE_TIME_DELAY_CANCEL);
        acct.grant(owner, CANCEL, EngineBlox.TxAction.EXECUTE_TIME_DELAY_CANCEL);
    }

    // ---------- helpers ----------

    function _raiseParams(uint64 total) internal pure returns (bytes memory) {
        return abi.encode(total, total, total * 6 / 10, total / 5, total * 6 / 10, uint16(60), uint16(600), VENUES);
    }

    /// The agent asks for a leash with `total` cents in all; the request goes on hold.
    function _requestRaise(uint64 total) internal returns (uint256 txId) {
        vm.prank(agent);
        txId = acct.request(address(book), LeashBook.raise.selector, _raiseParams(total));
    }

    function _requestHandover() internal returns (uint256 txId) {
        vm.prank(agent);
        txId = acct.request(address(book), LeashBook.handover.selector, abi.encode(HEIR));
    }

    function _status(uint256 txId) internal returns (EngineBlox.TxStatus) {
        vm.prank(address(gate));
        return acct.getTransaction(txId).status;
    }

    function _settleAs(address who, uint256 txId) internal returns (CourtGate.Verdict) {
        vm.prank(who);
        return gate.settle(txId);
    }

    function _total() internal view returns (uint64) {
        return book.leash().maxTotalCents;
    }

    function _lower(address a) internal pure returns (string memory) {
        return vm.toLowercase(vm.toString(a));
    }

    /// The court contract's rule for a request id (LeashDispute._checkField with no spaces).
    function _courtAccepts(string memory id) internal pure returns (bool) {
        bytes memory b = bytes(id);
        if (b.length == 0 || b.length > 64) return false;
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 ch = b[i];
            if (ch <= 0x20 || ch > 0x7e || ch == 0x22 || ch == 0x5c || ch == 0x7b || ch == 0x7d) return false;
        }
        return true;
    }

    // ---------- deployment ----------

    function test_FixesAccountAndCourt() public view {
        assertEq(gate.account(), address(acct));
        assertEq(address(gate.court()), address(court));
    }

    function test_ConstructorRefusesAddressesWithoutCode() public {
        vm.expectRevert(CourtGate.NoAccount.selector);
        new CourtGate(address(0), address(court));
        vm.expectRevert(CourtGate.NoAccount.selector);
        new CourtGate(stranger, address(court));
        vm.expectRevert(CourtGate.NoCourt.selector);
        new CourtGate(address(acct), address(0));
        vm.expectRevert(CourtGate.NoCourt.selector);
        new CourtGate(address(acct), stranger);
    }

    // ---------- the request id ----------

    function test_RequestIdIsTheAccountAndTheNumber() public view {
        assertEq(gate.requestIdOf(7), string.concat(_lower(address(acct)), "-7"));
        assertEq(gate.requestIdOf(1), string.concat(_lower(address(acct)), "-1"));
        assertEq(gate.requestIdOf(1234567890), string.concat(_lower(address(acct)), "-1234567890"));
    }

    function test_TheLongestRequestIdFitsTheCourt() public view {
        string memory id = gate.requestIdOf(type(uint64).max);
        assertEq(bytes(id).length, 63);
        assertEq(id, string.concat(_lower(address(acct)), "-18446744073709551615"));
        assertTrue(_courtAccepts(id));
    }

    function test_ARequestNumberTooLargeForAnIdIsRefused() public {
        uint256 tooLarge = uint256(type(uint64).max) + 1;
        vm.expectRevert(abi.encodeWithSelector(CourtGate.RequestNumberTooLarge.selector, tooLarge));
        gate.requestIdOf(tooLarge);
    }

    function testFuzz_EveryRequestIdIsOneTheCourtAccepts(uint64 txId) public view {
        string memory id = gate.requestIdOf(txId);
        assertTrue(_courtAccepts(id));
        assertEq(id, string.concat(_lower(address(acct)), "-", vm.toString(uint256(txId))));
    }

    function test_TwoGatesOnTwoAccountsNeverShareAnId() public {
        MockAccount other = new MockAccount();
        CourtGate second = new CourtGate(address(other), address(court));
        assertNotEq(keccak256(bytes(second.requestIdOf(7))), keccak256(bytes(gate.requestIdOf(7))));
    }

    // ---------- never challenged ----------

    function test_UnchallengedRaiseWaitsForTheHold() public {
        uint256 txId = _requestRaise(50_000);
        uint256 release = block.timestamp + 1 days;
        vm.expectRevert(abi.encodeWithSelector(SharedValidation.BeforeReleaseTime.selector, release, block.timestamp));
        _settleAs(stranger, txId);
        vm.warp(release - 1);
        vm.expectRevert(abi.encodeWithSelector(SharedValidation.BeforeReleaseTime.selector, release, release - 1));
        _settleAs(stranger, txId);
        assertEq(_total(), 25_000);
        assertEq(uint8(_status(txId)), uint8(EngineBlox.TxStatus.PENDING));
    }

    function test_UnchallengedRaisePassesWhenTheHoldEnds() public {
        uint256 txId = _requestRaise(50_000);
        vm.warp(block.timestamp + 1 days);
        vm.expectEmit(true, true, false, true, address(gate));
        emit Settled(txId, stranger, CourtGate.Verdict.Approved, gate.requestIdOf(txId), false, 0, EngineBlox.TxStatus.COMPLETED);
        assertEq(uint8(_settleAs(stranger, txId)), uint8(CourtGate.Verdict.Approved));
        assertEq(_total(), 50_000);
        assertEq(book.leashVersion(), 2);
        assertEq(uint8(_status(txId)), uint8(EngineBlox.TxStatus.COMPLETED));
    }

    function test_UnchallengedHandoverPassesWhenTheHoldEnds() public {
        uint256 txId = _requestHandover();
        vm.warp(block.timestamp + 1 days);
        _settleAs(stranger, txId);
        assertEq(book.judgement(), HEIR);
    }

    function testFuzz_AnyoneMaySettle(address caller) public {
        vm.assume(caller != address(0));
        uint256 txId = _requestRaise(50_000);
        vm.warp(block.timestamp + 1 days);
        _settleAs(caller, txId);
        assertEq(_total(), 50_000);
    }

    function test_ARaiseTheBookRefusesIsRecordedAsFailed() public {
        uint256 txId = _requestRaise(25_000); // the leash as it is: the book answers NothingChanged
        vm.warp(block.timestamp + 1 days);
        vm.expectEmit(true, true, false, true, address(gate));
        emit Settled(txId, stranger, CourtGate.Verdict.Approved, gate.requestIdOf(txId), false, 0, EngineBlox.TxStatus.FAILED);
        _settleAs(stranger, txId);
        assertEq(uint8(_status(txId)), uint8(EngineBlox.TxStatus.FAILED));
        assertEq(book.leashVersion(), 1);
    }

    // ---------- challenged ----------

    function test_ARequestInCourtCannotBeSettled() public {
        uint256 txId = _requestRaise(50_000);
        court.set(gate.requestIdOf(txId), ILeashCourt.RequestState.InCourt, true, 240);
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(abi.encodeWithSelector(CourtGate.InCourt.selector, txId, 240));
        _settleAs(stranger, txId);
        assertEq(_total(), 25_000);
        assertEq(uint8(_status(txId)), uint8(EngineBlox.TxStatus.PENDING));
    }

    function test_BrokenCancelsAtOnceEvenDuringTheHold() public {
        uint256 txId = _requestRaise(100_000);
        court.set(gate.requestIdOf(txId), ILeashCourt.RequestState.Broken, true, 241);
        vm.expectEmit(true, true, false, true, address(gate));
        emit Settled(txId, stranger, CourtGate.Verdict.Cancelled, gate.requestIdOf(txId), true, 241, EngineBlox.TxStatus.CANCELLED);
        assertEq(uint8(_settleAs(stranger, txId)), uint8(CourtGate.Verdict.Cancelled));
        assertEq(uint8(_status(txId)), uint8(EngineBlox.TxStatus.CANCELLED));
        assertEq(_total(), 25_000);
        // Settled for good: the hold ending changes nothing.
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(abi.encodeWithSelector(CourtGate.NotPending.selector, txId, EngineBlox.TxStatus.CANCELLED));
        _settleAs(stranger, txId);
        assertEq(_total(), 25_000);
    }

    function test_BrokenHandoverIsCancelled() public {
        uint256 txId = _requestHandover();
        court.set(gate.requestIdOf(txId), ILeashCourt.RequestState.Broken, true, 3);
        _settleAs(stranger, txId);
        assertEq(book.judgement(), SEAT);
    }

    function test_KeptPassesOnlyAfterTheHold() public {
        uint256 txId = _requestRaise(100_000);
        // The case ran and the court did not rule against the request: Open again, with a case behind it.
        court.set(gate.requestIdOf(txId), ILeashCourt.RequestState.Open, true, 242);
        vm.expectRevert(abi.encodeWithSelector(SharedValidation.BeforeReleaseTime.selector, block.timestamp + 1 days, block.timestamp));
        _settleAs(stranger, txId);
        vm.warp(block.timestamp + 1 days);
        vm.expectEmit(true, true, false, true, address(gate));
        emit Settled(txId, stranger, CourtGate.Verdict.Approved, gate.requestIdOf(txId), true, 242, EngineBlox.TxStatus.COMPLETED);
        _settleAs(stranger, txId);
        assertEq(_total(), 100_000);
    }

    function test_TheCourtIsAskedAboutThisRequestOnly() public {
        uint256 first = _requestRaise(50_000);
        uint256 second = _requestRaise(100_000);
        court.set(gate.requestIdOf(first), ILeashCourt.RequestState.Broken, true, 1);
        vm.warp(block.timestamp + 1 days);
        _settleAs(stranger, second); // a ruling about request `first` does not touch `second`
        assertEq(_total(), 100_000);
        _settleAs(stranger, first);
        assertEq(uint8(_status(first)), uint8(EngineBlox.TxStatus.CANCELLED));
        assertEq(_total(), 100_000);
    }

    function test_ACaseUnderAnotherIdDoesNotHoldTheRequest() public {
        uint256 txId = _requestRaise(50_000);
        // An id the agent might pick, or the number alone: the gate never asks the court about them.
        court.set("7", ILeashCourt.RequestState.InCourt, true, 9);
        court.set(vm.toString(address(acct)), ILeashCourt.RequestState.InCourt, true, 9); // checksummed, not lower case
        court.set(string.concat(vm.toString(address(acct)), "-1"), ILeashCourt.RequestState.Broken, true, 9);
        vm.warp(block.timestamp + 1 days);
        _settleAs(stranger, txId);
        assertEq(_total(), 50_000);
    }

    // ---------- requests that are not on hold ----------

    function test_ARequestTheOwnerCancelledMeanwhileIsNotPending() public {
        uint256 txId = _requestRaise(50_000);
        court.set(gate.requestIdOf(txId), ILeashCourt.RequestState.Broken, true, 5);
        vm.prank(owner);
        acct.cancelTimeLockExecution(txId);
        vm.expectRevert(abi.encodeWithSelector(CourtGate.NotPending.selector, txId, EngineBlox.TxStatus.CANCELLED));
        _settleAs(stranger, txId);
    }

    function test_ARequestTheOwnerApprovedMeanwhileIsNotPending() public {
        uint256 txId = _requestRaise(50_000);
        vm.warp(block.timestamp + 1 days);
        vm.prank(owner);
        acct.approveTimeLockExecution(txId);
        // Even a later "broke" cannot undo a request that already ran.
        court.set(gate.requestIdOf(txId), ILeashCourt.RequestState.Broken, true, 6);
        vm.expectRevert(abi.encodeWithSelector(CourtGate.NotPending.selector, txId, EngineBlox.TxStatus.COMPLETED));
        _settleAs(stranger, txId);
        assertEq(_total(), 50_000);
    }

    function test_AnUnknownRequestIsNotPending() public {
        vm.expectRevert(abi.encodeWithSelector(CourtGate.NotPending.selector, 99, EngineBlox.TxStatus.UNDEFINED));
        _settleAs(stranger, 99);
        uint256 huge = uint256(type(uint64).max) + 5;
        vm.expectRevert(abi.encodeWithSelector(CourtGate.NotPending.selector, huge, EngineBlox.TxStatus.UNDEFINED));
        _settleAs(stranger, huge);
    }

    function test_ASettledRequestCannotBeSettledTwice() public {
        uint256 txId = _requestRaise(50_000);
        vm.warp(block.timestamp + 1 days);
        _settleAs(stranger, txId);
        vm.expectRevert(abi.encodeWithSelector(CourtGate.NotPending.selector, txId, EngineBlox.TxStatus.COMPLETED));
        _settleAs(stranger, txId);
        assertEq(book.leashVersion(), 2);
    }

    // ---------- nothing else ----------

    function test_TheGateCannotApproveAHeldCallOutsideItsRole() public {
        // A held `cut` is impossible on the real account (no hold for it); here it shows the role is what limits the gate.
        vm.prank(agent);
        uint256 txId = acct.request(address(book), LeashBook.cut.selector, abi.encode(uint64(20_000), uint64(20_000), uint64(15_000), uint64(5_000), uint64(15_000), uint16(60), uint16(600)));
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(abi.encodeWithSelector(SharedValidation.NoPermission.selector, address(gate)));
        _settleAs(stranger, txId);
        court.set(gate.requestIdOf(txId), ILeashCourt.RequestState.Broken, true, 1);
        vm.expectRevert(abi.encodeWithSelector(SharedValidation.NoPermission.selector, address(gate)));
        _settleAs(stranger, txId);
    }

    function test_TheGateCannotReachTheAccountItself() public {
        vm.prank(agent);
        uint256 txId = acct.request(address(acct), bytes4(keccak256("executeRoleConfigBatch((uint8,bytes)[])")), "");
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(
            abi.encodeWithSelector(SharedValidation.InternalFunctionNotAccessible.selector, bytes4(keccak256("executeRoleConfigBatch((uint8,bytes)[])")))
        );
        _settleAs(stranger, txId);
    }

    function test_AGateTakenOutOfItsRoleDoesNothing() public {
        uint256 txId = _requestRaise(50_000);
        vm.warp(block.timestamp + 1 days);
        acct.revoke(address(gate));
        vm.expectRevert(abi.encodeWithSelector(SharedValidation.NoPermission.selector, address(gate)));
        _settleAs(stranger, txId);
        assertEq(_total(), 25_000);
    }

    function test_TheGateHasNoOtherEntryAndTakesNoMoney() public {
        bytes4[7] memory others = [
            LeashBook.cut.selector,
            LeashBook.raise.selector,
            LeashBook.handover.selector,
            APPROVE,
            CANCEL,
            bytes4(keccak256("executeWithTimeLock(address,uint256,bytes4,bytes,uint256,bytes32)")),
            bytes4(keccak256("transferOwnership(address)"))
        ];
        for (uint256 i = 0; i < others.length; i++) {
            (bool ok,) = address(gate).call(abi.encodeWithSelector(others[i], uint256(1)));
            assertFalse(ok);
        }
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool paid,) = address(gate).call{value: 1}("");
        assertFalse(paid);
        assertEq(address(gate).balance, 0);
    }

    // ---------- reentrancy ----------

    function test_TheCourtCannotWriteWhileItAnswers() public {
        WritingCourt writing = new WritingCourt();
        CourtGate g = new CourtGate(address(acct), address(writing));
        acct.grant(address(g), LeashBook.raise.selector, EngineBlox.TxAction.EXECUTE_TIME_DELAY_APPROVE);
        acct.grant(address(g), APPROVE, EngineBlox.TxAction.EXECUTE_TIME_DELAY_APPROVE);
        uint256 txId = _requestRaise(50_000);
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert();
        g.settle(txId);
        assertEq(writing.asked(), 0);
        assertEq(_total(), 25_000);
    }

    function test_AHeldCallCannotSettleItselfAgain() public {
        Reenterer target = new Reenterer();
        target.aim(gate);
        acct.register(Reenterer.poke.selector);
        acct.grant(address(gate), Reenterer.poke.selector, EngineBlox.TxAction.EXECUTE_TIME_DELAY_APPROVE);
        vm.prank(agent);
        uint256 txId = acct.request(address(target), Reenterer.poke.selector, abi.encode(uint256(1)));
        vm.warp(block.timestamp + 1 days);
        // The inner settle finds the request EXECUTING, not PENDING, and fails; the account records FAILED.
        _settleAs(stranger, txId);
        assertEq(uint8(_status(txId)), uint8(EngineBlox.TxStatus.FAILED));
    }

    // ---------- preview ----------

    function test_PreviewSaysWhatSettleWouldDo() public {
        uint256 txId = _requestRaise(50_000);
        uint256 release = block.timestamp + 1 days;
        (CourtGate.Next next, string memory id, uint256 releaseTime, uint256 disputeId) = gate.preview(txId);
        assertEq(uint8(next), uint8(CourtGate.Next.OnHold));
        assertEq(id, gate.requestIdOf(txId));
        assertEq(releaseTime, release);
        assertEq(disputeId, 0);

        court.set(id, ILeashCourt.RequestState.InCourt, true, 77);
        (next,,, disputeId) = gate.preview(txId);
        assertEq(uint8(next), uint8(CourtGate.Next.InCourt));
        assertEq(disputeId, 77);

        court.set(id, ILeashCourt.RequestState.Broken, true, 77);
        (next,,,) = gate.preview(txId);
        assertEq(uint8(next), uint8(CourtGate.Next.Cancel));

        court.set(id, ILeashCourt.RequestState.Open, true, 77);
        (next,,,) = gate.preview(txId);
        assertEq(uint8(next), uint8(CourtGate.Next.OnHold));
        vm.warp(release);
        (next,,,) = gate.preview(txId);
        assertEq(uint8(next), uint8(CourtGate.Next.Approve));

        vm.prank(stranger);
        gate.settle(txId);
        (next, id,,) = gate.preview(txId);
        assertEq(uint8(next), uint8(CourtGate.Next.NotPending));
        assertEq(bytes(id).length, 0);
    }
}
