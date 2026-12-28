/**
 * 日报生成器：把索引器快照交给 ReportCore，生成结构化日报 + Markdown 并落盘。
 */
const ReportCore = require("../web/js/report-core.js");
const store = require("./store");
const time = require("./time");

function resolveWindow(dateText, timezone, now) {
  const today = time.zonedDateString(now, timezone);
  if (!dateText || dateText === today) {
    const from = new Date(now.getTime() - 24 * 3600 * 1000);
    return { date: today, from, to: now };
  }
  const bounds = time.dayBounds(dateText, timezone);
  if (!bounds) throw new Error("日期格式应为 YYYY-MM-DD");
  return { date: dateText, from: bounds.start, to: bounds.end };
}

async function generateReport({ config, index, now = new Date(), dateText = null }) {
  const settings = store.getSettings(config.report);
  const timezone = settings.timezone;
  const window = resolveWindow(dateText, timezone, now);
  const snapshot = index
    ? index.snapshot()
    : { chain: {}, stats: {}, vouchers: [], events: [], members: [] };
  // 日报统计基于完整事件持久化缓存，不受快照仅输出最近 300 条的限制
  const reportEvents = index && typeof index.allEvents === "function" ? index.allEvents() : snapshot.events || [];
  const previous = store.previousReport(window.date);

  const input = {
    date: window.date,
    generatedAt: time.localIso(now, timezone),
    window: {
      from: time.localIso(window.from, timezone),
      to: time.localIso(window.to, timezone),
      label: `${time.formatLocal(window.from, timezone)} — ${time.formatLocal(window.to, timezone)}`,
    },
    chain: {
      mode: "real",
      chainId: snapshot.chain.chainId,
      blockNumber: snapshot.chain.blockNumber,
    },
    events: reportEvents,
    vouchers: snapshot.vouchers || [],
    stats: snapshot.stats || {},
    members: snapshot.members || [],
    previous: previous
      ? {
          confirmedAmount: previous.metrics.confirmedAmount,
          settledAmount: previous.metrics.settledAmount,
        }
      : {},
  };

  const report = ReportCore.buildDailyReport(input);
  store.saveReport(report);
  return report;
}

function reportNotification(report) {
  const summary = (report.highlights || []).map((line) => line.replace(/\*\*/g, "")).join("；");
  return {
    type: "daily-report",
    title: `链易融联盟日报已生成（${report.date}）`,
    body: summary || `统计窗口 ${report.window.label}，点击查看完整日报。`,
    link: `#/reports/${report.date}`,
    reportDate: report.date,
  };
}

module.exports = { generateReport, reportNotification, resolveWindow };
