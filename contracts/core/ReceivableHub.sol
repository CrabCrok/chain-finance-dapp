// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IMemberRegistry {
    function roleOf(address account) external view returns (uint8);

    function isKyc(address account) external view returns (bool);

    function isFrozen(address account) external view returns (bool);

    function isOpened(address account) external view returns (bool);
}

interface ISettlementToken {
    function transfer(address to, uint256 value) external returns (bool);

    function transferFrom(address from, address to, uint256 value) external returns (bool);

    function allowance(address owner, address spender) external view returns (uint256);

    function paused() external view returns (bool);
}

/**
 * @title ReceivableHub（多级应收账款确权与流转）
 * @notice 供应链金融的资产端核心：
 *         1) 核心企业对应付账款确权，生成可拆分、可流转的应收凭证；
 *         2) 供应商把凭证拆分转让给上游多级供应商；
 *         3) 银行/保理商按剩余期限与核心企业风险定价贴现买入；
 *         4) 到期由核心企业兑付；违约时以保证金先行赔付，剩余记损失。
 *
 * 为什么必须"共同账本"：
 *   - 核心企业不能当账本：它有动机隐藏负债、拖延确权，自己记的账银行不信；
 *   - 银行不能当账本：核心企业不会把全部应付数据交给某一家银行，银行之间也互不信任；
 *   - 平台运营方不能当账本：它可能伪造贸易背景、重复登记，参与方无法独立验证。
 *   凭证的唯一编号、持有人、状态与每一手转让记录都在链上，任何一方都不能单方面改写，
 *   这是"重复融资"和"确权纠纷"在技术上被排除的前提。
 *
 * 会计口径：
 *   累计确权 totalConfirmed = 未到期余额 outstanding + 累计结清 totalSettled + 累计违约 totalDefaulted
 *   保证金锁定 totalGuaranteeLocked = 所有未结清凭证的 guarantee 之和
 *   银行贴现收益 totalDiscountFee = Σ(面值 - 贴现款)
 */
