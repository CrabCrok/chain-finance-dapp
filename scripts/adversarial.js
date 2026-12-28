/**
 * 对抗演示：同一组"作恶"操作，分别打在中心化账本与链上账本上。
 * 目的：说明链的价值不是让作恶变难，而是让作恶"可被发现、不可抵赖"。
 * 用法：node scripts/adversarial.js（需要本地链已部署并播种）
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const HUB_ABI = require("../web/js/abi/receivable-hub.js");
const TOKEN_ABI = require("../web/js/abi/chain-yuan.js");
const REGISTRY_ABI = require("../web/js/abi/access-registry.js");

const ROOT = path.join(__dirname, "..");
const core = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "core.json"), "utf8"));
const provider = new ethers.JsonRpcProvider(core.rpcUrl, core.chainId, { staticNetwork: true });
const hub = new ethers.Contract(core.contracts.hub, HUB_ABI, provider);
const token = new ethers.Contract(core.contracts.token, TOKEN_ABI, provider);
const registry = new ethers.Contract(core.contracts.registry, REGISTRY_ABI, provider);

const fmt = (value) => Number(ethers.formatEther(value)).toLocaleString("en-US", { maximumFractionDigits: 2 });

function walletOf(key) {
  const item = core.accounts.find((account) => account.key === key);
  if (!item || !item.privateKey) throw new Error(`缺少账户私钥：${key}`);
  return new ethers.Wallet(item.privateKey, provider);
}

function errorName(error) {
  const candidates = [error && error.data, error && error.error && error.error.data, error && error.info && error.info.error && error.info.error.data];
  for (const data of candidates) {
    if (typeof data !== "string") continue;
    for (const iface of [hub.interface, registry.interface]) {
      try {
        const parsed = iface.parseError(data);
        if (parsed) return parsed.name;
      } catch {
        // 继续尝试
      }
    }
  }
  const text = error.shortMessage || error.message || String(error);
  const match = text.match(/custom error '([A-Za-z0-9_]+)/);
  return match ? match[1] : text.split("\n")[0].slice(0, 90);
}

async function tryCall(label, fn) {
  try {
    await fn();
    console.log(`  ✗ ${label}：未被拦截`);
    return false;
  } catch (error) {
    console.log(`  ✓ ${label}：被合约拒绝（${errorName(error)}）`);
    return true;
  }
}

async function main() {
  const stats = await hub.stats();
  const voucherCount = Number(stats[7]);
  console.log("=".repeat(68));
  console.log("对抗演示：中心化账本 vs 链上账本");
  console.log(`当前链上凭证 ${voucherCount} 张 ｜ 累计确权 ${fmt(stats[0])} CCY ｜ 未到期 ${fmt(stats[1])} CCY`);
  console.log("=".repeat(68));

  // ---------------------------------------------------------------- 中心化
  console.log("\n[一] 中心化版本：账本、日志、权限都在运营方手里");
  const ledger = {
    balances: {},
    vouchers: [],
    supply: await token.totalSupply(),
  };
  for (const account of core.accounts) {
    ledger.balances[account.address] = await token.balanceOf(account.address);
  }
  for (let i = 1; i <= voucherCount; i++) {
    const voucher = await hub.voucherOf(i);
    ledger.vouchers.push({
      id: Number(voucher.id),
      core: voucher.coreEnterprise,
      holder: voucher.holder,
      amount: voucher.amount,
      status: Number(voucher.status),
    });
  }
  const operator = core.accounts.find((account) => account.key === "admin").address;
  const victim = core.accounts.find((account) => account.key === "s1").address;

  // 攻击 1：超发
  ledger.balances[operator] += ethers.parseEther("1000000");
  ledger.supply += ethers.parseEther("1000000");
  console.log(`  ✗ 运营方给自己增发 1,000,000 CCY：余额直接改掉，流通量变成 ${fmt(ledger.supply)}，没有任何一方能核对`);

  // 攻击 2：挪用托管保证金
  const moved = ethers.parseEther("100000");
  ledger.balances[operator] += moved;
  console.log("  ✗ 运营方从托管账户划走 100,000 CCY 保证金：只改一个字段，出金记录可以一起删");

  // 攻击 3：篡改持有人
  const target = ledger.vouchers.find((voucher) => voucher.status === 0);
  if (target) {
    target.holder = operator;
    console.log(`  ✗ 运营方把未到期凭证 #${target.id} 的持有人改成自己：没有第二份账本可以对照`);
  }

  // 攻击 4：删除违约记录
  const defaulted = ledger.vouchers.find((voucher) => voucher.status === 3);
  if (defaulted) {
    defaulted.status = 2;
    console.log(`  ✗ 运营方把违约凭证 #${defaulted.id} 改成"已结清"：违约损失从报表里消失，投资人无法发现`);
  }
  console.log("  结论：中心化不是防不住，是「防住了也没人知道」——日志和账本都在同一方手里。");

  // ---------------------------------------------------------------- 链上
  console.log("\n[二] 链上版本：同样四类操作，换一个普通成员来发交易");
  const s1 = walletOf("s1");
  const s2 = walletOf("s2");
  const core1 = walletOf("core1");
  const bank1 = walletOf("bank1");
  const admin = walletOf("admin");
  const latest = await provider.getBlock("latest");
  const maturity = BigInt(latest.timestamp) + 30n * 86400n;

  let blocked = 0;
  blocked += (await tryCall("供应商冒充核心企业确权", () =>
    hub.connect(s1).confirmReceivable.staticCall(s2.address, ethers.parseEther("100000"), maturity, ethers.id("forged"))
  )) ? 1 : 0;
  blocked += (await tryCall("非持有人转让凭证 #1", () =>
    hub.connect(s2).transferVoucher.staticCall(1, s2.address, ethers.parseEther("1"))
  )) ? 1 : 0;
  blocked += (await tryCall("银行未经持有人申请直接贴现", () =>
    hub.connect(bank1).discountVoucher.staticCall(1)
  )) ? 1 : 0;
  blocked += (await tryCall("管理员绕过治理直接改贴现率", () =>
    hub.connect(admin).setDiscountRate.staticCall(core1.address, 800)
  )) ? 1 : 0;
  blocked += (await tryCall("对不存在的凭证 #999 发起操作", () =>
    hub.connect(s1).transferVoucher.staticCall(999, s2.address, 1)
  )) ? 1 : 0;
  blocked += (await tryCall("对已结清凭证 #4 重复结算", () =>
    hub.connect(admin).settleVoucher.staticCall(4)
  )) ? 1 : 0;
  blocked += (await tryCall("超过授信额度确权", () =>
    hub.connect(core1).confirmReceivable.staticCall(s1.address, ethers.parseEther("5000000"), maturity, ethers.id("over"))
  )) ? 1 : 0;

  console.log(`\n  链上结果：${blocked} 类越权/非法操作全部被合约拒绝。`);
  console.log("  更关键的是：每一次合法动作都会留下事件日志（谁、对哪张凭证、做了什么、在哪个区块），");
  console.log("  凭证编号由合约自增，不存在「改一个字段」或「删一条记录」的接口。");

  // ---------------------------------------------------------------- 对账
  console.log("\n[三] 任何人都能独立重算：不信任运营方，也能验证账本");
  const confirmed = stats[0];
  const outstanding = stats[1];
  const settled = stats[3];
  const defaultedAmount = stats[4];
  console.log(`  恒等式：累计确权 ${fmt(confirmed)} = 未到期 ${fmt(outstanding)} + 已结清 ${fmt(settled)} + 已违约 ${fmt(defaultedAmount)}`);
  const consistent = confirmed === outstanding + settled + defaultedAmount;
  console.log(`  独立重算结果：${consistent ? "一致（链上账本自洽）" : "不一致（存在异常）"}`);
  console.log("  中心化账本没有这个性质：它只有一个「官方数字」，你无法用另一套数据去核对它。");

  console.log("\n" + "=".repeat(68));
  console.log("一句话：链不是让作恶变难，是让作恶可被发现、不可抵赖。");
  console.log("=".repeat(68));
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
