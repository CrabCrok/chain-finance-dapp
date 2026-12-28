#!/usr/bin/env node
/**
 * 接口回归测试：健康检查 / 快照自洽 / 日报 / 设置校验 / 通知 / SSE。
 * 用法：node scripts/api-test.js
 */
const http = require("http");
const BASE = (process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/$/, "");

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    passed += 1;
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    failures.push(`${name}：${error.message}`);
    console.log(`  ✗ ${name} — ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function json(path, options) {
  const res = await fetch(`${BASE}${path}`, options);
  const payload = await res.json().catch(() => null);
  return { status: res.status, payload };
}

function sseHello() {
  return new Promise((resolve, reject) => {
    const req = http.get(`${BASE}/api/stream`, (res) => {
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.includes("event: hello")) {
          req.destroy();
          resolve("收到 hello 事件");
        }
      });
    });
    req.on("error", reject);
    setTimeout(() => {
      req.destroy();
      reject(new Error("SSE 超时未收到 hello"));
    }, 5000);
  });
}

async function main() {
  console.log("=".repeat(60));
  console.log(`链易融接口回归：${BASE}`);
  console.log("=".repeat(60));

  await check("健康检查：服务与链在线", async () => {
    const { status, payload } = await json("/api/health");
    assert(status === 200 && payload.ok, `HTTP ${status}`);
    assert(payload.chain.connected, "链未连接");
    assert(payload.stats && payload.stats.confirmed >= 0, "缺少 stats");
    return `区块 #${payload.chain.blockNumber} ｜ 凭证 ${payload.stats.vouchers} 张`;
  });

  await check("快照自洽：确权 = 未到期 + 已结清 + 已违约", async () => {
    const { status, payload } = await json("/api/snapshot");
    assert(status === 200, `HTTP ${status}`);
    const s = payload.stats;
    assert(s.confirmed === s.outstanding + s.settled + s.defaulted, "恒等式不平");
    assert(Array.isArray(payload.vouchers) && payload.vouchers.length === s.vouchers, "凭证数量不一致");
    assert(Array.isArray(payload.members) && payload.members.length >= 11, "成员不足");
    const sum = payload.vouchers.reduce((acc, v) => acc + Number(v.amount), 0);
    assert(Math.abs(sum - s.confirmed) < 0.01, `凭证面值合计 ${sum} ≠ 累计确权 ${s.confirmed}`);
    return `确权 ${s.confirmed} ｜ 未到期 ${s.outstanding} ｜ 已结清 ${s.settled} ｜ 已违约 ${s.defaulted}`;
  });

  await check("部署信息：四个合约地址齐全且不含私钥", async () => {
    const { status, payload } = await json("/api/deployment");
    assert(status === 200, `HTTP ${status}`);
    for (const key of ["registry", "token", "hub", "governor"]) {
      assert(/^0x[a-fA-F0-9]{40}$/.test(payload.contracts[key]), `缺少 ${key} 地址`);
    }
    for (const account of payload.accounts || []) {
      assert(!("privateKey" in account), "部署接口泄露了私钥字段");
    }
    return `hub ${payload.contracts.hub.slice(0, 10)}… ｜ 模式 ${payload.mode || "demo"}`;
  });

  await check("快照字段：链时间、贴现订单与最小单位整数", async () => {
    const { status, payload } = await json("/api/snapshot");
    assert(status === 200, `HTTP ${status}`);
    assert(Number(payload.chain.chainTime) > 0, "缺少链时间 chainTime");
    assert(Array.isArray(payload.discountOrders), "缺少 discountOrders");
    assert(typeof (payload.statsWei && payload.statsWei.confirmed) === "string", "缺少 statsWei 整数口径");
    return `链时间 ${new Date(payload.chain.chainTime).toISOString().slice(0, 19)} ｜ 订单 ${payload.discountOrders.length} 笔`;
  });

  await check("快照扩展：银行按地址聚合业绩与全量总数", async () => {
    const { status, payload } = await json("/api/snapshot");
    assert(status === 200, `HTTP ${status}`);
    assert(payload.bankMetrics && typeof payload.bankMetrics === "object", "缺少 bankMetrics");
    assert(Number(payload.voucherTotal || 0) >= (payload.vouchers || []).length, "凭证总数小于展示条数");
    assert(Number(payload.discountOrderTotal || 0) >= (payload.discountOrders || []).length, "订单总数小于展示条数");
    return `银行指标 ${Object.keys(payload.bankMetrics).length} 个 ｜ 凭证 ${payload.voucherTotal} ｜ 订单 ${payload.discountOrderTotal}`;
  });

  await check("分页接口：凭证与订单按页读取且总数一致", async () => {
    const base = await json("/api/snapshot");
    for (const [path, key, totalKey] of [
      ["/api/vouchers?page=1&pageSize=2", "items", "voucherTotal"],
      ["/api/discount-orders?page=1&pageSize=2", "items", "discountOrderTotal"],
    ]) {
      const { status, payload } = await json(path);
      assert(status === 200, `${path} HTTP ${status}`);
      assert(Array.isArray(payload[key]) && payload[key].length <= 2, `${path} 分页长度错误`);
      assert(Number(payload.total) === Number(base.payload[totalKey]), `${path} 总数与快照不一致`);
    }
    return "两个分页接口总数与快照一致";
  });

  await check("日报口径：累计贴息取 discountFee 而非累计贴现本金", async () => {
    const ReportCore = require("../web/js/report-core.js");
    const { metrics } = ReportCore.summarize({
      events: [],
      stats: { discounted: 1_800_000, discountFee: 23_669.8, confirmed: 1_930_000, outstanding: 1_800_000, settled: 50_000, defaulted: 80_000, loss: 64_000, guaranteeLocked: 360_000, vouchers: 7 },
      vouchers: [],
    });
    assert(metrics.discountFeeTotal === 23_669.8, `实际 ${metrics.discountFeeTotal}`);
    return `discountFeeTotal=${metrics.discountFeeTotal}`;
  });

  await check("日报列表：至少有一份今日日报", async () => {
    const { status, payload } = await json("/api/reports");
    assert(status === 200 && payload.total >= 1, "没有日报");
    const latest = payload.items[0];
    assert(latest.metrics && typeof latest.metrics.confirmedAmount === "number", "日报指标缺失");
    return `${payload.total} 份，最新 ${latest.date}`;
  });

  await check("日报详情：Markdown 与指标完整", async () => {
    const list = await json("/api/reports");
    const date = list.payload.items[0].date;
    const { status, payload } = await json(`/api/reports/${date}`);
    assert(status === 200, `HTTP ${status}`);
    assert(payload.markdown && payload.markdown.includes("链易融联盟日报"), "Markdown 缺少标题");
    assert(Array.isArray(payload.highlights) && payload.highlights.length >= 3, "亮点不足");
    return `${payload.markdown.length} 字符`;
  });

  await check("手动生成日报：幂等覆盖当日", async () => {
    const res = await fetch(`${BASE}/api/reports/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const payload = await res.json();
    assert(res.status === 200 && payload.ok, payload.error || `HTTP ${res.status}`);
    assert(payload.report.metrics.confirmedAmount >= 0, "指标异常");
    return `${payload.report.date} 已生成`;
  });

  await check("设置校验：非法时间 25:99 被拒", async () => {
    const { status } = await json("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reportTime: "25:99" }),
    });
    assert(status === 400, `期望 400，实际 ${status}`);
    return "400";
  });

  await check("设置读写：修改推送时间并恢复", async () => {
    const before = await json("/api/settings");
    const original = before.payload.reportTime;
    const saved = await json("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reportTime: "08:30" }),
    });
    assert(saved.status === 200 && saved.payload.settings.reportTime === "08:30", "保存失败");
    const restored = await json("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reportTime: original }),
    });
    assert(restored.status === 200 && restored.payload.settings.reportTime === original, "恢复失败");
    return `${original} → 08:30 → ${original}`;
  });

  await check("通知：测试推送写入并标记已读", async () => {
    const test = await json("/api/notifications/test", { method: "POST" });
    assert(test.status === 200 && test.payload.ok, "测试通知失败");
    const list = await json("/api/notifications");
    assert(list.payload.unread >= 1, "未读数未增加");
    const read = await json("/api/notifications/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [] }),
    });
    assert(read.status === 200 && read.payload.unread === 0, "全部已读失败");
    return `未读 ${list.payload.unread} → 0`;
  });

  await check("SSE：连接后收到 hello 事件", async () => sseHello());

  console.log("\n" + "=".repeat(60));
  if (failures.length) {
    console.log(`接口回归失败 ${failures.length} 项：`);
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`接口回归全部通过（${passed} 项）`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
