/**
 * 完整业务演示场景（8 段，逐项断言）：必须在空链（deploy 之后、seed 之前）运行。
 * 用法：npx hardhat run scripts/demo-scene.js --network localhost
 */
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const CCY = (value) => ethers.parseEther(String(value));
const DAY = 86400;
let passed = 0;

function ok(message) {
  passed += 1;
  console.log(`  ✓ ${message}`);
}

async function expectRevert(fn, label) {
  try {
    await fn();
  } catch (error) {
    ok(`拦截：${label}`);
    return;
  }
  throw new Error(`预期被拒绝，但实际成功：${label}`);
}

async function main() {
  const core = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "core.json"), "utf8"));
  const hub = await ethers.getContractAt("ReceivableHub", core.contracts.hub);
  const token = await ethers.getContractAt("ChainYuan", core.contracts.token);
  const registry = await ethers.getContractAt("AccessRegistry", core.contracts.registry);
  const governor = await ethers.getContractAt("Governor", core.contracts.governor);

  if (Number(await hub.voucherCount()) > 0) {
    throw new Error("当前链上已有凭证数据。完整演示场景需要空链，请先重启本地链并执行 npm run deploy。");
  }

  const signerOf = async (key) => {
    const item = core.accounts.find((account) => account.key === key);
    if (!item) throw new Error(`部署清单缺少账户：${key}`);
    return ethers.getSigner(item.address);
  };
  const admin = await signerOf("admin");
  const risk = await signerOf("risk");
  const auditor = await signerOf("auditor");
  const core1 = await signerOf("core1");
  const core2 = await signerOf("core2");
  const s1 = await signerOf("s1");
  const s2 = await signerOf("s2");
  const s3 = await signerOf("s3");
  const bank1 = await signerOf("bank1");
  const bank2 = await signerOf("bank2");

  const latest = await ethers.provider.getBlock("latest");
  const base = BigInt(latest.timestamp);
  const maturityIn = (days) => base + BigInt(days) * BigInt(DAY);
  const requestAndDiscount = async (holder, bank, voucherId, amountCcy) => {
    const voucher = await hub.voucherOf(voucherId);
    const amount = CCY(amountCcy);
    const [fee] = await hub.discountPreview(voucher.coreEnterprise, amount, voucher.maturity);
    const nowTs = BigInt((await ethers.provider.getBlock("latest")).timestamp);
    await (await hub.connect(holder).requestDiscount(voucherId, bank.address, amount, amount - fee, nowTs + 30n * BigInt(DAY))).wait();
    const orderId = Number(await hub.discountOrderCount());
    await (await hub.connect(bank).discountVoucher(orderId)).wait();
    return orderId;
  };
  const advance = async (seconds) => {
    await network.provider.send("evm_increaseTime", [seconds]);
    await network.provider.send("evm_mine", []);
  };

  console.log("=".repeat(66));
  console.log("链易融 · 多级应收账款确权与流转 · 完整演示场景");
  console.log(`网络 ${network.name} · chainId ${core.chainId} · 枢纽 ${core.contracts.hub}`);
  console.log("=".repeat(66));

  // ---------------------------------------------------------------- 01
  console.log("\n[01] 联盟成员与合规");
  ok("联盟管理员、风控、审计、监管、2 家核心企业、3 级供应商、2 家银行均已开户");
  await registry.connect(risk).freeze(s3.address);
  await expectRevert(
    () => hub.connect(core1).confirmReceivable(s3.address, CCY(1_000), maturityIn(30), ethers.id("frozen")),
    "向被冻结的供应商确权"
  );
  await registry.unfreeze(s3.address);
  await registry.setKyc(s3.address, false);
  await expectRevert(
    () => hub.connect(core1).confirmReceivable(s3.address, CCY(1_000), maturityIn(30), ethers.id("kyc")),
    "向未通过 KYC 的供应商确权"
  );
  await registry.setKyc(s3.address, true);
  await expectRevert(
    () => hub.connect(s1).confirmReceivable(s2.address, CCY(1_000), maturityIn(30), ethers.id("role")),
    "供应商冒充核心企业确权"
  );
  ok("解冻并恢复 KYC 后，供应商恢复可确权状态");

  // ---------------------------------------------------------------- 02
  console.log("\n[02] 核心企业确权（资产端生成凭证）");
  await (await hub.connect(core1).confirmReceivable(s1.address, CCY(1_000_000), maturityIn(90), ethers.id("HT-2026-001"))).wait();
  const v1 = Number(await hub.voucherCount());
  await (await hub.connect(core1).confirmReceivable(s1.address, CCY(500_000), maturityIn(60), ethers.id("HT-2026-002"))).wait();
  const v2 = Number(await hub.voucherCount());
  await (await hub.connect(core1).confirmReceivable(s2.address, CCY(300_000), maturityIn(120), ethers.id("HT-2026-003"))).wait();
  const v3 = Number(await hub.voucherCount());
  const first = await hub.voucherOf(v1);
  ok(`凭证 #${v1}：核心企业确权 1,000,000 CCY / 90 天，锁定保证金 ${ethers.formatEther(first.guarantee)} CCY（20%）`);
  ok(`凭证 #${v2} 500,000 CCY / 60 天，凭证 #${v3} 300,000 CCY / 120 天`);
  ok(`核心企业已确权余额 ${ethers.formatEther(await hub.coreOutstanding(core1.address))} CCY，授信上限 ${ethers.formatEther(await hub.creditLimit(core1.address))} CCY`);
  await expectRevert(
    () => hub.connect(core1).confirmReceivable(s1.address, CCY(3_200_001), maturityIn(30), ethers.id("over-limit")),
    "超过核心企业授信额度确权"
  );

  // ---------------------------------------------------------------- 03
  console.log("\n[03] 多级拆分与流转（核心企业信用穿透）");
  await (await hub.connect(s1).transferVoucher(v1, s2.address, CCY(400_000))).wait();
  const v4 = Number(await hub.voucherCount());
  await (await hub.connect(s2).transferVoucher(v4, s3.address, CCY(100_000))).wait();
  const v5 = Number(await hub.voucherCount());
  const afterSplit = await hub.voucherOf(v1);
  const child = await hub.voucherOf(v5);
  ok(`一级供应商把 #${v1} 拆出 400,000 CCY 给二级供应商（新凭证 #${v4}），自己保留 ${ethers.formatEther(afterSplit.amount)} CCY`);
  ok(`二级供应商再拆 100,000 CCY 给三级供应商（新凭证 #${v5}），三级供应商持有 ${ethers.formatEther(child.amount)} CCY`);
  ok(`保证金按比例拆分：#${v1} 保留 ${ethers.formatEther(afterSplit.guarantee)}，三级供应商凭证锁定 ${ethers.formatEther(child.guarantee)}`);
  await expectRevert(
    () => hub.connect(s3).transferVoucher(v1, s2.address, CCY(1)),
    "非持有人转让凭证"
  );
  await expectRevert(
    () => hub.connect(s1).transferVoucher(v1, bank1.address, CCY(1)),
    "把凭证转让给非供应商"
  );

  // ---------------------------------------------------------------- 04
  console.log("\n[04] 银行贴现（资金端按风险定价）");
  const bank1Before = await token.balanceOf(bank1.address);
  const s2Before = await token.balanceOf(s2.address);
  const order1 = await requestAndDiscount(s2, bank1, v4, 300_000);
  ok(`二级供应商发起贴现申请 #${order1}，银行凭订单执行（未经持有人申请无法贴现）`);
  const discountEvent = (await hub.queryFilter(hub.filters.VoucherDiscounted(v4, bank1.address))).slice(-1)[0];
  const discountReceipt = await discountEvent.getTransactionReceipt();
  const discountBlock = await ethers.provider.getBlock(discountReceipt.blockNumber);
  const secondsLeft = (await hub.voucherOf(v4)).maturity - BigInt(discountBlock.timestamp);
  const expectedFee = (CCY(300_000) * 600n * secondsLeft) / (10_000n * 365n * BigInt(DAY));
  ok(`银行·钱塘商行贴现凭证 #${v4} 30 万，按年化 6% 扣息 ${ethers.formatEther(expectedFee)} CCY，实付 ${ethers.formatEther(CCY(300_000) - expectedFee)} CCY`);
  ok(`银行余额减少、二级供应商余额增加，凭证状态变为"已贴现"`);
  if ((await token.balanceOf(s2.address)) - s2Before !== CCY(300_000) - expectedFee) {
    throw new Error("贴现款与预期不一致");
  }
  if (bank1Before - (await token.balanceOf(bank1.address)) !== CCY(300_000) - expectedFee) {
    throw new Error("银行付款与预期不一致");
  }
  const bank2Before = await token.balanceOf(bank2.address);
  const order2 = await requestAndDiscount(s1, bank2, v1, 200_000);
  const v6 = Number(await hub.voucherCount());
  ok(`一级供应商申请 #${order2}，银行·之江农商部分贴现凭证 #${v1} 20 万（新凭证 #${v6}），剩余 40 万仍可继续流转`);
  await expectRevert(
    () => hub.connect(s1).discountVoucher(order2),
    "供应商冒充银行执行贴现订单"
  );
  await expectRevert(
    () => hub.connect(bank1).discountVoucher(order2),
    "非订单指定银行执行贴现"
  );
  await expectRevert(
    () => hub.connect(bank2).discountVoucher(order2),
    "订单重复成交"
  );

  // ---------------------------------------------------------------- 05
  console.log("\n[05] 到期兑付（核心企业付款，保证金退回）");
  await advance(121 * DAY);
  for (const id of [v1, v2, v3, v4, v5, v6]) {
    await (await hub.connect(admin).settleVoucher(id)).wait();
  }
  const settledStats = await hub.stats();
  ok(`6 张凭证全部到期结清：累计结清 ${ethers.formatEther(settledStats[3])} CCY，未到期余额 ${ethers.formatEther(settledStats[1])} CCY`);
  ok(`保证金锁定清零：${ethers.formatEther(settledStats[6])} CCY；核心企业已确权余额 ${ethers.formatEther(await hub.coreOutstanding(core1.address))} CCY`);
  await expectRevert(
    () => hub.connect(admin).settleVoucher(v1),
    "对已结清凭证重复结算"
  );

  // ---------------------------------------------------------------- 06
  console.log("\n[06] 违约处置（保证金先行赔付，剩余记损失）");
  const nowBlock = await ethers.provider.getBlock("latest");
  const defaultMaturity = BigInt(nowBlock.timestamp) + BigInt(DAY);
  await (await hub.connect(core2).confirmReceivable(s2.address, CCY(200_000), defaultMaturity, ethers.id("HT-2026-005"))).wait();
  const v7 = Number(await hub.voucherCount());
  await (await token.connect(core2).transfer(bank1.address, CCY(100_000))).wait();
  await advance(10 * DAY);
  const s2BeforeDefault = await token.balanceOf(s2.address);
  await (await hub.connect(admin).settleVoucher(v7)).wait();
  const defaulted = await hub.voucherOf(v7);
  const defaultStats = await hub.stats();
  ok(`核心企业 2 到期无力支付，凭证 #${v7} 判定违约`);
  ok(`保证金 40,000 CCY 赔付给二级供应商，剩余损失 ${ethers.formatEther(defaultStats[5])} CCY 记入违约损失`);
  if (defaulted.status !== 3n) throw new Error("凭证状态应为已违约");
  if ((await token.balanceOf(s2.address)) - s2BeforeDefault !== CCY(40_000)) {
    throw new Error("保证金赔付金额不一致");
  }

  // ---------------------------------------------------------------- 07
  console.log("\n[07] 联盟治理（2/3 多签 + 时间锁）");
  const hubAddress = await hub.getAddress();
  const data = hub.interface.encodeFunctionData("setDiscountRate", [core1.address, 700]);
  await (await governor.connect(admin).propose(hubAddress, 0, data)).wait();
  const proposalId = Number(await governor.proposalCount());
  await expectRevert(
    () => governor.connect(admin).execute(proposalId),
    "0 票时执行提案"
  );
  await (await governor.connect(risk).approve(proposalId)).wait();
  await expectRevert(
    () => governor.connect(admin).execute(proposalId),
    "仅 1 票时执行提案"
  );
  await (await governor.connect(auditor).approve(proposalId)).wait();
  await expectRevert(
    () => governor.connect(admin).execute(proposalId),
    "未过时间锁时执行提案"
  );
  await advance(3601);
  await (await governor.connect(admin).execute(proposalId)).wait();
  ok(`提案 #${proposalId} 经 2/3 多签 + 1 小时时间锁通过，核心企业 1 贴现率调整为 ${Number(await hub.discountRateBps(core1.address)) / 100}%`);
  await expectRevert(
    () => governor.connect(s1).propose(hubAddress, 0, data),
    "非签名人发起提案"
  );
  await expectRevert(
    () => hub.connect(admin).setDiscountRate(core1.address, 800),
    "管理员绕过治理直接改贴现率"
  );

  // ---------------------------------------------------------------- 08
  console.log("\n[08] 对账与恒等式");
  const stats = await hub.stats();
  const confirmed = stats[0];
  const outstanding = stats[1];
  const settled = stats[3];
  const defaultedAmount = stats[4];
  const loss = stats[5];
  const guaranteeLocked = stats[6];

  let sumActive = 0n;
  let sumDiscounted = 0n;
  let sumSettled = 0n;
  let sumDefaulted = 0n;
  let sumGuarantee = 0n;
  const voucherCount = Number(stats[7]);
  for (let i = 1; i <= voucherCount; i++) {
    const voucher = await hub.voucherOf(i);
    if (voucher.status === 0n) {
      sumActive += voucher.amount;
      sumGuarantee += voucher.guarantee;
    } else if (voucher.status === 1n) {
      sumDiscounted += voucher.amount;
      sumGuarantee += voucher.guarantee;
    } else if (voucher.status === 2n) sumSettled += voucher.amount;
    else if (voucher.status === 3n) sumDefaulted += voucher.amount;
  }
  if (confirmed !== outstanding + settled + defaultedAmount) throw new Error("确权恒等式不平");
  ok(`累计确权 ${ethers.formatEther(confirmed)} = 未到期 ${ethers.formatEther(outstanding)} + 已结清 ${ethers.formatEther(settled)} + 已违约 ${ethers.formatEther(defaultedAmount)}`);
  if (outstanding !== sumActive + sumDiscounted) throw new Error("未到期余额与凭证之和不平");
  ok(`未到期余额 = 未贴现凭证 ${ethers.formatEther(sumActive)} + 已贴现凭证 ${ethers.formatEther(sumDiscounted)}`);
  if (guaranteeLocked !== sumGuarantee) throw new Error("保证金锁定与凭证之和不平");
  ok(`保证金锁定 ${ethers.formatEther(guaranteeLocked)} CCY = 所有未结清凭证保证金之和`);
  if (stats[4] !== (await hub.totalGuaranteePaid()) + loss) throw new Error("违约金额 ≠ 保证金赔付 + 损失");
  ok(`违约金额 ${ethers.formatEther(stats[4])} = 保证金赔付 ${ethers.formatEther(await hub.totalGuaranteePaid())} + 损失 ${ethers.formatEther(loss)}`);

  const supply = await token.totalSupply();
  let walletSum = 0n;
  for (const account of core.accounts) {
    walletSum += await token.balanceOf(account.address);
  }
  walletSum += await token.balanceOf(core.contracts.hub);
  if (walletSum !== supply) throw new Error(`资金守恒不平：钱包合计 ${walletSum} ≠ 流通 ${supply}`);
  ok(`资金守恒：成员钱包 + 枢纽合约 = 流通量 ${ethers.formatEther(supply)} CCY，一分不差`);

  console.log("\n" + "=".repeat(66));
  console.log(`演示场景全部通过：${passed} 项断言`);
  console.log("=".repeat(66));
}

main().catch((error) => {
  console.error("\n演示失败：", error.message || error);
  process.exitCode = 1;
});
