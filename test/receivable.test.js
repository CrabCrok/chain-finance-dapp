const { expect } = require("chai");
const { ethers } = require("hardhat");

const CCY = (n) => ethers.parseEther(String(n));
const DAY = 86400n;
const ROLE_SUPPLIER = 1;
const ROLE_CORE = 2;
const ROLE_BANK = 3;
const ROLE_REGULATOR = 4;
const ROLE_RISK = 5;
const ROLE_AUDITOR = 6;
const ROLE_ADMIN = 7;
const STATUS_ACTIVE = 0;
const STATUS_DISCOUNTED = 1;
const STATUS_SETTLED = 2;
const STATUS_DEFAULTED = 3;
const MAX = ethers.MaxUint256;

async function now() {
  const block = await ethers.provider.getBlock("latest");
  return BigInt(block.timestamp);
}

async function execGovernance(governor, [proposer, approver1, approver2], target, data) {
  await governor.connect(proposer).propose(target, 0, data);
  const id = await governor.proposalCount();
  await governor.connect(approver1).approve(id);
  await governor.connect(approver2).approve(id);
  await ethers.provider.send("evm_increaseTime", [3601]);
  await ethers.provider.send("evm_mine", []);
  await governor.connect(proposer).execute(id);
  return id;
}

describe("链易融 · 多级应收账款确权与流转", function () {
  let admin, risk, auditor, regulator, core1, core2, s1, s2, s3, bank1, bank2;
  let registry, token, governor, hub;
  let tradeSeq = 0;

  beforeEach(async function () {
    [admin, risk, auditor, regulator, core1, core2, s1, s2, s3, bank1, bank2] = await ethers.getSigners();

    const Registry = await ethers.getContractFactory("AccessRegistry");
    registry = await Registry.deploy();
    const Token = await ethers.getContractFactory("ChainYuan");
    token = await Token.deploy(await registry.getAddress(), admin.address);
    const Governor = await ethers.getContractFactory("Governor");
    governor = await Governor.deploy([admin.address, risk.address, auditor.address], 2, 3600);
    const Hub = await ethers.getContractFactory("ReceivableHub");
    hub = await Hub.deploy(await registry.getAddress(), await token.getAddress());

    await registry.openAccount(risk.address, ROLE_RISK, true);
    await registry.openAccount(auditor.address, ROLE_AUDITOR, true);
    await registry.openAccount(regulator.address, ROLE_REGULATOR, true);
    await registry.openAccount(core1.address, ROLE_CORE, true);
    await registry.openAccount(core2.address, ROLE_CORE, true);
    await registry.openAccount(s1.address, ROLE_SUPPLIER, true);
    await registry.openAccount(s2.address, ROLE_SUPPLIER, true);
    await registry.openAccount(s3.address, ROLE_SUPPLIER, true);
    await registry.openAccount(bank1.address, ROLE_BANK, true);
    await registry.openAccount(bank2.address, ROLE_BANK, true);
    // 合约自身作为资金托管地址，需要在成员名册里标记 KYC，否则结算币无法转入
    await registry.openAccount(await hub.getAddress(), 0, true);
    await token.setCustodyAccount(await hub.getAddress());

    await hub.setParams(2000, 7n * DAY, 365n * DAY);
    await hub.setCreditLimit(core1.address, CCY(5_000_000));
    await hub.setCreditLimit(core2.address, CCY(1_000_000));
    await hub.setDiscountRate(core1.address, 600);
    await hub.setDiscountRate(core2.address, 900);
    await hub.setGovernor(await governor.getAddress());

    await token.setReserve(CCY(20_000_000));
    await token.issue(core1.address, CCY(3_000_000));
    await token.issue(core2.address, CCY(300_000));
    await token.issue(bank1.address, CCY(5_000_000));
    await token.issue(bank2.address, CCY(3_000_000));

    for (const signer of [core1, core2, bank1, bank2]) {
      await token.connect(signer).approve(await hub.getAddress(), MAX);
    }
  });

  async function confirm(signer, supplier, amount, days = 90, explicitHash = null) {
    const maturity = (await now()) + BigInt(days) * DAY;
    const hash = explicitHash || ethers.keccak256(ethers.toUtf8Bytes(`trade-${supplier.address}-${amount}-${days}-${++tradeSeq}`));
    await hub.connect(signer).confirmReceivable(supplier.address, amount, maturity, hash);
    const id = await hub.voucherCount();
    return { id, maturity, hash };
  }

  /** 持有人发起贴现申请，返回订单号 */
  async function requestDiscount(holder, bank, voucherId, amount, minProceeds = 0n, deadlineDays = 1) {
    const deadline = (await now()) + BigInt(deadlineDays) * DAY;
    await hub.connect(holder).requestDiscount(voucherId, bank.address, amount, minProceeds, Number(deadline));
    return Number(await hub.discountOrderCount());
  }

  async function requestAndDiscount(holder, bank, voucherId, amount, minProceeds = 0n) {
    const orderId = await requestDiscount(holder, bank, voucherId, amount, minProceeds);
    await hub.connect(bank).discountVoucher(orderId);
    return orderId;
  }

  // ---------------------------------------------------------------- 成员层

  describe("成员与身份", function () {
    it("部署者自动成为管理员并已开户", async function () {
      expect(await registry.roleOf(admin.address)).to.equal(ROLE_ADMIN);
      expect(await registry.isKyc(admin.address)).to.equal(true);
      expect(await registry.memberCount()).to.equal(12n);
    });

    it("管理员可以开户，重复开户被拒", async function () {
      const all = await ethers.getSigners();
      const fresh = all[12];
      await registry.openAccount(fresh.address, ROLE_SUPPLIER, true);
      expect(await registry.roleOf(fresh.address)).to.equal(ROLE_SUPPLIER);
      await expect(registry.openAccount(fresh.address, ROLE_SUPPLIER, true)).to.be.revertedWithCustomError(
        registry,
        "AlreadyOpened"
      );
    });

    it("非管理员不能开户", async function () {
      const all = await ethers.getSigners();
      const fresh = all[12];
      await expect(
        registry.connect(s1).openAccount(fresh.address, ROLE_SUPPLIER, true)
      ).to.be.revertedWithCustomError(registry, "NotAdmin");
    });

    it("零地址与非法角色被拒", async function () {
      const all = await ethers.getSigners();
      const fresh = all[13];
      await expect(
        registry.openAccount(ethers.ZeroAddress, ROLE_SUPPLIER, true)
      ).to.be.revertedWithCustomError(registry, "ZeroAddress");
      await expect(registry.openAccount(fresh.address, 99, true)).to.be.revertedWithCustomError(
        registry,
        "InvalidRole"
      );
    });

    it("风控可以冻结，管理员可以解冻，供应商不能冻结", async function () {
      await registry.connect(risk).freeze(s1.address);
      expect(await registry.isFrozen(s1.address)).to.equal(true);
      await expect(registry.connect(s1).freeze(s2.address)).to.be.revertedWithCustomError(
        registry,
        "NotRiskOrAdmin"
      );
      await registry.unfreeze(s1.address);
      expect(await registry.isFrozen(s1.address)).to.equal(false);
    });

    it("可以调整角色与 KYC，并转移管理员", async function () {
      await registry.setRole(s2.address, ROLE_BANK);
      expect(await registry.roleOf(s2.address)).to.equal(ROLE_BANK);
      await registry.setKyc(s2.address, false);
      expect(await registry.isKyc(s2.address)).to.equal(false);
      await registry.transferAdmin(risk.address);
      expect(await registry.admin()).to.equal(risk.address);
    });
  });

  // ---------------------------------------------------------------- 结算币

  describe("结算币 CCY", function () {
    it("按储备发行，超储备被拒", async function () {
      expect(await token.totalSupply()).to.equal(CCY(11_300_000));
      await expect(token.issue(admin.address, CCY(9_000_000))).to.be.revertedWithCustomError(
        token,
        "InsufficientReserve"
      );
    });

    it("回收即销毁，储备不能低于流通量", async function () {
      await token.connect(bank2).redeem(bank2.address, CCY(1_000_000));
      expect(await token.totalSupply()).to.equal(CCY(10_300_000));
      await expect(token.setReserve(CCY(1))).to.be.revertedWithCustomError(token, "ReserveBelowSupply");
    });

    it("管理员不能单方销毁他人余额或保证金托管专户", async function () {
      await expect(token.redeem(bank2.address, CCY(1))).to.be.revertedWithCustomError(
        token,
        "InsufficientAllowance"
      );
      await confirm(core1, s1, CCY(100_000), 90);
      const escrow = await hub.getAddress();
      expect(await token.balanceOf(escrow)).to.equal(CCY(20_000));
      // 无授权时代理回收先因授权不足被拒
      await expect(token.redeem(escrow, CCY(20_000))).to.be.revertedWithCustomError(
        token,
        "InsufficientAllowance"
      );
      // 托管账户没有给任何运营方授权，管理员无法代理销毁其保证金；
      // 即使未来获得授权，CustodyProtected 仍作为纵深防御拦截。
      expect(await token.allowance(escrow, admin.address)).to.equal(0n);
      await expect(token.connect(admin).redeem(escrow, CCY(20_000))).to.be.revertedWithCustomError(
        token,
        "InsufficientAllowance"
      );
    });

    it("未 KYC 地址不能接收转账，冻结账户不能转出", async function () {
      const [, , , , , , , , , , , outsider] = await ethers.getSigners();
      await expect(token.connect(bank1).transfer(outsider.address, CCY(1))).to.be.revertedWithCustomError(
        token,
        "KycRequired"
      );
      await registry.connect(risk).freeze(bank1.address);
      await expect(token.connect(bank1).transfer(s1.address, CCY(1))).to.be.revertedWithCustomError(
        token,
        "AccountIsFrozen"
      );
    });
  });

  // ---------------------------------------------------------------- 确权

  describe("核心企业确权", function () {
    it("确权生成凭证并锁定 20% 保证金", async function () {
      const before = await token.balanceOf(core1.address);
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      const voucher = await hub.voucherOf(id);
      expect(voucher.coreEnterprise).to.equal(core1.address);
      expect(voucher.holder).to.equal(s1.address);
      expect(voucher.amount).to.equal(CCY(100_000));
      expect(voucher.guarantee).to.equal(CCY(20_000));
      expect(voucher.status).to.equal(STATUS_ACTIVE);
      expect(await token.balanceOf(core1.address)).to.equal(before - CCY(20_000));
      expect(await token.balanceOf(await hub.getAddress())).to.equal(CCY(20_000));
      expect(await hub.totalGuaranteeLocked()).to.equal(CCY(20_000));
    });

    it("非核心企业不能确权", async function () {
      const maturity = (await now()) + 30n * DAY;
      await expect(
        hub.connect(s1).confirmReceivable(s2.address, CCY(1), maturity, ethers.id("x"))
      ).to.be.revertedWithCustomError(hub, "RoleMismatch");
    });

    it("收款方必须是供应商，且不能是自己", async function () {
      const maturity = (await now()) + 30n * DAY;
      await expect(
        hub.connect(core1).confirmReceivable(bank1.address, CCY(1), maturity, ethers.id("x"))
      ).to.be.revertedWithCustomError(hub, "RoleMismatch");
      await expect(
        hub.connect(core1).confirmReceivable(core1.address, CCY(1), maturity, ethers.id("x"))
      ).to.be.revertedWithCustomError(hub, "SelfTransfer");
    });

    it("金额为零、贸易摘要为空、到期时间非法都被拒", async function () {
      const maturity = (await now()) + 30n * DAY;
      await expect(
        hub.connect(core1).confirmReceivable(s1.address, 0, maturity, ethers.id("x"))
      ).to.be.revertedWithCustomError(hub, "InvalidAmount");
      await expect(
        hub.connect(core1).confirmReceivable(s1.address, CCY(1), maturity, ethers.ZeroHash)
      ).to.be.revertedWithCustomError(hub, "InvalidTradeHash");
      await expect(
        hub.connect(core1).confirmReceivable(s1.address, CCY(1), maturity - 31n * DAY, ethers.id("x"))
      ).to.be.revertedWithCustomError(hub, "InvalidMaturity");
    });

    it("期限超过上限被拒", async function () {
      const maturity = (await now()) + 400n * DAY;
      await expect(
        hub.connect(core1).confirmReceivable(s1.address, CCY(1), maturity, ethers.id("x"))
      ).to.be.revertedWithCustomError(hub, "TenorTooLong");
    });

    it("超过核心企业授信额度被拒", async function () {
      await confirm(core1, s1, CCY(4_000_000), 90);
      const maturity = (await now()) + 30n * DAY;
      await expect(
        hub.connect(core1).confirmReceivable(s1.address, CCY(1_000_001), maturity, ethers.id("x"))
      ).to.be.revertedWithCustomError(hub, "CreditLimitExceeded");
    });

    it("冻结的供应商不能作为确权收款方", async function () {
      await registry.connect(risk).freeze(s1.address);
      const maturity = (await now()) + 30n * DAY;
      await expect(
        hub.connect(core1).confirmReceivable(s1.address, CCY(1), maturity, ethers.id("x"))
      ).to.be.revertedWithCustomError(hub, "AccountFrozen");
    });
  });

  // ---------------------------------------------------------------- 流转

  describe("多级拆分与转让", function () {
    it("全额转让只改变持有人，不新增凭证", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await hub.connect(s1).transferVoucher(id, s2.address, CCY(100_000));
      const voucher = await hub.voucherOf(id);
      expect(voucher.holder).to.equal(s2.address);
      expect(await hub.voucherCount()).to.equal(1n);
      expect(await hub.totalTransferred()).to.equal(CCY(100_000));
    });

    it("部分转让生成新凭证，保证金按比例拆分", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await hub.connect(s1).transferVoucher(id, s2.address, CCY(40_000));
      const origin = await hub.voucherOf(id);
      const childId = await hub.voucherCount();
      const child = await hub.voucherOf(childId);
      expect(origin.amount).to.equal(CCY(60_000));
      expect(origin.guarantee).to.equal(CCY(12_000));
      expect(child.amount).to.equal(CCY(40_000));
      expect(child.guarantee).to.equal(CCY(8_000));
      expect(child.holder).to.equal(s2.address);
      expect(origin.guarantee + child.guarantee).to.equal(CCY(20_000));
      expect(await hub.coreOutstanding(core1.address)).to.equal(CCY(100_000));
    });

    it("非持有人不能转让", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await expect(
        hub.connect(s2).transferVoucher(id, s3.address, CCY(1))
      ).to.be.revertedWithCustomError(hub, "NotHolder");
    });

    it("不能转给非供应商、自己或冻结账户", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await expect(
        hub.connect(s1).transferVoucher(id, bank1.address, CCY(1))
      ).to.be.revertedWithCustomError(hub, "RoleMismatch");
      await expect(
        hub.connect(s1).transferVoucher(id, s1.address, CCY(1))
      ).to.be.revertedWithCustomError(hub, "SelfTransfer");
      await registry.connect(risk).freeze(s2.address);
      await expect(
        hub.connect(s1).transferVoucher(id, s2.address, CCY(1))
      ).to.be.revertedWithCustomError(hub, "AccountFrozen");
    });

    it("超额转让与零金额被拒", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await expect(
        hub.connect(s1).transferVoucher(id, s2.address, CCY(100_001))
      ).to.be.revertedWithCustomError(hub, "InvalidAmount");
      await expect(
        hub.connect(s1).transferVoucher(id, s2.address, 0)
      ).to.be.revertedWithCustomError(hub, "InvalidAmount");
    });

    it("已到期凭证不能转让", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 1);
      await ethers.provider.send("evm_increaseTime", [Number(DAY) + 1]);
      await ethers.provider.send("evm_mine", []);
      await expect(
        hub.connect(s1).transferVoucher(id, s2.address, CCY(100_000))
      ).to.be.revertedWithCustomError(hub, "VoucherMatured");
    });

    it("多级流转：核心企业信用可以穿透到三级供应商", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await hub.connect(s1).transferVoucher(id, s2.address, CCY(50_000));
      const secondId = await hub.voucherCount();
      await hub.connect(s2).transferVoucher(secondId, s3.address, CCY(20_000));
      const thirdId = await hub.voucherCount();
      const third = await hub.voucherOf(thirdId);
      expect(third.holder).to.equal(s3.address);
      expect(third.amount).to.equal(CCY(20_000));
      expect(third.coreEnterprise).to.equal(core1.address);
    });
  });

  // ---------------------------------------------------------------- 贴现

  describe("银行贴现", function () {
    it("全额贴现：银行付款、凭证转为贴现状态、贴现费按剩余期限计算", async function () {
      const { id, maturity } = await confirm(core1, s1, CCY(100_000), 90);
      const supplierBefore = await token.balanceOf(s1.address);
      const bankBefore = await token.balanceOf(bank1.address);
      const orderId = await requestAndDiscount(s1, bank1, id, CCY(100_000));
      const event = (await hub.queryFilter(hub.filters.VoucherDiscounted(id, bank1.address))).slice(-1)[0];
      expect(Number(event.args.orderId)).to.equal(orderId);
      const block = await ethers.provider.getBlock(event.blockNumber);
      const secondsLeft = maturity - BigInt(block.timestamp);
      const expectedFee = (CCY(100_000) * 600n * secondsLeft) / (10_000n * 365n * DAY);
      const expectedProceeds = CCY(100_000) - expectedFee;

      const voucher = await hub.voucherOf(id);
      expect(voucher.holder).to.equal(bank1.address);
      expect(voucher.status).to.equal(STATUS_DISCOUNTED);
      expect(await token.balanceOf(s1.address)).to.equal(supplierBefore + expectedProceeds);
      expect(await token.balanceOf(bank1.address)).to.equal(bankBefore - expectedProceeds);
      expect(await hub.totalDiscountFee()).to.equal(expectedFee);
      expect(await hub.totalDiscounted()).to.equal(CCY(100_000));
    });

    it("部分贴现生成新凭证，剩余部分仍可继续流转", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await requestAndDiscount(s1, bank1, id, CCY(30_000));
      const origin = await hub.voucherOf(id);
      const childId = await hub.voucherCount();
      const child = await hub.voucherOf(childId);
      expect(origin.amount).to.equal(CCY(70_000));
      expect(origin.status).to.equal(STATUS_ACTIVE);
      expect(child.amount).to.equal(CCY(30_000));
      expect(child.status).to.equal(STATUS_DISCOUNTED);
      expect(child.holder).to.equal(bank1.address);
      // 剩余 70,000 仍可转让
      await hub.connect(s1).transferVoucher(id, s2.address, CCY(70_000));
      expect((await hub.voucherOf(id)).holder).to.equal(s2.address);
    });

    it("非持有人不能发起贴现申请，非订单指定银行不能执行贴现", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      const deadline = (await now()) + DAY;
      await expect(
        hub.connect(s2).requestDiscount(id, bank1.address, CCY(1), 0, deadline)
      ).to.be.revertedWithCustomError(hub, "NotHolder");
      const orderId = await requestDiscount(s1, bank1, id, CCY(1));
      await expect(
        hub.connect(s2).discountVoucher(orderId)
      ).to.be.revertedWithCustomError(hub, "OrderBankMismatch");
      await expect(
        hub.connect(bank2).discountVoucher(orderId)
      ).to.be.revertedWithCustomError(hub, "OrderBankMismatch");
    });

    it("同一凭证不能重复贴现", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      const orderId = await requestAndDiscount(s1, bank1, id, CCY(100_000));
      await expect(
        hub.connect(bank1).discountVoucher(orderId)
      ).to.be.revertedWithCustomError(hub, "OrderUsed");
      await expect(
        hub.connect(s1).requestDiscount(id, bank2.address, CCY(1), 0, (await now()) + DAY)
      ).to.be.revertedWithCustomError(hub, "InvalidStatus");
    });

    it("已到期凭证不能贴现", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 1);
      const orderId = await requestDiscount(s1, bank1, id, CCY(1), 0n, 30);
      await ethers.provider.send("evm_increaseTime", [2 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await expect(
        hub.connect(bank1).discountVoucher(orderId)
      ).to.be.revertedWithCustomError(hub, "VoucherMatured");
    });

    it("贴现试算与银行风险定价一致", async function () {
      const { id, maturity } = await confirm(core1, s1, CCY(100_000), 90);
      const [fee, proceeds] = await hub.discountPreview(core1.address, CCY(100_000), maturity);
      expect(proceeds).to.equal(CCY(100_000) - fee);
      expect(fee).to.be.greaterThan(0);
      // 核心企业 2 的贴现率更高，同样期限费用更高
      const { maturity: m2 } = await confirm(core2, s2, CCY(100_000), 90);
      const [fee2] = await hub.discountPreview(core2.address, CCY(100_000), m2);
      expect(fee2).to.be.greaterThan(fee);
    });
  });

  // ---------------------------------------------------------------- 结算

  describe("到期兑付与违约", function () {
    it("未到期不能结算", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await expect(hub.settleVoucher(id)).to.be.revertedWithCustomError(hub, "NotMatured");
    });

    it("到期正常结清：持有人收到面值，保证金退回核心企业", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 1);
      await ethers.provider.send("evm_increaseTime", [2 * 86400]);
      await ethers.provider.send("evm_mine", []);
      const holderBefore = await token.balanceOf(s1.address);
      const coreBefore = await token.balanceOf(core1.address);
      await hub.settleVoucher(id);
      const voucher = await hub.voucherOf(id);
      expect(voucher.status).to.equal(STATUS_SETTLED);
      expect(await token.balanceOf(s1.address)).to.equal(holderBefore + CCY(100_000));
      expect(await token.balanceOf(core1.address)).to.equal(coreBefore - CCY(100_000) + CCY(20_000));
      expect(await hub.totalSettled()).to.equal(CCY(100_000));
      expect(await hub.totalGuaranteeLocked()).to.equal(0n);
      expect(await hub.coreOutstanding(core1.address)).to.equal(0n);
    });

    it("已贴现凭证到期由银行收款", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 1);
      await requestAndDiscount(s1, bank1, id, CCY(100_000));
      await ethers.provider.send("evm_increaseTime", [2 * 86400]);
      await ethers.provider.send("evm_mine", []);
      const bankBefore = await token.balanceOf(bank1.address);
      await hub.settleVoucher(id);
      expect(await token.balanceOf(bank1.address)).to.equal(bankBefore + CCY(100_000));
      expect((await hub.voucherOf(id)).status).to.equal(STATUS_SETTLED);
    });

    it("重复结算被拒", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 1);
      await ethers.provider.send("evm_increaseTime", [2 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await hub.settleVoucher(id);
      await expect(hub.settleVoucher(id)).to.be.revertedWithCustomError(hub, "InvalidStatus");
    });

    it("核心企业资金不足且未过宽限期时结算失败", async function () {
      // core2 只有 30 万，确权 20 万后锁 4 万保证金，剩余 26 万；再确权 5 万锁 1 万，余额 25 万，但到期需付 25 万？构造不足：
      await confirm(core2, s2, CCY(200_000), 1);
      // 让 core2 余额低于 20 万：转走 10 万（core2 是 KYC 供应商？不是，不能转给非成员；转给 bank1）
      await token.connect(core2).transfer(bank1.address, CCY(100_000));
      await ethers.provider.send("evm_increaseTime", [2 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await expect(hub.settleVoucher(1)).to.be.revertedWithCustomError(hub, "PaymentFailed");
    });

    it("超过宽限期仍未付款则违约：保证金赔付持有人，剩余记损失", async function () {
      await confirm(core2, s2, CCY(200_000), 1);
      await token.connect(core2).transfer(bank1.address, CCY(150_000));
      await ethers.provider.send("evm_increaseTime", [10 * 86400]);
      await ethers.provider.send("evm_mine", []);
      const holderBefore = await token.balanceOf(s2.address);
      await hub.settleVoucher(1);
      const voucher = await hub.voucherOf(1);
      expect(voucher.status).to.equal(STATUS_DEFAULTED);
      expect(await token.balanceOf(s2.address)).to.equal(holderBefore + CCY(40_000)); // 20% 保证金
      expect(await hub.totalDefaulted()).to.equal(CCY(200_000));
      expect(await hub.totalGuaranteePaid()).to.equal(CCY(40_000));
      expect(await hub.totalLoss()).to.equal(CCY(160_000));
    });

    it("违约后不能再转让或贴现", async function () {
      await confirm(core2, s2, CCY(200_000), 1);
      await token.connect(core2).transfer(bank1.address, CCY(150_000));
      await ethers.provider.send("evm_increaseTime", [10 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await hub.settleVoucher(1);
      await expect(
        hub.connect(s2).transferVoucher(1, s3.address, CCY(1))
      ).to.be.revertedWithCustomError(hub, "InvalidStatus");
      await expect(
        hub.connect(s2).requestDiscount(1, bank1.address, CCY(1), 0, (await now()) + DAY)
      ).to.be.revertedWithCustomError(hub, "InvalidStatus");
    });
  });

  // ---------------------------------------------------------------- 治理

  describe("联盟治理", function () {
    it("参数与费率只能由治理合约修改", async function () {
      await expect(hub.connect(admin).setParams(1000, 1, 1)).to.be.revertedWithCustomError(
        hub,
        "NotGovernor"
      );
      await expect(hub.connect(admin).setCreditLimit(core1.address, 1)).to.be.revertedWithCustomError(
        hub,
        "NotGovernor"
      );
      await expect(hub.connect(admin).setDiscountRate(core1.address, 700)).to.be.revertedWithCustomError(
        hub,
        "NotGovernor"
      );
    });

    it("多签提案需 2 票且过时间锁才能修改贴现率", async function () {
      const data = hub.interface.encodeFunctionData("setDiscountRate", [core1.address, 750]);
      await governor.connect(admin).propose(await hub.getAddress(), 0, data);
      const id = await governor.proposalCount();
      await expect(governor.connect(admin).execute(id)).to.be.revertedWithCustomError(
        governor,
        "NotEnoughApprovals"
      );
      await governor.connect(risk).approve(id);
      await expect(governor.connect(admin).execute(id)).to.be.revertedWithCustomError(
        governor,
        "NotEnoughApprovals"
      );
      await governor.connect(auditor).approve(id);
      await expect(governor.connect(admin).execute(id)).to.be.revertedWithCustomError(governor, "TooEarly");
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await governor.connect(admin).execute(id);
      expect(await hub.discountRateBps(core1.address)).to.equal(750);
    });

    it("非签名人不能发起提案", async function () {
      const data = hub.interface.encodeFunctionData("setDiscountRate", [core1.address, 750]);
      await expect(
        governor.connect(s1).propose(await hub.getAddress(), 0, data)
      ).to.be.revertedWithCustomError(governor, "NotSigner");
    });

    it("治理可以调整保证金比例与宽限期", async function () {
      const data = hub.interface.encodeFunctionData("setParams", [2500, 3n * DAY, 180n * DAY]);
      await execGovernance(governor, [admin, risk, auditor], await hub.getAddress(), data);
      expect(await hub.guaranteeRatioBps()).to.equal(2500);
      expect(await hub.gracePeriod()).to.equal(3n * DAY);
    });
  });

  // ---------------------------------------------------------------- 全链路

  describe("全链路与对账", function () {
    it("确权 → 拆分 → 贴现 → 到期结算：资金与凭证守恒", async function () {
      const { id } = await confirm(core1, s1, CCY(1_000_000), 90);
      await hub.connect(s1).transferVoucher(id, s2.address, CCY(400_000));
      const childId = await hub.voucherCount();
      await requestAndDiscount(s2, bank1, childId, CCY(400_000));

      expect(await hub.totalConfirmed()).to.equal(CCY(1_000_000));
      expect(await hub.outstanding()).to.equal(CCY(1_000_000));
      expect(await hub.totalDiscounted()).to.equal(CCY(400_000));
      expect(await hub.totalGuaranteeLocked()).to.equal(CCY(200_000));

      await ethers.provider.send("evm_increaseTime", [91 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await hub.settleVoucher(id);
      await hub.settleVoucher(childId);

      expect(await hub.totalSettled()).to.equal(CCY(1_000_000));
      expect(await hub.outstanding()).to.equal(0n);
      expect(await hub.totalGuaranteeLocked()).to.equal(0n);
      expect(await hub.coreOutstanding(core1.address)).to.equal(0n);
      // 银行持有 40 万凭证，到期收到 40 万；此前支付了约 39.4 万
      expect(await token.balanceOf(bank1.address)).to.be.greaterThan(CCY(5_000_000));
    });

    it("凭证列表按持有人查询", async function () {
      await confirm(core1, s1, CCY(100_000), 90);
      await confirm(core1, s1, CCY(200_000), 60);
      await confirm(core1, s2, CCY(50_000), 30);
      const ids = await hub.vouchersOf(s1.address);
      expect(ids.map(String)).to.deep.equal(["1", "2"]);
      expect((await hub.vouchersOf(s2.address)).map(String)).to.deep.equal(["3"]);
    });

    it("统计口径：累计确权 = 未到期 + 已结清 + 已违约", async function () {
      await confirm(core1, s1, CCY(100_000), 1);
      await confirm(core1, s1, CCY(200_000), 90);
      await ethers.provider.send("evm_increaseTime", [2 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await hub.settleVoucher(1);
      expect(await hub.totalConfirmed()).to.equal(CCY(300_000));
      expect(await hub.outstanding()).to.equal(CCY(200_000));
      expect(await hub.totalSettled()).to.equal(CCY(100_000));
      expect(await hub.totalDefaulted()).to.equal(0n);
    });
  });

  // ---------------------------------------------------------------- 安全边界与治理不变量
  // 对应《项目测试与修改建议》中的独立边界复现场景，全部固化进回归测试

  describe("安全边界与治理不变量", function () {
    it("同一基础应收明细（tradeHash）不得重复确权；子凭证继承标识与父子关系", async function () {
      const { id, hash } = await confirm(core1, s1, CCY(1_000), 90, ethers.id("invoice-unique-001"));
      await expect(
        hub.connect(core1).confirmReceivable(s1.address, CCY(1_000), (await now()) + 90n * DAY, hash)
      ).to.be.revertedWithCustomError(hub, "TradeHashUsed");
      // 其他核心企业的相同编号互不影响
      await hub.connect(core2).confirmReceivable(s2.address, CCY(1_000), (await now()) + 90n * DAY, hash);
      await hub.connect(s1).transferVoucher(id, s2.address, CCY(400));
      const child = await hub.voucherOf(await hub.voucherCount());
      expect(child.tradeHash).to.equal(hash);
      expect(child.parentId).to.equal(id);
    });

    it("银行不能未经持有人申请直接贴现，过期/取消/重复/银行不符的订单均被拒绝", async function () {
      const { id } = await confirm(core1, s1, CCY(1_000), 90);
      await expect(hub.connect(bank1).discountVoucher(1)).to.be.revertedWithCustomError(hub, "OrderNotFound");

      const orderId = await requestDiscount(s1, bank1, id, CCY(1_000), 0n, 1);
      await expect(hub.connect(bank2).discountVoucher(orderId)).to.be.revertedWithCustomError(
        hub,
        "OrderBankMismatch"
      );
      await hub.connect(s1).cancelDiscountRequest(orderId);
      await expect(hub.connect(bank1).discountVoucher(orderId)).to.be.revertedWithCustomError(
        hub,
        "OrderCancelled"
      );

      // 申请时按当前利率给出可接受的最低实收；若执行前治理上调贴现率，执行时必须拒绝
      const [previewFee] = await hub.discountPreview(core1.address, CCY(500), (await hub.voucherOf(id)).maturity);
      const order2 = await requestDiscount(s1, bank1, id, CCY(500), CCY(500) - previewFee, 30);
      await execGovernance(
        governor,
        [admin, risk, auditor],
        await hub.getAddress(),
        hub.interface.encodeFunctionData("setDiscountRate", [core1.address, 3000])
      );
      await expect(hub.connect(bank1).discountVoucher(order2)).to.be.revertedWithCustomError(
        hub,
        "MinProceedsNotMet"
      );

      const order3 = await requestDiscount(s1, bank1, id, CCY(500), 0n, 1);
      await ethers.provider.send("evm_increaseTime", [2 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await expect(hub.connect(bank1).discountVoucher(order3)).to.be.revertedWithCustomError(
        hub,
        "OrderExpired"
      );

      // 未过期订单可正常成交，且同一订单不能重复成交
      const order4 = await requestDiscount(s1, bank1, id, CCY(500), 0n, 30);
      await hub.connect(bank1).discountVoucher(order4);
      await expect(hub.connect(bank1).discountVoucher(order4)).to.be.revertedWithCustomError(
        hub,
        "OrderUsed"
      );
      expect((await hub.voucherOf(id)).status).to.equal(STATUS_ACTIVE);
      expect((await hub.voucherOf(await hub.voucherCount())).status).to.equal(STATUS_DISCOUNTED);
    });

    it("已冻结或撤销 KYC 的持有人不能转出凭证，解冻后恢复", async function () {
      const { id } = await confirm(core1, s1, CCY(1_000), 90);
      await registry.connect(risk).freeze(s1.address);
      await expect(
        hub.connect(s1).transferVoucher(id, s2.address, CCY(1_000))
      ).to.be.revertedWithCustomError(hub, "AccountFrozen");
      await registry.unfreeze(s1.address);
      await registry.setKyc(s1.address, false);
      await expect(
        hub.connect(s1).transferVoucher(id, s2.address, CCY(1_000))
      ).to.be.revertedWithCustomError(hub, "KycRequired");
      await registry.setKyc(s1.address, true);
      await hub.connect(s1).transferVoucher(id, s2.address, CCY(1_000));
      expect((await hub.voucherOf(id)).holder).to.equal(s2.address);
    });

    it("审计角色不能单独冻结成员（显式权限集合）", async function () {
      expect(await registry.canFreeze(auditor.address)).to.equal(false);
      expect(await registry.canFreeze(risk.address)).to.equal(true);
      expect(await registry.canFreeze(admin.address)).to.equal(true);
      await expect(
        registry.connect(auditor).freeze(s1.address)
      ).to.be.revertedWithCustomError(registry, "NotRiskOrAdmin");
      await registry.connect(risk).freeze(s1.address);
      expect(await registry.isFrozen(s1.address)).to.equal(true);
    });

    it("冻结收款方时核心企业付款进入隔离托管，不误判违约，解冻后可领取", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 1);
      await registry.connect(risk).freeze(s1.address);
      await ethers.provider.send("evm_increaseTime", [8 * 86400]);
      await ethers.provider.send("evm_mine", []);

      const coreBefore = await token.balanceOf(core1.address);
      await hub.settleVoucher(id);
      expect((await hub.voucherOf(id)).status).to.equal(4); // STATUS_HELD
      expect(await hub.claimableBalance(s1.address)).to.equal(CCY(100_000));
      expect(await hub.totalDefaulted()).to.equal(0n);
      expect(await hub.totalGuaranteeLocked()).to.equal(0n);
      expect(await token.balanceOf(core1.address)).to.equal(coreBefore - CCY(100_000) + CCY(20_000));

      // 冻结期间不能领取
      await expect(hub.connect(s1).claimWithheld()).to.be.revertedWithCustomError(hub, "AccountFrozen");
      await registry.unfreeze(s1.address);
      const before = await token.balanceOf(s1.address);
      await hub.connect(s1).claimWithheld();
      expect(await token.balanceOf(s1.address)).to.equal(before + CCY(100_000));
      expect(await hub.claimableBalance(s1.address)).to.equal(0n);
    });

    it("核心企业违约且收款人被冻结时保证金进入隔离托管；全局暂停不认定违约", async function () {
      await confirm(core2, s2, CCY(200_000), 1);
      await token.connect(core2).transfer(bank1.address, CCY(150_000));
      await registry.connect(risk).freeze(s2.address);
      await ethers.provider.send("evm_increaseTime", [10 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await hub.settleVoucher(1);
      expect((await hub.voucherOf(1)).status).to.equal(STATUS_DEFAULTED);
      expect(await hub.claimableBalance(s2.address)).to.equal(CCY(40_000));
      expect(await hub.totalGuaranteeLocked()).to.equal(0n);

      // 全局暂停时结算 revert，不推进状态、不认定违约
      const data = await confirm(core1, s1, CCY(50_000), 1);
      await token.pause();
      await ethers.provider.send("evm_increaseTime", [10 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await expect(hub.settleVoucher(data.id)).to.be.revertedWithCustomError(hub, "PaymentFailed");
      expect((await hub.voucherOf(data.id)).status).to.equal(STATUS_ACTIVE);
      await token.unpause();
      await hub.settleVoucher(data.id);
      expect((await hub.voucherOf(data.id)).status).to.equal(STATUS_SETTLED);
    });

    it("债务人被冻结或扣款授权不足时不认定违约，解冻/补足授权后可正常结清", async function () {
      const hubAddress = await hub.getAddress();
      const data = await confirm(core1, s1, CCY(100_000), 1);
      await ethers.provider.send("evm_increaseTime", [10 * 86400]);
      await ethers.provider.send("evm_mine", []);

      await registry.connect(risk).freeze(core1.address);
      await expect(hub.settleVoucher(data.id))
        .to.be.revertedWithCustomError(hub, "CoreRestricted")
        .withArgs(core1.address);
      expect((await hub.voucherOf(data.id)).status).to.equal(STATUS_ACTIVE);
      expect(await hub.totalDefaulted()).to.equal(0n);
      expect(await hub.totalGuaranteeLocked()).to.equal(CCY(20_000));

      await registry.connect(admin).unfreeze(core1.address);
      await token.connect(core1).approve(hubAddress, 0);
      await expect(hub.settleVoucher(data.id))
        .to.be.revertedWithCustomError(hub, "CoreApprovalInsufficient")
        .withArgs(core1.address);
      expect((await hub.voucherOf(data.id)).status).to.equal(STATUS_ACTIVE);
      expect(await hub.totalDefaulted()).to.equal(0n);

      await token.connect(core1).approve(hubAddress, ethers.MaxUint256);
      await hub.settleVoucher(data.id);
      expect((await hub.voucherOf(data.id)).status).to.equal(STATUS_SETTLED);
      expect(await hub.totalDefaulted()).to.equal(0n);
      expect(await hub.totalGuaranteeLocked()).to.equal(0n);
    });

    it("时间锁从审批达标后起算：提前等待再审批不能立刻执行", async function () {
      const data = hub.interface.encodeFunctionData("setDiscountRate", [core1.address, 900]);
      await governor.connect(admin).propose(await hub.getAddress(), 0, data);
      const id = await governor.proposalCount();
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await governor.approve(id);
      await governor.connect(risk).approve(id);
      await expect(governor.execute(id)).to.be.revertedWithCustomError(governor, "TooEarly");
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await governor.execute(id);
      expect(await hub.discountRateBps(core1.address)).to.equal(900);
    });

    it("移除签名人后阈值与人数始终自洽，治理不锁死，被移除者旧票作废", async function () {
      // 提案 1：移除 auditor；提案 2：移除 risk
      for (const signer of [auditor, risk]) {
        await governor.propose(await governor.getAddress(), 0, governor.interface.encodeFunctionData("removeSigner", [signer.address]));
      }
      await governor.approve(1);
      await governor.connect(risk).approve(1);
      await governor.approve(2);
      await governor.connect(risk).approve(2);
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await governor.execute(1);
      await governor.execute(2);
      expect(await governor.signerCount()).to.equal(1n);
      expect(await governor.threshold()).to.equal(1n);
      // 移除最后一名签名人被拒绝
      await governor.propose(await governor.getAddress(), 0, governor.interface.encodeFunctionData("removeSigner", [admin.address]));
      const last = await governor.proposalCount();
      await governor.approve(last);
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await expect(governor.execute(last)).to.be.revertedWithCustomError(governor, "CallFailed");
      // 仍可通过原子变更恢复 2/3 治理
      await governor.propose(
        await governor.getAddress(),
        0,
        governor.interface.encodeFunctionData("updateGovernance", [[risk.address, auditor.address], [], 2])
      );
      const restoreId = await governor.proposalCount();
      await governor.approve(restoreId);
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await governor.execute(restoreId);
      expect(await governor.signerCount()).to.equal(3n);
      expect(await governor.threshold()).to.equal(2n);
    });

    it("提高治理阈值后，旧提案按新阈值重新达标并重新起算时间锁", async function () {
      const govAddress = await governor.getAddress();
      // 提案 1 在 2/3 下先入队并等待一半时间
      await governor.propose(await hub.getAddress(), 0, hub.interface.encodeFunctionData("setDiscountRate", [core1.address, 900]));
      await governor.approve(1);
      await governor.connect(risk).approve(1);
      expect((await governor.proposalOf(1)).queued).to.equal(true);
      await ethers.provider.send("evm_increaseTime", [1800]);
      await ethers.provider.send("evm_mine", []);

      // 提案 2 将阈值提高到 3；执行后提案 1 票数不足，必须出队清零 readyAt
      await governor.propose(govAddress, 0, governor.interface.encodeFunctionData("setThreshold", [3]));
      await governor.approve(2);
      await governor.connect(risk).approve(2);
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await governor.execute(2);
      expect(await governor.threshold()).to.equal(3n);
      expect((await governor.proposalOf(1)).queued).to.equal(false);
      expect((await governor.proposalOf(1)).readyAt).to.equal(0n);

      // 补第三票后按新阈值重新入队，时间锁从头起算
      await governor.connect(auditor).approve(1);
      expect((await governor.proposalOf(1)).queued).to.equal(true);
      await expect(governor.execute(1)).to.be.revertedWithCustomError(governor, "TooEarly");
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await governor.execute(1);
      expect(await hub.discountRateBps(core1.address)).to.equal(900);
    });
  });
});
