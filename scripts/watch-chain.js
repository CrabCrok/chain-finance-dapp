#!/usr/bin/env node
/**
 * 终端区块观察器：把本地链的新区块实时打印到终端。
 * 每个区块显示：区块高度、区块哈希、父区块、出块时间、交易数、Gas 消耗、交易哈希，
 * 并尝试解码交易调用的合约方法与参与方，方便演示时直接看到「确权 / 拆分 / 贴现 / 结算」上链。
 *
 * 用法：
 *   node scripts/watch-chain.js              启动后先展示最近 3 个区块，再实时监听
 *   node scripts/watch-chain.js --tail=0     不展示历史区块，只打印之后的新块
 *   node scripts/watch-chain.js --interval=800
 * 也随 `npm run start` 自动启动。
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const hit = argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : fallback;
};
const TAIL = Math.max(0, Number(arg("tail", "3")) || 0);
const INTERVAL = Math.max(300, Number(arg("interval", "1000")) || 1000);

// ------------------------------------------------------------------ 颜色
const COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code, text) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
const green = (text) => paint("32", text);
const greenBold = (text) => paint("1;32", text);
const cyan = (text) => paint("36", text);
const yellow = (text) => paint("33", text);
const dim = (text) => paint("2", text);

// ------------------------------------------------------------------ ABI 与部署信息
const HUB_ABI = require("../web/js/abi/receivable-hub.js");
const TOKEN_ABI = require("../web/js/abi/chain-yuan.js");
const REGISTRY_ABI = require("../web/js/abi/access-registry.js");
const GOVERNOR_ABI = require("../web/js/abi/governor.js");

const hubIface = new ethers.Interface(HUB_ABI);
const tokenIface = new ethers.Interface(TOKEN_ABI);
const registryIface = new ethers.Interface(REGISTRY_ABI);
const governorIface = new ethers.Interface(GOVERNOR_ABI);

const ROLE_NAMES = ["合约账户", "供应商", "核心企业", "银行/保理商", "监管方", "风控", "审计", "管理员"];

let deployment = null;
let deploymentMtime = 0;
let labels = new Map();
let contractKeys = new Map();

/** 读取部署清单；文件更新（重新部署）时自动刷新标签与合约地址 */
function loadDeployment(force = false) {
  const file = path.join(ROOT, "deployments", "core.json");
  try {
    const stat = fs.statSync(file);
    if (!force && stat.mtimeMs === deploymentMtime) return;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    deployment = raw;
    deploymentMtime = stat.mtimeMs;
    labels = new Map();
    contractKeys = new Map();
    for (const account of raw.accounts || []) labels.set(String(account.address).toLowerCase(), account.label);
    for (const [key, address] of Object.entries(raw.contracts || {})) contractKeys.set(String(address).toLowerCase(), key);
  } catch {
    // 首次启动时部署文件可能还没生成，稍后重试
  }
}

const short = (address) => {
  const text = String(address || "");
  if (!text) return "—";
  return text.length <= 14 ? text : `${text.slice(0, 6)}…${text.slice(-4)}`;
};
const labelOf = (address) => labels.get(String(address || "").toLowerCase()) || short(address);
const fmtAmount = (value) =>
  Number(ethers.formatEther(value)).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
const fmtInt = (value) => Number(value).toLocaleString("en-US");

