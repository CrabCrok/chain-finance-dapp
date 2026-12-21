/**
 * 定时任务：按订阅时间（默认北京时间 09:00）自动生成昨日/最近 24 小时日报，
 * 写入站内通知并通过 SSE 实时推送。服务重启后会做一次“补跑”，
 * 避免因为关机错过了当天的日报。
 */
const store = require("./store");
const time = require("./time");
const { generateReport, reportNotification } = require("./reporter");

/** 空日报：窗口内没有任何成员动作与凭证事件，通常说明生成时索引还没回放完 */
function isEmptyReport(report) {
  const metrics = (report && report.metrics) || {};
  const active = Number(metrics.activeWallets || 0);
  const confirmed = Number(metrics.confirmedCount || 0);
  const transfer = Number(metrics.transferCount || 0);
  const discount = Number(metrics.discountCount || 0);
  const settled = Number(metrics.settledCount || 0);
  const defaulted = Number(metrics.defaultCount || 0);
  return active === 0 && confirmed === 0 && transfer === 0 && discount === 0 && settled === 0 && defaulted === 0;
}

class Scheduler {
  constructor({ config, index, hub }) {
    this.config = config;
    this.index = index;
    this.hub = hub;
    this.settings = store.getSettings(config.report);
    this.nextRunAt = null;
    this.timer = null;
    this.running = false;
    this.lastRunAt = null;
    this.lastError = null;
    this.lastReportDate = null;
  }

  state() {
    return {
      pushEnabled: this.settings.pushEnabled,
      reportTime: this.settings.reportTime,
      timezone: this.settings.timezone,
      nextRunAt: this.nextRunAt,
      nextRunLocal: this.nextRunAt ? time.formatLocal(new Date(this.nextRunAt), this.settings.timezone) : null,
      lastRunAt: this.lastRunAt,
      lastReportDate: this.lastReportDate,
      lastError: this.lastError,
      running: this.running,
    };
  }

  start() {
    this.catchUp()
      .catch((error) => console.warn(`[scheduler] 补跑失败：${error.message}`))
      .finally(() => this.reschedule());
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextRunAt = null;
  }

  reschedule() {
    this.stop();
    if (!this.settings.pushEnabled) return;
    const next = time.nextDailyRun(this.settings.reportTime, this.settings.timezone);
    this.nextRunAt = next.toISOString();
    const delay = Math.max(1000, next.getTime() - Date.now());
    this.timer = setTimeout(() => {
      this.run("scheduled").catch((error) => console.warn(`[scheduler] 定时生成失败：${error.message}`));
    }, Math.min(delay, 2147483647));
    if (this.timer.unref) this.timer.unref();
    console.log(
      `[scheduler] 下一次日报推送：${time.formatLocal(next, this.settings.timezone)}（${
        this.settings.timezone
      }）`
    );
  }

  applySettings(patch) {
    const next = store.saveSettings(patch, this.config.report);
    this.settings = next;
    this.reschedule();
    this.hub.broadcast("settings", this.state());
    return this.state();
  }

  /**
   * 启动时补跑：
   * 1. 今天已过推送时间但还没有今天的日报 → 直接生成；
   * 2. 今天日报已存在但为空数据（窗口内无任何活动，通常是上次启动时索引尚未回放完成）
   *    且当前链上已有事件 → 用当前索引重建，避免一份空日报被永久沿用。
   */
  async catchUp() {
    if (!this.settings.pushEnabled) return null;
    const now = new Date();
    const today = time.zonedDateString(now, this.settings.timezone);
    const scheduled = time.todayAt(this.settings.reportTime, this.settings.timezone, now);
    if (now.getTime() < scheduled.getTime()) return null;

    const existing = store.getReport(today);
    if (!existing) {
      console.log(`[scheduler] 检测到今天（${today}）尚未生成日报，执行补跑`);
      return this.run("catch-up");
    }

    const events = (this.index.snapshot().events || []).length;
    if (isEmptyReport(existing) && events > 0) {
      console.log(`[scheduler] 今日日报为空数据（索引重建前生成），按当前 ${events} 条事件重新生成`);
      return this.run("recover");
    }
    return null;
  }

  async run(trigger, dateText = null) {
    if (this.running) {
      throw new Error("日报正在生成中，请稍后再试");
    }
    this.running = true;
    const startedAt = Date.now();
    try {
      const report = await generateReport({
        config: this.config,
        index: this.index,
        dateText,
      });
      this.lastRunAt = new Date().toISOString();
      this.lastReportDate = report.date;
      this.lastError = null;

      const notification = store.addNotification(reportNotification(report));
      this.hub.broadcast("notification", notification);
      this.hub.broadcast("report", {
        date: report.date,
        title: report.title,
        highlights: report.highlights,
        metrics: {
          confirmedAmount: report.metrics.confirmedAmount,
          discountAmount: report.metrics.discountAmount,
          settledAmount: report.metrics.settledAmount,
          defaultAmount: report.metrics.defaultAmount,
          activeWallets: report.metrics.activeWallets,
        },
        trigger,
      });

      console.log(
        `[scheduler] 日报 ${report.date} 已生成（触发方式：${trigger}，耗时 ${Date.now() - startedAt}ms）`
      );
      return { report, notification, trigger };
    } catch (error) {
      this.lastError = error.message;
      throw error;
    } finally {
      this.running = false;
    }
  }
}

module.exports = { Scheduler };
