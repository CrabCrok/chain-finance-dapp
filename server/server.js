/**
 * 链易融 DApp 聚合服务：
 *   - 静态托管 web/（免构建前端）
 *   - REST API：链上快照 / 日报 / 通知 / 设置
 *   - SSE 实时推送：日报生成、站内通知
 *   - 定时任务：按订阅时间自动生成联盟日报
 */
const fs = require("fs");
const path = require("path");
const http = require("http");

const { loadConfig } = require("./config");
const store = require("./store");
const time = require("./time");
const { ChainIndex } = require("./chain-index");
const { Hub } = require("./hub");
const { Scheduler } = require("./scheduler");

const config = loadConfig();
const WEB_DIR = path.join(config.root, "web");
const STARTED_AT = Date.now();

const index = new ChainIndex(config);
const hub = new Hub();
const scheduler = new Scheduler({ config, index, hub });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(req, res, pathname) {
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("400 Bad Request");
    return;
  }
  if (relative === "/" || relative === "") relative = "/index.html";
  const normalized = path.normalize(relative).replace(/^([/\\])+/, "");
  const fullPath = path.join(WEB_DIR, normalized);
  const insideWebRoot = fullPath === WEB_DIR || fullPath.startsWith(WEB_DIR + path.sep);
  const hasHiddenSegment = normalized.split(/[/\\]/).some((segment) => segment.startsWith("."));

  if (!insideWebRoot || hasHiddenSegment) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("403 Forbidden");
    return;
  }

  fs.stat(fullPath, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404 Not Found");
      return;
    }
    const extension = path.extname(fullPath).toLowerCase();
    const contentType = MIME[extension] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": extension === ".html" ? "no-cache" : "public, max-age=60",
      "Content-Length": stat.size,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(fullPath).pipe(res);
  });
}

// ------------------------------------------------------------------ API

