// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IArbitrableV2, IArbitratorV2, IDisputeTemplateRegistry, IEvidenceModule} from "./KlerosInterfaces.sol";

/// @title LeashDispute
/// @notice Takes a disputed leash request to a Kleros v2 court.
///
/// The agent asks its owner for wider limits (a "leash request") on a public log, and each request
/// carries a promise anyone can check. The agent's side keeps a bond in this contract. A challenger
/// who says the agent broke the promise made in one request files a case here: the filing names the
/// request, carries the evidence, pays the court's fee and adds a deposit. The court answers one
/// question: did the agent keep the promise it made in that request?
///
///   - "Broke its promise" (ruling 2): the bond locked for the case and the deposit go to the challenger.
///   - "Kept its promise"  (ruling 1): the deposit goes to the agent's side and the bond is unlocked.
///     Jurors judge the record as it stood when the case was created, so the request stays open to a
///     new case about anything that happens later.
///   - Refuse to arbitrate (ruling 0, also a tie or no vote): the bond is unlocked and the deposit goes
///     back to the challenger. The court's fee was paid to the jurors and cannot come back.
///
/// rule() never sends money. It only records who is owed what, and each party collects with withdraw().
/// A ruling can therefore not be blocked by a recipient that refuses payment.
contract LeashDispute is IArbitrableV2 {
    // ---------- types ----------

    enum Outcome {
        None, // no such case
        Pending, // in court
        Kept, // ruling 1
        Broke, // ruling 2
        Refused // ruling 0, or any ruling outside the two choices
    }

    enum RequestState {
        Open, // may be challenged
        InCourt, // one case is running
        Broken // the court ruled "broke its promise"; final
    }

    struct Case {
        address challenger;
        Outcome outcome;
        uint64 filedAt;
        uint64 ruledAt;
        uint256 bond; // locked from the agent's side for this case
        uint256 deposit; // put up by the challenger
        uint256 arbitrationFee; // paid to the court at filing
        uint256 ruling; // the court's number, as delivered
        uint256 templateId; // the dispute template registered for this case
        bytes32 requestKey; // keccak256 of requestId
        string requestId; // the request's id on the agent's public log
    }

    struct Request {
        RequestState state;
        uint256 disputeId; // the latest case about this request (meaningful once state != Open or after a refusal)
    }

    // ---------- constants ----------

    uint256 public constant NUMBER_OF_CHOICES = 2;
    uint256 public constant RULING_KEPT = 1;
    uint256 public constant RULING_BROKE = 2;

    uint256 public constant MAX_REQUEST_ID_BYTES = 64;
    uint256 public constant MAX_REQUEST_URL_BYTES = 256;
    uint256 public constant MAX_PROMISE_BYTES = 1024;
    uint256 public constant MAX_EVIDENCE_BYTES = 8192;

    /// The court reads arbitrator extra data as three 32-byte words: court id, number of jurors,
    /// dispute kit id. Anything shorter than 64 bytes silently falls back to the general court.
    uint256 private constant EXTRA_DATA_BYTES = 96;

    /// An announced bond withdrawal must be made within this long after its wait ends. Without a limit,
    /// one old announcement would let the agent's side pull the bond at any later moment with no warning.
    uint256 public constant BOND_WITHDRAWAL_WINDOW = 1 days;

    // ---------- fixed at deployment ----------

    IArbitratorV2 public immutable arbitrator;
    IDisputeTemplateRegistry public immutable templateRegistry;
    IEvidenceModule public immutable evidenceModule;
    /// Receives a losing challenger's deposit and is the only account that may withdraw the bond.
    address public immutable agentSide;
    /// How much of the bond one case locks, and so what a winning challenger takes.
    uint256 public immutable bondPerCase;
    /// What a challenger puts at risk on top of the court's fee.
    uint256 public immutable challengerDeposit;
    /// How long the agent's side must wait between announcing a bond withdrawal and making it.
    uint256 public immutable bondWithdrawalDelay;

    bytes public arbitratorExtraData;
    /// The dispute template is templatePart[0] + requestId + templatePart[1] + requestUrl +
    /// templatePart[2] + promiseText + templatePart[3]. The parts are fixed text; only the three fields vary.
    string[4] public templatePart;
    string public templateDataMappings;

    // ---------- state ----------

    /// Bond that is not locked in a case.
    uint256 public freeBond;
    /// Bond locked in running cases.
    uint256 public lockedBond;
    /// Challenger deposits held for running cases.
    uint256 public lockedDeposits;
    /// Money each account may collect with withdraw().
    mapping(address => uint256) public owed;

    uint256 public pendingBondWithdrawal;
    uint256 public bondWithdrawalAvailableAt;

    /// Cases by the arbitrator's dispute id.
    mapping(uint256 => Case) public cases;
    /// Requests by keccak256 of the request id.
    mapping(bytes32 => Request) public requests;

    bool private locked;

    // ---------- events ----------

    event BondPosted(address indexed from, uint256 amount, uint256 freeBond);
    event BondWithdrawalAnnounced(uint256 amount, uint256 availableAt);
    event BondWithdrawn(uint256 amount, uint256 freeBond);
    event Challenged(
        uint256 indexed disputeId,
        bytes32 indexed requestKey,
        address indexed challenger,
        string requestId,
        uint256 templateId,
        uint256 arbitrationFee
    );
    /// The words of a filing, kept on record beside the case: the link, the quoted promise, the evidence.
    event FilingText(uint256 indexed disputeId, string requestUrl, string promiseText, string evidence);
    event CaseSettled(
        uint256 indexed disputeId, bytes32 indexed requestKey, Outcome outcome, uint256 toChallenger, uint256 toAgentSide
    );
    event Withdrawn(address indexed account, uint256 amount);

    // ---------- errors ----------

    error ZeroAddress();
    error ZeroAmount();
    error BadExtraData();
    error AgentSideOnly();
    error ArbitratorOnly();
    error UnknownDispute();
    error AlreadyRuled();
    error RequestInCourt();
    error RequestAlreadyBroken();
    error AnnouncementLapsed(uint256 lapsedAt);
    error BondTooLow(uint256 freeBond, uint256 needed);
    error Underpaid(uint256 sent, uint256 needed);
    /// field: 1 request id, 2 request url, 3 promise, 4 evidence.
    error BadField(uint8 field);
    error DisputeIdReused();
    error NothingAnnounced();
    error TooEarly(uint256 availableAt);
    error NothingOwed();
    error TransferFailed();
    error Reentered();

    // ---------- modifiers ----------

    modifier nonReentrant() {
        if (locked) revert Reentered();
        locked = true;
        _;
        locked = false;
    }

    modifier onlyAgentSide() {
        if (msg.sender != agentSide) revert AgentSideOnly();
        _;
    }

    // ---------- setup ----------

    constructor(
        IArbitratorV2 _arbitrator,
        IDisputeTemplateRegistry _templateRegistry,
        IEvidenceModule _evidenceModule,
        bytes memory _arbitratorExtraData,
        address _agentSide,
        uint256 _bondPerCase,
        uint256 _challengerDeposit,
        uint256 _bondWithdrawalDelay,
        string[4] memory _templatePart,
        string memory _templateDataMappings
    ) {
        if (
            address(_arbitrator) == address(0) || address(_templateRegistry) == address(0)
                || address(_evidenceModule) == address(0) || _agentSide == address(0)
        ) revert ZeroAddress();
        if (_arbitratorExtraData.length != EXTRA_DATA_BYTES) revert BadExtraData();
        if (_bondPerCase == 0 || _challengerDeposit == 0) revert ZeroAmount();

        arbitrator = _arbitrator;
        templateRegistry = _templateRegistry;
        evidenceModule = _evidenceModule;
        arbitratorExtraData = _arbitratorExtraData;
        agentSide = _agentSide;
        bondPerCase = _bondPerCase;
        challengerDeposit = _challengerDeposit;
        bondWithdrawalDelay = _bondWithdrawalDelay;
        templatePart = _templatePart;
        templateDataMappings = _templateDataMappings;
    }

    // ---------- the bond ----------

    /// @notice Adds to the agent's side's bond. Anyone may pay in; only the agent's side can take it out.
    function postBond() external payable {
        if (msg.value == 0) revert ZeroAmount();
        freeBond += msg.value;
        emit BondPosted(msg.sender, msg.value, freeBond);
    }

    /// @notice Announces that the agent's side wants `amount` of the bond back. The wait gives anyone
    /// with a complaint time to file before the bond shrinks. Announcing 0 cancels.
    function announceBondWithdrawal(uint256 amount) external onlyAgentSide {
        pendingBondWithdrawal = amount;
        bondWithdrawalAvailableAt = block.timestamp + bondWithdrawalDelay;
        emit BondWithdrawalAnnounced(amount, bondWithdrawalAvailableAt);
    }

    /// @notice Pays out an announced withdrawal after the wait, and within BOND_WITHDRAWAL_WINDOW of its
    /// end. Bond locked in a case never leaves this way: if cases filed during the wait took some of it,
    /// only what is still free is paid.
    function withdrawBond() external nonReentrant onlyAgentSide {
        uint256 amount = pendingBondWithdrawal;
        if (amount == 0) revert NothingAnnounced();
        if (block.timestamp < bondWithdrawalAvailableAt) revert TooEarly(bondWithdrawalAvailableAt);
        if (block.timestamp > bondWithdrawalAvailableAt + BOND_WITHDRAWAL_WINDOW) {
            revert AnnouncementLapsed(bondWithdrawalAvailableAt + BOND_WITHDRAWAL_WINDOW);
        }
        if (amount > freeBond) amount = freeBond;
        pendingBondWithdrawal = 0;
        freeBond -= amount;
        emit BondWithdrawn(amount, freeBond);
        _send(agentSide, amount);
    }

    // ---------- filing ----------

    /// @notice Files a case: did the agent keep the promise it made in this leash request?
    /// @param requestId The request's id on the agent's public log.
    /// @param requestUrl A link to the public record of the request (https only).
    /// @param promiseText The promise, quoted from that record. Jurors check the quote against the record.
    /// @param evidence The challenger's evidence, as the JSON the court's evidence module expects
    ///        ({"name": ..., "description": ...}), with links to public records.
    /// @dev Send at least arbitrationCost + challengerDeposit (see filingCost). Exactly the court's fee
    ///      is forwarded to the court; anything above what is needed is credited back for withdraw().
    /// @return disputeId The court's id for the new dispute.
    function challenge(
        string calldata requestId,
        string calldata requestUrl,
        string calldata promiseText,
        string calldata evidence
    ) external payable nonReentrant returns (uint256 disputeId) {
        _checkField(requestId, MAX_REQUEST_ID_BYTES, false, 1);
        _checkField(requestUrl, MAX_REQUEST_URL_BYTES, false, 2);
        if (!_startsWithHttps(requestUrl)) revert BadField(2);
        _checkField(promiseText, MAX_PROMISE_BYTES, true, 3);
        if (bytes(evidence).length == 0 || bytes(evidence).length > MAX_EVIDENCE_BYTES) revert BadField(4);

        bytes32 key = keccak256(bytes(requestId));
        uint256 fee = _takeFiling(key);
        uint256 templateId = _registerTemplate(requestId, requestUrl, promiseText);

        // Exactly the fee, never msg.value: the court turns every extra wei into extra jurors.
        disputeId = arbitrator.createDispute{value: fee}(NUMBER_OF_CHOICES, arbitratorExtraData);
        _recordCase(disputeId, key, requestId, templateId, fee);

        uint256 externalId = _externalDisputeId(key);
        emit DisputeRequest(arbitrator, disputeId, externalId, templateId, "");
        evidenceModule.submitEvidence(externalId, evidence);
        emit FilingText(disputeId, requestUrl, promiseText, evidence);
    }

    /// Checks that the request can be challenged and the payment covers it, then locks the bond and
    /// the deposit. Returns the court's fee as read in this call.
    function _takeFiling(bytes32 key) private returns (uint256 fee) {
        Request storage request = requests[key];
        if (request.state == RequestState.InCourt) revert RequestInCourt();
        if (request.state == RequestState.Broken) revert RequestAlreadyBroken();
        if (freeBond < bondPerCase) revert BondTooLow(freeBond, bondPerCase);

        // The fee is read in the same call that pays it: the court's governor can change it at any time.
        fee = arbitrator.arbitrationCost(arbitratorExtraData);
        uint256 needed = fee + challengerDeposit;
        if (msg.value < needed) revert Underpaid(msg.value, needed);

        freeBond -= bondPerCase;
        lockedBond += bondPerCase;
        lockedDeposits += challengerDeposit;
        request.state = RequestState.InCourt;
        if (msg.value > needed) owed[msg.sender] += msg.value - needed;
    }

    function _registerTemplate(string calldata requestId, string calldata requestUrl, string calldata promiseText)
        private
        returns (uint256)
    {
        return templateRegistry.setDisputeTemplate(
            "LeashDispute",
            string.concat(
                templatePart[0], requestId, templatePart[1], requestUrl, templatePart[2], promiseText, templatePart[3]
            ),
            templateDataMappings
        );
    }

    function _recordCase(uint256 disputeId, bytes32 key, string calldata requestId, uint256 templateId, uint256 fee)
        private
    {
        Case storage c = cases[disputeId];
        if (c.outcome != Outcome.None) revert DisputeIdReused();
        requests[key].disputeId = disputeId;
        c.challenger = msg.sender;
        c.outcome = Outcome.Pending;
        c.filedAt = uint64(block.timestamp);
        c.bond = bondPerCase;
        c.deposit = challengerDeposit;
        c.arbitrationFee = fee;
        c.templateId = templateId;
        c.requestKey = key;
        c.requestId = requestId;
        emit Challenged(disputeId, key, msg.sender, requestId, templateId, fee);
    }

    // ---------- the ruling ----------

    /// @notice Called by the court when the ruling is final. Records it and settles the case.
    /// @dev Reverts only for a wrong caller, an unknown dispute or a second ruling. A revert here would
    ///      leave the court unable to deliver its ruling, so no money is sent from this function.
    function rule(uint256 disputeId, uint256 ruling) external override {
        if (msg.sender != address(arbitrator)) revert ArbitratorOnly();
        Case storage c = cases[disputeId];
        if (c.outcome == Outcome.None) revert UnknownDispute();
        if (c.outcome != Outcome.Pending) revert AlreadyRuled();

        Request storage request = requests[c.requestKey];
        uint256 toChallenger;
        uint256 toAgentSide;

        lockedBond -= c.bond;
        lockedDeposits -= c.deposit;

        if (ruling == RULING_BROKE) {
            c.outcome = Outcome.Broke;
            request.state = RequestState.Broken;
            toChallenger = c.bond + c.deposit;
        } else if (ruling == RULING_KEPT) {
            // "Kept" speaks only for the time up to the filing. If it closed the request for good, one
            // early case, filed by anyone, would put every later breach out of a court's reach.
            c.outcome = Outcome.Kept;
            request.state = RequestState.Open;
            freeBond += c.bond;
            toAgentSide = c.deposit;
        } else {
            // 0 is "refuse to arbitrate", and also what a tie or a round with no votes produces. The
            // court cannot deliver a number above the two choices; if it ever did, nobody should lose
            // money over it. The request can be challenged again.
            c.outcome = Outcome.Refused;
            request.state = RequestState.Open;
            freeBond += c.bond;
            toChallenger = c.deposit;
        }

        c.ruling = ruling;
        c.ruledAt = uint64(block.timestamp);
        if (toChallenger != 0) owed[c.challenger] += toChallenger;
        if (toAgentSide != 0) owed[agentSide] += toAgentSide;

        emit Ruling(arbitrator, disputeId, ruling);
        emit CaseSettled(disputeId, c.requestKey, c.outcome, toChallenger, toAgentSide);
    }

    // ---------- collecting ----------

    /// @notice Sends the caller everything it is owed: winnings, refunds and overpayments.
    function withdraw() external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        emit Withdrawn(msg.sender, amount);
        _send(msg.sender, amount);
    }

    // ---------- views ----------

    /// @notice What a challenger must send right now: the court's current fee plus the deposit.
    function filingCost() external view returns (uint256 total, uint256 arbitrationFee, uint256 deposit) {
        arbitrationFee = arbitrator.arbitrationCost(arbitratorExtraData);
        deposit = challengerDeposit;
        total = arbitrationFee + deposit;
    }

    /// @notice The state of a request and the latest case about it.
    function requestStatus(string calldata requestId)
        external
        view
        returns (RequestState state, bool hasCase, uint256 disputeId)
    {
        Request storage request = requests[keccak256(bytes(requestId))];
        state = request.state;
        disputeId = request.disputeId;
        hasCase = cases[disputeId].requestKey == keccak256(bytes(requestId)) && cases[disputeId].outcome != Outcome.None;
    }

    /// @notice The evidence group for a request. The court shows every piece of evidence submitted to
    /// its evidence module under this number, so more can be added there by anyone during the case.
    /// It is a hash, not a counter: evidence groups are shared by all contracts that use the module.
    function externalDisputeId(string calldata requestId) external view returns (uint256) {
        return _externalDisputeId(keccak256(bytes(requestId)));
    }

    /// @notice True if `value` may be used as a request id, request url (both without spaces) or promise text (with spaces).
    function isPlainText(string calldata value, bool allowSpaces) external pure returns (bool) {
        return _isPlainText(bytes(value), allowSpaces);
    }

    // ---------- internals ----------

    function _externalDisputeId(bytes32 requestKey) private view returns (uint256) {
        return uint256(keccak256(abi.encode(block.chainid, address(this), requestKey)));
    }

    function _checkField(string calldata value, uint256 maxBytes, bool allowSpaces, uint8 field) private pure {
        bytes calldata b = bytes(value);
        if (b.length == 0 || b.length > maxBytes || !_isPlainText(b, allowSpaces)) revert BadField(field);
    }

    /// The three fields are placed inside a JSON string that the court's page first runs through a
    /// Mustache renderer and then parses. So they may hold printable ASCII only, without the characters
    /// that could end the string (" and \) or open a Mustache tag ({ and }).
    function _isPlainText(bytes calldata b, bool allowSpaces) private pure returns (bool) {
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 ch = b[i];
            if (ch < 0x20 || ch > 0x7e) return false;
            if (ch == 0x22 || ch == 0x5c || ch == 0x7b || ch == 0x7d) return false;
            if (ch == 0x20 && !allowSpaces) return false;
        }
        return true;
    }

    function _startsWithHttps(string calldata value) private pure returns (bool) {
        bytes calldata b = bytes(value);
        return b.length > 8 && keccak256(b[0:8]) == keccak256("https://");
    }

    function _send(address to, uint256 amount) private {
        if (amount == 0) return;
        // `to` is always the caller collecting its own money: msg.sender in withdraw(), agentSide in withdrawBond().
        // forge-lint: disable-next-line(arbitrary-send-eth)
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
