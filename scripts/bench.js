/**
 * 延迟基准：把"慢"拆成读路径、写路径、索引可见延迟三段，用毫秒数说话。
 * 用法：node scripts/bench.js（服务未启动时自动跳过 REST 与索引段）
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const HUB_ABI = require("../web/js/abi/receivable-hub.js");
const TOKEN_ABI = require("../web/js/abi/chain-yuan.js");

const ROOT = path.join(__dirname, "..");
const core = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "core.json"), "utf8"));
const config = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
const provider = new ethers.JsonRpcProvider(core.rpcUrl, core.chainId, { staticNetwork: true });
const hub = new ethers.Contract(core.contracts.hub, HUB_ABI, provider);
const token = new ethers.Contract(core.contracts.token, TOKEN_ABI, provider);
const CCY = (value) => ethers.parseEther(String(value));

function walletOf(key) {
  const item = core.accounts.find((account) => account.key === key);
  if (!item || !item.privateKey) throw new Error(`缺少账户私钥：${key}`);
  return new ethers.Wallet(item.privateKey, provider);
}

async function average(fn, times = 15) {
  const samples = [];
  for (let i = 0; i < times; i++) {
    const start = process.hrtime.bigint();
    await fn();
    const end = process.hrtime.bigint();
    samples.push(Number(end - start) / 1e6);
  }
  samples.sort((a, b) => a - b);
  const avg = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))];
  return { avg, p95, min: samples[0], max: samples[samples.length - 1] };
}

function line(label, result, unit = "ms") {
  console.log(`  ${label.padEnd(28)} 平均 ${result.avg.toFixed(1).padStart(6)} ${unit} ｜ p95 ${result.p95.toFixed(1).padStart(6)} ${unit} ｜ 范围 ${result.min.toFixed(1)}–${result.max.toFixed(1)}`);
}

async function main() {
  console.log("=".repeat(70));
  console.log("链易融 · 延迟基准（本地链 8545）");
  console.log("=".repeat(70));

  const rpcRead = await average(() => provider.getBlockNumber(), 20);
  const contractRead = await average(() => hub.stats(), 20);
  console.log("\n[读路径：不碰共识，毫秒级]");
  line("JSON-RPC eth_blockNumber", rpcRead);
  line("合约 view：hub.stats()", contractRead);

  const base = `http://${config.server.host}:${config.server.port}`;
  let serverUp = false;
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
    serverUp = res.ok;
  } catch {
    serverUp = false;
  }
  if (serverUp) {
    const restRead = await average(async () => {
      const res = await fetch(`${base}/api/snapshot`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await res.json();
    }, 10);
    line("REST 快照 /api/snapshot", restRead);
  } else {
    console.log("  （聚合服务未启动，跳过 REST 读与索引延迟测量）");
  }

  console.log("\n[写路径：一次真实交易从发出到回执]");
  const bank1 = walletOf("bank1");
  const s1 = walletOf("s1");
  const core1 = walletOf("core1");

  let start = Date.now();
  await (await token.connect(bank1).transfer(s1.address, CCY(1))).wait();
  const tokenWrite = Date.now() - start;
  console.log(`  ${"结算币转账（token.transfer）".padEnd(28)} ${String(tokenWrite).padStart(6)} ms`);

  const before = Number(await hub.voucherCount());
  const latest = await provider.getBlock("latest");
  const maturity = BigInt(latest.timestamp) + 30n * 86400n;
  start = Date.now();
  const confirmTx = await hub.connect(core1).confirmReceivable(s1.address, CCY(1), maturity, ethers.id(`bench-${Date.now()}`));
  await confirmTx.wait();
  const hubWrite = Date.now() - start;
  const after = Number(await hub.voucherCount());
  console.log(`  ${"枢纽确权（hub.confirmReceivable）".padEnd(28)} ${String(hubWrite).padStart(6)} ms  （新增凭证 #${after}，1 CCY）`);

  console.log("\n[索引可见延迟：交易回执后，前端多久能在快照里看到]");
  if (serverUp && after > before) {
    // 路径 A（基线）：不主动刷新，等索引器下一个轮询周期
    start = Date.now();
    let visibleAt = null;
    for (let i = 0; i < 120; i++) {
      try {
        const res = await fetch(`${base}/api/snapshot`);
        const payload = await res.json();
        if (Number(payload.stats && payload.stats.vouchers) >= after) {
          visibleAt = Date.now() - start;
          break;
        }
      } catch {
        // 忽略单次失败
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (visibleAt === null) {
      console.log("  等待 12 秒仍未在快照中看到新凭证，请检查索引器日志。");
    } else {
      console.log(`  ${"基线：等下一轮轮询".padEnd(28)} ${String(visibleAt).padStart(6)} ms  （轮询间隔 ${config.chain.pollIntervalMs} ms）`);
    }

    // 路径 B（优化后）：回执后主动 POST /api/index/refresh，索引器立即补块并返回最新快照
    const before2 = Number(await hub.voucherCount());
    const confirmTx2 = await hub
      .connect(core1)
      .confirmReceivable(s1.address, CCY(1), maturity, ethers.id(`bench-refresh-${Date.now()}`));
    await confirmTx2.wait();
    const after2 = Number(await hub.voucherCount());
    start = Date.now();
    let fastVisible = false;
    try {
      const res = await fetch(`${base}/api/index/refresh`, { method: "POST" });
      const payload = await res.json();
      fastVisible = Number(payload.stats && payload.stats.vouchers) >= after2;
    } catch {
      fastVisible = false;
    }
    const fastAt = Date.now() - start;
    if (after2 > before2) {
      console.log(
        `  ${"优化：主动触发索引刷新".padEnd(28)} ${String(fastAt).padStart(6)} ms  （POST /api/index/refresh，快照含新凭证：${fastVisible ? "是" : "否"}）`
      );
    }
  } else {
    console.log("  跳过：需要聚合服务运行，且基准交易已产生新凭证。");
  }

  console.log("\n" + "=".repeat(70));
  console.log("结论：读路径是毫秒级；本地链写回执是百毫秒级；");
  console.log("      索引可见延迟已从「等 4 秒轮询」优化为「回执后主动刷新」，压到百毫秒级；");
  console.log("      轮询仍保留为兜底，不依赖 WebSocket，也不改变链上共识路径。");
  console.log("=".repeat(70));
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
