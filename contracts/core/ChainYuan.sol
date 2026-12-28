// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IAccessRegistryView {
    function isFrozen(address account) external view returns (bool);

    function isKyc(address account) external view returns (bool);
}

/**
 * @title ChainYuan（链元 CCY · 联盟结算币）
 * @notice 供应链金融联盟内的结算货币：1 CCY = 1 元虚拟购买力，发行以已登记储备为上限，
 *         回收即销毁；所有转账同时受成员层（冻结、KYC）与全局暂停开关约束。
 *
 * 会计口径：
 *   储备 reserveBalance  ≥  流通量 totalSupply
 *   流通量 totalSupply   =  totalIssued - totalBurned
 *
 * @dev 储备由管理员按托管账户余额登记，属于演示用的简化处理，未接入真实银行账户证明。
 */
contract ChainYuan {
    string public constant name = "Chain Yuan";
    string public constant symbol = "CCY";
    uint8 public constant decimals = 18;

    IAccessRegistryView public immutable registry;
    address public admin;
    address public reserveAccount;
    /// @notice 保证金托管合约地址；开启保护后任何回收路径不得销毁该地址余额
    address public custodyAccount;
    bool public custodyProtected;

    uint256 public totalSupply;
    uint256 public totalIssued;
    uint256 public totalBurned;
    uint256 public reserveBalance;

    bool public paused;
    bool public kycRequired;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed holder, address indexed spender, uint256 value);
    event Issued(address indexed to, uint256 amount, uint256 newSupply);
    event Redeemed(address indexed from, uint256 amount, uint256 newSupply);
    event ReserveUpdated(uint256 previousReserve, uint256 newReserve);
    event ReserveAccountUpdated(address indexed previousAccount, address indexed newAccount);
    event CustodyAccountUpdated(address indexed account, bool protected);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event KycRequirementUpdated(bool required);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);

    error NotAdmin();
    error ZeroAddress();
    error InsufficientBalance(uint256 available, uint256 required);
    error InsufficientAllowance(uint256 available, uint256 required);
    error InsufficientReserve(uint256 reserve, uint256 supply, uint256 requested);
    error ReserveBelowSupply(uint256 reserve, uint256 supply);
    error TokenPaused();
    error AccountIsFrozen(address account);
    error KycRequired(address account);
    error SameAdmin();
    error CustodyProtected(address account);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert TokenPaused();
        _;
    }

    constructor(address registryAddress, address reserveAccountAddress) {
        if (registryAddress == address(0) || reserveAccountAddress == address(0)) revert ZeroAddress();
        registry = IAccessRegistryView(registryAddress);
        reserveAccount = reserveAccountAddress;
        admin = msg.sender;
        kycRequired = true;
        emit AdminTransferred(address(0), msg.sender);
    }

    // ---------------------------------------------------------------
    // ERC20 基础
    // ---------------------------------------------------------------

    function transfer(address to, uint256 value) external whenNotPaused returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        if (spender == address(0)) revert ZeroAddress();
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external whenNotPaused returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < value) revert InsufficientAllowance(allowed, value);
            allowance[from][msg.sender] = allowed - value;
        }
        _transfer(from, to, value);
        return true;
    }

    // ---------------------------------------------------------------
    // 发行与回收
    // ---------------------------------------------------------------

    /// @notice 管理员按储备发行：发行后流通量不得超过已登记储备
    function issue(address to, uint256 amount) external onlyAdmin whenNotPaused returns (uint256) {
        if (to == address(0)) revert ZeroAddress();
        _requireReserve(amount);
        totalIssued += amount;
        _mint(to, amount);
        emit Issued(to, amount, totalSupply);
        return totalSupply;
    }

    /**
     * @notice 回收兑付：由持有人自行提交，或经持有人 ERC20 授权后代提交（法币由链下托管账户退出）
     * @dev 管理员不再能单方面销毁任意账户余额；保证金托管专户余额在开启保护后不可被回收。
     */
    function redeem(address from, uint256 amount) external whenNotPaused returns (uint256) {
        if (msg.sender != from) {
            uint256 allowed = allowance[from][msg.sender];
            if (allowed != type(uint256).max) {
                if (allowed < amount) revert InsufficientAllowance(allowed, amount);
                allowance[from][msg.sender] = allowed - amount;
            }
        }
        if (custodyProtected && from == custodyAccount) revert CustodyProtected(from);
        _burn(from, amount);
        totalBurned += amount;
        emit Redeemed(from, amount, totalSupply);
        return totalSupply;
    }

    /// @notice 登记法币储备；不得低于当前流通量，保证 1:1 兑付
    function setReserve(uint256 newReserve) external onlyAdmin {
        if (newReserve < totalSupply) revert ReserveBelowSupply(newReserve, totalSupply);
        emit ReserveUpdated(reserveBalance, newReserve);
        reserveBalance = newReserve;
    }

    function setReserveAccount(address newAccount) external onlyAdmin {
        if (newAccount == address(0)) revert ZeroAddress();
        emit ReserveAccountUpdated(reserveAccount, newAccount);
        reserveAccount = newAccount;
    }

    /// @notice 登记保证金托管专户并开启保护，防止回收操作侵占锁定保证金
    function setCustodyAccount(address newAccount) external onlyAdmin {
        if (newAccount == address(0)) revert ZeroAddress();
        custodyAccount = newAccount;
        custodyProtected = true;
        emit CustodyAccountUpdated(newAccount, true);
    }

    // ---------------------------------------------------------------
    // 风控开关
    // ---------------------------------------------------------------

    function pause() external onlyAdmin {
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyAdmin {
        paused = false;
        emit Unpaused(msg.sender);
    }

    function setKycRequired(bool required) external onlyAdmin {
        kycRequired = required;
        emit KycRequirementUpdated(required);
    }

    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        if (newAdmin == admin) revert SameAdmin();
        emit AdminTransferred(admin, newAdmin);
        admin = newAdmin;
    }

    // ---------------------------------------------------------------
    // 视图
    // ---------------------------------------------------------------

    function reserveSurplus() external view returns (uint256) {
        return reserveBalance > totalSupply ? reserveBalance - totalSupply : 0;
    }

    function reserveRatioBps() external view returns (uint256) {
        if (totalSupply == 0) return type(uint256).max;
        return (reserveBalance * 10_000) / totalSupply;
    }

    // ---------------------------------------------------------------
    // 内部实现
    // ---------------------------------------------------------------

    function _transfer(address from, address to, uint256 value) internal {
        if (to == address(0)) revert ZeroAddress();
        if (registry.isFrozen(from)) revert AccountIsFrozen(from);
        if (registry.isFrozen(to)) revert AccountIsFrozen(to);
        if (kycRequired && !registry.isKyc(to)) revert KycRequired(to);

        uint256 available = balanceOf[from];
        if (available < value) revert InsufficientBalance(available, value);
        unchecked {
            balanceOf[from] = available - value;
            balanceOf[to] += value;
        }
        emit Transfer(from, to, value);
    }

    function _mint(address to, uint256 value) internal {
        totalSupply += value;
        unchecked {
            balanceOf[to] += value;
        }
        emit Transfer(address(0), to, value);
    }

    function _burn(address from, uint256 value) internal {
        uint256 available = balanceOf[from];
        if (available < value) revert InsufficientBalance(available, value);
        unchecked {
            balanceOf[from] = available - value;
            totalSupply -= value;
        }
        emit Transfer(from, address(0), value);
    }

    function _requireReserve(uint256 amount) internal view {
        uint256 nextSupply = totalSupply + amount;
        if (nextSupply > reserveBalance) revert InsufficientReserve(reserveBalance, totalSupply, amount);
    }
}