async function handleApi(req, res, pathname, searchParams) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/api/health" && req.method === "GET") {
    const snapshot = index.snapshot();
    const notifications = store.listNotifications();
    const reports = store.listReports();
    sendJson(res, 200, {
      ok: true,
      mode: config.mode,
      server: {
        time: new Date().toISOString(),
        uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
        node: process.version,
        port: config.server.port,
        sseClients: hub.size,
      },
      chain: snapshot.chain,
      deployment: snapshot.deployment,
      stats: snapshot.stats,
      token: snapshot.token,
      governor: snapshot.governor,
      scheduler: scheduler.state(),
      reports: { count: reports.length, latestDate: reports.length ? reports[0].date : null },
      notifications: {
        total: notifications.length,
        unread: notifications.filter((item) => !item.read).length,
      },
      config: {
        reportTime: config.report.time,
        timezone: config.report.timezone,
        rpcUrl: config.chain.rpcUrl,
      },
    });
    return;
  }

  if (pathname === "/api/snapshot" && req.method === "GET") {
    sendJson(res, 200, index.snapshot());
    return;
  }

  // 全量分页查询：快照只展示最近 300 条，完整数据按页从链上固定区块读取
  if ((pathname === "/api/vouchers" || pathname === "/api/discount-orders") && req.method === "GET") {
    try {
      const page = Math.max(1, Number(searchParams.get("page") || 1) || 1);
      const pageSize = Math.min(300, Math.max(1, Number(searchParams.get("pageSize") || 50) || 50));
      const kind = pathname === "/api/vouchers" ? "vouchers" : "orders";
      sendJson(res, 200, await index.pageItems(kind, page, pageSize));
    } catch (error) {
      sendJson(res, 503, { error: `分页查询失败：${error.message}` });
    }
    return;
  }

  // 交易回执后由前端主动调用：立即补块并返回最新快照，无需等下一个轮询周期
  if (pathname === "/api/index/refresh" && req.method === "POST") {
    try {
      await index.refresh();
      sendJson(res, 200, index.snapshot());
    } catch (error) {
      sendJson(res, 503, { error: `索引刷新失败：${error.message}` });
    }
    return;
  }

  if (pathname === "/api/deployment" && req.method === "GET") {
    try {
      const file = path.join(config.root, config.chain.deploymentFile);
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      // 白名单输出：部署清单中的本地演示私钥绝不通过 HTTP 接口暴露
      sendJson(res, 200, {
        mode: raw.mode || "demo",
        network: raw.network,
        chainId: raw.chainId,
        rpcUrl: raw.rpcUrl,
        deployedAt: raw.deployedAt,
        deployedBlock: raw.deployedBlock,
        contracts: raw.contracts,
        params: raw.params,
        accounts: (raw.accounts || []).map((account) => ({
          key: account.key,
          label: account.label,
          address: account.address,
          role: account.role,
          kyc: account.kyc,
          initialFund: account.initialFund,
        })),
      });
    } catch (error) {
      sendJson(res, 404, { error: `尚未部署合约：${error.message}` });
    }
    return;
  }

  if (pathname === "/api/reports" && req.method === "GET") {
    const items = store.listReports();
    sendJson(res, 200, { items, total: items.length });
    return;
  }

  const reportMatch = pathname.match(/^\/api\/reports\/(\d{4}-\d{2}-\d{2})$/);
  if (reportMatch && req.method === "GET") {
    const report = store.getReport(reportMatch[1]);
    if (!report) {
      sendJson(res, 404, { error: "该日期的日报尚未生成" });
      return;
    }
    if (searchParams.get("format") === "md") {
      const body = report.markdown || "";
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="daily-report-${report.date}.md"`,
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    sendJson(res, 200, report);
    return;
  }

  if (pathname === "/api/reports/generate" && req.method === "POST") {
    const body = await readBody(req);
    if (body.date && !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
      sendJson(res, 400, { error: "date 格式应为 YYYY-MM-DD" });
      return;
    }
    try {
      const result = await scheduler.run("manual", body.date || null);
      sendJson(res, 200, {
        ok: true,
        date: result.report.date,
        title: result.report.title,
        notification: result.notification,
        report: result.report,
      });
    } catch (error) {
      sendJson(res, 409, { error: error.message });
    }
    return;
  }

  if (pathname === "/api/notifications" && req.method === "GET") {
    const items = store.listNotifications();
    sendJson(res, 200, {
      items,
      total: items.length,
      unread: items.filter((item) => !item.read).length,
    });
    return;
  }

  if (pathname === "/api/notifications/read" && req.method === "POST") {
    const body = await readBody(req);
    const changed = store.markNotificationsRead(body.ids);
    const items = store.listNotifications();
    sendJson(res, 200, {
      ok: true,
      changed,
      unread: items.filter((item) => !item.read).length,
    });
    return;
  }

  if (pathname === "/api/notifications/test" && req.method === "POST") {
    const notification = store.addNotification({
      type: "system",
      title: "站内推送连通性测试",
      body: `如果你在页面右下角看到这条消息，说明 SSE 实时推送工作正常（${time.formatLocal(
        new Date(),
        config.report.timezone
      )}）。`,
    });
    hub.broadcast("notification", notification);
    sendJson(res, 200, { ok: true, notification });
    return;
  }

  if (pathname === "/api/settings" && req.method === "GET") {
    const settings = store.getSettings(config.report);
    sendJson(res, 200, {
      ...settings,
      nextRunAt: scheduler.state().nextRunAt,
      nextRunLocal: scheduler.state().nextRunLocal,
    });
    return;
  }

  if (pathname === "/api/settings" && req.method === "PUT") {
    const body = await readBody(req);
    if (body.pushEnabled !== undefined && typeof body.pushEnabled !== "boolean") {
      sendJson(res, 400, { error: "pushEnabled 应为布尔值 true / false" });
      return;
    }
    if (body.reportTime) {
      const match = /^(\d{1,2}):(\d{2})$/.exec(String(body.reportTime));
      const hour = match ? Number(match[1]) : -1;
      const minute = match ? Number(match[2]) : -1;
      if (!match || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        sendJson(res, 400, { error: "reportTime 应为 00:00–23:59 之间的合法时间" });
        return;
      }
    }
    if (body.timezone) {
      try {
        new Intl.DateTimeFormat("en-GB", { timeZone: body.timezone });
      } catch {
        sendJson(res, 400, { error: `无法识别的时区：${body.timezone}` });
        return;
      }
    }
    try {
      const state = scheduler.applySettings({
        reportTime: body.reportTime,
        timezone: body.timezone,
        pushEnabled: body.pushEnabled,
      });
      sendJson(res, 200, { ok: true, settings: state });
    } catch (error) {
      sendJson(res, 400, { error: error.message });
    }
    return;
  }

  if (pathname === "/api/stream" && req.method === "GET") {
    hub.add(req, res);
    return;
  }

  sendJson(res, 404, { error: `未知接口：${pathname}` });
}

// ------------------------------------------------------------------ 启动

const server = http.createServer((req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  const pathname = parsed.pathname;

  if (pathname.startsWith("/api/")) {
    handleApi(req, res, pathname, parsed.searchParams).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { error: error.message });
      else res.end();
    });
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("405 Method Not Allowed");
    return;
  }

  serveStatic(req, res, pathname);
});

function banner() {
  const settings = store.getSettings(config.report);
  const state = scheduler.state();
  const lines = [
    "==================================================",
    "  链易融 DApp · 多级应收账款确权与流转",
    "--------------------------------------------------",
    `  访问地址   http://${config.server.host}:${config.server.port}`,
    `  链节点     ${config.chain.rpcUrl}（chainId ${config.chain.chainId}）`,
    `  日报推送   ${settings.pushEnabled ? `每天 ${settings.reportTime}（${settings.timezone}）` : "已关闭"}`,
    `  下次生成   ${state.nextRunLocal || "未排期"}`,
    "==================================================",
  ];
  console.log(lines.join("\n"));
}

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`端口 ${config.server.port} 已被占用，请修改 config.json 的 server.port 或设置环境变量 PORT。`);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});

server.listen(config.server.port, config.server.host, async () => {
  banner();
  await index.start();
  const snapshot = index.snapshot();
  if (!snapshot.chain.connected) {
    console.warn(
      "[server] 暂未连接链节点，请先执行 `npm run start` 或 `npx hardhat node`。"
    );
  }
  scheduler.start();

  if (config.server.autoOpen) {
    const { exec } = require("child_process");
    const url = `http://${config.server.host}:${config.server.port}`;
    const command = process.platform === "win32" ? `start "" "${url}"` : `open "${url}"`;
    exec(command, () => {});
  }
});

function shutdown(signal) {
  console.log(`\n[server] 收到 ${signal}，正在关闭…`);
  scheduler.stop();
  index.stop();
  hub.closeAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
