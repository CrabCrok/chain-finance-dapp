/**
 * ReportCore —— 链易融联盟日报的数据聚合与 Markdown 生成（纯函数，服务端与浏览器共用）。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.ReportCore = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  const CLOCK_SKEW_MS = 5 * 60 * 1000;

  function number(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function fmtAmount(value) {
    const n = number(value);
    return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  function fmtPct(value, digits = 2) {
    return `${(number(value) * 100).toFixed(digits)}%`;
  }

  function shortAddress(address) {
    const text = String(address || "");
    if (!text) return "—";
    return text.length <= 12 ? text : `${text.slice(0, 6)}…${text.slice(-4)}`;
  }

  function localStamp(iso) {
    if (!iso) return "—";
    return String(iso).replace("T", " ").slice(0, 16);
  }

  function eventTime(event) {
    if (!event) return 0;
    if (typeof event.at === "number") return event.at;
    if (event.at) return new Date(event.at).getTime();
    return 0;
  }

  function inWindow(event, fromMs, toMs) {
    const time = eventTime(event);
    if (!time) return true;
    return time >= fromMs && time <= toMs + CLOCK_SKEW_MS;
  }

  function summarize(input) {
    const events = Array.isArray(input.events) ? input.events : [];
    const fromMs = input.window && input.window.from ? new Date(input.window.from).getTime() : 0;
    const toMs = input.window && input.window.to ? new Date(input.window.to).getTime() : Number.MAX_SAFE_INTEGER;
    const scoped = events.filter((event) => inWindow(event, fromMs, toMs));
    const actors = new Set();

    const metrics = {
      confirmedCount: 0,
      confirmedAmount: 0,
      transferCount: 0,
      transferAmount: 0,
      discountCount: 0,
      discountAmount: 0,
      discountFee: 0,
      settledCount: 0,
      settledAmount: 0,
      heldCount: 0,
      heldAmount: 0,
      claimedCount: 0,
      claimedAmount: 0,
      defaultCount: 0,
      defaultAmount: 0,
      guaranteePaid: 0,
      loss: 0,
      activeWallets: 0,
    };

    for (const event of scoped) {
      if (event.actor) actors.add(String(event.actor).toLowerCase());
      switch (event.type) {
        case "ReceivableConfirmed":
          metrics.confirmedCount += 1;
          metrics.confirmedAmount += number(event.amount);
          if (event.supplier) actors.add(String(event.supplier).toLowerCase());
          break;
        case "VoucherTransferred":
          metrics.transferCount += 1;
          metrics.transferAmount += number(event.amount);
          if (event.to) actors.add(String(event.to).toLowerCase());
          break;
        case "VoucherDiscounted":
          metrics.discountCount += 1;
          metrics.discountAmount += number(event.amount);
          metrics.discountFee += number(event.fee);
          break;
        case "VoucherSettled":
          metrics.settledCount += 1;
          metrics.settledAmount += number(event.amount);
          break;
        case "VoucherHeld":
          metrics.heldCount += 1;
          metrics.heldAmount += number(event.amount);
          break;
        case "WithheldClaimed":
          metrics.claimedCount += 1;
          metrics.claimedAmount += number(event.amount);
          break;
        case "VoucherDefaulted":
          metrics.defaultCount += 1;
          metrics.defaultAmount += number(event.amount);
          metrics.guaranteePaid += number(event.guaranteePaid);
          metrics.loss += number(event.loss);
          break;
        default:
          break;
      }
    }
    metrics.activeWallets = actors.size;

    const stats = input.stats || {};
    const vouchers = Array.isArray(input.vouchers) ? input.vouchers : [];
    const openVouchers = vouchers.filter((item) => item.status === 0 || item.status === 1);
    const now = toMs || Date.now();

    const byCore = new Map();
    for (const voucher of openVouchers) {
      const key = String(voucher.coreEnterprise || "").toLowerCase();
      byCore.set(key, (byCore.get(key) || 0) + number(voucher.amount));
    }
    let topCore = { address: "", amount: 0 };
    for (const [address, amount] of byCore.entries()) {
      if (amount > topCore.amount) topCore = { address, amount };
    }
    const outstanding = number(stats.outstanding);
    const concentration = outstanding > 0 ? topCore.amount / outstanding : 0;
    const maturedPending = openVouchers.filter((item) => number(item.maturity) <= now).length;
    const dueSoon = openVouchers.filter(
      (item) => number(item.maturity) > now && number(item.maturity) - now <= 7 * 86400000
    ).length;

    metrics.outstanding = outstanding;
    metrics.totalConfirmed = number(stats.confirmed);
    metrics.totalSettled = number(stats.settled);
    metrics.totalDefaulted = number(stats.defaulted);
    metrics.totalLoss = number(stats.loss);
    metrics.guaranteeLocked = number(stats.guaranteeLocked);
    metrics.voucherCount = number(stats.vouchers);
    metrics.discountFeeTotal = number(stats.discountFee);
    metrics.defaultRate = number(stats.confirmed) > 0 ? number(stats.defaulted) / number(stats.confirmed) : 0;
    metrics.concentration = concentration;
    metrics.topCoreAddress = topCore.address;
    metrics.maturedPending = maturedPending;
    metrics.dueSoon = dueSoon;
    metrics.previousConfirmedAmount = number(input.previous && input.previous.confirmedAmount);
    metrics.confirmedDelta = metrics.confirmedAmount - metrics.previousConfirmedAmount;

    return { metrics, scoped };
  }

  function buildHighlights(metrics) {
    const lines = [];
    lines.push(
      `**确权**：当日新增 ${metrics.confirmedCount} 笔、金额 ${fmtAmount(metrics.confirmedAmount)} CCY；当前未到期余额 ${fmtAmount(metrics.outstanding)} CCY。`
    );
    lines.push(
      `**流转与贴现**：当日拆分转让 ${metrics.transferCount} 笔（${fmtAmount(metrics.transferAmount)} CCY），银行贴现 ${metrics.discountCount} 笔（${fmtAmount(metrics.discountAmount)} CCY，贴息 ${fmtAmount(metrics.discountFee)} CCY）。`
    );
    lines.push(
      `**兑付与违约**：当日结清 ${metrics.settledCount} 笔（${fmtAmount(metrics.settledAmount)} CCY），转隔离托管 ${metrics.heldCount} 笔（${fmtAmount(metrics.heldAmount)} CCY），托管领取 ${metrics.claimedCount} 笔（${fmtAmount(metrics.claimedAmount)} CCY），违约 ${metrics.defaultCount} 笔（${fmtAmount(metrics.defaultAmount)} CCY），保证金赔付 ${fmtAmount(metrics.guaranteePaid)} CCY，损失 ${fmtAmount(metrics.loss)} CCY。`
    );
    lines.push(
      `**风险观察**：累计违约率 ${fmtPct(metrics.defaultRate)}，未到期凭证集中度 ${fmtPct(metrics.concentration)}，已到期未结清 ${metrics.maturedPending} 笔，7 天内到期 ${metrics.dueSoon} 笔。`
    );
    return lines;
  }

  function buildMarkdown(input, metrics, scoped) {
    const lines = [];
    lines.push(`# 链易融联盟日报（${input.date}）`);
    lines.push("");
    lines.push(`> 统计窗口：${input.window.label} ｜ 生成时间：${localStamp(input.generatedAt)} ｜ 区块 #${input.chain.blockNumber}`);
    lines.push("");
    lines.push("## 一、核心结论");
    lines.push("");
    for (const line of buildHighlights(metrics)) lines.push(`- ${line}`);
    lines.push("");
    lines.push("## 二、确权（资产端）");
    lines.push("");
    lines.push(
      `当日核心企业确权 **${metrics.confirmedCount}** 笔，金额 **${fmtAmount(metrics.confirmedAmount)} CCY**；累计确权 ${fmtAmount(metrics.totalConfirmed)} CCY，未到期余额 ${fmtAmount(metrics.outstanding)} CCY。`
    );
    lines.push("");
    const confirms = scoped.filter((event) => event.type === "ReceivableConfirmed");
    if (confirms.length) {
      lines.push("| 凭证 | 核心企业 | 供应商 | 金额（CCY） | 到期日 | 保证金 |");
      lines.push("| --- | --- | --- | ---: | --- | ---: |");
      for (const event of confirms.slice(0, 12)) {
        lines.push(
          `| #${event.voucherId} | ${shortAddress(event.coreEnterprise)} | ${shortAddress(event.supplier)} | ${fmtAmount(event.amount)} | ${new Date(event.maturity).toLocaleDateString("zh-CN")} | ${fmtAmount(event.guarantee)} |`
        );
      }
      lines.push("");
    }
    lines.push("## 三、多级流转");
    lines.push("");
    lines.push(
      `当日拆分/转让 **${metrics.transferCount}** 笔，金额 **${fmtAmount(metrics.transferAmount)} CCY**；核心企业信用沿供应链穿透到多级供应商，每手转让均留下不可篡改的记录。`
    );
    lines.push("");
    lines.push("## 四、银行贴现");
    lines.push("");
    lines.push(
      `当日贴现 **${metrics.discountCount}** 笔，面值 **${fmtAmount(metrics.discountAmount)} CCY**，银行扣息 ${fmtAmount(metrics.discountFee)} CCY，实付 ${fmtAmount(metrics.discountAmount - metrics.discountFee)} CCY。`
    );
    lines.push("");
    lines.push("## 五、到期兑付与违约");
    lines.push("");
    lines.push(
      `当日结清 **${metrics.settledCount}** 笔、${fmtAmount(metrics.settledAmount)} CCY；转隔离托管 **${metrics.heldCount}** 笔、${fmtAmount(metrics.heldAmount)} CCY；托管领取 **${metrics.claimedCount}** 笔、${fmtAmount(metrics.claimedAmount)} CCY；违约 **${metrics.defaultCount}** 笔、${fmtAmount(metrics.defaultAmount)} CCY，其中保证金赔付 ${fmtAmount(metrics.guaranteePaid)} CCY，剩余损失 ${fmtAmount(metrics.loss)} CCY。`
    );
    lines.push("");
    lines.push("> 口径：收款人被冻结 / KYC 失效时，核心企业履约款转入隔离托管待领取，记为 VoucherHeld 而不计入当日直接结清笔数；解冻后领取记为 WithheldClaimed，不重复计入结清。链上累计已结清 totalSettled 包含已履约转托管的金额。");
    lines.push("");
    lines.push("## 六、风险观察");
    lines.push("");
    lines.push(`- 累计违约率：${fmtPct(metrics.defaultRate)}（累计违约 ${fmtAmount(metrics.totalDefaulted)} / 累计确权 ${fmtAmount(metrics.totalConfirmed)}）`);
    lines.push(`- 未到期凭证集中度：${fmtPct(metrics.concentration)}（最大核心企业 ${shortAddress(metrics.topCoreAddress)}）`);
    lines.push(`- 已到期未结清：${metrics.maturedPending} 笔；7 天内到期：${metrics.dueSoon} 笔`);
    lines.push(`- 保证金锁定：${fmtAmount(metrics.guaranteeLocked)} CCY`);
    lines.push("");
    lines.push("## 七、数据口径");
    lines.push("");
    lines.push("- 本日报由聚合服务轮询链上事件日志生成，不掌握任何私钥；");
    lines.push("- 所有金额单位为结算币 CCY（1 CCY = 1 元虚拟购买力），仅用于教学演示；");
    lines.push("- 统计窗口内的事件按区块时间归属，窗口右端预留 5 分钟容差以适配本地链出块时间偏差。");
    lines.push("");
    return lines.join("\n");
  }

  function buildDailyReport(input) {
    const { metrics, scoped } = summarize(input);
    const highlights = buildHighlights(metrics);
    return {
      date: input.date,
      title: `链易融联盟日报（${input.date}）`,
      generatedAt: input.generatedAt,
      window: input.window,
      chain: {
        mode: input.chain && input.chain.mode ? input.chain.mode : "real",
        modeLabel: "链上实时数据",
        chainId: input.chain && input.chain.chainId,
        blockNumber: input.chain && input.chain.blockNumber,
      },
      highlights,
      metrics,
      markdown: buildMarkdown(input, metrics, scoped),
    };
  }

  return { buildDailyReport, summarize, fmtAmount, fmtPct, shortAddress };
});
