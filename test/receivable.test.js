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

  async function confirm(signer, supplier, amount, days = 90) {
    const maturity = (await now()) + BigInt(days) * DAY;
    const hash = ethers.keccak256(ethers.toUtf8Bytes(`trade-${supplier.address}-${amount}-${days}`));
    await hub.connect(signer).confirmReceivable(supplier.address, amount, maturity, hash);
    const id = await hub.voucherCount();
    return { id, maturity, hash };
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
      await token.redeem(bank2.address, CCY(1_000_000));
      expect(await token.totalSupply()).to.equal(CCY(10_300_000));
      await expect(token.setReserve(CCY(1))).to.be.revertedWithCustomError(token, "ReserveBelowSupply");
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
      const tx = await hub.connect(bank1).discountVoucher(id, CCY(100_000));
      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt.blockNumber);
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
      await hub.connect(bank1).discountVoucher(id, CCY(30_000));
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

    it("非银行不能贴现", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await expect(
        hub.connect(s2).discountVoucher(id, CCY(1))
      ).to.be.revertedWithCustomError(hub, "RoleMismatch");
    });

    it("同一凭证不能重复贴现", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 90);
      await hub.connect(bank1).discountVoucher(id, CCY(100_000));
      await expect(
        hub.connect(bank2).discountVoucher(id, CCY(1))
      ).to.be.revertedWithCustomError(hub, "InvalidStatus");
    });

    it("已到期凭证不能贴现", async function () {
      const { id } = await confirm(core1, s1, CCY(100_000), 1);
      await ethers.provider.send("evm_increaseTime", [2 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await expect(
        hub.connect(bank1).discountVoucher(id, CCY(1))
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
      await hub.connect(bank1).discountVoucher(id, CCY(100_000));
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
        hub.connect(bank1).discountVoucher(1, CCY(1))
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
      await hub.connect(bank1).discountVoucher(childId, CCY(400_000));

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
});
