// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Test} from "forge-std/Test.sol";
import {LeashBook} from "../contracts/LeashBook.sol";

contract LeashBookTest is Test {
    address internal constant ACCOUNT = address(0xACC0);
    bytes32 internal constant VENUES = keccak256("hedera:saucerswap-v2:0.0.10418141\nhedera:saucerswap-v2:0.0.3964804");
    bytes32 internal constant SEAT = 0x550885adab4dc630c4f21c9e19f17db7ed286373b5f886be0ba88941b963cc1e;
    bytes32 internal constant HEIR = 0x1abb002206141a3ac86c82e1912ab080994558707f61d6451a43078bd3a76401;

    LeashBook internal book;

    function tier1() internal pure returns (LeashBook.Leash memory) {
        return LeashBook.Leash(50_000, 50_000, 30_000, 10_000, 30_000, 60, 600, VENUES);
    }

    function setUp() public {
        book = new LeashBook(ACCOUNT, tier1(), SEAT);
    }

    function assertLeash(uint64 total, uint64 a, uint64 b, uint64 c, uint64 moving, uint16 floor, uint16 stop) internal view {
        LeashBook.Leash memory l = book.leash();
        assertEq(l.maxTotalCents, total, "total");
        assertEq(l.maxGradeACents, a, "A");
        assertEq(l.maxGradeBCents, b, "B");
        assertEq(l.maxGradeCCents, c, "C");
        assertEq(l.maxMovingCents, moving, "moving");
        assertEq(l.securityFloor, floor, "floor");
        assertEq(l.lossStopBps, stop, "stop");
    }

    function test_StartsWithTheFirstLeashAndSeat() public view {
        assertLeash(50_000, 50_000, 30_000, 10_000, 30_000, 60, 600);
        assertEq(book.leash().venuesHash, VENUES);
        assertEq(book.leashVersion(), 1);
        assertEq(book.judgement(), SEAT);
        assertEq(book.judgementVersion(), 1);
        assertEq(book.account(), ACCOUNT);
    }

    function test_ConstructorRefusesNoAccountNoSeatAndABadLeash() public {
        vm.expectRevert(LeashBook.NoAccount.selector);
        new LeashBook(address(0), tier1(), SEAT);
        vm.expectRevert(LeashBook.NoJudgement.selector);
        new LeashBook(ACCOUNT, tier1(), bytes32(0));
        LeashBook.Leash memory bad = tier1();
        bad.maxGradeBCents = 60_000; // above grade A
        vm.expectRevert(abi.encodeWithSelector(LeashBook.NotALeash.selector, bytes32("maxGradeB")));
        new LeashBook(ACCOUNT, bad, SEAT);
    }

    function test_OnlyTheAccountWrites() public {
        vm.expectRevert(LeashBook.OnlyAccount.selector);
        book.cut(25_000, 25_000, 15_000, 5_000, 15_000, 60, 600);
        vm.expectRevert(LeashBook.OnlyAccount.selector);
        book.raise(100_000, 100_000, 60_000, 20_000, 60_000, 60, 600, VENUES);
        vm.expectRevert(LeashBook.OnlyAccount.selector);
        book.handover(HEIR);
    }

    function test_CutHalvesEveryCap() public {
        vm.warp(1_800_000_000);
        vm.prank(ACCOUNT);
        book.cut(25_000, 25_000, 15_000, 5_000, 15_000, 60, 600);
        assertLeash(25_000, 25_000, 15_000, 5_000, 15_000, 60, 600);
        assertEq(book.leash().venuesHash, VENUES, "a cut leaves the venue list alone");
        assertEq(book.leashVersion(), 2);
        assertEq(book.leashSince(), 1_800_000_000);
    }

    function test_CutMayRaiseTheFloorAndTightenTheStop() public {
        vm.prank(ACCOUNT);
        book.cut(50_000, 50_000, 30_000, 10_000, 30_000, 75, 300);
        assertLeash(50_000, 50_000, 30_000, 10_000, 30_000, 75, 300);
    }

    function test_CutRefusesEveryRaise() public {
        vm.startPrank(ACCOUNT);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.RaisesALimit.selector, bytes32("maxTotal")));
        book.cut(50_001, 50_000, 30_000, 10_000, 30_000, 60, 600);
        // Grade A can only pass the total check by raising the total, so it is tried from a cut leash.
        book.cut(40_000, 30_000, 30_000, 10_000, 30_000, 60, 600);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.RaisesALimit.selector, bytes32("maxGradeA")));
        book.cut(40_000, 30_001, 30_000, 10_000, 30_000, 60, 600);
        book.cut(40_000, 30_000, 20_000, 5_000, 20_000, 60, 600);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.RaisesALimit.selector, bytes32("maxGradeB")));
        book.cut(40_000, 30_000, 20_001, 5_000, 20_000, 60, 600);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.RaisesALimit.selector, bytes32("maxGradeC")));
        book.cut(40_000, 30_000, 20_000, 5_001, 20_000, 60, 600);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.RaisesALimit.selector, bytes32("maxMoving")));
        book.cut(40_000, 30_000, 20_000, 5_000, 20_001, 60, 600);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.RaisesALimit.selector, bytes32("securityFloor")));
        book.cut(40_000, 30_000, 20_000, 5_000, 20_000, 59, 600);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.RaisesALimit.selector, bytes32("lossStop")));
        book.cut(40_000, 30_000, 20_000, 5_000, 20_000, 60, 601);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.RaisesALimit.selector, bytes32("lossStop")));
        book.cut(40_000, 30_000, 20_000, 5_000, 20_000, 60, 0); // switching the stop off loosens it
        vm.stopPrank();
        assertLeash(40_000, 30_000, 20_000, 5_000, 20_000, 60, 600);
    }

    function test_CutThatChangesNothingIsRefused() public {
        vm.prank(ACCOUNT);
        vm.expectRevert(LeashBook.NothingChanged.selector);
        book.cut(50_000, 50_000, 30_000, 10_000, 30_000, 60, 600);
    }

    function test_CutMaySwitchAStopOnWhenItWasOff() public {
        vm.startPrank(ACCOUNT);
        book.raise(50_000, 50_000, 30_000, 10_000, 30_000, 60, 0, VENUES);
        book.cut(50_000, 50_000, 30_000, 10_000, 30_000, 60, 900);
        vm.stopPrank();
        assertLeash(50_000, 50_000, 30_000, 10_000, 30_000, 60, 900);
    }

    function test_RaiseToTierTwo() public {
        vm.prank(ACCOUNT);
        book.raise(100_000, 100_000, 60_000, 20_000, 60_000, 60, 600, VENUES);
        assertLeash(100_000, 100_000, 60_000, 20_000, 60_000, 60, 600);
        assertEq(book.leashVersion(), 2);
    }

    function test_RaiseMayChangeTheVenueList() public {
        bytes32 more = keccak256("another list");
        vm.prank(ACCOUNT);
        book.raise(50_000, 50_000, 30_000, 10_000, 30_000, 60, 600, more);
        assertEq(book.leash().venuesHash, more);
    }

    function test_RaiseRefusesABadLeashAndNoChange() public {
        vm.startPrank(ACCOUNT);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.NotALeash.selector, bytes32("maxGradeA")));
        book.raise(100_000, 100_001, 60_000, 20_000, 60_000, 60, 600, VENUES);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.NotALeash.selector, bytes32("maxGradeC")));
        book.raise(100_000, 100_000, 60_000, 60_001, 60_000, 60, 600, VENUES);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.NotALeash.selector, bytes32("maxMoving")));
        book.raise(100_000, 100_000, 60_000, 20_000, 100_001, 60, 600, VENUES);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.NotALeash.selector, bytes32("securityFloor")));
        book.raise(100_000, 100_000, 60_000, 20_000, 60_000, 101, 600, VENUES);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.NotALeash.selector, bytes32("lossStop")));
        book.raise(100_000, 100_000, 60_000, 20_000, 60_000, 60, 10_001, VENUES);
        vm.expectRevert(abi.encodeWithSelector(LeashBook.NotALeash.selector, bytes32("venues")));
        book.raise(100_000, 100_000, 60_000, 20_000, 60_000, 60, 600, bytes32(0));
        vm.expectRevert(LeashBook.NothingChanged.selector);
        book.raise(50_000, 50_000, 30_000, 10_000, 30_000, 60, 600, VENUES);
        vm.stopPrank();
    }

    function test_Handover() public {
        vm.warp(1_800_000_500);
        vm.prank(ACCOUNT);
        book.handover(HEIR);
        assertEq(book.judgement(), HEIR);
        assertEq(book.judgementVersion(), 2);
        assertEq(book.judgementSince(), 1_800_000_500);
    }

    function test_HandoverRefusesNothingAndTheSameVersion() public {
        vm.startPrank(ACCOUNT);
        vm.expectRevert(LeashBook.NoJudgement.selector);
        book.handover(bytes32(0));
        vm.expectRevert(LeashBook.NothingChanged.selector);
        book.handover(SEAT);
        vm.stopPrank();
    }

    /// Cuts drawn around the current values, so that some are accepted and some refused, twelve in a row,
    /// starting with the loss stop on or off. An accepted cut never loosens anything and leaves a valid
    /// leash; a refused one changes nothing.
    function testFuzz_ACutNeverRaisesAnything(uint256 seed, bool stopOff) public {
        if (stopOff) {
            vm.prank(ACCOUNT);
            book.raise(50_000, 50_000, 30_000, 10_000, 30_000, 60, 0, VENUES);
        }
        for (uint256 i = 0; i < 12; i++) {
            LeashBook.Leash memory before = book.leash();
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint64 total = uint64(bound(uint32(r), 0, uint256(before.maxTotalCents) + 2));
            uint64 a = uint64(bound(uint32(r >> 32), 0, uint256(before.maxGradeACents) + 2));
            uint64 b = uint64(bound(uint32(r >> 64), 0, uint256(before.maxGradeBCents) + 2));
            uint64 c = uint64(bound(uint32(r >> 96), 0, uint256(before.maxGradeCCents) + 2));
            uint64 moving = uint64(bound(uint32(r >> 128), 0, uint256(before.maxMovingCents) + 2));
            uint16 floor = uint16(bound(uint32(r >> 160), before.securityFloor > 2 ? before.securityFloor - 2 : 0, 101));
            uint16 stop = uint16(bound(uint32(r >> 192), 0, uint256(before.lossStopBps) + 2));
            vm.prank(ACCOUNT);
            try book.cut(total, a, b, c, moving, floor, stop) {
                LeashBook.Leash memory l = book.leash();
                assertLe(l.maxTotalCents, before.maxTotalCents);
                assertLe(l.maxGradeACents, before.maxGradeACents);
                assertLe(l.maxGradeBCents, before.maxGradeBCents);
                assertLe(l.maxGradeCCents, before.maxGradeCCents);
                assertLe(l.maxMovingCents, before.maxMovingCents);
                assertGe(l.securityFloor, before.securityFloor);
                if (before.lossStopBps != 0) assertTrue(l.lossStopBps != 0 && l.lossStopBps <= before.lossStopBps);
                assertEq(l.venuesHash, before.venuesHash);
                assertLe(l.maxGradeACents, l.maxTotalCents);
                assertLe(l.maxGradeBCents, l.maxGradeACents);
                assertLe(l.maxGradeCCents, l.maxGradeBCents);
                assertLe(l.maxMovingCents, l.maxTotalCents);
                assertTrue(keccak256(abi.encode(l)) != keccak256(abi.encode(before)));
            } catch {
                assertEq(keccak256(abi.encode(book.leash())), keccak256(abi.encode(before)));
            }
        }
    }

    /// The draw above must reach both branches, or it proves nothing: against a fresh book each time, a cut
    /// drawn the same way is accepted for some seeds and refused for others.
    function test_TheFuzzDrawReachesBothBranches() public {
        uint256 accepted;
        uint256 refused;
        for (uint256 seed = 0; seed < 200; seed++) {
            LeashBook fresh = new LeashBook(ACCOUNT, book.leash(), SEAT);
            LeashBook.Leash memory before = fresh.leash();
            uint256 r = uint256(keccak256(abi.encode(seed, uint256(0))));
            vm.prank(ACCOUNT);
            try fresh.cut(
                uint64(bound(uint32(r), 0, uint256(before.maxTotalCents) + 2)),
                uint64(bound(uint32(r >> 32), 0, uint256(before.maxGradeACents) + 2)),
                uint64(bound(uint32(r >> 64), 0, uint256(before.maxGradeBCents) + 2)),
                uint64(bound(uint32(r >> 96), 0, uint256(before.maxGradeCCents) + 2)),
                uint64(bound(uint32(r >> 128), 0, uint256(before.maxMovingCents) + 2)),
                uint16(bound(uint32(r >> 160), before.securityFloor > 2 ? before.securityFloor - 2 : 0, 101)),
                uint16(bound(uint32(r >> 192), 0, uint256(before.lossStopBps) + 2))
            ) {
                accepted++;
            } catch {
                refused++;
            }
        }
        assertGt(accepted, 10);
        assertGt(refused, 10);
    }
}
