// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title Governor（多签 + 时间锁 · 第二期）
 * @notice 银行参数变更不再由单人决定：多签成员提案 → 达到阈值 → 延迟到期 → 执行。
 *         利率、备付率、授信政策、坏账核销都通过它调用，避免"管理员一键改规则"。
 *
 * @dev 时间锁从「审批达标」时起算，而非提案创建时：
 *      提案 → 审批达标 → 入队（记录 readyAt）→ 延迟到期 → 执行。
 *      这样成员在审批完成后仍有完整的审查 / 退出窗口。
 *      演示环境延迟设为 0～60 秒，生产建议 ≥ 24 小时。
 */
contract Governor {
    struct Proposal {
        address target;
        uint256 value;
        bytes data;
        uint64 eta;       // 审批达标后的最早可执行时间（未达标时为 0）
        uint64 readyAt;   // 入队时间 + delay
        uint256 approvals;
        bool queued;
        bool executed;
        bool cancelled;
    }

    address[] private _signers;
    mapping(address => bool) public isSigner;
    uint256 public threshold;
    uint256 public delay;
    uint256 public proposalCount;

    mapping(uint256 => Proposal) private _proposals;
    mapping(uint256 => mapping(address => bool)) public approvedBy;

    event SignerAdded(address indexed signer);
    event SignerRemoved(address indexed signer);
    event ThresholdUpdated(uint256 threshold);
    event DelayUpdated(uint256 delay);
    event Proposed(uint256 indexed proposalId, address indexed proposer, address indexed target, uint64 eta);
    event Approved(uint256 indexed proposalId, address indexed signer, uint256 approvals);
    event Queued(uint256 indexed proposalId, uint64 readyAt);
    event Dequeued(uint256 indexed proposalId);
    event Executed(uint256 indexed proposalId, address indexed target, bytes result);
    event Cancelled(uint256 indexed proposalId, address indexed by);
    event ApprovalsInvalidated(uint256 indexed proposalId, address indexed signer);

    error NotSigner();
    error InvalidInput();
    error AlreadyApproved();
    error NotEnoughApprovals(uint256 approvals, uint256 required);
    error TooEarly(uint256 eta);
    error AlreadyExecuted();
    error AlreadyCancelled();
    error CallFailed(bytes reason);

    modifier onlySigner() {
        if (!isSigner[msg.sender]) revert NotSigner();
        _;
    }

    constructor(address[] memory signers_, uint256 threshold_, uint256 delay_) {
        if (signers_.length == 0 || threshold_ == 0 || threshold_ > signers_.length) revert InvalidInput();
        for (uint256 i = 0; i < signers_.length; i++) {
            address signer = signers_[i];
            if (signer == address(0) || isSigner[signer]) revert InvalidInput();
            isSigner[signer] = true;
            _signers.push(signer);
            emit SignerAdded(signer);
        }
        threshold = threshold_;
        delay = delay_;
    }

    // ---------------------------------------------------------------
    // 提案与审批
    // ---------------------------------------------------------------

    function propose(address target, uint256 value, bytes calldata data)
        external
        onlySigner
        returns (uint256 proposalId)
    {
        if (target == address(0)) revert InvalidInput();
        proposalId = ++proposalCount;
        _proposals[proposalId] = Proposal({
            target: target,
            value: value,
            data: data,
            eta: 0,
            readyAt: 0,
            approvals: 0,
            queued: false,
            executed: false,
            cancelled: false
        });
        emit Proposed(proposalId, msg.sender, target, 0);
    }

    function approve(uint256 proposalId) external onlySigner {
        Proposal storage proposal = _proposals[proposalId];
        if (proposal.target == address(0)) revert InvalidInput();
        if (proposal.executed) revert AlreadyExecuted();
        if (proposal.cancelled) revert AlreadyCancelled();
        if (approvedBy[proposalId][msg.sender]) revert AlreadyApproved();

        approvedBy[proposalId][msg.sender] = true;
        proposal.approvals += 1;
        emit Approved(proposalId, msg.sender, proposal.approvals);

        // 审批达标后才开始时间锁计时，给成员提供审批通过后的审查 / 退出窗口
        if (!proposal.queued && proposal.approvals >= threshold) {
            proposal.queued = true;
            proposal.readyAt = uint64(block.timestamp + delay);
            proposal.eta = proposal.readyAt;
            emit Queued(proposalId, proposal.readyAt);
        }
    }

    function execute(uint256 proposalId) external onlySigner returns (bytes memory result) {
        Proposal storage proposal = _proposals[proposalId];
        if (proposal.target == address(0)) revert InvalidInput();
        if (proposal.executed) revert AlreadyExecuted();
        if (proposal.cancelled) revert AlreadyCancelled();
        if (!proposal.queued || proposal.approvals < threshold) {
            revert NotEnoughApprovals(proposal.approvals, threshold);
        }
        if (block.timestamp < proposal.readyAt) revert TooEarly(proposal.readyAt);

        proposal.executed = true;
        (bool ok, bytes memory ret) = proposal.target.call{value: proposal.value}(proposal.data);
        if (!ok) revert CallFailed(ret);
        emit Executed(proposalId, proposal.target, ret);
        return ret;
    }

    function cancel(uint256 proposalId) external onlySigner {
        Proposal storage proposal = _proposals[proposalId];
        if (proposal.executed) revert AlreadyExecuted();
        if (proposal.cancelled) revert AlreadyCancelled();
        proposal.cancelled = true;
        emit Cancelled(proposalId, msg.sender);
    }

    // ---------------------------------------------------------------
    // 治理成员管理（需多签通过后由自身调用）
    // ---------------------------------------------------------------

    function addSigner(address signer) external {
        if (msg.sender != address(this)) revert NotSigner();
        if (signer == address(0) || isSigner[signer]) revert InvalidInput();
        isSigner[signer] = true;
        _signers.push(signer);
        emit SignerAdded(signer);
        _reconcileQueuedProposals(threshold);
    }

    function removeSigner(address signer) external {
        if (msg.sender != address(this)) revert NotSigner();
        _removeSignerInternal(signer);
        // 不变量：签名人集合与阈值同步收敛，避免移除签名人后阈值 > 人数导致治理永久锁死
        if (threshold > _signers.length) {
            threshold = _signers.length;
            emit ThresholdUpdated(threshold);
        }
        _reconcileQueuedProposals(threshold);
    }

    /**
     * @notice 原子变更签名人集合与阈值（均由多签提案触发）
     * @dev 先加后减，保证过程中始终满足 1 <= threshold <= signerCount；
     *      被移除签名人在未执行提案中的历史票自动作废，防止已退出成员仍影响决议。
     */
    function updateGovernance(
        address[] calldata signersToAdd,
        address[] calldata signersToRemove,
        uint256 newThreshold
    ) external {
        if (msg.sender != address(this)) revert NotSigner();
        uint256 nextCount = _signers.length + signersToAdd.length - signersToRemove.length;
        if (nextCount == 0 || newThreshold == 0 || newThreshold > nextCount) revert InvalidInput();

        for (uint256 i = 0; i < signersToAdd.length; i++) {
            address signer = signersToAdd[i];
            if (signer == address(0) || isSigner[signer]) revert InvalidInput();
            isSigner[signer] = true;
            _signers.push(signer);
            emit SignerAdded(signer);
        }
        for (uint256 i = 0; i < signersToRemove.length; i++) {
            _removeSignerInternal(signersToRemove[i]);
        }
        threshold = newThreshold;
        emit ThresholdUpdated(newThreshold);
        _reconcileQueuedProposals(threshold);
    }

    function setThreshold(uint256 newThreshold) external {
        if (msg.sender != address(this)) revert NotSigner();
        if (newThreshold == 0 || newThreshold > _signers.length) revert InvalidInput();
        threshold = newThreshold;
        emit ThresholdUpdated(newThreshold);
        _reconcileQueuedProposals(threshold);
    }

    function _removeSignerInternal(address signer) internal {
        if (!isSigner[signer] || _signers.length <= 1) revert InvalidInput();
        isSigner[signer] = false;
        for (uint256 i = 0; i < _signers.length; i++) {
            if (_signers[i] == signer) {
                _signers[i] = _signers[_signers.length - 1];
                _signers.pop();
                break;
            }
        }
        _invalidateApprovals(signer);
        emit SignerRemoved(signer);
    }

    function _invalidateApprovals(address signer) internal {
        for (uint256 id = 1; id <= proposalCount; id++) {
            Proposal storage proposal = _proposals[id];
            if (proposal.executed || proposal.cancelled || !approvedBy[id][signer]) continue;
            approvedBy[id][signer] = false;
            proposal.approvals -= 1;
            emit ApprovalsInvalidated(id, signer);
        }
    }

    function _reconcileQueuedProposals(uint256 effectiveThreshold) internal {
        for (uint256 id = 1; id <= proposalCount; id++) {
            Proposal storage proposal = _proposals[id];
            if (proposal.queued && !proposal.executed && !proposal.cancelled && proposal.approvals < effectiveThreshold) {
                proposal.queued = false;
                proposal.readyAt = 0;
                proposal.eta = 0;
                emit Dequeued(id);
            }
        }
    }

    function setDelay(uint256 newDelay) external {
        if (msg.sender != address(this)) revert NotSigner();
        if (newDelay > 30 days) revert InvalidInput();
        delay = newDelay;
        emit DelayUpdated(newDelay);
    }

    // ---------------------------------------------------------------
    // 查询
    // ---------------------------------------------------------------

    function signers() external view returns (address[] memory) {
        return _signers;
    }

    function signerCount() external view returns (uint256) {
        return _signers.length;
    }

    function proposalOf(uint256 proposalId) external view returns (Proposal memory) {
        return _proposals[proposalId];
    }

    receive() external payable {}
}
