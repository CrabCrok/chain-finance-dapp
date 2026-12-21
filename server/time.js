/**
 * 时区工具：日报要按“北京时间 09:00”这种本地时钟触发，
 * 不能依赖服务器进程的本地时区，因此这里统一用 Intl 做时区换算。
 */

const FORMATTERS = new Map();

function formatterFor(timeZone) {
  if (!FORMATTERS.has(timeZone)) {
    FORMATTERS.set(
      timeZone,
      new Intl.DateTimeFormat("en-GB", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    );
  }
  return FORMATTERS.get(timeZone);
}

function partsInZone(date, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(date);
  const map = {};
  for (const part of parts) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

/** 该时刻在目标时区相对 UTC 的偏移（毫秒） */
function tzOffsetMs(date, timeZone) {
  const p = partsInZone(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function zonedToUtc(year, month, day, hour, minute, timeZone) {
  let timestamp = Date.UTC(year, month - 1, day, hour, minute, 0);
  // 迭代两次以处理夏令时切换时的偏移变化
  for (let i = 0; i < 3; i += 1) {
    const offset = tzOffsetMs(new Date(timestamp), timeZone);
    timestamp = Date.UTC(year, month - 1, day, hour, minute, 0) - offset;
  }
  return new Date(timestamp);
}

function parseClock(text) {
  const match = String(text || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return { hour: 9, minute: 0 };
  return { hour: Math.min(23, Number(match[1])), minute: Math.min(59, Number(match[2])) };
}

/** 当日（目标时区）的某个时钟时刻 */
function todayAt(timeText, timeZone, now = new Date()) {
  const p = partsInZone(now, timeZone);
  const clock = parseClock(timeText);
  return zonedToUtc(p.year, p.month, p.day, clock.hour, clock.minute, timeZone);
}

/** 下一次触发时刻：如果今天的时刻已过，就顺延到明天 */
function nextDailyRun(timeText, timeZone, now = new Date()) {
  const today = todayAt(timeText, timeZone, now);
  if (today.getTime() > now.getTime()) return today;
  const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
  const p = partsInZone(tomorrow, timeZone);
  const clock = parseClock(timeText);
  return zonedToUtc(p.year, p.month, p.day, clock.hour, clock.minute, timeZone);
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function zonedDateString(date, timeZone) {
  const p = partsInZone(date, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

function zonedClockString(date, timeZone) {
  const p = partsInZone(date, timeZone);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

function formatLocal(date, timeZone) {
  const p = partsInZone(date, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** 生成带时区偏移的 ISO 字符串，便于前端与报告窗口统一解析 */
function localIso(date, timeZone) {
  const p = partsInZone(date, timeZone);
  const offset = Math.round(tzOffsetMs(date, timeZone) / 60000);
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(
    p.second
  )}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 取某个时区日期的 00:00 与 23:59:59（返回 Date） */
function dayBounds(dateText, timeZone) {
  const match = String(dateText).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return {
    start: zonedToUtc(year, month, day, 0, 0, timeZone),
    end: zonedToUtc(year, month, day, 23, 59, timeZone),
  };
}

module.exports = {
  partsInZone,
  tzOffsetMs,
  zonedToUtc,
  todayAt,
  nextDailyRun,
  zonedDateString,
  zonedClockString,
  formatLocal,
  localIso,
  dayBounds,
  parseClock,
};
