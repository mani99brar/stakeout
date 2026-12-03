// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {UnsureMarket} from "../../src/market/UnsureMarket.sol";

/// A bettor contract that tries to get back into the market while it is being paid.
contract Reenterer {
    UnsureMarket public immutable market;
    bytes32 public target; // the question it claims from
    bytes32 public other; // a second question it tries to touch from inside the payment
    bool public swallow; // true: ignore the failed inner calls and accept the payment
    uint256 public innerCalls;
    uint256 public stoppedByGuard; // inner calls that failed with the market's Reentrancy error

    constructor(UnsureMarket market_) {
        market = market_;
    }

    function set(bytes32 target_, bytes32 other_, bool swallow_) external {
        target = target_;
        other = other_;
        swallow = swallow_;
    }

    function betOn(bytes32 questionId, bool yes) external payable {
        market.bet{value: msg.value}(questionId, yes);
    }

    function claim() external {
        market.claim(target);
    }

    receive() external payable {
        if (!swallow) {
            // Lets the inner revert bubble up, so the whole claim fails.
            market.claim(target);
            return;
        }
        _try(abi.encodeCall(UnsureMarket.claim, (target)));
        _try(abi.encodeCall(UnsureMarket.claim, (other)));
        _try(abi.encodeCall(UnsureMarket.challenge, (other)));
        _try(abi.encodeCall(UnsureMarket.finalize, (other)));
        _try(abi.encodeCall(UnsureMarket.expire, (other)));
        (bool ok, bytes memory out) = address(market).call{value: 1}(abi.encodeCall(UnsureMarket.bet, (other, true)));
        _count(ok, out);
    }

    function _try(bytes memory data) private {
        (bool ok, bytes memory out) = address(market).call(data);
        _count(ok, out);
    }

    function _count(bool ok, bytes memory out) private {
        innerCalls++;
        if (!ok && out.length == 4 && bytes4(out) == UnsureMarket.Reentrancy.selector) stoppedByGuard++;
    }
}

/// A bettor contract that cannot be paid.
contract Refuser {
    function betOn(UnsureMarket market, bytes32 questionId, bool yes) external payable {
        market.bet{value: msg.value}(questionId, yes);
    }

    function claim(UnsureMarket market, bytes32 questionId) external {
        market.claim(questionId);
    }

    receive() external payable {
        revert("no thanks");
    }
}

