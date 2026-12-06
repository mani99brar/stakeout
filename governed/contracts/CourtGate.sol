// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {IBaseStateMachine} from "@bloxchain/contracts/core/base/interface/IBaseStateMachine.sol";
import {IGuardController} from "@bloxchain/contracts/core/execution/interface/IGuardController.sol";
import {EngineBlox} from "@bloxchain/contracts/core/lib/EngineBlox.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// The one call the gate makes to the court contract, restated from LeashDispute in this repository
/// (contracts/src/court/LeashDispute.sol). Declared view, so it goes out as a static call: the court can
/// change no state while it answers.
interface ILeashCourt {
    enum RequestState {
        Open, // never challenged, or the last case ended without "broke"
        InCourt, // a case is running
        Broken // the court ruled "broke"; final
    }

    function requestStatus(string calldata requestId)
        external
        view
        returns (RequestState state, bool hasCase, uint256 disputeId);
}

/// @title CourtGate
/// @notice Puts a Kleros court in the reviewing seat of a governed account: it carries the court's answer
///         about a held request to the account, and nothing else.
///
/// The gate has no owner, no upgrade and no money. Its account and its court are fixed at deployment. On
/// the account it holds a role that may only approve or cancel a held `raise` or `handover`; the account
/// checks that role on every call, so the gate cannot reach anything else even if this code were wrong.
///
/// Anyone may call `settle`. The court decides which way it goes:
///   - a case about the request is running: nothing happens until the court rules;
///   - the court ruled that the request breaks its promise: the gate cancels it, at once;
///   - otherwise (never challenged, or the court did not rule against it): the gate approves it. The
///     account itself refuses that before the hold has run out, so an unchallenged request passes when
///     its hold ends and not before.
///
/// The court knows a request by a text id. The gate derives it from the account's own request number,
/// so neither the agent nor a challenger chooses it: see `requestIdOf`.
contract CourtGate {
    enum Verdict {
        Approved,
        Cancelled
    }

    /// What `settle` would do now, for `preview`.
    enum Next {
        NotPending, // nothing to settle: unknown, cancelled or already run
        OnHold, // approval waits for the end of the hold
        InCourt, // a case is running
        Approve,
        Cancel
    }

    /// @notice The governed account whose held requests the gate settles.
    address public immutable account;
    /// @notice The court contract that is asked about each request.
    ILeashCourt public immutable court;

    /// @param verdict what the gate asked the account to do.
    /// @param hadCase true when the court has had a case about the request.
    /// @param status what the account recorded: COMPLETED or FAILED after an approval (FAILED when the leash
    ///        book refused the call), CANCELLED after a cancel.
    event Settled(
        uint256 indexed txId,
        address indexed by,
        Verdict verdict,
        string requestId,
        bool hadCase,
        uint256 disputeId,
        EngineBlox.TxStatus status
    );

    error NoAccount();
    error NoCourt();
    error NotPending(uint256 txId, EngineBlox.TxStatus status);
    error InCourt(uint256 txId, uint256 disputeId);
    error RequestNumberTooLarge(uint256 txId);

    constructor(address account_, address court_) {
        // Both are fixed for good, so a mistyped address must fail here and not at the first settle.
        if (account_.code.length == 0) revert NoAccount();
        if (court_.code.length == 0) revert NoCourt();
        account = account_;
        court = ILeashCourt(court_);
    }

    /// @notice The id the court knows the account's request `txId` by: the account's address in lower case
    ///         hex, a dash, and the request number in decimal, e.g. "0x098a...0b44-7".
    /// @dev At most 42 + 1 + 20 = 63 bytes, of characters the court accepts in a request id (at most 64
    ///      bytes of printable ASCII, no space, no " \ { }). A request number above 2^64 - 1 is refused
    ///      rather than given an id the court would reject; the account counts from 1 and never gets there.
    function requestIdOf(uint256 txId) public view returns (string memory) {
        if (txId > type(uint64).max) revert RequestNumberTooLarge(txId);
        return string.concat(Strings.toHexString(account), "-", Strings.toString(txId));
    }

    /// @notice Carries the court's answer about held request `txId` to the account. Anyone may call it.
    /// @dev Reverts with NotPending for a request that is not on hold (unknown, cancelled, run, failed), so
    ///      a request the owner settled meanwhile gets one plain answer. Everything else is the account's to
    ///      refuse, with its own errors: BeforeReleaseTime for an approval during the hold, NoPermission
    ///      for a held call that is not a `raise` or a `handover`.
    function settle(uint256 txId) external returns (Verdict verdict) {
        EngineBlox.TxStatus status = _status(txId);
        if (status != EngineBlox.TxStatus.PENDING) revert NotPending(txId, status);

        string memory requestId = requestIdOf(txId);
        (ILeashCourt.RequestState state, bool hadCase, uint256 disputeId) = court.requestStatus(requestId);
        if (state == ILeashCourt.RequestState.InCourt) revert InCourt(txId, disputeId);

        // The account runs the leash book's call, never the gate, so nothing here can be re-entered with
        // the request still pending: the account marks it EXECUTING before it calls out.
        if (state == ILeashCourt.RequestState.Broken) {
            verdict = Verdict.Cancelled;
            IGuardController(account).cancelTimeLockExecution(txId);
        } else {
            verdict = Verdict.Approved;
            IGuardController(account).approveTimeLockExecution(txId);
        }
        emit Settled(txId, msg.sender, verdict, requestId, hadCase, disputeId, _status(txId));
    }

    /// @notice What `settle(txId)` would do now, with the request's id at the court, the end of its hold and
    ///         the court's latest case about it. For anyone: the gate reads the account as itself.
    function preview(uint256 txId)
        external
        view
        returns (Next next, string memory requestId, uint256 releaseTime, uint256 disputeId)
    {
        EngineBlox.TxRecord memory record = IBaseStateMachine(account).getTransaction(txId);
        releaseTime = record.releaseTime;
        if (record.status != EngineBlox.TxStatus.PENDING) return (Next.NotPending, "", releaseTime, 0);
        requestId = requestIdOf(txId);
        ILeashCourt.RequestState state;
        (state,, disputeId) = court.requestStatus(requestId);
        if (state == ILeashCourt.RequestState.InCourt) next = Next.InCourt;
        else if (state == ILeashCourt.RequestState.Broken) next = Next.Cancel;
        else if (block.timestamp < releaseTime) next = Next.OnHold;
        else next = Next.Approve;
    }

    /// @dev The account shows a record only to a wallet that holds a role there; the gate holds one.
    function _status(uint256 txId) private view returns (EngineBlox.TxStatus) {
        return IBaseStateMachine(account).getTransaction(txId).status;
    }
}
