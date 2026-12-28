/**
 * 前端全局配置与通用工具。
 */
window.APP_CONFIG = {
  apiBase: window.location.protocol === "file:" ? "http://127.0.0.1:8787" : "",
  version: "1.0.0",
  refreshMs: 5000,
  reportTime: "09:00",
  timezone: "Asia/Shanghai",
  demoNetwork: {
    chainId: 31337,
    name: "Hardhat 本地链",
    rpcUrl: "http://127.0.0.1:8545",
    currency: "ETH",
  },
};

window.APP_UTIL = {
  short(address, head = 6, tail = 4) {
    const text = String(address || "");
    if (!text) return "—";
    if (text.length <= head + tail + 1) return text;
    return `${text.slice(0, head)}…${text.slice(-tail)}`;
  },
  ccy(value) {
    const number = Number(value || 0);
    const digits = Math.abs(number) >= 1000 ? 0 : 2;
    return `${number.toLocaleString("zh-CN", { maximumFractionDigits: digits })} CCY`;
  },
  amount(value) {
    const number = Number(value || 0);
    return number.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  },
  pct(value, digits = 2) {
    return `${(Number(value || 0) * 100).toFixed(digits)}%`;
  },
  /** 统一解析 ISO 字符串、毫秒时间戳或 Date；无效值返回 null，绝不显示 Invalid Date */
  toDate(value) {
    if (!value) return null;
    const parsed = typeof value === "number" ? new Date(value) : new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  },
  time(ms) {
    const date = this.toDate(ms);
    if (!date) return "—";
    return date.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  },
  date(ms) {
    const date = this.toDate(ms);
    if (!date) return "—";
    return date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
  },
  fullTime(ms) {
    const date = this.toDate(ms);
    if (!date) return "—";
    return date.toLocaleString("zh-CN", { hour12: false });
  },
  escape(text) {
    return String(text === undefined || text === null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  },
  shortHash(hash) {
    const text = String(hash || "");
    if (!text) return "—";
    return text.length <= 18 ? text : `${text.slice(0, 10)}…${text.slice(-6)}`;
  },
};