contract UnsureMarketTest is Test {
    UnsureMarket market;

    address agent = makeAddr("agent");
    address arbitrator = makeAddr("arbitrator");
    address owner = makeAddr("owner");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address stranger = makeAddr("stranger");

    bytes32 constant Q = keccak256("question-1");
    bytes32 constant Q2 = keccak256("question-2");

    // Hedera's unit: 1 HBAR = 1e8 tinybars. The tests use it so the numbers read like the live ones.
    uint256 constant HBAR = 1e8;
    uint64 constant BETTING = 1 hours;
    uint64 constant PERIOD = 4 hours;
    // The smallest bet most tests allow is one tinybar, so that rounding and tiny bets can be shown.
    uint256 constant MIN_BET = 1;
    uint256 constant MAX_BET = 100 * HBAR;
    uint256 constant REWARD = 10 * HBAR;

    uint64 closesAt;

    event Opened(
        bytes32 indexed questionId,
        uint64 closesAt,
        uint64 challengePeriod,
        uint256 minBet,
        uint256 maxBet,
        uint256 reward
    );
    event BetPlaced(
        bytes32 indexed questionId, address indexed bettor, bool yes, uint256 amount, uint256 yesPot, uint256 noPot
    );
    event AnswerProposed(bytes32 indexed questionId, UnsureMarket.Answer answer, uint64 challengeEndsAt);
    event Challenged(bytes32 indexed questionId, address indexed challenger);
    event Ruled(bytes32 indexed questionId, UnsureMarket.Answer answer);
    event Bypassed(bytes32 indexed questionId, address indexed owner, uint64 challengeEndsAt);
    event Expired(bytes32 indexed questionId, UnsureMarket.Phase stalledIn);
    event Finalized(bytes32 indexed questionId, UnsureMarket.Answer answer, bool refunded);
    event Claimed(bytes32 indexed questionId, address indexed account, uint256 amount);

    function setUp() public {
        vm.warp(1_800_000_000);
        market = new UnsureMarket(agent, arbitrator, owner);
        closesAt = uint64(block.timestamp) + BETTING;
        vm.deal(agent, 1000 * HBAR);
        vm.deal(alice, 1000 * HBAR);
        vm.deal(bob, 1000 * HBAR);
        vm.deal(carol, 1000 * HBAR);
        vm.deal(stranger, 1000 * HBAR);
        vm.deal(owner, 1000 * HBAR);
        vm.deal(arbitrator, 1000 * HBAR);
    }

    // ---------- helpers ----------

    function _open(bytes32 id) internal {
        vm.prank(agent);
        market.open{value: REWARD}(id, closesAt, PERIOD, MIN_BET, MAX_BET);
    }

    function _bet(bytes32 id, address who, bool yes, uint256 amount) internal {
        vm.prank(who);
        market.bet{value: amount}(id, yes);
    }

    function _propose(bytes32 id, UnsureMarket.Answer answer) internal {
        vm.warp(closesAt);
        vm.prank(agent);
        market.proposeAnswer(id, answer);
    }

    function _settleUnchallenged(bytes32 id, UnsureMarket.Answer answer) internal {
        _propose(id, answer);
        vm.warp(block.timestamp + PERIOD);
        market.finalize(id);
    }

    function _claim(bytes32 id, address who) internal returns (uint256 paid) {
        uint256 before = who.balance;
        vm.prank(who);
        market.claim(id);
        paid = who.balance - before;
    }

    function _phase(bytes32 id) internal view returns (UnsureMarket.Phase phase) {
        (,,,, phase,,,,,,,) = market.questions(id);
    }

    function _answer(bytes32 id) internal view returns (UnsureMarket.Answer answer) {
        (,,,,, answer,,,,,,) = market.questions(id);
    }

    function _wrongPhase(UnsureMarket.Phase phase) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(UnsureMarket.WrongPhase.selector, phase);
    }

    // ---------- deployment ----------

    function test_roles_are_set_and_fixed() public view {
        assertEq(market.agent(), agent);
        assertEq(market.arbitrator(), arbitrator);
        assertEq(market.owner(), owner);
    }

    function test_constructor_rejects_zero_addresses() public {
        vm.expectRevert(UnsureMarket.ZeroAddress.selector);
        new UnsureMarket(address(0), arbitrator, owner);
        vm.expectRevert(UnsureMarket.ZeroAddress.selector);
        new UnsureMarket(agent, address(0), owner);
        vm.expectRevert(UnsureMarket.ZeroAddress.selector);
        new UnsureMarket(agent, arbitrator, address(0));
    }

    function test_constructor_rejects_an_agent_with_a_second_role() public {
        vm.expectRevert(UnsureMarket.RolesOverlap.selector);
        new UnsureMarket(agent, agent, owner);
        vm.expectRevert(UnsureMarket.RolesOverlap.selector);
        new UnsureMarket(agent, arbitrator, agent);
    }

    function test_arbitrator_and_owner_may_be_one_account() public {
        UnsureMarket m = new UnsureMarket(agent, owner, owner);
        assertEq(m.arbitrator(), m.owner());
    }

    function test_plain_transfers_to_the_contract_are_refused() public {
        vm.prank(alice);
        (bool ok,) = address(market).call{value: 1 * HBAR}("");
        assertFalse(ok);
    }

    // ---------- the full lifecycle ----------

    function test_lifecycle_winners_split_the_losing_pot_and_the_reward() public {
        vm.expectEmit(address(market));
        emit Opened(Q, closesAt, PERIOD, MIN_BET, MAX_BET, REWARD);
        _open(Q);
        assertEq(address(market).balance, REWARD);

        vm.expectEmit(address(market));
        emit BetPlaced(Q, alice, true, 30 * HBAR, 30 * HBAR, 0);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, bob, true, 10 * HBAR);
        vm.expectEmit(address(market));
        emit BetPlaced(Q, carol, false, 20 * HBAR, 40 * HBAR, 20 * HBAR);
        _bet(Q, carol, false, 20 * HBAR);

        (uint256 yesPot, uint256 noPot, uint256 reward) = market.pots(Q);
        assertEq(yesPot, 40 * HBAR);
        assertEq(noPot, 20 * HBAR);
        assertEq(reward, REWARD);
        assertEq(market.impliedYesBps(Q), 6666);
        assertEq(market.claimable(Q, alice), 0, "nothing is claimable before the answer is final");

        vm.warp(closesAt);
        vm.expectEmit(address(market));
        emit AnswerProposed(Q, UnsureMarket.Answer.YES, closesAt + PERIOD);
        vm.prank(agent);
        market.proposeAnswer(Q, UnsureMarket.Answer.YES);
        assertEq(uint8(_phase(Q)), uint8(UnsureMarket.Phase.PROPOSED));

        vm.warp(closesAt + PERIOD);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.YES, false);
        vm.prank(stranger); // anyone may finalize
        market.finalize(Q);
        assertEq(uint8(_phase(Q)), uint8(UnsureMarket.Phase.FINAL));
        assertEq(uint8(_answer(Q)), uint8(UnsureMarket.Answer.YES));

        // Winners share 20 (losing pot) + 10 (reward) = 30 HBAR in proportion 30:10.
        assertEq(market.claimable(Q, alice), 30 * HBAR + (30 * HBAR * 30) / 40);
        assertEq(market.claimable(Q, bob), 10 * HBAR + (30 * HBAR * 10) / 40);
        assertEq(market.claimable(Q, carol), 0);
        assertEq(market.claimable(Q, agent), 0);

        vm.expectEmit(address(market));
        emit Claimed(Q, alice, 52.5e8);
        assertEq(_claim(Q, alice), 52.5e8);
        assertEq(_claim(Q, bob), 17.5e8);
        assertEq(address(market).balance, 0);
        assertEq(market.claimable(Q, alice), 0, "nothing is claimable twice");

        vm.expectRevert(UnsureMarket.NothingToClaim.selector);
        vm.prank(carol);
        market.claim(Q);
        vm.expectRevert(UnsureMarket.NothingToClaim.selector);
        vm.prank(agent);
        market.claim(Q);
    }

    function test_no_wins_pays_the_no_side() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, carol, false, 20 * HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.NO);
        assertEq(_claim(Q, carol), 60 * HBAR);
        vm.expectRevert(UnsureMarket.NothingToClaim.selector);
        vm.prank(alice);
        market.claim(Q);
    }

    function test_an_account_that_bet_both_sides_is_paid_for_the_winning_side_only() public {
        _open(Q);
        _bet(Q, alice, true, 10 * HBAR);
        _bet(Q, alice, false, 30 * HBAR);
        _bet(Q, bob, true, 10 * HBAR);
        assertEq(market.yesStake(Q, alice), 10 * HBAR);
        assertEq(market.noStake(Q, alice), 30 * HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);
        // The YES side (20) shares 30 + 10 = 40.
        assertEq(_claim(Q, alice), 30 * HBAR);
        assertEq(_claim(Q, bob), 30 * HBAR);
        assertEq(address(market).balance, 0);
    }

    function test_several_bets_from_one_account_add_up() public {
        _open(Q);
        _bet(Q, alice, true, MAX_BET);
        _bet(Q, alice, true, MAX_BET);
        assertEq(market.yesStake(Q, alice), 2 * MAX_BET);
    }

    // ---------- open: every refusal ----------

    function test_open_only_by_the_agent() public {
        vm.expectRevert(UnsureMarket.NotAgent.selector);
        vm.prank(owner);
        market.open{value: REWARD}(Q, closesAt, PERIOD, MIN_BET, MAX_BET);
    }

    function test_open_refuses_a_used_id() public {
        _open(Q);
        vm.expectRevert(UnsureMarket.QuestionExists.selector);
        vm.prank(agent);
        market.open{value: REWARD}(Q, closesAt, PERIOD, MIN_BET, MAX_BET);
    }

    function test_open_refuses_a_used_id_even_after_it_settled() public {
        _open(Q);
        _settleUnchallenged(Q, UnsureMarket.Answer.VOID);
        vm.expectRevert(UnsureMarket.QuestionExists.selector);
        vm.prank(agent);
        market.open{value: REWARD}(Q, uint64(block.timestamp) + 1, PERIOD, MIN_BET, MAX_BET);
    }

    function test_open_refuses_a_close_time_that_is_not_in_the_future() public {
        vm.startPrank(agent);
        vm.expectRevert(UnsureMarket.BadCloseTime.selector);
        market.open(Q, uint64(block.timestamp), PERIOD, MIN_BET, MAX_BET);
        vm.expectRevert(UnsureMarket.BadCloseTime.selector);
        market.open(Q, uint64(block.timestamp) - 1, PERIOD, MIN_BET, MAX_BET);
        vm.stopPrank();
    }

    function test_open_refuses_a_close_time_too_far_away() public {
        uint64 limit = uint64(block.timestamp) + market.MAX_WINDOW();
        vm.startPrank(agent);
        vm.expectRevert(UnsureMarket.BadCloseTime.selector);
        market.open(Q, limit + 1, PERIOD, MIN_BET, MAX_BET);
        market.open(Q, limit, PERIOD, MIN_BET, MAX_BET); // the limit itself is allowed
        vm.stopPrank();
    }

    function test_open_refuses_a_bad_challenge_period() public {
        uint64 limit = market.MAX_WINDOW();
        vm.startPrank(agent);
        vm.expectRevert(UnsureMarket.BadChallengePeriod.selector);
        market.open(Q, closesAt, 0, MIN_BET, MAX_BET);
        vm.expectRevert(UnsureMarket.BadChallengePeriod.selector);
        market.open(Q, closesAt, limit + 1, MIN_BET, MAX_BET);
        market.open(Q, closesAt, limit, MIN_BET, MAX_BET);
        vm.stopPrank();
    }

    function test_open_refuses_a_zero_max_bet() public {
        vm.expectRevert(UnsureMarket.BadMaxBet.selector);
        vm.prank(agent);
        market.open(Q, closesAt, PERIOD, MIN_BET, 0);
    }

    function test_open_refuses_a_smallest_bet_of_zero_or_above_the_largest() public {
        vm.startPrank(agent);
        vm.expectRevert(UnsureMarket.BadMinBet.selector);
        market.open(Q, closesAt, PERIOD, 0, MAX_BET);
        vm.expectRevert(UnsureMarket.BadMinBet.selector);
        market.open(Q, closesAt, PERIOD, MAX_BET + 1, MAX_BET);
        market.open(Q, closesAt, PERIOD, MAX_BET, MAX_BET); // one fixed bet size is allowed
        vm.stopPrank();
        (,,,,,,, uint256 maxBet,,,,) = market.questions(Q);
        assertEq(market.minBetOf(Q), MAX_BET);
        assertEq(maxBet, MAX_BET);
        assertEq(market.minBetOf(Q2), 0, "an unknown question has no limits");
    }

    function test_open_without_a_reward_is_allowed() public {
        vm.prank(agent);
        market.open(Q, closesAt, PERIOD, MIN_BET, MAX_BET);
        (,, uint256 reward) = market.pots(Q);
        assertEq(reward, 0);
    }

    // ---------- bet: every refusal ----------

    function test_bet_refuses_an_unknown_question() public {
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.NONE));
        vm.prank(alice);
        market.bet{value: HBAR}(Q, true);
    }

    function test_bet_refuses_the_agent() public {
        _open(Q);
        vm.expectRevert(UnsureMarket.AgentCannotBet.selector);
        vm.prank(agent);
        market.bet{value: HBAR}(Q, true);
    }

    function test_bet_refuses_zero_and_more_than_the_cap() public {
        _open(Q);
        vm.startPrank(alice);
        vm.expectRevert(UnsureMarket.BadAmount.selector);
        market.bet{value: 0}(Q, true);
        vm.expectRevert(UnsureMarket.BadAmount.selector);
        market.bet{value: MAX_BET + 1}(Q, false);
        market.bet{value: MAX_BET}(Q, false); // the cap itself is allowed
        vm.stopPrank();
    }

    function test_bet_refuses_less_than_the_smallest_bet_the_question_set() public {
        vm.prank(agent);
        market.open{value: REWARD}(Q, closesAt, PERIOD, HBAR, MAX_BET);
        vm.startPrank(alice);
        vm.expectRevert(UnsureMarket.BadAmount.selector);
        market.bet{value: 0}(Q, true);
        vm.expectRevert(UnsureMarket.BadAmount.selector);
        market.bet{value: 1}(Q, true);
        vm.expectRevert(UnsureMarket.BadAmount.selector);
        market.bet{value: HBAR - 1}(Q, false);
        market.bet{value: HBAR}(Q, false); // the smallest bet itself is allowed
        vm.stopPrank();
        (uint256 yesPot, uint256 noPot,) = market.pots(Q);
        assertEq(yesPot, 0);
        assertEq(noPot, HBAR);
    }

    function test_the_smallest_bet_of_one_question_does_not_bind_another() public {
        vm.startPrank(agent);
        market.open{value: REWARD}(Q, closesAt, PERIOD, HBAR, MAX_BET);
        market.open{value: REWARD}(Q2, closesAt, PERIOD, 1, MAX_BET);
        vm.stopPrank();
        vm.expectRevert(UnsureMarket.BadAmount.selector);
        vm.prank(alice);
        market.bet{value: 1}(Q, true);
        _bet(Q2, alice, true, 1);
    }

    function test_bet_is_accepted_until_the_last_second_and_refused_at_close() public {
        _open(Q);
        vm.warp(closesAt - 1);
        _bet(Q, alice, true, HBAR);
        vm.warp(closesAt);
        vm.expectRevert(UnsureMarket.BettingClosed.selector);
        vm.prank(alice);
        market.bet{value: HBAR}(Q, true);
    }

    function test_bet_refused_once_an_answer_is_proposed_or_final() public {
        _open(Q);
        _propose(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.PROPOSED));
        vm.prank(alice);
        market.bet{value: HBAR}(Q, true);

        vm.warp(block.timestamp + PERIOD);
        market.finalize(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.FINAL));
        vm.prank(alice);
        market.bet{value: HBAR}(Q, true);
    }

    // ---------- proposeAnswer: every refusal ----------

    function test_propose_only_by_the_agent() public {
        _open(Q);
        vm.warp(closesAt);
        vm.expectRevert(UnsureMarket.NotAgent.selector);
        vm.prank(owner);
        market.proposeAnswer(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(UnsureMarket.NotAgent.selector);
        vm.prank(arbitrator);
        market.proposeAnswer(Q, UnsureMarket.Answer.YES);
    }

    function test_propose_refused_while_betting_is_open() public {
        _open(Q);
        vm.warp(closesAt - 1);
        vm.expectRevert(UnsureMarket.BettingStillOpen.selector);
        vm.prank(agent);
        market.proposeAnswer(Q, UnsureMarket.Answer.YES);
    }

    function test_propose_refuses_no_answer_an_unknown_question_and_a_second_proposal() public {
        vm.startPrank(agent);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.NONE));
        market.proposeAnswer(Q, UnsureMarket.Answer.YES);

        market.open(Q, closesAt, PERIOD, MIN_BET, MAX_BET);
        vm.warp(closesAt);
        vm.expectRevert(UnsureMarket.BadAnswer.selector);
        market.proposeAnswer(Q, UnsureMarket.Answer.NONE);

        market.proposeAnswer(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.PROPOSED));
        market.proposeAnswer(Q, UnsureMarket.Answer.NO);
        vm.stopPrank();
    }

    function test_propose_refuses_an_answer_outside_the_list() public {
        _open(Q);
        vm.warp(closesAt);
        vm.prank(agent);
        (bool ok,) = address(market).call(abi.encodeWithSelector(UnsureMarket.proposeAnswer.selector, Q, uint8(4)));
        assertFalse(ok);
    }

    // ---------- challenge and rule ----------

    function test_a_challenge_sends_the_question_to_the_arbitrator_whose_ruling_wins() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, carol, false, 20 * HBAR);
        _propose(Q, UnsureMarket.Answer.YES);

        vm.warp(closesAt + PERIOD - 1); // the last second of the period
        vm.expectEmit(address(market));
        emit Challenged(Q, carol);
        vm.prank(carol);
        market.challenge(Q);
        assertEq(uint8(_phase(Q)), uint8(UnsureMarket.Phase.CHALLENGED));

        // Nothing but a ruling moves a challenged question.
        vm.warp(block.timestamp + PERIOD);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.CHALLENGED));
        market.finalize(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.CHALLENGED));
        vm.prank(owner);
        market.bypass(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.CHALLENGED));
        vm.prank(alice);
        market.claim(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.CHALLENGED));
        vm.prank(agent);
        market.proposeAnswer(Q, UnsureMarket.Answer.NO);

        vm.expectEmit(address(market));
        emit Ruled(Q, UnsureMarket.Answer.NO);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.NO, false);
        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.NO);

        assertEq(_claim(Q, carol), 60 * HBAR);
        assertEq(market.claimable(Q, alice), 0);
    }

    function test_the_arbitrator_may_uphold_the_proposal_or_void_the_question() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, bob, false, 5 * HBAR);
        _propose(Q, UnsureMarket.Answer.YES);
        vm.prank(bob);
        market.challenge(Q);
        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.YES);
        assertEq(_claim(Q, alice), 45 * HBAR);

        closesAt = uint64(block.timestamp) + BETTING;
        _open(Q2);
        _bet(Q2, alice, true, 30 * HBAR);
        _bet(Q2, bob, false, 5 * HBAR);
        _propose(Q2, UnsureMarket.Answer.YES);
        vm.prank(bob);
        market.challenge(Q2);
        vm.prank(arbitrator);
        market.rule(Q2, UnsureMarket.Answer.VOID);
        assertEq(_claim(Q2, alice), 30 * HBAR);
        assertEq(_claim(Q2, bob), 5 * HBAR);
        assertEq(_claim(Q2, agent), REWARD);
    }

    function test_challenge_refused_outside_a_running_period() public {
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.NONE));
        market.challenge(Q);

        _open(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.OPEN));
        market.challenge(Q);

        _propose(Q, UnsureMarket.Answer.YES);
        vm.warp(closesAt + PERIOD); // the period has just ended
        vm.expectRevert(UnsureMarket.ChallengePeriodOver.selector);
        market.challenge(Q);
    }

    function test_challenge_refused_twice_and_after_final() public {
        _open(Q);
        _propose(Q, UnsureMarket.Answer.YES);
        market.challenge(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.CHALLENGED));
        market.challenge(Q);
        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.FINAL));
        market.challenge(Q);
    }

    function test_rule_only_by_the_arbitrator() public {
        _open(Q);
        _propose(Q, UnsureMarket.Answer.YES);
        market.challenge(Q);
        vm.expectRevert(UnsureMarket.NotArbitrator.selector);
        vm.prank(agent);
        market.rule(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(UnsureMarket.NotArbitrator.selector);
        vm.prank(owner);
        market.rule(Q, UnsureMarket.Answer.YES);
    }

    function test_rule_refused_unless_challenged_and_with_no_answer() public {
        vm.startPrank(arbitrator);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.NONE));
        market.rule(Q, UnsureMarket.Answer.YES);
        vm.stopPrank();

        _open(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.OPEN));
        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.YES);

        _propose(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.PROPOSED));
        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.NO);

        market.challenge(Q);
        vm.expectRevert(UnsureMarket.BadAnswer.selector);
        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.NONE);

        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.NO);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.FINAL));
        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.YES); // a final answer cannot be changed
    }

    // ---------- finalize ----------

    function test_finalize_refused_while_the_period_runs_and_in_other_phases() public {
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.NONE));
        market.finalize(Q);

        _open(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.OPEN));
        market.finalize(Q);

        _propose(Q, UnsureMarket.Answer.YES);
        vm.warp(closesAt + PERIOD - 1);
        vm.expectRevert(UnsureMarket.ChallengePeriodRunning.selector);
        market.finalize(Q);

        vm.warp(closesAt + PERIOD);
        market.finalize(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.FINAL));
        market.finalize(Q);
    }

    // ---------- bypass ----------

    function test_the_owner_can_end_the_challenge_period_early() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, carol, false, 20 * HBAR);
        _propose(Q, UnsureMarket.Answer.YES);

        vm.expectEmit(address(market));
        emit Bypassed(Q, owner, closesAt + PERIOD);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.YES, false);
        vm.prank(owner);
        market.bypass(Q);

        assertEq(uint8(_phase(Q)), uint8(UnsureMarket.Phase.FINAL));
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.FINAL));
        market.challenge(Q);
        assertEq(_claim(Q, alice), 60 * HBAR);
    }

    function test_bypass_only_by_the_owner() public {
        _open(Q);
        _propose(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(UnsureMarket.NotOwner.selector);
        vm.prank(agent);
        market.bypass(Q);
        vm.expectRevert(UnsureMarket.NotOwner.selector);
        vm.prank(arbitrator);
        market.bypass(Q);
    }

    function test_bypass_cannot_shorten_the_betting_window_or_skip_the_proposal() public {
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.NONE));
        vm.prank(owner);
        market.bypass(Q);

        _open(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.OPEN));
        vm.prank(owner);
        market.bypass(Q);
        vm.warp(closesAt);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.OPEN));
        vm.prank(owner);
        market.bypass(Q);
    }

    function test_bypass_refused_once_the_period_is_over() public {
        _open(Q);
        _propose(Q, UnsureMarket.Answer.YES);
        vm.warp(closesAt + PERIOD);
        vm.expectRevert(UnsureMarket.ChallengePeriodOver.selector);
        vm.prank(owner);
        market.bypass(Q);
    }

    // ---------- VOID ----------

    function test_void_refunds_every_bet_and_returns_the_reward_to_the_agent() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, alice, false, 5 * HBAR);
        _bet(Q, carol, false, 20 * HBAR);
        _propose(Q, UnsureMarket.Answer.VOID);
        vm.warp(block.timestamp + PERIOD);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.VOID, true);
        market.finalize(Q);

        assertEq(_claim(Q, alice), 35 * HBAR);
        assertEq(_claim(Q, carol), 20 * HBAR);
        assertEq(_claim(Q, agent), REWARD);
        assertEq(address(market).balance, 0);
        vm.expectRevert(UnsureMarket.NothingToClaim.selector);
        vm.prank(bob);
        market.claim(Q);
    }

    function test_void_refunds_a_market_with_bets_on_one_side_only() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _propose(Q, UnsureMarket.Answer.VOID);
        vm.warp(block.timestamp + PERIOD);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.VOID, true);
        market.finalize(Q);

        assertEq(_claim(Q, alice), 30 * HBAR);
        assertEq(_claim(Q, agent), REWARD);
        assertEq(address(market).balance, 0);
    }

    // ---------- only the winning side was bet on: bets go back and the reward is shared ----------

    function test_only_yes_bets_and_yes_wins_bettors_get_their_bets_back_and_share_the_reward() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, bob, true, 10 * HBAR);
        _propose(Q, UnsureMarket.Answer.YES);
        vm.warp(block.timestamp + PERIOD);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.YES, false);
        market.finalize(Q);

        // No losing pot: each gets the bet back and the reward's share, 10 x 30/40 and 10 x 10/40.
        assertEq(market.claimable(Q, alice), 30 * HBAR + (REWARD * 3) / 4);
        assertEq(market.claimable(Q, agent), 0, "the reward is the winners', not the agent's");
        assertEq(_claim(Q, alice), 30 * HBAR + (REWARD * 3) / 4);
        assertEq(_claim(Q, bob), 10 * HBAR + REWARD / 4);
        vm.expectRevert(UnsureMarket.NothingToClaim.selector);
        vm.prank(agent);
        market.claim(Q);
        assertEq(address(market).balance, 0);
    }

    function test_only_no_bets_and_no_wins_bettors_get_their_bets_back_and_share_the_reward() public {
        _open(Q);
        _bet(Q, alice, false, 30 * HBAR);
        _bet(Q, bob, false, 10 * HBAR);
        _propose(Q, UnsureMarket.Answer.NO);
        vm.warp(block.timestamp + PERIOD);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.NO, false);
        market.finalize(Q);

        assertEq(_claim(Q, alice), 30 * HBAR + (REWARD * 3) / 4);
        assertEq(_claim(Q, bob), 10 * HBAR + REWARD / 4);
        vm.expectRevert(UnsureMarket.NothingToClaim.selector);
        vm.prank(agent);
        market.claim(Q);
        assertEq(address(market).balance, 0);
    }

    function test_a_lone_bettor_on_the_winning_side_gets_the_bet_back_and_the_whole_reward() public {
        _open(Q);
        _bet(Q, alice, true, 3 * HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);

        assertEq(_claim(Q, alice), 3 * HBAR + REWARD);
        assertEq(market.claimable(Q, agent), 0);
        assertEq(address(market).balance, 0);
    }

    function test_only_the_winning_side_bet_and_no_reward_pays_the_bets_back_and_nothing_more() public {
        vm.prank(agent);
        market.open(Q, closesAt, PERIOD, MIN_BET, MAX_BET);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, bob, true, 10 * HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);

        assertEq(_claim(Q, alice), 30 * HBAR);
        assertEq(_claim(Q, bob), 10 * HBAR);
        assertEq(address(market).balance, 0);
    }

    function test_a_reward_that_does_not_divide_leaves_its_remainder_in_the_contract() public {
        // A reward of 10 tinybars among three equal bettors: 3 each, and 1 tinybar nobody is owed.
        vm.prank(agent);
        market.open{value: 10}(Q, closesAt, PERIOD, MIN_BET, MAX_BET);
        _bet(Q, alice, true, HBAR);
        _bet(Q, bob, true, HBAR);
        _bet(Q, carol, true, HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);

        assertEq(_claim(Q, alice), HBAR + 3);
        assertEq(_claim(Q, bob), HBAR + 3);
        assertEq(_claim(Q, carol), HBAR + 3);
        assertEq(address(market).balance, 1, "the remainder stays in the contract");

        // Nobody can take it: the agent is owed nothing, and nobody can claim twice.
        address[4] memory takers = [agent, arbitrator, owner, stranger];
        for (uint256 i = 0; i < takers.length; i++) {
            assertEq(market.claimable(Q, takers[i]), 0);
            vm.expectRevert(UnsureMarket.NothingToClaim.selector);
            vm.prank(takers[i]);
            market.claim(Q);
        }
        vm.expectRevert(UnsureMarket.AlreadyClaimed.selector);
        vm.prank(alice);
        market.claim(Q);
        assertEq(address(market).balance, 1);
    }

    // ---------- nobody bet on the winning side: bets are refunded and the reward returns ----------

    function test_only_no_bets_and_yes_wins_refunds_every_bet_and_returns_the_reward() public {
        _open(Q);
        _bet(Q, alice, false, 30 * HBAR);
        _propose(Q, UnsureMarket.Answer.YES);
        vm.warp(block.timestamp + PERIOD);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.YES, true);
        market.finalize(Q);

        assertEq(_claim(Q, alice), 30 * HBAR);
        assertEq(_claim(Q, agent), REWARD);
        assertEq(address(market).balance, 0);
    }

    function test_only_yes_bets_and_no_wins_refunds_every_bet_and_returns_the_reward() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, bob, true, 10 * HBAR);
        _propose(Q, UnsureMarket.Answer.NO);
        vm.warp(block.timestamp + PERIOD);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.NO, true);
        market.finalize(Q);

        assertEq(_claim(Q, alice), 30 * HBAR);
        assertEq(_claim(Q, bob), 10 * HBAR);
        assertEq(_claim(Q, agent), REWARD);
        assertEq(address(market).balance, 0);
    }

    // ---------- the same rule whoever settles ----------

    function test_the_arbitrators_ruling_decides_who_gets_the_reward_when_one_side_was_bet_on() public {
        // Every bet is on YES. The agent proposes NO, which would send its reward back to itself.
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _propose(Q, UnsureMarket.Answer.NO);
        vm.prank(alice);
        market.challenge(Q);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.YES, false);
        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.YES);

        assertEq(_claim(Q, alice), 30 * HBAR + REWARD);
        vm.expectRevert(UnsureMarket.NothingToClaim.selector);
        vm.prank(agent);
        market.claim(Q);

        // The other way round: the agent proposes YES, the arbitrator rules NO, and nobody bet on NO.
        closesAt = uint64(block.timestamp) + BETTING;
        _open(Q2);
        _bet(Q2, bob, true, 10 * HBAR);
        _propose(Q2, UnsureMarket.Answer.YES);
        vm.prank(carol);
        market.challenge(Q2);
        vm.expectEmit(address(market));
        emit Finalized(Q2, UnsureMarket.Answer.NO, true);
        vm.prank(arbitrator);
        market.rule(Q2, UnsureMarket.Answer.NO);

        assertEq(_claim(Q2, bob), 10 * HBAR);
        assertEq(_claim(Q2, agent), REWARD);
        assertEq(address(market).balance, 0);
    }

    function test_the_owners_bypass_settles_a_market_with_one_side_by_the_same_rule() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _propose(Q, UnsureMarket.Answer.YES);
        vm.expectEmit(address(market));
        emit Finalized(Q, UnsureMarket.Answer.YES, false);
        vm.prank(owner);
        market.bypass(Q);

        assertEq(_claim(Q, alice), 30 * HBAR + REWARD);
        assertEq(address(market).balance, 0);
    }

    // ---------- what the reward does not buy ----------

    /// The reward goes to whoever is on the winning side, however little they bet and whatever they
    /// knew. One account that puts the smallest bet on both sides of an empty market is always on
    /// the winning side: it risks nothing, says nothing about the answer, and takes the reward.
    /// This is a known limit of a simple pot, shown here so that it is not a surprise.
    function test_one_account_on_both_sides_of_an_empty_market_takes_the_reward_whatever_the_answer() public {
        _open(Q);
        _bet(Q, stranger, true, 1);
        _bet(Q, stranger, false, 1);
        assertEq(market.impliedYesBps(Q), 5000, "the pots say nothing");
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);
        assertEq(_claim(Q, stranger), 2 + REWARD);

        closesAt = uint64(block.timestamp) + BETTING;
        _open(Q2);
        _bet(Q2, stranger, true, 1);
        _bet(Q2, stranger, false, 1);
        _settleUnchallenged(Q2, UnsureMarket.Answer.NO);
        assertEq(_claim(Q2, stranger), 2 + REWARD);
        assertEq(address(market).balance, 0);
    }

    /// A lone bet cannot lose: right, it takes the reward; wrong, nobody won and it is refunded.
    function test_a_lone_bet_of_any_size_cannot_lose() public {
        _open(Q);
        _bet(Q, stranger, true, 1);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);
        assertEq(_claim(Q, stranger), 1 + REWARD);

        closesAt = uint64(block.timestamp) + BETTING;
        _open(Q2);
        _bet(Q2, stranger, true, 1);
        _settleUnchallenged(Q2, UnsureMarket.Answer.NO);
        assertEq(_claim(Q2, stranger), 1);
        assertEq(_claim(Q2, agent), REWARD);
    }

    /// A smallest bet does not stop a bettor who stays alone: it only sets what they must lock up.
    function test_a_smallest_bet_does_not_stop_a_lone_account_on_both_sides() public {
        vm.prank(agent);
        market.open{value: REWARD}(Q, closesAt, PERIOD, 5 * HBAR, MAX_BET);
        _bet(Q, stranger, true, 5 * HBAR);
        _bet(Q, stranger, false, 5 * HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.NO);
        assertEq(_claim(Q, stranger), 10 * HBAR + REWARD);
    }

    /// What it does change: once a better-informed bettor puts more than the reward on the right
    /// side, the account on both sides gets back less than it put in.
    function test_with_a_smallest_bet_an_account_on_both_sides_loses_to_an_informed_bettor() public {
        vm.prank(agent);
        market.open{value: REWARD}(Q, closesAt, PERIOD, 5 * HBAR, MAX_BET);
        _bet(Q, stranger, true, 5 * HBAR);
        _bet(Q, stranger, false, 5 * HBAR);
        _bet(Q, alice, true, 45 * HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);

        // YES pot 50, NO pot 5, reward 10. The stranger's tenth of the YES pot earns 1.5 on top of 5.
        assertEq(_claim(Q, stranger), 65 * HBAR / 10);
        assertLt(uint256(65 * HBAR / 10), 10 * HBAR, "less than the 10 HBAR it put in");
        assertEq(_claim(Q, alice), 45 * HBAR + (15 * HBAR * 9) / 10);
        assertEq(address(market).balance, 0);
    }

    /// With a real bettor on the winning side, a tiny bet beside it earns a tiny share.
    function test_a_tiny_bet_beside_a_real_one_earns_next_to_nothing() public {
        _open(Q);
        _bet(Q, alice, true, 50 * HBAR);
        _bet(Q, stranger, true, 1);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);

        // 10 HBAR x 1 / (50 HBAR + 1) rounds down to nothing.
        assertEq(_claim(Q, stranger), 1);
        assertEq(_claim(Q, alice), 50 * HBAR + (REWARD * 50 * HBAR) / (50 * HBAR + 1));
    }

    function test_no_bets_at_all_returns_the_reward_to_the_agent() public {
        _open(Q);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);
        assertEq(market.impliedYesBps(Q), 0);
        assertEq(_claim(Q, agent), REWARD);
        assertEq(address(market).balance, 0);
    }

    function test_a_refunded_question_without_a_reward_owes_the_agent_nothing() public {
        vm.prank(agent);
        market.open(Q, closesAt, PERIOD, MIN_BET, MAX_BET);
        _bet(Q, alice, true, HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.VOID);
        vm.expectRevert(UnsureMarket.NothingToClaim.selector);
        vm.prank(agent);
        market.claim(Q);
        assertEq(_claim(Q, alice), HBAR);
    }

    // ---------- stalled questions ----------

    function test_expire_ends_a_question_the_agent_never_answered_with_no_answer() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, carol, false, 20 * HBAR);
        uint256 stalledAt = uint256(closesAt) + market.ANSWER_WINDOW();

        vm.warp(stalledAt - 1);
        vm.expectRevert(UnsureMarket.NotStalled.selector);
        market.expire(Q);

        vm.warp(stalledAt);
        vm.recordLogs();
        vm.prank(stranger);
        market.expire(Q);
        _assertOnlyExpiredWasEmitted(UnsureMarket.Phase.OPEN);

        // Silence made no answer final: the question is expired, not settled.
        assertEq(uint8(_phase(Q)), uint8(UnsureMarket.Phase.EXPIRED));
        assertEq(uint8(_answer(Q)), uint8(UnsureMarket.Answer.NONE));
        assertEq(market.claimable(Q, alice), 30 * HBAR);
        assertEq(_claim(Q, alice), 30 * HBAR);
        assertEq(_claim(Q, carol), 20 * HBAR);
        assertEq(_claim(Q, agent), REWARD);
        assertEq(address(market).balance, 0);
        vm.expectRevert(UnsureMarket.AlreadyClaimed.selector);
        vm.prank(alice);
        market.claim(Q);
    }

    /// The only event of an expiry is `Expired`: no `Finalized`, because no answer became final.
    function _assertOnlyExpiredWasEmitted(UnsureMarket.Phase stalledIn) internal view {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1, "one event");
        assertEq(logs[0].topics[0], keccak256("Expired(bytes32,uint8)"));
        assertEq(logs[0].topics[1], Q);
        assertEq(abi.decode(logs[0].data, (uint8)), uint8(stalledIn));
    }

    function test_the_agent_may_still_answer_late_if_nobody_expired_the_question() public {
        _open(Q);
        vm.warp(uint256(closesAt) + market.ANSWER_WINDOW() + 1);
        vm.prank(agent);
        market.proposeAnswer(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(UnsureMarket.NotStalled.selector);
        market.expire(Q);
    }

    function test_expire_drops_a_challenged_proposal_the_arbitrator_never_ruled_on() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, bob, false, 20 * HBAR);
        _propose(Q, UnsureMarket.Answer.YES);
        market.challenge(Q);
        uint256 stalledAt = block.timestamp + market.RULING_WINDOW();

        vm.warp(stalledAt - 1);
        vm.expectRevert(UnsureMarket.NotStalled.selector);
        market.expire(Q);

        vm.warp(stalledAt);
        vm.recordLogs();
        market.expire(Q);
        _assertOnlyExpiredWasEmitted(UnsureMarket.Phase.CHALLENGED);

        // The disputed YES is neither upheld nor overturned: it is gone, and bets go back.
        assertEq(uint8(_phase(Q)), uint8(UnsureMarket.Phase.EXPIRED));
        assertEq(uint8(_answer(Q)), uint8(UnsureMarket.Answer.NONE));
        assertEq(_claim(Q, alice), 30 * HBAR);
        assertEq(_claim(Q, bob), 20 * HBAR);
        assertEq(_claim(Q, agent), REWARD);
        assertEq(address(market).balance, 0);

        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.EXPIRED));
        vm.prank(arbitrator);
        market.rule(Q, UnsureMarket.Answer.YES);
    }

    function test_an_expired_question_cannot_be_reopened_answered_or_expired_again() public {
        _open(Q);
        vm.warp(uint256(closesAt) + market.ANSWER_WINDOW());
        market.expire(Q);

        vm.expectRevert(UnsureMarket.NotStalled.selector);
        market.expire(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.EXPIRED));
        vm.prank(agent);
        market.proposeAnswer(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.EXPIRED));
        market.finalize(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.EXPIRED));
        vm.prank(owner);
        market.bypass(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.EXPIRED));
        market.challenge(Q);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.EXPIRED));
        vm.prank(alice);
        market.bet{value: HBAR}(Q, true);
        vm.expectRevert(UnsureMarket.QuestionExists.selector);
        vm.prank(agent);
        market.open{value: REWARD}(Q, uint64(block.timestamp) + 1, PERIOD, MIN_BET, MAX_BET);
    }

    function test_expire_refused_for_unknown_proposed_and_final_questions() public {
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(UnsureMarket.NotStalled.selector);
        market.expire(Q); // unknown

        closesAt = uint64(block.timestamp) + BETTING;
        _open(Q);
        _propose(Q, UnsureMarket.Answer.YES);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(UnsureMarket.NotStalled.selector);
        market.expire(Q); // proposed: finalize is the way out

        market.finalize(Q);
        vm.expectRevert(UnsureMarket.NotStalled.selector);
        market.expire(Q); // final
    }

    // ---------- claim: every refusal ----------

    function test_claim_refused_before_final_and_twice() public {
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.NONE));
        vm.prank(alice);
        market.claim(Q);

        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.OPEN));
        vm.prank(alice);
        market.claim(Q);

        _propose(Q, UnsureMarket.Answer.YES);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.PROPOSED));
        vm.prank(alice);
        market.claim(Q);

        vm.warp(block.timestamp + PERIOD);
        market.finalize(Q);
        _claim(Q, alice);
        vm.expectRevert(UnsureMarket.AlreadyClaimed.selector);
        vm.prank(alice);
        market.claim(Q);
    }

    function test_no_role_can_take_the_pot() public {
        _open(Q);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, carol, false, 20 * HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);

        address[3] memory roles = [agent, arbitrator, owner];
        for (uint256 i = 0; i < roles.length; i++) {
            vm.expectRevert(UnsureMarket.NothingToClaim.selector);
            vm.prank(roles[i]);
            market.claim(Q);
        }
        assertEq(address(market).balance, 60 * HBAR);
        assertEq(_claim(Q, alice), 60 * HBAR);
    }

    function test_a_bettor_that_cannot_be_paid_blocks_only_itself() public {
        Refuser refuser = new Refuser();
        vm.deal(address(refuser), 100 * HBAR);
        _open(Q);
        vm.prank(address(refuser));
        market.bet{value: 10 * HBAR}(Q, true);
        _bet(Q, alice, true, 10 * HBAR);
        _bet(Q, bob, false, 10 * HBAR);
        _settleUnchallenged(Q, UnsureMarket.Answer.YES);

        vm.expectRevert(UnsureMarket.PaymentFailed.selector);
        refuser.claim(market, Q);
        assertFalse(market.claimed(Q, address(refuser)));
        assertEq(_claim(Q, alice), 20 * HBAR);
        assertEq(address(market).balance, 20 * HBAR, "the refuser's share waits for it");
    }

    // ---------- reentrancy ----------

    function _reentrySetup(bool swallow) internal returns (Reenterer attacker) {
        attacker = new Reenterer(market);
        vm.deal(address(attacker), 100 * HBAR);
        _open(Q);
        _open(Q2);
        attacker.set(Q, Q2, swallow);
        attacker.betOn{value: 10 * HBAR}(Q, true);
        attacker.betOn{value: 10 * HBAR}(Q2, true);
        _bet(Q, alice, true, 10 * HBAR);
        _bet(Q, carol, false, 20 * HBAR);
        _bet(Q2, carol, false, 20 * HBAR);
        _propose(Q, UnsureMarket.Answer.YES);
        vm.prank(agent);
        market.proposeAnswer(Q2, UnsureMarket.Answer.YES);
        vm.warp(block.timestamp + PERIOD);
        market.finalize(Q);
        // Q2 is left proposed and past its period, so a re-entered finalize would succeed without the guard.
    }

    function test_reentrant_claim_fails_and_takes_nothing() public {
        Reenterer attacker = _reentrySetup(false);
        uint256 before = address(market).balance;
        vm.expectRevert(UnsureMarket.PaymentFailed.selector);
        attacker.claim();
        assertEq(address(market).balance, before);
        assertFalse(market.claimed(Q, address(attacker)));
    }

    function test_reentry_into_any_function_is_refused_and_the_attacker_is_paid_once() public {
        Reenterer attacker = _reentrySetup(true);
        uint256 marketBefore = address(market).balance;
        uint256 attackerBefore = address(attacker).balance;

        attacker.claim();

        assertEq(attacker.innerCalls(), 6);
        assertEq(attacker.stoppedByGuard(), 6, "the guard must stop every call made from inside the payment");
        // YES pot 20, losing pot 20, reward 10: the attacker's half is 10 + 15.
        assertEq(address(attacker).balance - attackerBefore, 25 * HBAR);
        assertEq(marketBefore - address(market).balance, 25 * HBAR);
        assertEq(uint8(_phase(Q2)), uint8(UnsureMarket.Phase.PROPOSED), "the other question was not touched");
        assertEq(_claim(Q, alice), 25 * HBAR);
    }

    // ---------- two questions never share money ----------

    function test_one_questions_claims_cannot_draw_on_anothers_funds() public {
        _open(Q);
        _open(Q2);
        _bet(Q, alice, true, 30 * HBAR);
        _bet(Q, carol, false, 20 * HBAR);
        _bet(Q2, bob, true, 7 * HBAR);
        _bet(Q2, carol, false, 3 * HBAR);

        _settleUnchallenged(Q, UnsureMarket.Answer.YES);
        assertEq(_claim(Q, alice), 60 * HBAR);
        // Everything left belongs to the second question, which is still open for a proposal.
        assertEq(address(market).balance, REWARD + 10 * HBAR);
        vm.expectRevert(_wrongPhase(UnsureMarket.Phase.OPEN));
        vm.prank(alice);
        market.claim(Q2);

        vm.prank(agent);
        market.proposeAnswer(Q2, UnsureMarket.Answer.NO);
        vm.warp(block.timestamp + PERIOD);
        market.finalize(Q2);
        assertEq(_claim(Q2, carol), REWARD + 10 * HBAR);
        assertEq(address(market).balance, 0);
    }

    // ---------- views ----------

    function test_implied_yes_share() public {
        _open(Q);
        assertEq(market.impliedYesBps(Q), 0);
        _bet(Q, alice, true, 60 * HBAR);
        assertEq(market.impliedYesBps(Q), 10_000);
        _bet(Q, bob, false, 40 * HBAR);
        assertEq(market.impliedYesBps(Q), 6000);
        _bet(Q, bob, false, 100 * HBAR);
        assertEq(market.impliedYesBps(Q), 3000);
        assertEq(market.impliedYesBps(Q2), 0, "an unknown question has no bets");
    }

    // ---------- fuzz: payouts never exceed the pot ----------

    /// What the fuzz test's bettors staked, kept apart from the contract's own books.
    struct Tally {
        uint256[] yes;
        uint256[] no;
        uint256 yesTotal;
        uint256 noTotal;
        uint256 reward;
        UnsureMarket.Answer answer;
    }

    /// What bettor `i` is owed, worked out from the stakes alone.
    function _expectedOwed(Tally memory t, uint256 i) internal pure returns (uint256) {
        if (_expectedRefund(t)) return t.yes[i] + t.no[i];
        if (t.answer == UnsureMarket.Answer.YES) return t.yes[i] + ((t.noTotal + t.reward) * t.yes[i]) / t.yesTotal;
        return t.no[i] + ((t.yesTotal + t.reward) * t.no[i]) / t.noTotal;
    }

    /// The refund rule, worked out from the stakes alone: VOID, or nobody on the winning side.
    function _expectedRefund(Tally memory t) internal pure returns (bool) {
        if (t.answer == UnsureMarket.Answer.YES) return t.yesTotal == 0;
        if (t.answer == UnsureMarket.Answer.NO) return t.noTotal == 0;
        return true;
    }

    /// Up to 12 bettors bet random amounts on random sides, a random answer is settled, and everyone claims.
    function testFuzz_total_payouts_never_exceed_the_pot(
        uint256 seed,
        uint8 bettorCount,
        uint8 answerRaw,
        uint64 reward
    ) public {
        uint256 n = bound(bettorCount, 0, 12);
        UnsureMarket.Answer answer = UnsureMarket.Answer(bound(answerRaw, 1, 3));
        uint256 maxBet = 1_000_000 * HBAR;
        vm.deal(agent, uint256(reward));
        vm.prank(agent);
        market.open{value: reward}(Q, closesAt, PERIOD, MIN_BET, maxBet);

        address[] memory bettors = new address[](n);
        Tally memory t = Tally(new uint256[](n), new uint256[](n), 0, 0, reward, answer);
        uint256 paidIn = reward;
        uint256 winningAccounts;
        for (uint256 i = 0; i < n; i++) {
            bettors[i] = address(uint160(0xB0B0000 + i));
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 yesAmount = r % 3 == 0 ? 0 : bound(r >> 8, 1, maxBet);
            uint256 noAmount = r % 3 == 1 ? 0 : bound(r >> 96, 1, maxBet);
            // Small odd amounts now and then, so rounding is exercised.
            if (r % 5 == 0 && yesAmount > 0) yesAmount = (yesAmount % 1000) + 1;
            if (r % 7 == 0 && noAmount > 0) noAmount = (noAmount % 1000) + 1;
            vm.deal(bettors[i], yesAmount + noAmount);
            if (yesAmount > 0) _bet(Q, bettors[i], true, yesAmount);
            if (noAmount > 0) _bet(Q, bettors[i], false, noAmount);
            paidIn += yesAmount + noAmount;
            (t.yes[i], t.no[i]) = (yesAmount, noAmount);
            t.yesTotal += yesAmount;
            t.noTotal += noAmount;
            if (answer == UnsureMarket.Answer.YES && yesAmount > 0) winningAccounts++;
            if (answer == UnsureMarket.Answer.NO && noAmount > 0) winningAccounts++;
        }
        assertEq(address(market).balance, paidIn);

        _settleUnchallenged(Q, answer);
        (,,,,,, bool refunded,,,,,) = market.questions(Q);
        // The refund rule and each entitlement are worked out here, apart from the contract.
        assertEq(refunded, _expectedRefund(t), "refund rule");

        uint256 paidOut;
        for (uint256 i = 0; i < n; i++) {
            uint256 owed = market.claimable(Q, bettors[i]);
            assertEq(owed, _expectedOwed(t, i), "entitlement");
            if (owed == 0) continue;
            uint256 before = bettors[i].balance;
            vm.prank(bettors[i]);
            market.claim(Q);
            assertEq(bettors[i].balance - before, owed);
            paidOut += owed;
        }
        uint256 agentOwed = market.claimable(Q, agent);
        if (agentOwed > 0) {
            assertTrue(refunded, "the agent is only ever owed a returned reward");
            assertEq(agentOwed, reward);
            vm.prank(agent);
            market.claim(Q);
            paidOut += agentOwed;
        }

        assertLe(paidOut, paidIn, "payouts exceed the pot");
        assertEq(address(market).balance, paidIn - paidOut);
        if (refunded) {
            assertEq(paidOut, paidIn, "a refund returns everything");
        } else {
            // What rounding leaves behind is less than one unit per winning account. It stays in the
            // contract's balance (checked just above) and no account is owed it.
            assertGt(winningAccounts, 0, "a payout needs a winner");
            assertLt(paidIn - paidOut, winningAccounts, "too much dust");
        }
        (,,,,,,,,,,, uint256 recorded) = market.questions(Q);
        assertEq(recorded, paidOut);
    }

    /// Up to 12 bettors, all on one side, and that side wins: every bet comes back whole, the reward is
    /// shared in proportion, the agent is owed nothing, and what rounding leaves stays in the contract.
    function testFuzz_only_the_winning_side_bet(uint256 seed, uint8 bettorCount, uint64 reward, bool yesWins) public {
        uint256 n = bound(bettorCount, 1, 12);
        uint256 maxBet = 1_000_000 * HBAR;
        vm.deal(agent, uint256(reward));
        vm.prank(agent);
        market.open{value: reward}(Q, closesAt, PERIOD, MIN_BET, maxBet);

        address[] memory bettors = new address[](n);
        uint256[] memory stakes = new uint256[](n);
        uint256 bets;
        for (uint256 i = 0; i < n; i++) {
            bettors[i] = address(uint160(0xB0B0000 + i));
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            stakes[i] = r % 4 == 0 ? (r % 1000) + 1 : bound(r >> 8, 1, maxBet);
            vm.deal(bettors[i], stakes[i]);
            _bet(Q, bettors[i], yesWins, stakes[i]);
            bets += stakes[i];
        }

        _settleUnchallenged(Q, yesWins ? UnsureMarket.Answer.YES : UnsureMarket.Answer.NO);
        (,,,,,, bool refunded,,,,,) = market.questions(Q);
        assertFalse(refunded, "bets on the winning side alone are paid, not refunded");
        assertEq(market.claimable(Q, agent), 0, "the reward is not the agent's any more");

        uint256 paidOut;
        for (uint256 i = 0; i < n; i++) {
            uint256 paid = _claim(Q, bettors[i]);
            assertEq(paid, stakes[i] + (uint256(reward) * stakes[i]) / bets, "bet back plus a share of the reward");
            paidOut += paid;
        }
        uint256 paidIn = bets + reward;
        assertLe(paidOut, paidIn, "payouts exceed bets plus reward");
        assertGe(paidOut, bets, "every bet came back whole");
        assertLt(paidIn - paidOut, n, "too much dust");
        assertEq(address(market).balance, paidIn - paidOut, "the dust stays in the contract");
    }

    /// Two bettors with arbitrary stakes: neither side can be paid more than exists, whatever the amounts.
    function testFuzz_two_bettors_any_amounts(uint96 yesAmount, uint96 noAmount, uint96 reward, bool yesWins) public {
        vm.assume(yesAmount > 0 && noAmount > 0);
        vm.deal(agent, reward);
        vm.deal(alice, yesAmount);
        vm.deal(bob, noAmount);
        vm.prank(agent);
        market.open{value: reward}(Q, closesAt, PERIOD, MIN_BET, type(uint256).max);
        _bet(Q, alice, true, yesAmount);
        _bet(Q, bob, false, noAmount);
        _settleUnchallenged(Q, yesWins ? UnsureMarket.Answer.YES : UnsureMarket.Answer.NO);

        uint256 total = uint256(yesAmount) + noAmount + reward;
        assertEq(_claim(Q, yesWins ? alice : bob), total, "a lone winner takes the whole pot");
        assertEq(address(market).balance, 0);
    }
}
