// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title AccessRegistry（联盟成员与身份层）
 * @notice 供应链金融联盟的成员名册：谁可以确权、谁可以持有凭证、谁可以贴现、谁可以监管。
 *         核心合约在每次动作前都向本合约查询角色、KYC 与冻结状态，避免身份逻辑散落各处。
 *
 * 角色：
 *   0 None（合约账户/未开户）
 *   1 Supplier（供应商，可持有、拆分、转让、申请贴现）
 *   2 CoreEnterprise（核心企业，可确权应付账款、到期付款）
 *   3 Bank（银行/保理商，可贴现买入凭证）
 *   4 Regulator（监管方，只读观察）
 *   5 Risk（风控，可冻结账户、参与多签治理）
 *   6 Auditor（审计，参与多签治理）
 *   7 Admin（联盟管理员，可开户、KYC、解冻）
 *
 * @dev 仅用于教学演示：成员身份与 KYC 由管理员模拟登记，不对接真实营业执照或征信系统。
 */
contract AccessRegistry {
    uint8 public constant ROLE_NONE = 0;
    uint8 public constant ROLE_SUPPLIER = 1;
    uint8 public constant ROLE_CORE = 2;
    uint8 public constant ROLE_BANK = 3;
    uint8 public constant ROLE_REGULATOR = 4;
    uint8 public constant ROLE_RISK = 5;
    uint8 public constant ROLE_AUDITOR = 6;
    uint8 public constant ROLE_ADMIN = 7;

    struct Member {
        uint8 role;
        bool kyc;
        bool frozen;
        uint64 openedAt;
    }

    address public admin;
    uint256 public memberCount;
    mapping(address => Member) private _members;

    event MemberOpened(address indexed account, uint8 role, bool kyc);
    event RoleUpdated(address indexed account, uint8 previousRole, uint8 newRole);
    event KycUpdated(address indexed account, bool kyc);
    event Frozen(address indexed account, address indexed by);
    event Unfrozen(address indexed account, address indexed by);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);

    error NotAdmin();
    error NotRiskOrAdmin();
    error ZeroAddress();
    error AlreadyOpened(address account);
    error NotOpened(address account);
    error InvalidRole();
    error SameAdmin();

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    /**
     * @dev 冻结权限必须由显式角色集合判定，不能用 role >= ROLE_RISK 推导：
     *      审计（6）虽然编号大于风控（5），但不应拥有冻结他人资产的权限。
     */
    modifier onlyRiskOrAdmin() {
        uint8 role = _members[msg.sender].role;
        if (_members[msg.sender].openedAt == 0 || (role != ROLE_RISK && role != ROLE_ADMIN)) {
            revert NotRiskOrAdmin();
        }
        _;
    }

    constructor() {
        admin = msg.sender;
        _members[msg.sender] = Member({
            role: ROLE_ADMIN,
            kyc: true,
            frozen: false,
            openedAt: uint64(block.timestamp)
        });
        memberCount = 1;
        emit MemberOpened(msg.sender, ROLE_ADMIN, true);
    }

    // ---------------------------------------------------------------
    // 联盟成员管理
    // ---------------------------------------------------------------

    /// @notice 开立联盟成员账户：角色 + KYC 状态一次登记
    function openAccount(address account, uint8 role, bool kyc) external onlyAdmin {
        if (account == address(0)) revert ZeroAddress();
        if (role > ROLE_ADMIN) revert InvalidRole();
        if (_members[account].openedAt != 0) revert AlreadyOpened(account);
        _members[account] = Member({
            role: role,
            kyc: kyc,
            frozen: false,
            openedAt: uint64(block.timestamp)
        });
        memberCount += 1;
        emit MemberOpened(account, role, kyc);
    }

    /// @notice 调整成员角色（例如供应商升级为核心企业），需管理员操作
    function setRole(address account, uint8 role) external onlyAdmin {
        if (role > ROLE_ADMIN) revert InvalidRole();
        Member storage member = _members[account];
        if (member.openedAt == 0) revert NotOpened(account);
        uint8 previous = member.role;
        member.role = role;
        emit RoleUpdated(account, previous, role);
    }

    function setKyc(address account, bool kyc) external onlyAdmin {
        Member storage member = _members[account];
        if (member.openedAt == 0) revert NotOpened(account);
        member.kyc = kyc;
        emit KycUpdated(account, kyc);
    }

    /// @notice 风控或管理员冻结账户；冻结后该账户的链上动作全部被拦截
    function freeze(address account) external onlyRiskOrAdmin {
        Member storage member = _members[account];
        if (member.openedAt == 0) revert NotOpened(account);
        member.frozen = true;
        emit Frozen(account, msg.sender);
    }

    function unfreeze(address account) external onlyAdmin {
        Member storage member = _members[account];
        if (member.openedAt == 0) revert NotOpened(account);
        member.frozen = false;
        emit Unfrozen(account, msg.sender);
    }

    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        if (newAdmin == admin) revert SameAdmin();
        emit AdminTransferred(admin, newAdmin);
        admin = newAdmin;
    }

    // ---------------------------------------------------------------
    // 查询
    // ---------------------------------------------------------------

    function roleOf(address account) external view returns (uint8) {
        return _members[account].role;
    }

    function isKyc(address account) external view returns (bool) {
        return _members[account].kyc;
    }

    function isFrozen(address account) external view returns (bool) {
        return _members[account].frozen;
    }

    function isOpened(address account) external view returns (bool) {
        return _members[account].openedAt != 0;
    }

    function isRole(address account, uint8 role) external view returns (bool) {
        return _members[account].openedAt != 0 && _members[account].role == role;
    }

    /// @notice 仅用于兼容查询；合约鉴权一律使用显式角色集合，不再依赖此函数
    function hasAtLeastRole(address account, uint8 role) external view returns (bool) {
        return _hasAtLeast(account, role);
    }

    /// @notice 是否具备冻结 / 解冻权限（仅风控与管理员）
    function canFreeze(address account) external view returns (bool) {
        Member storage member = _members[account];
        if (member.openedAt == 0) return false;
        return member.role == ROLE_RISK || member.role == ROLE_ADMIN;
    }

    /// @notice 是否具备成员准入、KYC 与角色管理权限（仅管理员）
    function canManageMembers(address account) external view returns (bool) {
        return _members[account].openedAt != 0 && _members[account].role == ROLE_ADMIN;
    }

    function memberOf(address account)
        external
        view
        returns (uint8 role, bool kyc, bool frozen, uint64 openedAt)
    {
        Member storage member = _members[account];
        return (member.role, member.kyc, member.frozen, member.openedAt);
    }

    function _hasAtLeast(address account, uint8 role) internal view returns (bool) {
        return _members[account].openedAt != 0 && _members[account].role >= role;
    }
}