contract ReceivableHub {
    uint8 public constant ROLE_SUPPLIER = 1;
    uint8 public constant ROLE_CORE = 2;
    uint8 public constant ROLE_BANK = 3;

    uint8 public constant STATUS_ACTIVE = 0;
    uint8 public constant STATUS_DISCOUNTED = 1;
    uint8 public constant STATUS_SETTLED = 2;
    uint8 public constant STATUS_DEFAULTED = 3;
    /// @notice 核心企业已付款、但持有人被冻结 / KYC 失效，资金暂存隔离托管，债权归属不变
    uint8 public constant STATUS_HELD = 4;

    uint256 public constant BPS = 10_000;
    uint256 public constant YEAR = 365 days;

    struct Voucher {
        uint256 id;
        address coreEnterprise;
        address holder;
        uint256 amount;
        uint256 guarantee;
        uint64 maturity;
        uint64 createdAt;
        uint64 settledAt;
        uint8 status;
        bytes32 tradeHash;
        uint256 parentId; // 拆分 / 贴现分拆生成的子凭证指向源凭证；根凭证为 0
    }

    /**
     * @notice 持有人发起的一次性贴现订单：
     *         银行只能按订单指定的凭证、金额、银行和最低实收执行，不能单方面发起贴现。
     */
    struct DiscountOrder {
        uint256 id;
        uint256 voucherId;
        address holder;
        address bank;
        uint256 amount;
        uint256 minProceeds;
        uint64 deadline;
        bool used;
        bool cancelled;
    }

    IMemberRegistry public immutable registry;
    ISettlementToken public immutable token;
    address public governor;

    /// @notice 确权时核心企业需锁定的保证金比例（默认 20%）
    uint256 public guaranteeRatioBps = 2_000;
    /// @notice 到期后的宽限期，宽限期内仍可尝试付款，过后才可判定违约
    uint256 public gracePeriod = 7 days;
    /// @notice 单笔应收账款的最高剩余期限
    uint256 public maxTenor = 365 days;

    uint256 public voucherCount;
    mapping(uint256 => Voucher) private _vouchers;
    /// @notice (核心企业, 发票/应收明细唯一编号) 去重，防止同一基础应收被重复确权
    mapping(address => mapping(bytes32 => bool)) public usedTradeHash;
    uint256 public discountOrderCount;
    mapping(uint256 => DiscountOrder) private _discountOrders;
    /// @notice 冻结 / KYC 失效期间隔离托管的待领取款，仍归属原持有人
    mapping(address => uint256) public claimableBalance;
    mapping(address => uint256) public coreOutstanding;
    mapping(address => uint256) public creditLimit;
    /// @notice 各核心企业的年化贴现率（万分比）
    mapping(address => uint256) public discountRateBps;

    uint256 public totalConfirmed;
    uint256 public totalTransferred;
    uint256 public totalDiscounted;
    uint256 public totalDiscountProceeds;
    uint256 public totalDiscountFee;
    uint256 public totalSettled;
    uint256 public totalDefaulted;
    uint256 public totalGuaranteePaid;
    uint256 public totalLoss;
    uint256 public totalGuaranteeLocked;

    bool private _entered;

    event ReceivableConfirmed(
        uint256 indexed voucherId,
        address indexed coreEnterprise,
        address indexed supplier,
        uint256 amount,
        uint64 maturity,
        bytes32 tradeHash,
        uint256 guarantee
    );
    event VoucherTransferred(
        uint256 indexed voucherId,
        address indexed from,
        address indexed to,
        uint256 amount,
        uint256 newVoucherId
    );
    event DiscountRequested(
        uint256 indexed orderId,
        uint256 indexed voucherId,
        address indexed holder,
        address bank,
        uint256 amount,
        uint256 minProceeds,
        uint64 deadline
    );
    event DiscountRequestCancelled(uint256 indexed orderId, address indexed holder);
    event VoucherDiscounted(
        uint256 indexed voucherId,
        address indexed bank,
        uint256 amount,
        uint256 proceeds,
        uint256 fee,
        uint256 rateBps,
        uint256 orderId
    );
    event VoucherSettled(
        uint256 indexed voucherId,
        address indexed coreEnterprise,
        address indexed holder,
        uint256 amount,
        uint256 guaranteeReleased
    );
    event VoucherDefaulted(
        uint256 indexed voucherId,
        address indexed coreEnterprise,
        address indexed holder,
        uint256 guaranteePaid,
        uint256 loss
    );
    event VoucherHeld(
        uint256 indexed voucherId,
        address indexed coreEnterprise,
        address indexed holder,
        uint256 amount,
        uint256 guaranteeReleased
    );
    event WithheldClaimed(address indexed holder, uint256 amount);
    event GovernorUpdated(address indexed previousGovernor, address indexed newGovernor);
    event ParamsUpdated(uint256 guaranteeRatioBps, uint256 gracePeriod, uint256 maxTenor);
    event CreditLimitUpdated(address indexed coreEnterprise, uint256 limit);
    event DiscountRateUpdated(address indexed coreEnterprise, uint256 rateBps);

    error ZeroAddress();
    error NotGovernor();
    error RoleMismatch(uint8 expected);
    error KycRequired(address account);
    error AccountFrozen(address account);
    error VoucherNotFound();
    error InvalidStatus();
    error NotHolder();
    error InvalidAmount();
    error InvalidMaturity();
    error TenorTooLong();
    error InvalidTradeHash();
    error CreditLimitExceeded(uint256 limit, uint256 current, uint256 requested);
    error GuaranteeTransferFailed();
    error PaymentFailed();
    error CoreRestricted(address coreEnterprise);
    error CoreApprovalInsufficient(address coreEnterprise);
    error VoucherMatured();
    error NotMatured();
    error RateNotSet(address coreEnterprise);
    error SelfTransfer();
    error SelfDiscount();
    error Reentrancy();
    error InvalidParams();
    error TradeHashUsed(bytes32 tradeHash);
    error OrderNotFound();
    error OrderNotHolder();
    error OrderBankMismatch(address expected, address actual);
    error OrderExpired(uint64 deadline);
    error OrderUsed();
    error OrderCancelled();
    error MinProceedsNotMet(uint256 proceeds, uint256 minProceeds);
    error NoClaimableBalance();
    error HolderBlocked(address holder);

    modifier onlyGovernor() {
        if (msg.sender != governor) revert NotGovernor();
        _;
    }

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    constructor(address registryAddress, address tokenAddress) {
        if (registryAddress == address(0) || tokenAddress == address(0)) revert ZeroAddress();
        registry = IMemberRegistry(registryAddress);
        token = ISettlementToken(tokenAddress);
        governor = msg.sender;
    }

    // ---------------------------------------------------------------
    // 治理参数
    // ---------------------------------------------------------------

    function setGovernor(address newGovernor) external onlyGovernor {
        if (newGovernor == address(0)) revert ZeroAddress();
        emit GovernorUpdated(governor, newGovernor);
        governor = newGovernor;
    }

    function setParams(uint256 newGuaranteeRatioBps, uint256 newGracePeriod, uint256 newMaxTenor)
        external
        onlyGovernor
    {
        if (newGuaranteeRatioBps > 5_000) revert InvalidParams();
        if (newGracePeriod > 30 days) revert InvalidParams();
        if (newMaxTenor < 1 days || newMaxTenor > 730 days) revert InvalidParams();
        guaranteeRatioBps = newGuaranteeRatioBps;
        gracePeriod = newGracePeriod;
        maxTenor = newMaxTenor;
        emit ParamsUpdated(newGuaranteeRatioBps, newGracePeriod, newMaxTenor);
    }

    function setCreditLimit(address coreEnterprise, uint256 limit) external onlyGovernor {
        if (coreEnterprise == address(0)) revert ZeroAddress();
        if (registry.roleOf(coreEnterprise) != ROLE_CORE) revert RoleMismatch(ROLE_CORE);
        creditLimit[coreEnterprise] = limit;
        emit CreditLimitUpdated(coreEnterprise, limit);
    }

    function setDiscountRate(address coreEnterprise, uint256 rateBps) external onlyGovernor {
        if (coreEnterprise == address(0)) revert ZeroAddress();
        if (registry.roleOf(coreEnterprise) != ROLE_CORE) revert RoleMismatch(ROLE_CORE);
        if (rateBps > 3_000) revert InvalidParams();
        discountRateBps[coreEnterprise] = rateBps;
        emit DiscountRateUpdated(coreEnterprise, rateBps);
    }

    // ---------------------------------------------------------------
    // 1. 核心企业确权
    // ---------------------------------------------------------------

    /**
     * @notice 核心企业确认一笔应付账款，生成可流转的应收凭证
     * @param supplier 一级供应商（凭证初始持有人）
     * @param amount 应收账款面值（CCY）
     * @param maturity 到期时间戳
     * @param tradeHash 发票 / 应收明细级业务唯一编号哈希（同一核心企业下不可重复确权）
     */
    function confirmReceivable(address supplier, uint256 amount, uint64 maturity, bytes32 tradeHash)
        external
        nonReentrant
        returns (uint256 voucherId)
    {
        _requireActive(msg.sender, ROLE_CORE);
        if (supplier == address(0)) revert ZeroAddress();
        if (supplier == msg.sender) revert SelfTransfer();
        _requireActive(supplier, ROLE_SUPPLIER);
        if (amount == 0) revert InvalidAmount();
        if (tradeHash == bytes32(0)) revert InvalidTradeHash();
        if (usedTradeHash[msg.sender][tradeHash]) revert TradeHashUsed(tradeHash);
        if (uint256(maturity) <= block.timestamp) revert InvalidMaturity();
        if (uint256(maturity) > block.timestamp + maxTenor) revert TenorTooLong();

        uint256 nextOutstanding = coreOutstanding[msg.sender] + amount;
        if (nextOutstanding > creditLimit[msg.sender]) {
            revert CreditLimitExceeded(creditLimit[msg.sender], coreOutstanding[msg.sender], amount);
        }

        uint256 guarantee = (amount * guaranteeRatioBps) / BPS;
        if (guarantee > 0) {
            if (!token.transferFrom(msg.sender, address(this), guarantee)) revert GuaranteeTransferFailed();
        }

        usedTradeHash[msg.sender][tradeHash] = true;
        voucherId = ++voucherCount;
        _vouchers[voucherId] = Voucher({
            id: voucherId,
            coreEnterprise: msg.sender,
            holder: supplier,
            amount: amount,
            guarantee: guarantee,
            maturity: maturity,
            createdAt: uint64(block.timestamp),
            settledAt: 0,
            status: STATUS_ACTIVE,
            tradeHash: tradeHash,
            parentId: 0
        });

        coreOutstanding[msg.sender] = nextOutstanding;
        totalConfirmed += amount;
        totalGuaranteeLocked += guarantee;

        emit ReceivableConfirmed(voucherId, msg.sender, supplier, amount, maturity, tradeHash, guarantee);
    }

    // ---------------------------------------------------------------
    // 2. 供应商拆分 / 转让
    // ---------------------------------------------------------------

    /**
     * @notice 凭证持有人把凭证的全部或部分转让给另一家供应商（多级流转）
     * @dev 部分转让会生成一张新凭证（newVoucherId），原凭证面值与保证金按比例缩减
     */
    function transferVoucher(uint256 voucherId, address to, uint256 amount)
        external
        nonReentrant
        returns (uint256 newVoucherId)
    {
        Voucher storage voucher = _vouchers[voucherId];
        if (voucher.id == 0) revert VoucherNotFound();
        if (voucher.status != STATUS_ACTIVE) revert InvalidStatus();
        if (msg.sender != voucher.holder) revert NotHolder();
        // 转出方同样必须处于开户、KYC 通过、未冻结且角色为供应商的状态
        _requireActive(msg.sender, ROLE_SUPPLIER);
        // 已到期的凭证不允许再流转：此时核心企业能否兑付已经明朗，
        // 若仍可转让，原持有人可在违约前把风险转嫁给上游供应商。
        if (block.timestamp >= voucher.maturity) revert VoucherMatured();
        if (amount == 0 || amount > voucher.amount) revert InvalidAmount();
        if (to == address(0)) revert ZeroAddress();
        if (to == msg.sender) revert SelfTransfer();
        _requireActive(to, ROLE_SUPPLIER);

        if (amount == voucher.amount) {
            voucher.holder = to;
            newVoucherId = 0;
        } else {
            uint256 movedGuarantee = (voucher.guarantee * amount) / voucher.amount;
            voucher.amount -= amount;
            voucher.guarantee -= movedGuarantee;
            newVoucherId = ++voucherCount;
            _vouchers[newVoucherId] = Voucher({
                id: newVoucherId,
                coreEnterprise: voucher.coreEnterprise,
                holder: to,
                amount: amount,
                guarantee: movedGuarantee,
                maturity: voucher.maturity,
                createdAt: uint64(block.timestamp),
                settledAt: 0,
                status: STATUS_ACTIVE,
                tradeHash: voucher.tradeHash,
                parentId: voucherId
            });
        }

        totalTransferred += amount;
        emit VoucherTransferred(voucherId, msg.sender, to, amount, newVoucherId);
    }

    // ---------------------------------------------------------------
    // 3. 持有人发起贴现申请 → 银行凭订单执行
    // ---------------------------------------------------------------

    /**
     * @notice 凭证持有人发起一次性贴现申请，指定银行、金额、最低实收与截止时间
     * @dev 未经持有人授权，银行无法自行发起贴现；订单与当前持有人、凭证状态绑定。
     */
    function requestDiscount(
        uint256 voucherId,
        address bank,
        uint256 amount,
        uint256 minProceeds,
        uint64 deadline
    ) external nonReentrant returns (uint256 orderId) {
        Voucher storage voucher = _vouchers[voucherId];
        if (voucher.id == 0) revert VoucherNotFound();
        if (voucher.status != STATUS_ACTIVE) revert InvalidStatus();
        _requireActive(msg.sender, ROLE_SUPPLIER);
        if (msg.sender != voucher.holder) revert NotHolder();
        _requireActive(bank, ROLE_BANK);
        if (amount == 0 || amount > voucher.amount) revert InvalidAmount();
        if (block.timestamp >= voucher.maturity) revert VoucherMatured();
        if (uint256(deadline) <= block.timestamp) revert OrderExpired(deadline);

        uint256 rate = discountRateBps[voucher.coreEnterprise];
        if (rate == 0) revert RateNotSet(voucher.coreEnterprise);
        uint256 fee = (amount * rate * (uint256(voucher.maturity) - block.timestamp)) / (BPS * YEAR);
        uint256 proceeds = amount > fee ? amount - fee : 0;
        if (proceeds < minProceeds) revert MinProceedsNotMet(proceeds, minProceeds);

        orderId = ++discountOrderCount;
        _discountOrders[orderId] = DiscountOrder({
            id: orderId,
            voucherId: voucherId,
            holder: msg.sender,
            bank: bank,
            amount: amount,
            minProceeds: minProceeds,
            deadline: deadline,
            used: false,
            cancelled: false
        });
        emit DiscountRequested(orderId, voucherId, msg.sender, bank, amount, minProceeds, deadline);
    }

    /// @notice 持有人撤销尚未成交的贴现申请
    function cancelDiscountRequest(uint256 orderId) external nonReentrant {
        DiscountOrder storage order = _discountOrders[orderId];
        if (order.id == 0) revert OrderNotFound();
        if (msg.sender != order.holder) revert OrderNotHolder();
        if (order.used) revert OrderUsed();
        if (order.cancelled) revert OrderCancelled();
        order.cancelled = true;
        emit DiscountRequestCancelled(orderId, msg.sender);
    }

    /**
     * @notice 银行按持有人签署的订单贴现买入凭证（可部分贴现）
     * @dev 逐项校验订单持有人、指定银行、金额、最低实收、有效期与凭证当前状态；
     *      贴现款 = 面值 - 面值 × 年化贴现率 × 剩余时间 / 一年
     */
    function discountVoucher(uint256 orderId) external nonReentrant returns (uint256 newVoucherId) {
        DiscountOrder storage order = _discountOrders[orderId];
        if (order.id == 0) revert OrderNotFound();
        if (order.used) revert OrderUsed();
        if (order.cancelled) revert OrderCancelled();
        if (msg.sender != order.bank) revert OrderBankMismatch(order.bank, msg.sender);
        if (block.timestamp > order.deadline) revert OrderExpired(order.deadline);

        Voucher storage voucher = _vouchers[order.voucherId];
        if (voucher.id == 0) revert VoucherNotFound();
        if (voucher.status != STATUS_ACTIVE) revert InvalidStatus();
        _requireActive(msg.sender, ROLE_BANK);
        _requireActive(order.holder, ROLE_SUPPLIER);
        if (voucher.holder != order.holder) revert NotHolder();
        if (order.amount == 0 || order.amount > voucher.amount) revert InvalidAmount();
        if (block.timestamp >= voucher.maturity) revert VoucherMatured();

        uint256 rate = discountRateBps[voucher.coreEnterprise];
        if (rate == 0) revert RateNotSet(voucher.coreEnterprise);
        uint256 secondsLeft = uint256(voucher.maturity) - block.timestamp;
        uint256 fee = (order.amount * rate * secondsLeft) / (BPS * YEAR);
        if (fee >= order.amount) revert InvalidAmount();
        uint256 proceeds = order.amount - fee;
        if (proceeds < order.minProceeds) revert MinProceedsNotMet(proceeds, order.minProceeds);

        if (!token.transferFrom(msg.sender, voucher.holder, proceeds)) revert PaymentFailed();
        order.used = true;

        if (order.amount == voucher.amount) {
            voucher.holder = msg.sender;
            voucher.status = STATUS_DISCOUNTED;
            newVoucherId = 0;
        } else {
            uint256 movedGuarantee = (voucher.guarantee * order.amount) / voucher.amount;
            voucher.amount -= order.amount;
            voucher.guarantee -= movedGuarantee;
            newVoucherId = ++voucherCount;
            _vouchers[newVoucherId] = Voucher({
                id: newVoucherId,
                coreEnterprise: voucher.coreEnterprise,
                holder: msg.sender,
                amount: order.amount,
                guarantee: movedGuarantee,
                maturity: voucher.maturity,
                createdAt: uint64(block.timestamp),
                settledAt: 0,
                status: STATUS_DISCOUNTED,
                tradeHash: voucher.tradeHash,
                parentId: order.voucherId
            });
        }

        totalDiscounted += order.amount;
        totalDiscountProceeds += proceeds;
        totalDiscountFee += fee;
        emit VoucherDiscounted(order.voucherId, msg.sender, order.amount, proceeds, fee, rate, orderId);
    }

    // ---------------------------------------------------------------
    // 4. 到期兑付 / 违约处置
    // ---------------------------------------------------------------

    /**
     * @notice 到期后任何人都可触发：先尝试让核心企业付款；
     *         付款成功则结清并退还保证金；若持有人冻结 / KYC 失效，则核心企业付款进入隔离托管，
     *         保留债权归属而不误判违约；仅当核心企业信用不足（余额不足且已过宽限期）才判定违约。
     *         全局暂停、债务人冻结 / KYC 失效、扣款授权不足均属于通道或风控限制，不认定为违约。
     * @return settled true=正常结清或托管待领取，false=违约赔付
     */
    function settleVoucher(uint256 voucherId) external nonReentrant returns (bool settled) {
        Voucher storage voucher = _vouchers[voucherId];
        if (voucher.id == 0) revert VoucherNotFound();
        if (voucher.status != STATUS_ACTIVE && voucher.status != STATUS_DISCOUNTED) revert InvalidStatus();
        if (block.timestamp < voucher.maturity) revert NotMatured();
        // 全局暂停属于结算通道不可用的临时状态，不能据此认定核心企业违约
        if (token.paused()) revert PaymentFailed();
        address core = voucher.coreEnterprise;
        // 债务人冻结 / KYC 失效是风控限制，即便余额充足也不得记为信用违约
        if (registry.isFrozen(core) || !registry.isKyc(core)) revert CoreRestricted(core);
        // 扣款授权不足属于通道配置问题，须由核心企业补足授权后重试，不认定违约
        if (token.allowance(core, address(this)) < voucher.amount) revert CoreApprovalInsufficient(core);

        bool holderBlocked = registry.isFrozen(voucher.holder) || !registry.isKyc(voucher.holder);
        bool paid = false;
        bool corePaidToEscrow = false;
        if (holderBlocked) {
            try token.transferFrom(voucher.coreEnterprise, address(this), voucher.amount) returns (bool ok) {
                corePaidToEscrow = ok;
            } catch {
                corePaidToEscrow = false;
            }
        } else {
            try token.transferFrom(voucher.coreEnterprise, voucher.holder, voucher.amount) returns (bool ok) {
                paid = ok;
            } catch {
                paid = false;
            }
        }

        if (paid || corePaidToEscrow) {
            uint256 released = voucher.guarantee;
            if (released > 0) {
                if (!token.transfer(voucher.coreEnterprise, released)) revert GuaranteeTransferFailed();
            }
            coreOutstanding[voucher.coreEnterprise] -= voucher.amount;
            totalGuaranteeLocked -= released;
            totalSettled += voucher.amount;
            voucher.guarantee = 0;
            voucher.status = paid ? STATUS_SETTLED : STATUS_HELD;
            voucher.settledAt = uint64(block.timestamp);
            if (corePaidToEscrow) {
                claimableBalance[voucher.holder] += voucher.amount;
                emit VoucherHeld(voucherId, voucher.coreEnterprise, voucher.holder, voucher.amount, released);
            } else {
                emit VoucherSettled(voucherId, voucher.coreEnterprise, voucher.holder, voucher.amount, released);
            }
            return true;
        }

        if (block.timestamp < uint256(voucher.maturity) + gracePeriod) revert PaymentFailed();

        uint256 guaranteePaid = voucher.guarantee;
        bool holderCanReceive = !registry.isFrozen(voucher.holder) && registry.isKyc(voucher.holder);
        if (guaranteePaid > 0) {
            if (holderCanReceive) {
                if (!token.transfer(voucher.holder, guaranteePaid)) revert GuaranteeTransferFailed();
            } else {
                // 冻结 / KYC 失效期间赔付暂存隔离托管，待恢复后由持有人领取
                claimableBalance[voucher.holder] += guaranteePaid;
            }
        }
        uint256 loss = voucher.amount - guaranteePaid;
        coreOutstanding[voucher.coreEnterprise] -= voucher.amount;
        totalGuaranteeLocked -= guaranteePaid;
        totalDefaulted += voucher.amount;
        totalGuaranteePaid += guaranteePaid;
        totalLoss += loss;
        voucher.guarantee = 0;
        voucher.status = STATUS_DEFAULTED;
        voucher.settledAt = uint64(block.timestamp);
        emit VoucherDefaulted(voucherId, voucher.coreEnterprise, voucher.holder, guaranteePaid, loss);
        return false;
    }

    /// @notice 冻结 / KYC 失效解除后，原持有人领取隔离托管款
    function claimWithheld() external nonReentrant returns (uint256 amount) {
        amount = claimableBalance[msg.sender];
        if (amount == 0) revert NoClaimableBalance();
        if (registry.isFrozen(msg.sender)) revert AccountFrozen(msg.sender);
        if (!registry.isKyc(msg.sender)) revert KycRequired(msg.sender);
        claimableBalance[msg.sender] = 0;
        if (!token.transfer(msg.sender, amount)) revert PaymentFailed();
        emit WithheldClaimed(msg.sender, amount);
    }

    // ---------------------------------------------------------------
    // 视图
    // ---------------------------------------------------------------

    function voucherOf(uint256 voucherId) external view returns (Voucher memory) {
        return _vouchers[voucherId];
    }

    function discountOrderOf(uint256 orderId) external view returns (DiscountOrder memory) {
        return _discountOrders[orderId];
    }

    /// @notice 某个地址当前持有的全部凭证 id（含已结清/违约的历史凭证）
    function vouchersOf(address holder) external view returns (uint256[] memory ids) {
        uint256 count = 0;
        for (uint256 i = 1; i <= voucherCount; i++) {
            if (_vouchers[i].holder == holder && _vouchers[i].amount > 0) count++;
        }
        ids = new uint256[](count);
        uint256 cursor = 0;
        for (uint256 i = 1; i <= voucherCount; i++) {
            if (_vouchers[i].holder == holder && _vouchers[i].amount > 0) {
                ids[cursor++] = i;
            }
        }
    }

    function outstanding() public view returns (uint256) {
        return totalConfirmed - totalSettled - totalDefaulted;
    }

    function stats()
        external
        view
        returns (
            uint256 confirmed,
            uint256 outstandingNow,
            uint256 discounted,
            uint256 settled,
            uint256 defaulted,
            uint256 loss,
            uint256 guaranteeLocked,
            uint256 vouchers
        )
    {
        return (
            totalConfirmed,
            outstanding(),
            totalDiscounted,
            totalSettled,
            totalDefaulted,
            totalLoss,
            totalGuaranteeLocked,
            voucherCount
        );
    }

    /// @notice 贴现试算：给定核心企业、面值与到期时间，返回贴现费与实付金额
    function discountPreview(address coreEnterprise, uint256 amount, uint64 maturity)
        external
        view
        returns (uint256 fee, uint256 proceeds)
    {
        uint256 rate = discountRateBps[coreEnterprise];
        if (maturity <= block.timestamp || rate == 0) return (0, amount);
        uint256 secondsLeft = uint256(maturity) - block.timestamp;
        fee = (amount * rate * secondsLeft) / (BPS * YEAR);
        proceeds = amount > fee ? amount - fee : 0;
    }

    // ---------------------------------------------------------------
    // 内部校验
    // ---------------------------------------------------------------

    function _requireActive(address account, uint8 expectedRole) internal view {
        if (registry.roleOf(account) != expectedRole) revert RoleMismatch(expectedRole);
        if (!registry.isKyc(account)) revert KycRequired(account);
        if (registry.isFrozen(account)) revert AccountFrozen(account);
    }
}
