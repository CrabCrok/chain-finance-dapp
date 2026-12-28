/**
 * 日终对账：从链上状态独立重算六组恒等式，任一项不平退出码为 2。
 * 用法：node scripts/reconcile.js
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const HUB_ABI = require("../web/js/abi/receivable-hub.js");
const TOKEN_ABI = require("../web/js/abi/chain-yuan.js");

const ROOT = path.join(__dirname, "..");
const core = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "core.json"), "utf8"));
const provider = new ethers.JsonRpcProvider(core.rpcUrl, core.chainId, { staticNetwork: true });
const hub = new ethers.Contract(core.contracts.hub, HUB_ABI, provider);
const token = new ethers.Contract(core.contracts.token, TOKEN_ABI, provider);

const fmt = (value) => Number(ethers.formatEther(value)).toLocaleString("en-US", { maximumFractionDigits: 2 });
const checks = [];
const failures = [];

function check(name, condition, detail) {
  checks.push({ name, ok: Boolean(condition), detail });
  if (!condition) failures.push(`${name}：${detail}`);
}

async function main() {
  const blockNumber = await provider.getBlockNumber();
  const stats = await hub.stats();
  const confirmed = stats[0];
  const outstanding = stats[1];
  const discounted = stats[2];
  const settled = stats[3];
  const defaulted = stats[4];
  const loss = stats[5];
  const guaranteeLocked = stats[6];
  const voucherCount = Number(stats[7]);

  const vouchers = [];
  for (let i = 1; i <= voucherCount; i++) {
    vouchers.push(await hub.voucherOf(i));
  }

  const sums = { active: 0n, discounted: 0n, settled: 0n, defaulted: 0n, guarantee: 0n };
  const coreSums = new Map();
  const holderSums = new Map();
  for (const voucher of vouchers) {
    const status = Number(voucher.status);
    if (status === 0) {
      sums.active += voucher.amount;
      sums.guarantee += voucher.guarantee;
    } else if (status === 1) {
      sums.discounted += voucher.amount;
      sums.guarantee += voucher.guarantee;
    } else if (status === 2) sums.settled += voucher.amount;
    else if (status === 3) sums.defaulted += voucher.amount;
    else if (status === 4) sums.settled += voucher.amount; // 隔离托管待领取：核心企业已履约，计入已结清口径

    if (status === 0 || status === 1) {
      const coreKey = voucher.coreEnterprise.toLowerCase();
      coreSums.set(coreKey, (coreSums.get(coreKey) || 0n) + voucher.amount);
      const holderKey = voucher.holder.toLowerCase();
      holderSums.set(holderKey, (holderSums.get(holderKey) || 0n) + voucher.amount);
    }
  }

  const totalSupply = await token.totalSupply();
  const totalIssued = await token.totalIssued();
  const totalBurned = await token.totalBurned();
  const reserve = await token.reserveBalance();
  const totalGuaranteePaid = await hub.totalGuaranteePaid();

  // 1. 货币恒等式
  check("货币发行恒等式", totalSupply === totalIssued - totalBurned, `流通 ${fmt(totalSupply)} = 发行 ${fmt(totalIssued)} − 回收 ${fmt(totalBurned)}`);
  check("储备覆盖", reserve >= totalSupply, `储备 ${fmt(reserve)} ≥ 流通 ${fmt(totalSupply)}`);

  // 2. 凭证恒等式
  check(
    "确权恒等式",
    confirmed === outstanding + settled + defaulted,
    `累计确权 ${fmt(confirmed)} = 未到期 ${fmt(outstanding)} + 已结清 ${fmt(settled)} + 已违约 ${fmt(defaulted)}`
  );
  check(
    "凭证状态汇总",
    confirmed === sums.active + sums.discounted + sums.settled + sums.defaulted,
    `凭证面值合计 ${fmt(sums.active + sums.discounted + sums.settled + sums.defaulted)} = 累计确权 ${fmt(confirmed)}`
  );
  check(
    "未到期余额",
    outstanding === sums.active + sums.discounted,
    `未到期 ${fmt(outstanding)} = 未贴现 ${fmt(sums.active)} + 已贴现 ${fmt(sums.discounted)}`
  );

  // 3. 保证金
  check(
    "保证金锁定",
    guaranteeLocked === sums.guarantee,
    `合约锁定 ${fmt(guaranteeLocked)} = 未结清凭证保证金之和 ${fmt(sums.guarantee)}`
  );
  const hubBalance = await token.balanceOf(core.contracts.hub);
  let claimableSum = 0n;
  for (const account of core.accounts) {
    claimableSum += await hub.claimableBalance(account.address);
  }
  check(
    "保证金专户余额",
    hubBalance >= guaranteeLocked + claimableSum,
    `枢纽合约余额 ${fmt(hubBalance)} ≥ 锁定保证金 ${fmt(guaranteeLocked)} + 隔离托管待领取 ${fmt(claimableSum)}`
  );

  // 4. 核心企业应付
  let coreOk = true;
  const coreDetails = [];
  for (const account of core.accounts.filter((item) => item.role === 2)) {
    const onChain = await hub.coreOutstanding(account.address);
    const expected = coreSums.get(account.address.toLowerCase()) || 0n;
    coreDetails.push(`${account.label} ${fmt(onChain)}`);
    if (onChain !== expected) coreOk = false;
  }
  check("核心企业已确权余额", coreOk, coreDetails.join(" ｜ "));

  // 5. 违约
  check(
    "违约金额拆分",
    defaulted === totalGuaranteePaid + loss,
    `违约 ${fmt(defaulted)} = 保证金赔付 ${fmt(totalGuaranteePaid)} + 损失 ${fmt(loss)}`
  );
  check("累计贴现口径", discounted >= sums.discounted, `累计贴现 ${fmt(discounted)} ≥ 当前已贴现 ${fmt(sums.discounted)}`);

  // 6. 资金守恒
  let walletSum = 0n;
  const balances = [];
  for (const account of core.accounts) {
    const balance = await token.balanceOf(account.address);
    walletSum += balance;
    if (balance > 0n) balances.push(`${account.label} ${fmt(balance)}`);
  }
  walletSum += hubBalance;
  check(
    "资金守恒",
    walletSum === totalSupply,
    `成员钱包 + 枢纽 = ${fmt(walletSum)}，流通量 ${fmt(totalSupply)}`
  );

  console.log("=".repeat(66));
  console.log(`链易融 · 日终试算平衡表（区块 #${blockNumber}）`);
  console.log("=".repeat(66));
  console.log("\n[货币]");
  console.log(`  流通 ${fmt(totalSupply)} ｜ 发行 ${fmt(totalIssued)} ｜ 回收 ${fmt(totalBurned)} ｜ 储备 ${fmt(reserve)} ｜ 储备率 ${(Number(await token.reserveRatioBps()) / 100).toFixed(2)}%`);
  console.log("\n[凭证]");
  console.log(`  凭证 ${voucherCount} 张 ｜ 确权 ${fmt(confirmed)} ｜ 未到期 ${fmt(outstanding)} ｜ 已结清 ${fmt(settled)} ｜ 已违约 ${fmt(defaulted)}`);
  console.log(`  未贴现 ${fmt(sums.active)} ｜ 已贴现 ${fmt(sums.discounted)} ｜ 贴现手续费累计 ${fmt(await hub.totalDiscountFee())}`);
  console.log("\n[保证金与违约]");
  console.log(`  锁定保证金 ${fmt(guaranteeLocked)} ｜ 枢纽余额 ${fmt(hubBalance)} ｜ 累计赔付 ${fmt(totalGuaranteePaid)} ｜ 损失 ${fmt(loss)}`);
  console.log("\n[资金分布]");
  console.log(`  ${balances.join(" ｜ ")}`);
  console.log("\n[对账校验]");
  for (const item of checks) {
    console.log(`  ${item.ok ? "✓" : "✗"} ${item.name}：${item.detail}`);
  }
  console.log("\n" + "=".repeat(66));
  if (failures.length) {
    console.log(`对账失败 ${failures.length} 项：`);
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exitCode = 2;
  } else {
    console.log(`对账全部通过（${checks.length} 项）`);
  }
}

main().catch((error) => {
  console.error("对账执行失败：", error.message || error);
  process.exitCode = 2;
});
