// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

/// @title LeashBook
/// @notice The leash in force and the judgement version in the seat, held where one governed account alone
///         can write them.
///
/// The book has no owner, no pause and no upgrade. Its three writing functions answer only to `account`, a
/// governed account of the Bloxchain Protocol. Who may call which of them, and which of them must wait on
/// hold, is decided by that account's roles and allowlist, not here. The book adds one rule of its own:
/// `cut` refuses anything that raises a limit, so the role that may cut at once can never use a cut to get
/// more room.
///
/// Money is in US cents. The loss stop is in hundredths of a percent, and 0 means it is switched off.
contract LeashBook {
    struct Leash {
        uint64 maxTotalCents; // all placements together
        uint64 maxGradeACents; // the most one grade A venue may hold
        uint64 maxGradeBCents; // the same for grade B
        uint64 maxGradeCCents; // the same for grade C
        uint64 maxMovingCents; // the most in placements whose value moves with a non-dollar asset
        uint16 securityFloor; // 0 to 100: the lowest security score that may hold any money
        uint16 lossStopBps; // 600 is 6%; 0 is switched off
        bytes32 venuesHash; // keccak256 of the allowed venue ids, sorted, joined by a line feed
    }

    /// @notice The governed account. The only address that may write.
    address public immutable account;

    Leash private _leash;
    /// @notice Goes up by one with every change of the leash. The first leash is version 1.
    uint64 public leashVersion;
    /// @notice Block time of the last change of the leash.
    uint64 public leashSince;

    /// @notice The hash that names the judgement version in the seat.
    bytes32 public judgement;
    /// @notice Goes up by one with every handover. The first version is 1.
    uint64 public judgementVersion;
    /// @notice Block time of the last handover.
    uint64 public judgementSince;

    /// @param raised false for the first leash and for a cut, true for a raise.
    event LeashChanged(uint64 indexed version, bool raised, Leash leash);
    event JudgementChanged(uint64 indexed version, bytes32 previous, bytes32 next);

    error OnlyAccount();
    error NoAccount();
    error NoJudgement();
    error NotALeash(bytes32 field);
    error RaisesALimit(bytes32 field);
    error NothingChanged();

    modifier onlyAccount() {
        if (msg.sender != account) revert OnlyAccount();
        _;
    }

    /// @param account_ the governed account that will hold the pen.
    /// @param first the starting leash, as the owner set it.
    /// @param judgement_ the hash of the judgement version in the seat at the start.
    constructor(address account_, Leash memory first, bytes32 judgement_) {
        if (account_ == address(0)) revert NoAccount();
        if (judgement_ == bytes32(0)) revert NoJudgement();
        _check(first);
        account = account_;
        _leash = first;
        leashVersion = 1;
        leashSince = uint64(block.timestamp);
        judgement = judgement_;
        judgementVersion = 1;
        judgementSince = uint64(block.timestamp);
        emit LeashChanged(1, false, first);
        emit JudgementChanged(1, bytes32(0), judgement_);
    }

    /// @notice The leash in force.
    function leash() external view returns (Leash memory) {
        return _leash;
    }

    /// @notice Shortens the leash. No money cap may go up, the security floor may not go down, and the loss
    ///         stop may not loosen or be switched off. The venue list stays as it is. At least one limit
    ///         must get tighter.
    function cut(
        uint64 maxTotalCents,
        uint64 maxGradeACents,
        uint64 maxGradeBCents,
        uint64 maxGradeCCents,
        uint64 maxMovingCents,
        uint16 securityFloor,
        uint16 lossStopBps
    ) external onlyAccount {
        Leash memory now_ = _leash;
        Leash memory next = Leash({
            maxTotalCents: maxTotalCents,
            maxGradeACents: maxGradeACents,
            maxGradeBCents: maxGradeBCents,
            maxGradeCCents: maxGradeCCents,
            maxMovingCents: maxMovingCents,
            securityFloor: securityFloor,
            lossStopBps: lossStopBps,
            venuesHash: now_.venuesHash
        });
        _check(next);
        if (next.maxTotalCents > now_.maxTotalCents) revert RaisesALimit("maxTotal");
        if (next.maxGradeACents > now_.maxGradeACents) revert RaisesALimit("maxGradeA");
        if (next.maxGradeBCents > now_.maxGradeBCents) revert RaisesALimit("maxGradeB");
        if (next.maxGradeCCents > now_.maxGradeCCents) revert RaisesALimit("maxGradeC");
        if (next.maxMovingCents > now_.maxMovingCents) revert RaisesALimit("maxMoving");
        if (next.securityFloor < now_.securityFloor) revert RaisesALimit("securityFloor");
        // A stop that is on may only tighten; a stop that is off may be switched on at any level.
        if (now_.lossStopBps != 0 && (next.lossStopBps == 0 || next.lossStopBps > now_.lossStopBps)) {
            revert RaisesALimit("lossStop");
        }
        if (_same(next, now_)) revert NothingChanged();
        _write(next, false);
    }

    /// @notice Sets a longer leash, or a different venue list. The book puts no limit on it: the wait and the
    ///         review happen in the governed account before this call can arrive.
    function raise(
        uint64 maxTotalCents,
        uint64 maxGradeACents,
        uint64 maxGradeBCents,
        uint64 maxGradeCCents,
        uint64 maxMovingCents,
        uint16 securityFloor,
        uint16 lossStopBps,
        bytes32 venuesHash
    ) external onlyAccount {
        Leash memory next = Leash({
            maxTotalCents: maxTotalCents,
            maxGradeACents: maxGradeACents,
            maxGradeBCents: maxGradeBCents,
            maxGradeCCents: maxGradeCCents,
            maxMovingCents: maxMovingCents,
            securityFloor: securityFloor,
            lossStopBps: lossStopBps,
            venuesHash: venuesHash
        });
        _check(next);
        if (_same(next, _leash)) revert NothingChanged();
        _write(next, true);
    }

    /// @notice Puts a new judgement version in the seat.
    function handover(bytes32 next) external onlyAccount {
        if (next == bytes32(0)) revert NoJudgement();
        bytes32 previous = judgement;
        if (next == previous) revert NothingChanged();
        judgement = next;
        judgementVersion += 1;
        judgementSince = uint64(block.timestamp);
        emit JudgementChanged(judgementVersion, previous, next);
    }

    function _write(Leash memory next, bool raised) private {
        _leash = next;
        leashVersion += 1;
        leashSince = uint64(block.timestamp);
        emit LeashChanged(leashVersion, raised, next);
    }

    /// @dev What every leash must satisfy, whoever writes it.
    function _check(Leash memory l) private pure {
        if (l.maxGradeACents > l.maxTotalCents) revert NotALeash("maxGradeA");
        if (l.maxGradeBCents > l.maxGradeACents) revert NotALeash("maxGradeB");
        if (l.maxGradeCCents > l.maxGradeBCents) revert NotALeash("maxGradeC");
        if (l.maxMovingCents > l.maxTotalCents) revert NotALeash("maxMoving");
        if (l.securityFloor > 100) revert NotALeash("securityFloor");
        if (l.lossStopBps > 10_000) revert NotALeash("lossStop");
        if (l.venuesHash == bytes32(0)) revert NotALeash("venues");
    }

    function _same(Leash memory a, Leash memory b) private pure returns (bool) {
        return keccak256(abi.encode(a)) == keccak256(abi.encode(b));
    }
}