function dateOf(seconds) {
  const date = new Date(Number(seconds) * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function timeOf(seconds) {
  const date = new Date(Number(seconds) * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return sameDay ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

/** 把一笔交易翻译成「谁 · 做了什么 · 细节」 */
function describeTx(tx) {
  const from = labelOf(tx.from);
  const to = String(tx.to || "").toLowerCase();
  const data = tx.data || "0x";
  if (data.length <= 2) {
    return { from, action: "ETH 转账", detail: `${ethers.formatEther(tx.value || 0)} ETH` };
  }
  const key = contractKeys.get(to);
  const iface =
    key === "hub" ? hubIface : key === "token" ? tokenIface : key === "registry" ? registryIface : key === "governor" ? governorIface : null;
  if (!iface) return { from, action: "合约调用", detail: to };
  let parsed;
  try {
    parsed = iface.parseTransaction({ data, value: tx.value });
  } catch {
    return { from, action: "合约调用", detail: to };
  }
  const a = parsed.args;
  switch (parsed.name) {
    case "confirmReceivable":
      return {
        from,
        action: "确权应收",
        detail: `${fmtAmount(a[1])} CCY → ${labelOf(a[0])}（到期 ${dateOf(a[2])}）`,
      };
    case "transferVoucher":
      return { from, action: "拆分转让", detail: `凭证 #${a[0]} 的 ${fmtAmount(a[2])} CCY → ${labelOf(a[1])}` };
    case "requestDiscount":
      return { from, action: "发起贴现申请", detail: `凭证 #${a[0]} 的 ${fmtAmount(a[2])} CCY → ${labelOf(a[1])}（最低实收 ${fmtAmount(a[3])} CCY）` };
    case "cancelDiscountRequest":
      return { from, action: "撤销贴现申请", detail: `订单 #${a[0]}` };
    case "discountVoucher":
      return { from, action: "银行凭订单贴现", detail: `订单 #${a[0]}` };
    case "claimWithheld":
      return { from, action: "领取隔离托管款", detail: labelOf(from) };
    case "settleVoucher":
      return { from, action: "到期结算", detail: `凭证 #${a[0]}` };
    case "transfer":
      return { from, action: "CCY 转账", detail: `${fmtAmount(a[1])} CCY → ${labelOf(a[0])}` };
    case "openAccount":
      return { from, action: "开立成员", detail: `${labelOf(a[0])}（角色 ${ROLE_NAMES[Number(a[1])] || a[1]}）` };
    case "setKyc":
      return { from, action: "KYC 变更", detail: `${labelOf(a[0])} → ${a[1] ? "通过" : "取消"}` };
    case "freeze":
      return { from, action: "冻结账户", detail: labelOf(a[0]) };
    case "unfreeze":
      return { from, action: "解冻账户", detail: labelOf(a[0]) };
    case "propose":
      return { from, action: "发起治理提案", detail: `目标合约 ${short(a[0])}` };
    case "approve":
      return { from, action: "审批提案", detail: `提案 #${a[0]}` };
    case "execute":
      return { from, action: "执行提案", detail: `提案 #${a[0]}` };
    case "issue":
      return { from, action: "发行 CCY", detail: `${fmtAmount(a[1])} CCY → ${labelOf(a[0])}` };
    case "redeem":
      return { from, action: "回收 CCY", detail: `${fmtAmount(a[1])} CCY` };
    default:
      return { from, action: parsed.name, detail: "" };
  }
}

async function printBlock(provider, block) {
  // ethers v6：block.transactions 是哈希数组，完整交易对象在 prefetchedTransactions 里
  let txs = block.prefetchedTransactions || [];
  if (!txs.length && (block.transactions || []).length) {
    txs = [];
    for (const item of block.transactions) {
      const hash = typeof item === "string" ? item : item.hash;
      const tx = await provider.getTransaction(hash);
      if (tx) txs.push(tx);
    }
  }
  const bar = green("│");
  const lines = [];
  lines.push(green("┌─ ") + greenBold("新区块已打包") + green(" " + "─".repeat(42)));
  lines.push(`${bar} ${cyan("区块高度")}   #${block.number}`);
  lines.push(`${bar} ${cyan("区块哈希")}   ${block.hash}`);
  lines.push(`${bar} ${cyan("父区块")}     ${block.parentHash}`);
  lines.push(`${bar} ${cyan("出块时间")}   ${timeOf(block.timestamp)}`);
  lines.push(`${bar} ${cyan("交易数")}     ${txs.length} 笔`);
  lines.push(`${bar} ${cyan("Gas 消耗")}   ${fmtInt(block.gasUsed)}${block.gasLimit ? dim(` / ${fmtInt(block.gasLimit)}`) : ""}`);
  if (!txs.length) {
    lines.push(`${bar} ${cyan("交易哈希")}   —`);
  } else {
    txs.forEach((tx, index) => {
      const desc = describeTx(tx);
      const prefix = index === 0 ? `${bar} ${cyan("交易哈希")}   ` : `${bar}            `;
      lines.push(`${prefix}${tx.hash}`);
      lines.push(`${bar}            ${dim("↳")} ${desc.from} ${dim("·")} ${yellow(desc.action)}${desc.detail ? " " + desc.detail : ""}`);
    });
  }
  lines.push(green("└" + "─".repeat(58)));
  console.log("\n" + lines.join("\n"));
}

async function printHeader(provider, latest, rpcUrl, chainId) {
  loadDeployment(true);
  let voucherCount = null;
  let confirmed = null;
  let outstanding = null;
  try {
    if (deployment) {
      const hub = new ethers.Contract(deployment.contracts.hub, HUB_ABI, provider);
      const stats = await hub.stats();
      voucherCount = Number(stats[7]);
      confirmed = fmtAmount(stats[0]);
      outstanding = fmtAmount(stats[1]);
    }
  } catch {
    // 链上统计读取失败不影响区块监听
  }
  const c = (deployment && deployment.contracts) || {};
  const lines = [
    "",
    green("═".repeat(60)),
    "  " + greenBold("链易融 · 终端区块观察器") + dim("   新区块会实时打印在下方，Ctrl+C 退出"),
    green("─".repeat(60)),
    `  ${cyan("RPC 节点")}   ${rpcUrl}（chainId ${chainId}）`,
    `  ${cyan("当前区块")}   #${latest}`,
    `  ${cyan("合约地址")}   Hub ${short(c.hub)} ｜ CCY ${short(c.token)} ｜ 名册 ${short(c.registry)} ｜ 治理 ${short(c.governor)}`,
  ];
  if (voucherCount !== null) {
    lines.push(
      `  ${cyan("链上凭证")}   ${voucherCount} 张 ｜ 累计确权 ${confirmed} CCY ｜ 未到期 ${outstanding} CCY`
    );
  }
  lines.push(`  ${cyan("监听状态")}   正在监听新区块…`);
  lines.push(green("═".repeat(60)));
  console.log(lines.join("\n"));
}

async function main() {
  loadDeployment(true);
  if (!deployment) {
    console.error("未找到 deployments/core.json，请先运行 npm run start 部署合约。");
    process.exitCode = 1;
    return;
  }
  const rpcUrl = process.env.RPC_URL || deployment.rpcUrl || "http://127.0.0.1:8545";
  const chainId = Number(deployment.chainId || 31337);
  const provider = new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });

  let lastSeen = null;
  let offline = false;

  const loop = async () => {
    try {
      const latest = await provider.getBlockNumber();
      if (offline) {
        console.log(green("  ✓ 已重新连接链节点"));
        offline = false;
      }
      if (lastSeen === null) {
        await printHeader(provider, latest, rpcUrl, chainId);
        const from = Math.max(0, latest - TAIL + 1);
        for (let n = from; n <= latest; n++) {
          const block = await provider.getBlock(n, true);
          if (block) await printBlock(provider, block);
        }
        lastSeen = latest;
      } else if (latest < lastSeen) {
        console.log(yellow(`  ⚠ 检测到本地链重启（区块高度 ${lastSeen} → ${latest}），重新开始监听`));
        lastSeen = latest;
        loadDeployment(true);
      } else if (latest > lastSeen) {
        for (let n = lastSeen + 1; n <= latest; n++) {
          const block = await provider.getBlock(n, true);
          if (block) await printBlock(provider, block);
        }
        lastSeen = latest;
      }
    } catch (error) {
      if (!offline) {
        console.log(yellow(`  ⚠ 链节点暂不可用（${error.shortMessage || error.message}），等待重连…`));
        offline = true;
      }
    }
  };

  await loop();
  const timer = setInterval(loop, INTERVAL);
  const stop = () => {
    clearInterval(timer);
    provider.destroy();
    console.log(dim("\n  区块观察器已退出。"));
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((error) => {
  console.error("区块观察器异常：", error.message || error);
  process.exitCode = 1;
});
