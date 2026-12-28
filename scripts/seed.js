/**
 * 播种演示数据：确权、拆分、贴现、结清、违约各留一笔，供前端与日报直接展示。
 * 用法：npx hardhat run scripts/seed.js --network localhost
 * 注意：只在空链（voucherCount == 0）上执行；重复执行会跳过。
 */
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const CCY = (value) => ethers.parseEther(String(value));
const DAY = 86400;

async function main() {
  const core = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "core.json"), "utf8"));
  const hub = await ethers.getContractAt("ReceivableHub", core.contracts.hub);
  const token = await ethers.getContractAt("ChainYuan", core.contracts.token);

  if (Number(await hub.voucherCount()) > 0) {
    console.log("链上已有凭证数据，跳过播种。需要重建请重启本地链后再执行 npm run start。");
    return;
  }

  const signerOf = async (key) => {
    const item = core.accounts.find((account) => account.key === key);
    if (!item) throw new Error(`部署清单缺少账户：${key}`);
    return ethers.getSigner(item.address);
  };
  const admin = await signerOf("admin");
  const core1 = await signerOf("core1");
  const core2 = await signerOf("core2");
  const s1 = await signerOf("s1");
  const s2 = await signerOf("s2");
  const bank1 = await signerOf("bank1");
  const bank2 = await signerOf("bank2");

  const latest = await ethers.provider.getBlock("latest");
  const base = BigInt(latest.timestamp);
  const confirm = async (coreSigner, supplierSigner, amount, days, tag) => {
    const maturity = base + BigInt(days) * BigInt(DAY);
    await (await hub.connect(coreSigner).confirmReceivable(supplierSigner.address, CCY(amount), maturity, ethers.id(tag))).wait();
    return Number(await hub.voucherCount());
  };
  /** 持有人发起贴现申请 → 指定银行凭订单执行，演示真实的两步授权流程 */
  const requestAndDiscount = async (holder, bank, voucherId, amountCcy) => {
    const voucher = await hub.voucherOf(voucherId);
    const amount = CCY(amountCcy);
    const [fee] = await hub.discountPreview(voucher.coreEnterprise, amount, voucher.maturity);
    const minProceeds = amount - fee;
    const nowTs = BigInt((await ethers.provider.getBlock("latest")).timestamp);
    await (await hub.connect(holder).requestDiscount(voucherId, bank.address, amount, minProceeds, nowTs + 30n * BigInt(DAY))).wait();
    const orderId = Number(await hub.discountOrderCount());
    await (await hub.connect(bank).discountVoucher(orderId)).wait();
    return orderId;
  };

  console.log("1/7 核心企业确权 ...");
  const v1 = await confirm(core1, s1, 1_000_000, 90, "HT-2026-001");
  const v2 = await confirm(core1, s1, 500_000, 60, "HT-2026-002");
  const v3 = await confirm(core1, s2, 300_000, 120, "HT-2026-003");
  const v4 = await confirm(core1, s1, 50_000, 1, "HT-2026-004");
  const v5 = await confirm(core2, s2, 80_000, 1, "HT-2026-005");
  console.log(`  凭证 #${v1} 100 万 / 90 天，#${v2} 50 万 / 60 天，#${v3} 30 万 / 120 天，#${v4} 5 万 / 1 天，#${v5} 8 万 / 1 天`);

  console.log("2/7 一级供应商拆分 40 万给二级供应商 ...");
  await (await hub.connect(s1).transferVoucher(v1, s2.address, CCY(400_000))).wait();
  const v6 = Number(await hub.voucherCount());
  console.log(`  凭证 #${v1} 剩余 60 万，新凭证 #${v6} 40 万归二级供应商`);

  console.log("3/7 二级供应商发起贴现申请，银行·钱塘商行凭订单贴现 40 万 ...");
  const order1 = await requestAndDiscount(s2, bank1, v6, 400_000);
  console.log(`  订单 #${order1} 已成交，凭证 #${v6} 贴现给银行·钱塘商行`);

  console.log("4/7 一级供应商发起贴现申请，银行·之江农商部分贴现 20 万 ...");
  const order2 = await requestAndDiscount(s1, bank2, v1, 200_000);
  const v7 = Number(await hub.voucherCount());
  console.log(`  订单 #${order2} 已成交，凭证 #${v1} 剩余 40 万，新凭证 #${v7} 20 万已贴现给银行·之江农商`);

  console.log("5/7 核心企业 2 资金链断裂（转走 25 万），准备违约样本 ...");
  await (await token.connect(core2).transfer(bank1.address, CCY(250_000))).wait();

  console.log("6/7 时间推进 2 天，结清短期凭证 #4 ...");
  await network.provider.send("evm_increaseTime", [2 * DAY]);
  await network.provider.send("evm_mine", []);
  await (await hub.connect(admin).settleVoucher(v4)).wait();

  console.log("7/7 再推进 8 天，判定凭证 #5 违约 ...");
  await network.provider.send("evm_increaseTime", [8 * DAY]);
  await network.provider.send("evm_mine", []);
  await (await hub.connect(admin).settleVoucher(v5)).wait();

  const stats = await hub.stats();
  console.log("\n播种完成：");
  console.log(`  凭证总数 ${stats[7]} ｜ 累计确权 ${ethers.formatEther(stats[0])} CCY ｜ 未到期 ${ethers.formatEther(stats[1])} CCY`);
  console.log(`  累计贴现 ${ethers.formatEther(stats[2])} CCY ｜ 已结清 ${ethers.formatEther(stats[3])} CCY ｜ 已违约 ${ethers.formatEther(stats[4])} CCY`);
  console.log(`  违约损失 ${ethers.formatEther(stats[5])} CCY ｜ 保证金锁定 ${ethers.formatEther(stats[6])} CCY`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
