#!/usr/bin/env node
/**
 * 安全边界独立复现（对应《项目测试与修改建议》的 9 个边界场景）。
 * 用法：node scripts/security-probes.js
 *
 * 在进程内新建临时 Hardhat 网络，运行结束即丢弃；
 * 不连接在线 8545 节点，不改变演示链状态。
 * 每个场景断言「违规操作必须被拒绝」，任一违规成功即以退出码 1 失败。
 */
const { ethers, network } = require("hardhat");
const ReportCore = require("../web/js/report-core.js");

const unit = (v) => ethers.parseEther(String(v));
const DAY = 86400;
const ROLE = { SUPPLIER: 1, CORE: 2, BANK: 3, RISK: 5, AUDITOR: 6 };

async function expectRevert(fn, expected) {
  try {
    await fn();
  } catch (error) {
    const message = error.shortMessage || error.message || "";
    if (expected && !message.includes(expected)) {
      throw new Error(`期望 ${expected}，实际 ${message}`);
    }
    return expected || "reverted";
  }
  throw new Error(`违规操作未被拒绝：期望 ${expected}`);
}

async function main() {
  const [admin, risk, auditor, , core, , supplier, recipient, , bank] = await ethers.getSigners();
  const registry = await (await ethers.getContractFactory("AccessRegistry")).deploy();
  const token = await (await ethers.getContractFactory("ChainYuan")).deploy(await registry.getAddress(), admin.address);
  const governor = await (await ethers.getContractFactory("Governor")).deploy([admin.address, risk.address, auditor.address], 2, 3600);
  const hub = await (await ethers.getContractFactory("ReceivableHub")).deploy(await registry.getAddress(), await token.getAddress());
  const hubAddress = await hub.getAddress();

  for (const [account, role] of [[risk, ROLE.RISK], [auditor, ROLE.AUDITOR], [core, ROLE.CORE], [supplier, ROLE.SUPPLIER], [recipient, ROLE.SUPPLIER], [bank, ROLE.BANK]]) {
    await registry.openAccount(account.address, role, true);
  }
  await registry.openAccount(hubAddress, 0, true);
  await token.setCustodyAccount(hubAddress);
  await hub.setCreditLimit(core.address, unit(1_000_000));
  await hub.setDiscountRate(core.address, 600);
  await hub.setGovernor(await governor.getAddress());
  await token.setReserve(unit(1_000_000));
  await token.issue(core.address, unit(100_000));
  await token.issue(bank.address, unit(100_000));
  await token.connect(core).approve(hubAddress, ethers.MaxUint256);
  await token.connect(bank).approve(hubAddress, ethers.MaxUint256);

  const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
  const maturity = now + 90n * BigInt(DAY);
  const tradeHash = ethers.id("review-invoice-unique-001");
  await hub.connect(core).confirmReceivable(supplier.address, unit(1_000), maturity, tradeHash);
  let baseline = await network.provider.send("evm_snapshot");
  const results = [];

  async function probe(name, fn) {
    await network.provider.send("evm_revert", [baseline]);
    baseline = await network.provider.send("evm_snapshot");
    try {
      results.push({ name, result: await fn() });
    } catch (error) {
      results.push({ name, error: error.shortMessage || error.message });
    }
  }

  await probe("同一贸易摘要重复确权", () =>
    expectRevert(
      () => hub.connect(core).confirmReceivable(supplier.address, unit(1_000), maturity, tradeHash),
      "TradeHashUsed"
    )
  );

  await probe("银行未经持有人申请或授权直接贴现", () =>
    expectRevert(() => hub.connect(bank).discountVoucher(1), "OrderNotFound")
  );

  await probe("已冻结持有人转出凭证", async () => {
    await registry.freeze(supplier.address);
    return expectRevert(
      () => hub.connect(supplier).transferVoucher(1, recipient.address, unit(1_000)),
      "AccountFrozen"
    );
  });

  await probe("已撤销KYC持有人转出凭证", async () => {
    await registry.setKyc(supplier.address, false);
    return expectRevert(
      () => hub.connect(supplier).transferVoucher(1, recipient.address, unit(1_000)),
      "KycRequired"
    );
  });

  await probe("审计角色能够单独冻结成员", () =>
    expectRevert(() => registry.connect(auditor).freeze(supplier.address), "NotRiskOrAdmin")
  );

  await probe("持有人被冻结时到期结算（隔离托管而非误判违约）", async () => {
    await registry.freeze(supplier.address);
    await network.provider.send("evm_setNextBlockTimestamp", [Number(maturity + 8n * BigInt(DAY))]);
    await network.provider.send("evm_mine");
    await hub.settleVoucher(1);
    const voucher = await hub.voucherOf(1);
    const escrow = await hub.claimableBalance(supplier.address);
    const guaranteed = await hub.totalGuaranteeLocked();
    if (Number(voucher.status) !== 4 || escrow !== unit(1_000) || guaranteed !== 0n) {
      throw new Error("未进入隔离托管或保证金未释放");
    }
    return "已隔离托管，债权归属保留，保证金已释放";
  });

  await probe("管理员可销毁保证金专户余额", async () => {
    const err = await expectRevert(() => token.redeem(hubAddress, unit(200)), "InsufficientAllowance");
    if (await token.balanceOf(hubAddress) !== await hub.totalGuaranteeLocked()) {
      throw new Error("保证金覆盖被破坏");
    }
    return err;
  });

  await probe("多签最后一票后可立即执行旧提案", async () => {
    await governor.propose(hubAddress, 0, hub.interface.encodeFunctionData("setDiscountRate", [core.address, 900]));
    await network.provider.send("evm_increaseTime", [3601]);
    await network.provider.send("evm_mine");
    await governor.approve(1);
    await governor.connect(risk).approve(1);
    return expectRevert(() => governor.execute(1), "TooEarly");
  });

  await probe("移除签名人可令阈值大于剩余签名人数", async () => {
    for (const signer of [auditor, risk]) {
      await governor.propose(await governor.getAddress(), 0, governor.interface.encodeFunctionData("removeSigner", [signer.address]));
    }
    for (const id of [1, 2]) {
      await governor.approve(id);
      await governor.connect(risk).approve(id);
    }
    await network.provider.send("evm_increaseTime", [3601]);
    await network.provider.send("evm_mine");
    await governor.execute(1);
    await governor.execute(2);
    const threshold = Number(await governor.threshold());
    const signers = Number(await governor.signerCount());
    if (!(threshold >= 1 && threshold <= signers)) {
      throw new Error(`治理不变量破坏：threshold=${threshold}, signers=${signers}`);
    }
    return `阈值已原子收敛为 ${threshold}/${signers}，治理未锁死`;
  });

  await probe("债务人被冻结时到期结算不记信用违约", async () => {
    await registry.freeze(core.address);
    await network.provider.send("evm_setNextBlockTimestamp", [Number(maturity + 8n * BigInt(DAY))]);
    await network.provider.send("evm_mine");
    const err = await expectRevert(() => hub.settleVoucher(1), "CoreRestricted");
    if (Number((await hub.voucherOf(1)).status) !== 0 || await hub.totalDefaulted() !== 0n) {
      throw new Error("被冻结的债务人被误判违约");
    }
    return err;
  });

  await probe("债务人扣款授权不足时不记信用违约", async () => {
    await token.connect(core).approve(hubAddress, 0);
    await network.provider.send("evm_setNextBlockTimestamp", [Number(maturity + 8n * BigInt(DAY))]);
    await network.provider.send("evm_mine");
    const err = await expectRevert(() => hub.settleVoucher(1), "CoreApprovalInsufficient");
    if (Number((await hub.voucherOf(1)).status) !== 0 || await hub.totalDefaulted() !== 0n) {
      throw new Error("授权不足被误判违约");
    }
    return err;
  });

  await probe("提高治理阈值后沿用旧时间锁立即执行", async () => {
    await governor.propose(hubAddress, 0, hub.interface.encodeFunctionData("setDiscountRate", [core.address, 900]));
    await governor.approve(1);
    await governor.connect(risk).approve(1);
    await network.provider.send("evm_increaseTime", [1800]);
    await network.provider.send("evm_mine");
    await governor.propose(await governor.getAddress(), 0, governor.interface.encodeFunctionData("setThreshold", [3]));
    await governor.approve(2);
    await governor.connect(risk).approve(2);
    await network.provider.send("evm_increaseTime", [3601]);
    await network.provider.send("evm_mine");
    await governor.execute(2);
    await governor.connect(auditor).approve(1);
    return expectRevert(() => governor.execute(1), "TooEarly");
  });

  await probe("日报单列隔离托管与领取指标", async () => {
    const { metrics } = ReportCore.summarize({
      events: [
        { type: "VoucherHeld", amount: 1000 },
        { type: "WithheldClaimed", amount: 1000 },
      ],
      stats: { settled: 1000 },
      vouchers: [],
    });
    if (metrics.settledCount !== 0 || metrics.heldCount !== 1 || metrics.claimedCount !== 1 || metrics.heldAmount !== 1000) {
      throw new Error("日报隔离托管指标映射错误");
    }
    return "held=1/1000, claimed=1/1000, settledCount=0（不重复计入结清）";
  });

  await probe("日报累计贴息字段映射", async () => {
    const { metrics } = ReportCore.summarize({
      events: [],
      stats: { discounted: 1_800_000, discountFee: 23_669.8 },
      vouchers: [],
    });
    if (metrics.discountFeeTotal !== 23_669.8) {
      throw new Error(`累计贴息取错：${metrics.discountFeeTotal}`);
    }
    return "discountFeeTotal=23669.8（取 discountFee）";
  });

  const failed = results.filter((item) => item.error);
  console.log(JSON.stringify({ environment: "isolated in-process Hardhat network; no transactions on port 8545", results }, null, 2));
  if (failed.length) {
    console.error(`\n${failed.length} 项边界校验失败`);
    process.exitCode = 1;
  } else {
    console.log(`\n全部 ${results.length} 项边界复现校验通过：原违规路径均已被拒绝或安全收敛。`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
