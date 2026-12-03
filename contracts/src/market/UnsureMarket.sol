// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title UnsureMarket
/// @notice A simple pot market for yes-or-no questions, with bets in HBAR.
///
/// How one question runs:
///   1. The agent opens it and pays a reward into the winners' pot.
///   2. Anyone except the agent bets YES or NO until `closesAt`. Each bet is at least the
///      question's smallest bet and at most its largest; the agent sets both when it opens.
///   3. After `closesAt` the agent proposes an answer: YES, NO or VOID.
///   4. A challenge period runs. Anyone may challenge the proposal while it runs.
///      - Unchallenged: once the period ends, anyone may finalize the proposed answer.
///      - Challenged: the arbitrator rules, and the ruling is final.
///      - The owner may end an unchallenged period early. That is the owner's only power.
///   5. Winners claim their own bet back plus a share of the losing pot and the reward,
///      in proportion to their bets.
///
/// Payouts. What a final answer pays depends on which sides were bet on:
///   - Both sides have bets: winners get their bets back and share the losing pot and the
///     reward, in proportion to their bets.
///   - Only the winning side has bets: those bettors get their bets back and share the
///     reward, in proportion to their bets. They answered the question; that nobody took
///     the other side does not cost them the reward.
///   - Nobody bet on the winning side (every bet is on the losing side, or there are no
///     bets at all): every bet is refunded and the reward returns to the agent. There is
///     no winner to pay, and the losers' money is not kept.
///   - The answer is VOID: every bet is refunded and the reward returns to the agent.
///
/// What the reward does not buy. The reward goes to whoever is on the winning side, whatever
/// they knew. A bettor alone in a market cannot lose: right, they take the whole reward;
/// wrong, nobody won and they are refunded. One account that bets on both sides of an
/// otherwise empty market always wins and tells the agent nothing. The smallest bet does not
/// change this for a bettor who stays alone. It sets what such a bettor must lock up until the
/// question settles, and so what they lose as soon as someone better informed bets against
/// them. The agent should set it, and the reward, with that in mind.
///
/// Stalled questions. If the agent proposes nothing for `ANSWER_WINDOW` after betting closes,
/// or the arbitrator rules nothing for `RULING_WINDOW` after a challenge, anyone may call
/// `expire`. The question then ends as EXPIRED with no answer at all: every bet is refunded
/// and the reward returns to the agent. Silence never produces an answer; an answer becomes
/// final only through an unchallenged challenge period, the arbitrator's ruling or the
/// owner's bypass. Expiry only stops money from being locked for good.
///
/// What no role can do. Nobody can withdraw a pot, change a role, upgrade the code, shorten
/// the betting window or change a final answer. Money leaves only through `claim`, and only
/// to the account that is owed it.
///
/// Trust. Bettors rely on two things: the arbitrator rules honestly on a challenge, and the
/// owner does not end a challenge period early to protect a wrong proposal. A challenge is
/// free, so every proposal can be sent to the arbitrator by anyone who disagrees, unless the
/// owner ends the period first. Each such bypass emits `Bypassed` and is public for good.
///
/// Units. Amounts are in the chain's smallest native unit as the EVM sees it. On Hedera that
/// is the tinybar (1 HBAR = 100,000,000 tinybars), for `msg.value`, pots and payouts alike.
///
/// Rounding. A winner's share of the losing pot and the reward is rounded down. The
/// remainder (less than one tinybar per winning account, per question) stays in this
/// contract for good: no account is owed it and no function can send it anywhere. A refund
/// has no remainder, because every bet and the reward go back whole.
///
/// Accounting. The contract never reads its own balance. HBAR can reach a Hedera contract
/// without running any code; such coins belong to no question and stay here.
contract UnsureMarket {
    enum Answer {
        NONE,
        YES,
        NO,
        VOID
    }

    enum Phase {
        NONE, // no such question
        OPEN, // betting until closesAt, then waiting for the agent's proposal
        PROPOSED, // an answer is proposed and its challenge period is running or has run out
        CHALLENGED, // the proposal was challenged; waiting for the arbitrator
        FINAL, // the answer is settled; claims are open
        EXPIRED // stalled and ended with no answer; every bet is refunded and claims are open
    }

    struct Question {
        uint64 closesAt; // bets are accepted while block.timestamp < closesAt
        uint64 challengePeriod; // seconds a proposal can be challenged
        uint64 challengeEndsAt; // set when the agent proposes
        uint64 challengedAt; // set when someone challenges
        Phase phase;
        Answer answer; // the proposed answer, then the final one; NONE once EXPIRED
        // True when every bet is refunded and the reward returns to the agent: the question EXPIRED,
        // or became FINAL as VOID or with no bet on the winning side.
        bool refunded;
        uint256 maxBet; // the most one bet may be
        uint256 reward; // paid in by the agent at opening
        uint256 yesPot;
        uint256 noPot;
        uint256 paidOut; // total claimed so far
    }

    /// @notice The longest betting window and the longest challenge period a question may have.
    uint64 public constant MAX_WINDOW = 30 days;
    /// @notice How long the agent has to propose after betting closes before anyone may expire the question.
    uint64 public constant ANSWER_WINDOW = 7 days;
    /// @notice How long the arbitrator has to rule after a challenge before anyone may expire the question.
    uint64 public constant RULING_WINDOW = 30 days;

    /// @notice Opens questions and proposes answers. Cannot bet.
    address public immutable agent;
    /// @notice Rules on challenged proposals.
    address public immutable arbitrator;
    /// @notice May end an unchallenged challenge period early. Has no other power.
    address public immutable owner;

    mapping(bytes32 questionId => Question) public questions;
    /// @notice The least one bet on a question may be. Set when the question opens and never changed.
    mapping(bytes32 questionId => uint256) public minBetOf;
    mapping(bytes32 questionId => mapping(address account => uint256)) public yesStake;
    mapping(bytes32 questionId => mapping(address account => uint256)) public noStake;
    mapping(bytes32 questionId => mapping(address account => bool)) public claimed;

    uint256 private _lock = 1;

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
    event AnswerProposed(bytes32 indexed questionId, Answer answer, uint64 challengeEndsAt);
    event Challenged(bytes32 indexed questionId, address indexed challenger);
    event Ruled(bytes32 indexed questionId, Answer answer);
    event Bypassed(bytes32 indexed questionId, address indexed owner, uint64 challengeEndsAt);
    event Expired(bytes32 indexed questionId, Phase stalledIn);
    event Finalized(bytes32 indexed questionId, Answer answer, bool refunded);
    event Claimed(bytes32 indexed questionId, address indexed account, uint256 amount);

    error ZeroAddress();
    error RolesOverlap();
    error NotAgent();
    error NotArbitrator();
    error NotOwner();
    error Reentrancy();
    error QuestionExists();
    error WrongPhase(Phase phase);
    error BadCloseTime();
    error BadChallengePeriod();
    error BadMaxBet();
    error BadMinBet();
    error AgentCannotBet();
    error BettingClosed();
    error BettingStillOpen();
    error BadAmount();
    error BadAnswer();
    error ChallengePeriodOver();
    error ChallengePeriodRunning();
    error NotStalled();
    error AlreadyClaimed();
    error NothingToClaim();
    error OverPot();
    error PaymentFailed();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    /// @dev The agent may hold neither other role: it must not be able to rule on, or wave
    /// through, its own proposals. The arbitrator and the owner may be one account.
    constructor(address agent_, address arbitrator_, address owner_) {
        if (agent_ == address(0) || arbitrator_ == address(0) || owner_ == address(0)) revert ZeroAddress();
        if (agent_ == arbitrator_ || agent_ == owner_) revert RolesOverlap();
        agent = agent_;
        arbitrator = arbitrator_;
        owner = owner_;
    }

    // ---------- the agent opens ----------

    /// @notice Opens a question. The value sent is the agent's reward and joins the winners' pot.
    /// @param questionId Chosen by the agent; each id can be used once.
    /// @param closesAt Unix time when betting ends. It cannot be changed afterwards.
    /// @param challengePeriod Seconds a proposed answer can be challenged.
    /// @param minBet The least one bet may be: at least 1 and at most `maxBet`. It cannot be changed afterwards.
    /// @param maxBet The most one bet may be.
    function open(bytes32 questionId, uint64 closesAt, uint64 challengePeriod, uint256 minBet, uint256 maxBet)
        external
        payable
        onlyAgent
        nonReentrant
    {
        Question storage q = questions[questionId];
        if (q.phase != Phase.NONE) revert QuestionExists();
        if (closesAt <= block.timestamp || closesAt > block.timestamp + MAX_WINDOW) revert BadCloseTime();
        if (challengePeriod == 0 || challengePeriod > MAX_WINDOW) revert BadChallengePeriod();
        if (maxBet == 0) revert BadMaxBet();
        if (minBet == 0 || minBet > maxBet) revert BadMinBet();

        q.closesAt = closesAt;
        q.challengePeriod = challengePeriod;
        q.phase = Phase.OPEN;
        minBetOf[questionId] = minBet;
        q.maxBet = maxBet;
        q.reward = msg.value;
        emit Opened(questionId, closesAt, challengePeriod, minBet, maxBet, msg.value);
    }

    // ---------- anyone but the agent bets ----------

    /// @notice Bets the value sent on YES (`yes` = true) or NO. An account may bet more than once and on both sides.
    /// @dev Both limits are per bet, not per account: they bound one transaction, not one bettor.
    function bet(bytes32 questionId, bool yes) external payable nonReentrant {
        Question storage q = questions[questionId];
        if (q.phase != Phase.OPEN) revert WrongPhase(q.phase);
        if (block.timestamp >= q.closesAt) revert BettingClosed();
        if (msg.sender == agent) revert AgentCannotBet();
        if (msg.value < minBetOf[questionId] || msg.value > q.maxBet) revert BadAmount();

        if (yes) {
            q.yesPot += msg.value;
            yesStake[questionId][msg.sender] += msg.value;
        } else {
            q.noPot += msg.value;
            noStake[questionId][msg.sender] += msg.value;
        }
        emit BetPlaced(questionId, msg.sender, yes, msg.value, q.yesPot, q.noPot);
    }

    // ---------- propose, challenge, settle ----------

    /// @notice The agent proposes the answer once betting has closed. One proposal per question.
    function proposeAnswer(bytes32 questionId, Answer answer) external onlyAgent nonReentrant {
        Question storage q = questions[questionId];
        if (q.phase != Phase.OPEN) revert WrongPhase(q.phase);
        if (block.timestamp < q.closesAt) revert BettingStillOpen();
        if (answer == Answer.NONE) revert BadAnswer();

        q.phase = Phase.PROPOSED;
        q.answer = answer;
        q.challengeEndsAt = uint64(block.timestamp) + q.challengePeriod;
        emit AnswerProposed(questionId, answer, q.challengeEndsAt);
    }

    /// @notice Anyone may challenge a proposal while its challenge period runs. The arbitrator then decides.
    function challenge(bytes32 questionId) external nonReentrant {
        Question storage q = questions[questionId];
        if (q.phase != Phase.PROPOSED) revert WrongPhase(q.phase);
        if (block.timestamp >= q.challengeEndsAt) revert ChallengePeriodOver();

        q.phase = Phase.CHALLENGED;
        q.challengedAt = uint64(block.timestamp);
        emit Challenged(questionId, msg.sender);
    }

    /// @notice The arbitrator settles a challenged question. The ruling may differ from the proposal and is final.
    function rule(bytes32 questionId, Answer answer) external nonReentrant {
        if (msg.sender != arbitrator) revert NotArbitrator();
        Question storage q = questions[questionId];
        if (q.phase != Phase.CHALLENGED) revert WrongPhase(q.phase);
        if (answer == Answer.NONE) revert BadAnswer();

        emit Ruled(questionId, answer);
        _settle(questionId, q, answer);
    }

    /// @notice Anyone may settle an unchallenged proposal once its challenge period has ended.
    function finalize(bytes32 questionId) external nonReentrant {
        Question storage q = questions[questionId];
        if (q.phase != Phase.PROPOSED) revert WrongPhase(q.phase);
        if (block.timestamp < q.challengeEndsAt) revert ChallengePeriodRunning();

        _settle(questionId, q, q.answer);
    }

    /// @notice The owner ends an unchallenged challenge period early and settles the proposed answer.
    /// @dev Not possible once the question is challenged: the owner cannot overrule the arbitrator.
    function bypass(bytes32 questionId) external nonReentrant {
        if (msg.sender != owner) revert NotOwner();
        Question storage q = questions[questionId];
        if (q.phase != Phase.PROPOSED) revert WrongPhase(q.phase);
        if (block.timestamp >= q.challengeEndsAt) revert ChallengePeriodOver();

        emit Bypassed(questionId, msg.sender, q.challengeEndsAt);
        _settle(questionId, q, q.answer);
    }

    /// @notice Anyone may end a stalled question with no answer and open refunds: no proposal for
    /// ANSWER_WINDOW after betting closed, or no ruling for RULING_WINDOW after a challenge.
    /// @dev No answer is made final here, so `Finalized` is not emitted: a challenged proposal that
    /// was never ruled on is dropped, not upheld and not overturned.
    function expire(bytes32 questionId) external nonReentrant {
        Question storage q = questions[questionId];
        Phase stalledIn = q.phase;
        bool noProposal = stalledIn == Phase.OPEN && block.timestamp >= q.closesAt + ANSWER_WINDOW;
        bool noRuling = stalledIn == Phase.CHALLENGED && block.timestamp >= q.challengedAt + RULING_WINDOW;
        if (!noProposal && !noRuling) revert NotStalled();

        q.phase = Phase.EXPIRED;
        q.answer = Answer.NONE;
        q.refunded = true;
        emit Expired(questionId, stalledIn);
    }

    function _settle(bytes32 questionId, Question storage q, Answer answer) private {
        q.phase = Phase.FINAL;
        q.answer = answer;
        // Refund when the answer is VOID or nobody bet on the winning side. Bets on the winning side
        // alone are enough for a payout: those bettors then share the reward and nothing else.
        uint256 winningPot = answer == Answer.YES ? q.yesPot : answer == Answer.NO ? q.noPot : 0;
        q.refunded = winningPot == 0;
        emit Finalized(questionId, answer, q.refunded);
    }

    // ---------- claims (pull payments only) ----------

    /// @notice Pays the caller what a settled or expired question owes them: a winner's bet and share,
    /// a refunded bet, or (to the agent, on a refunded question) the reward.
    function claim(bytes32 questionId) external nonReentrant {
        Question storage q = questions[questionId];
        if (q.phase != Phase.FINAL && q.phase != Phase.EXPIRED) revert WrongPhase(q.phase);
        if (claimed[questionId][msg.sender]) revert AlreadyClaimed();
        uint256 amount = _owed(questionId, q, msg.sender);
        if (amount == 0) revert NothingToClaim();

        claimed[questionId][msg.sender] = true;
        q.paidOut += amount;
        // A second line of defence: one question can never pay out more than was paid into it.
        if (q.paidOut > q.yesPot + q.noPot + q.reward) revert OverPot();
        emit Claimed(questionId, msg.sender, amount);

        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert PaymentFailed();
    }

    function _owed(bytes32 questionId, Question storage q, address account) private view returns (uint256) {
        uint256 yes = yesStake[questionId][account];
        uint256 no = noStake[questionId][account];
        if (q.refunded) {
            return yes + no + (account == agent ? q.reward : 0);
        }
        (uint256 stake, uint256 winningPot, uint256 losingPot) =
            q.answer == Answer.YES ? (yes, q.yesPot, q.noPot) : (no, q.noPot, q.yesPot);
        if (stake == 0) return 0;
        // The losing pot is zero when only the winning side was bet on; the reward is then all there
        // is to share. Rounded down; the remainder stays in the contract.
        return stake + ((losingPot + q.reward) * stake) / winningPot;
    }

    // ---------- views ----------

    /// @notice The two pots and the agent's reward for a question.
    function pots(bytes32 questionId) external view returns (uint256 yesPot, uint256 noPot, uint256 reward) {
        Question storage q = questions[questionId];
        return (q.yesPot, q.noPot, q.reward);
    }

    /// @notice The share of all bets that is on YES, in basis points (6000 = 60%). Zero when there are no bets.
    function impliedYesBps(bytes32 questionId) external view returns (uint256) {
        Question storage q = questions[questionId];
        uint256 total = q.yesPot + q.noPot;
        return total == 0 ? 0 : (q.yesPot * 10_000) / total;
    }

    /// @notice What `claim` would pay `account` right now. Zero before the question is final or expired,
    /// and after a claim.
    function claimable(bytes32 questionId, address account) external view returns (uint256) {
        Question storage q = questions[questionId];
        if ((q.phase != Phase.FINAL && q.phase != Phase.EXPIRED) || claimed[questionId][account]) return 0;
        return _owed(questionId, q, account);
    }
}
