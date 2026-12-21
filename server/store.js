/**
 * 轻量持久化层：全部使用 JSON 文件，无需数据库，方便课程演示与迁移。
 *   data/settings.json         运行时订阅设置（推送时间、开关）
 *   data/notifications.json    站内通知（最多 200 条）
 *   data/reports/index.json    日报索引
 *   data/reports/<date>.json   日报全文（含 Markdown）
 *   data/cache/events.json     链上事件索引缓存
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const REPORTS_DIR = path.join(DATA_DIR, "reports");
const CACHE_DIR = path.join(DATA_DIR, "cache");

for (const dir of [DATA_DIR, REPORTS_DIR, CACHE_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn(`[store] 读取 ${path.basename(file)} 失败：${error.message}`);
    }
    return fallback;
  }
}

function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(temp, file);
}

// ---------------------------------------------------------------- 设置

const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");

function getSettings(defaults) {
  const stored = readJson(SETTINGS_FILE, {});
  return {
    reportTime: stored.reportTime || defaults.time,
    timezone: stored.timezone || defaults.timezone,
    pushEnabled:
      typeof stored.pushEnabled === "boolean" ? stored.pushEnabled : Boolean(defaults.pushEnabled),
    updatedAt: stored.updatedAt || null,
  };
}

function saveSettings(patch, defaults) {
  const current = getSettings(defaults);
  const clock = String(patch.reportTime || current.reportTime);
  if (!/^\d{1,2}:\d{2}$/.test(clock)) {
    throw new Error("reportTime 格式应为 HH:mm");
  }
  const next = {
    reportTime: clock,
    timezone: patch.timezone || current.timezone,
    pushEnabled:
      typeof patch.pushEnabled === "boolean" ? patch.pushEnabled : current.pushEnabled,
    updatedAt: new Date().toISOString(),
  };
  writeJson(SETTINGS_FILE, next);
  return next;
}

// ---------------------------------------------------------------- 通知

const NOTIFICATIONS_FILE = path.join(DATA_DIR, "notifications.json");
const MAX_NOTIFICATIONS = 200;

function listNotifications() {
  const data = readJson(NOTIFICATIONS_FILE, { items: [] });
  return Array.isArray(data.items) ? data.items : [];
}

function addNotification(notification) {
  const items = listNotifications();
  const item = {
    id: notification.id || `ntf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    type: notification.type || "system",
    title: notification.title || "系统通知",
    body: notification.body || "",
    link: notification.link || null,
    reportDate: notification.reportDate || null,
    createdAt: notification.createdAt || new Date().toISOString(),
    read: false,
  };
  items.unshift(item);
  writeJson(NOTIFICATIONS_FILE, { items: items.slice(0, MAX_NOTIFICATIONS) });
  return item;
}

function markNotificationsRead(ids) {
  const items = listNotifications();
  const target = Array.isArray(ids) && ids.length ? new Set(ids) : null;
  let changed = 0;
  for (const item of items) {
    if (!item.read && (!target || target.has(item.id))) {
      item.read = true;
      changed += 1;
    }
  }
  if (changed) writeJson(NOTIFICATIONS_FILE, { items });
  return changed;
}

// ---------------------------------------------------------------- 日报

const REPORT_INDEX_FILE = path.join(REPORTS_DIR, "index.json");

function reportIndex() {
  const data = readJson(REPORT_INDEX_FILE, { items: [] });
  return Array.isArray(data.items) ? data.items : [];
}

function reportPath(dateText) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateText))) {
    throw new Error("日期格式应为 YYYY-MM-DD");
  }
  return path.join(REPORTS_DIR, `${dateText}.json`);
}

function saveReport(report) {
  writeJson(reportPath(report.date), report);
  fs.writeFileSync(path.join(REPORTS_DIR, `${report.date}.md`), report.markdown, "utf8");

  const index = reportIndex();
  const entry = {
    date: report.date,
    title: report.title,
    generatedAt: report.generatedAt,
    periodLabel: report.window && report.window.label,
    modeLabel: report.chain && report.chain.modeLabel,
    highlights: report.highlights || [],
    metrics: {
      confirmedCount: report.metrics.confirmedCount,
      confirmedAmount: report.metrics.confirmedAmount,
      transferCount: report.metrics.transferCount,
      transferAmount: report.metrics.transferAmount,
      discountCount: report.metrics.discountCount,
      discountAmount: report.metrics.discountAmount,
      discountFee: report.metrics.discountFee,
      settledCount: report.metrics.settledCount,
      settledAmount: report.metrics.settledAmount,
      defaultCount: report.metrics.defaultCount,
      defaultAmount: report.metrics.defaultAmount,
      activeWallets: Number(report.metrics.activeWallets || 0),
      outstanding: report.metrics.outstanding,
    },
  };
  const remaining = index.filter((item) => item.date !== report.date);
  remaining.unshift(entry);
  remaining.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  writeJson(REPORT_INDEX_FILE, { items: remaining });
  return entry;
}

function listReports() {
  return reportIndex().sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

function getReport(dateText) {
  try {
    return readJson(reportPath(dateText), null);
  } catch {
    return null;
  }
}

function previousReport(dateText) {
  const items = listReports().filter((item) => item.date < dateText);
  if (!items.length) return null;
  return getReport(items[0].date);
}

// ---------------------------------------------------------------- 缓存

const EVENTS_CACHE_FILE = path.join(CACHE_DIR, "events.json");

function loadEventCache() {
  return readJson(EVENTS_CACHE_FILE, null);
}

function saveEventCache(payload) {
  writeJson(EVENTS_CACHE_FILE, payload);
}

module.exports = {
  ROOT,
  DATA_DIR,
  REPORTS_DIR,
  CACHE_DIR,
  readJson,
  writeJson,
  getSettings,
  saveSettings,
  listNotifications,
  addNotification,
  markNotificationsRead,
  listReports,
  getReport,
  previousReport,
  saveReport,
  loadEventCache,
  saveEventCache,
};
