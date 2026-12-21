#!/usr/bin/env node
/**
 * 浏览器冒烟测试：Edge headless + CDP（不依赖 Playwright/Puppeteer）。
 * 逐页截图，收集 console 报错、未捕获异常、XHR 失败，并回归日报详情与通知抽屉。
 * 用法：node scripts/smoke-test.js [--port=9777]
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const hit = argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : fallback;
};
const BASE = arg("base", process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const OUT_DIR = path.resolve(ROOT, arg("out", "docs/screenshots"));
const PORT = Number(arg("port", "9777"));
const VIEWS = [
  { id: "dashboard", label: "总览" },
  { id: "vouchers", label: "应收凭证" },
  { id: "my", label: "我的" },
  { id: "members", label: "联盟治理" },
  { id: "ledger", label: "链上账本" },
  { id: "reports", label: "日报中心" },
  { id: "about", label: "关于" },
  { path: "guide.html", label: "操作指南" },
];
const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/microsoft-edge",
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Client {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (event) => reject(new Error(`CDP 连接失败：${event.message || ""}`)));
    });
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
        return;
      }
      const handlers = this.listeners.get(message.method) || [];
      for (const handler of handlers) handler(message.params);
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 30000);
    });
  }
  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }
}

async function launchEdge(port, profileDir) {
  const binary = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!binary) throw new Error("未找到 Microsoft Edge");
  return spawn(
    binary,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--window-size=1440,1000",
      "about:blank",
    ],
    { stdio: "ignore" }
  );
}

async function waitForDevtools(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return await response.json();
    } catch {
      // retry
    }
    await sleep(300);
  }
  throw new Error("Edge 调试端口未就绪");
}

async function pageTarget(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  const list = await response.json();
  const page = list.find((item) => item.type === "page");
  if (!page) throw new Error("未找到页面目标");
  return page.webSocketDebuggerUrl;
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || "页面执行异常");
  }
  return result.result.value;
}

async function waitForApp(client, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await evaluate(
      client,
      `(() => { const root = document.querySelector("#viewRoot");
        return document.readyState === "complete" && !!root && !root.querySelector(".boot-loading") && !!root.querySelector("h1"); })()`
    ).catch(() => false);
    if (ready) return true;
    await sleep(250);
  }
  return false;
}

async function navigate(client, url) {
  try {
    await client.send("Page.navigate", { url });
  } catch {
    await client.send("Page.navigate", { url: "about:blank" }).catch(() => {});
    await sleep(400);
    await client.send("Page.navigate", { url });
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "rong-smoke-"));
  const edge = await launchEdge(PORT, profileDir);
  const issues = [];
  const results = [];

  try {
    const version = await waitForDevtools(PORT);
    console.log(`[smoke] 浏览器：${version.Browser}`);
    const wsUrl = await pageTarget(PORT);
    const client = new Client(wsUrl);
    await client.ready;
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Log.enable");
    await client.send("Network.enable");
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

    let bucket = [];
    client.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        bucket.push({ kind: "console", text: params.args.map((a) => a.value || a.description || "").join(" ") });
      }
    });
    client.on("Runtime.exceptionThrown", (params) => {
      bucket.push({ kind: "exception", text: params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "未捕获异常" });
    });
    client.on("Log.entryAdded", (params) => {
      if (params.entry.level === "error") bucket.push({ kind: "log", text: params.entry.text });
    });
    client.on("Network.loadingFailed", (params) => {
      if (params.type !== "Fetch" && params.type !== "XHR") return;
      // 页面切换时未完成的请求会被浏览器中止，属于正常现象
      if (params.errorText === "net::ERR_ABORTED") return;
      bucket.push({ kind: "network", text: `请求失败 ${params.errorText}` });
    });

    for (const view of VIEWS) {
      bucket = [];
      const slug = view.id || view.path.replace(/\.html$/, "");
      const url = view.path ? `${BASE}/${view.path}?smoke=${Date.now()}` : `${BASE}/?smoke=${Date.now()}#/${view.id}`;
      await navigate(client, url);
      let ready = true;
      let metrics;
      if (view.path) {
        await sleep(1200);
        metrics = await evaluate(
          client,
          `(() => {
            const text = (selector) => document.querySelector(selector)?.textContent?.trim() || "";
            return {
              ready: document.readyState === "complete",
              title: text("h1") || text("h2"),
              rows: document.querySelectorAll("table tbody tr").length,
              kpis: document.querySelectorAll(".kpi").length,
              cards: document.querySelectorAll(".g-card").length,
              bodyLength: (document.querySelector("main")?.innerText || "").length,
            };
          })()`
        );
        ready = Boolean(metrics && metrics.ready);
      } else {
        await sleep(500);
        ready = await waitForApp(client);
        await sleep(900);
        metrics = await evaluate(
          client,
          `(() => {
            const text = (selector) => document.querySelector(selector)?.textContent?.trim() || "";
            return {
              ready: !document.querySelector("#viewRoot .boot-loading"),
              title: text("#viewRoot h1"),
              rows: document.querySelectorAll("#viewRoot .order-row").length,
              kpis: document.querySelectorAll("#viewRoot .kpi").length,
              tableRows: document.querySelectorAll("#viewRoot table tbody tr").length,
              bodyLength: (document.querySelector("#viewRoot")?.innerText || "").length,
            };
          })()`
        );
      }
      const shot = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
      const file = path.join(OUT_DIR, `${slug}.png`);
      fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
      results.push({ view: slug, label: view.label, file, ready, metrics, issues: bucket.slice() });

      if (!ready) issues.push({ kind: "blank", text: `${view.label} 页面未完成渲染` });
      if (!metrics || !metrics.title) issues.push({ kind: "blank", text: `${view.label} 缺少标题` });
      for (const item of bucket) issues.push({ kind: `${slug}/${item.kind}`, text: item.text.slice(0, 300) });

      if (view.id === "dashboard" && metrics.kpis < 6) issues.push({ kind: "render", text: `总览 KPI 不足：${metrics.kpis}` });
      if (view.id === "vouchers" && metrics.rows < 7) issues.push({ kind: "render", text: `凭证列表不足：${metrics.rows}` });
      if (view.id === "members" && metrics.tableRows < 11) issues.push({ kind: "render", text: `成员表不足：${metrics.tableRows}` });
      if (view.id === "ledger" && metrics.rows < 8) issues.push({ kind: "render", text: `事件流不足：${metrics.rows}` });
      if (view.id === "reports" && metrics.rows < 1) issues.push({ kind: "render", text: "日报列表为空" });
      if (view.path && view.path === "guide.html") {
        if (metrics.rows < 11) issues.push({ kind: "render", text: `指南账户表不足：${metrics.rows}` });
        if (metrics.bodyLength < 1500) issues.push({ kind: "render", text: "指南正文过短" });
      }

      // 日报详情跳转与 Markdown 渲染
      if (view.id === "reports") {
        bucket = [];
        const opened = await evaluate(
          client,
          `(async () => {
            const row = document.querySelector('[data-act="open-report"]');
            if (!row) return { ok: false };
            row.click();
            for (let i = 0; i < 40; i++) {
              if (document.querySelector(".md")) break;
              await new Promise((r) => setTimeout(r, 200));
            }
            return { ok: true, hash: location.hash, md: !!document.querySelector(".md"), h1: document.querySelector("#viewRoot h1")?.textContent || "" };
          })()`
        );
        if (!opened.ok || !opened.md || !opened.hash.startsWith("#/reports/")) {
          issues.push({ kind: "interaction", text: `日报详情打开失败：${JSON.stringify(opened)}` });
        }
        const shot = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
        fs.writeFileSync(path.join(OUT_DIR, "report-detail.png"), Buffer.from(shot.data, "base64"));
      }

      // 通知抽屉开关
      if (view.id === "dashboard") {
        bucket = [];
        const drawer = await evaluate(
          client,
          `(async () => {
            const el = document.querySelector("#notifDrawer");
            document.querySelector('[data-act="open-notifications"]')?.click();
            await new Promise((r) => setTimeout(r, 300));
            const opened = el.classList.contains("open");
            document.querySelector('[data-act="close-notifications"]')?.click();
            await new Promise((r) => setTimeout(r, 300));
            return { opened, closed: !el.classList.contains("open") };
          })()`
        );
        if (!drawer.opened || !drawer.closed) {
          issues.push({ kind: "interaction", text: `通知抽屉异常：${JSON.stringify(drawer)}` });
        }
      }
    }

    console.log("\n=== 冒烟测试结果 ===");
    for (const item of results) {
      console.log(`  ${item.issues.length ? "✗" : "✓"} ${item.label}（${item.view}）标题=${item.metrics?.title || "—"} 行=${item.metrics?.rows ?? "—"} 截图=${path.relative(ROOT, item.file)}`);
      for (const issue of item.issues) console.log(`      - [${issue.kind}] ${issue.text}`);
    }
    if (issues.length) {
      console.log(`\n发现 ${issues.length} 个问题：`);
      for (const issue of issues) console.log(`  - [${issue.kind}] ${issue.text}`);
      process.exitCode = 1;
    } else {
      console.log(`\n全部 ${results.length} 个页面通过，0 条 console 报错。`);
    }
  } finally {
    edge.kill();
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
