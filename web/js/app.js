/**
 * 链易融 DApp 前端主逻辑（原生 JS，无构建）。
 * 视图：总览 / 应收凭证 / 我的 / 联盟治理 / 链上账本 / 日报中心 / 关于
 */
(function () {
  const util = window.APP_UTIL;
  const $ = (id) => document.getElementById(id);

  const ROLE = { SUPPLIER: 1, CORE: 2, BANK: 3, REGULATOR: 4, RISK: 5, AUDITOR: 6, ADMIN: 7 };
  const ROLE_NAMES = {
    0: "合约账户",
    1: "供应商",
    2: "核心企业",
    3: "银行/保理商",
    4: "监管方",
    5: "风控",
    6: "审计",
    7: "管理员",
  };
  const EVENT_LABELS = {
    ReceivableConfirmed: "核心企业确权",
    VoucherTransferred: "拆分转让",
    DiscountRequested: "贴现申请",
    DiscountRequestCancelled: "撤销贴现申请",
    VoucherDiscounted: "银行贴现",
    VoucherSettled: "到期结清",
    VoucherDefaulted: "违约赔付",
    VoucherHeld: "隔离托管待领取",
    WithheldClaimed: "托管款领取",
  };
  const STATUS_CLASS = { 0: "tag info", 1: "tag em", 2: "tag", 3: "tag warn", 4: "tag warn" };

  const state = {
    snapshot: null,
    mode: "readonly",
    account: null,
    member: null,
    balance: 0,
    view: "dashboard",
    voucherFilter: "all",
    reports: [],
    reportDetail: null,
    notifications: [],
    settings: null,
    governorChain: null,
    busy: false,
    error: null,
    renderKey: null,
  };

  const esc = (text) => util.escape(text);
  const short = (address) => util.short(address);
  const ccy = (value) => `${util.amount(value)} CCY`;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ------------------------------------------------------------------ 通用
  let toastTimer = null;
  function toast(message, kind) {
    const el = $("toast");
    if (!el) return;
    el.textContent = message;
    el.className = `toast show${kind === "error" ? " error" : ""}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.className = "toast";
    }, 3600);
  }

  function labelOf(address) {
    const target = String(address || "").toLowerCase();
    if (!target) return "—";
    const members = (state.snapshot && state.snapshot.members) || [];
    const hit = members.find((item) => String(item.address).toLowerCase() === target);
    if (hit) return hit.label;
    const deploymentAccounts = (window.CHAINHUB_DEPLOYMENT && window.CHAINHUB_DEPLOYMENT.accounts) || [];
    const fallback = deploymentAccounts.find((item) => String(item.address).toLowerCase() === target);
    return fallback ? fallback.label : short(address);
  }

  function parseHash() {
    const raw = location.hash.replace(/^#\/?/, "") || "dashboard";
    const [view, arg] = raw.split("/");
    return { view: view || "dashboard", arg: arg || null };
  }

  function roleName(role) {
    return ROLE_NAMES[Number(role)] || "未知";
  }

  function isRole(role) {
    return state.member && Number(state.member.role) === role;
  }

  function memberOf(address) {
    const members = (state.snapshot && state.snapshot.members) || [];
    return members.find((item) => String(item.address).toLowerCase() === String(address).toLowerCase());
  }

  /** 链时间（来自最新区块），用于到期与订单有效期判断，避免主机时间偏差 */
  function chainNow() {
    const chain = state.snapshot && state.snapshot.chain;
    const t = chain && Number(chain.chainTime);
    return Number.isFinite(t) && t > 0 ? t : Date.now();
  }

  function selfBlocked() {
    return Boolean(state.member && (state.member.frozen || !state.member.kyc));
  }

  // ------------------------------------------------------------------ 数据
  async function refreshSnapshot() {
    try {
      const snapshot = await window.Api.snapshot();
      state.snapshot = snapshot;
      state.error = null;
      window.Api.online = true;
    } catch (error) {
      window.Api.online = false;
      if (window.Chain && window.Chain.hasDeployment()) {
        try {
          const direct = await window.Chain.readDirect();
          direct.events = (state.snapshot && state.snapshot.events) || [];
          state.snapshot = direct;
          state.error = null;
        } catch (inner) {
          state.error = inner.message;
        }
      } else {
        state.error = error.message;
      }
    }
    if (window.Chain && window.Chain.account) {
      try {
        await window.Chain.refreshAccount();
        state.account = window.Chain.account;
        state.member = window.Chain.member;
        state.balance = window.Chain.balance;
      } catch {
        // 忽略
      }
    }
    updateChrome();
  }

  async function refreshAfterTx() {
    // 1) 先直连合约读一次，界面立刻反映新状态
    try {
      if (window.Chain && window.Chain.hasDeployment()) {
        const direct = await window.Chain.readDirect();
        direct.events = (state.snapshot && state.snapshot.events) || [];
        state.snapshot = direct;
      }
    } catch {
      // 忽略，等待索引器
    }
    // 2) 主动触发索引器补块：返回的快照已包含刚上链的事件，不必等下一个轮询周期
    try {
      const fresh = await window.Api.refreshIndex();
      if (fresh && fresh.chain) state.snapshot = fresh;
    } catch {
      // 聚合服务不可用时靠定时轮询兜底
    }
    if (window.Chain && window.Chain.account) {
      try {
        await window.Chain.refreshAccount();
        state.member = window.Chain.member;
        state.balance = window.Chain.balance;
      } catch {
        // 忽略
      }
    }
    if (window.Chain && window.Chain.account && window.Chain.mode === "chain") {
      try {
        state.governorChain = await window.Chain.readGovernor();
      } catch {
        // 忽略
      }
    }
    updateChrome();
    render();
  }

  async function loadReports() {
    try {
      const payload = await window.Api.reports();
      state.reports = payload.items || [];
    } catch {
      state.reports = [];
    }
  }

  async function loadNotifications() {
    try {
      const payload = await window.Api.notifications();
      state.notifications = payload.items || [];
      const unread = state.notifications.filter((item) => !item.read).length;
      const dot = $("unreadDot");
      if (dot) dot.classList.toggle("hidden", unread === 0);
      renderNotifications();
    } catch {
      // 忽略
    }
  }

  function updateChrome() {
    const badge = $("modeBadge");
    const button = $("walletBtn");
    const banner = $("modeBanner");
    const bannerText = $("modeBannerText");

    const signBtn = $("signModeBtn");
    if (window.Chain && window.Chain.account) {
      badge.textContent = `真链 · ${window.Chain.chainId || 31337}`;
      button.textContent = short(window.Chain.account);
      banner.classList.add("hidden");
      const canFast = Boolean(window.Chain.hasDemoKey && window.Chain.hasDemoKey(window.Chain.account));
      if (signBtn) {
        signBtn.classList.toggle("hidden", !canFast);
        if (canFast) {
          const fast = window.Chain.isFastSigning();
          signBtn.textContent = fast ? "⚡ 本地签名" : "🦊 钱包确认";
          signBtn.title = fast
            ? "当前：演示私钥在页面内直接签名，不弹钱包（毫秒级）。点击切换为由 MetaMask 弹窗确认"
            : "当前：由 MetaMask 弹窗确认。点击切换为本地演示私钥签名（毫秒级）";
          signBtn.classList.toggle("sign-btn-fast", fast);
        }
      }
    } else {
      if (signBtn) signBtn.classList.add("hidden");
      const connected = state.snapshot && state.snapshot.chain && state.snapshot.chain.connected;
      badge.textContent = connected ? "只读 · 已连接链" : "离线";
      button.textContent = "连接钱包";
      banner.classList.remove("hidden");
      bannerText.textContent = connected
        ? "只读模式：当前数据来自链上索引，连接钱包后可发起确权、拆分转让、贴现与结算交易。"
        : "未连接本地链或聚合服务，请先运行 npm run start。";
    }
  }

  // ------------------------------------------------------------------ 事件描述
  function eventSummary(event) {
    const id = event.voucherId;
    switch (event.type) {
      case "ReceivableConfirmed":
        return {
          title: `凭证 #${id} 确权`,
          sub: `${labelOf(event.coreEnterprise)} → ${labelOf(event.supplier)} · ${ccy(event.amount)} · 保证金 ${ccy(event.guarantee)} · 到期 ${util.date(event.maturity)}`,
        };
      case "VoucherTransferred":
        return {
          title: `凭证 #${id} 拆分转让`,
          sub: `${labelOf(event.from)} → ${labelOf(event.to)} · ${ccy(event.amount)}${event.newVoucherId ? ` · 新凭证 #${event.newVoucherId}` : ""}`,
        };
      case "DiscountRequested":
        return {
          title: `贴现申请 #${event.orderId}（凭证 #${id}）`,
          sub: `${labelOf(event.holder)} → ${labelOf(event.bank)} · 申请面值 ${ccy(event.amount)} · 最低实收 ${ccy(event.minProceeds)} · 截止 ${util.time(event.deadline)}`,
        };
      case "DiscountRequestCancelled":
        return {
          title: `贴现申请 #${event.orderId} 已撤销`,
          sub: `${labelOf(event.holder)} 撤销了凭证 #${id} 的贴现授权`,
        };
      case "VoucherDiscounted":
        return {
          title: `凭证 #${id} 银行贴现${event.orderId ? `（订单 #${event.orderId}）` : ""}`,
          sub: `${labelOf(event.bank)} · 面值 ${ccy(event.amount)} · 扣息 ${ccy(event.fee)} · 实付 ${ccy(event.proceeds)}`,
        };
      case "VoucherSettled":
        return {
          title: `凭证 #${id} 到期结清`,
          sub: `${labelOf(event.coreEnterprise)} 付款 ${ccy(event.amount)} 给 ${labelOf(event.holder)} · 退回保证金 ${ccy(event.guaranteeReleased)}`,
        };
      case "VoucherDefaulted":
        return {
          title: `凭证 #${id} 违约`,
          sub: `${labelOf(event.coreEnterprise)} 未付款 · 保证金赔付 ${ccy(event.guaranteePaid)} · 损失 ${ccy(event.loss)}`,
        };
      case "VoucherHeld":
        return {
          title: `凭证 #${id} 隔离托管待领取`,
          sub: `${labelOf(event.coreEnterprise)} 已付款 ${ccy(event.amount)}，持有人 ${labelOf(event.holder)} 冻结 / KYC 失效，解冻后可领取`,
        };
      case "WithheldClaimed":
        return {
          title: "隔离托管款已领取",
          sub: `${labelOf(event.holder)} 领取 ${ccy(event.amount)}`,
        };
      default:
        return { title: event.type || "事件", sub: "" };
    }
  }

  // ------------------------------------------------------------------ 渲染：公共
  function pageHead(title, subtitle, actions) {
    return `
      <div class="page-head">
        <div>
          <span class="kicker">CHAIN FINANCE</span>
          <h1>${title}</h1>
          <p>${subtitle}</p>
        </div>
        <div class="page-actions">${actions || ""}</div>
      </div>`;
  }

  function kpi(label, value, hint) {
    return `
      <div class="kpi">
        <div class="kpi-label">${label}</div>
        <div class="kpi-value">${value}</div>
        <div class="kpi-hint">${hint || ""}</div>
      </div>`;
  }

  function empty(text) {
    return `<div class="empty">${text}</div>`;
  }

  function voucherActions(voucher) {
    if (!state.account) return "";
    const actions = [];
    const role = state.member ? Number(state.member.role) : 0;
    const isHolder = String(voucher.holder).toLowerCase() === String(state.account).toLowerCase();
    const blocked = selfBlocked();
    if (role === ROLE.SUPPLIER && isHolder && voucher.status === 0) {
      if (blocked) {
        actions.push(`<span class="tag warn">账户冻结 / 未 KYC，操作已禁用</span>`);
      } else if (!voucher.matured) {
        actions.push(`<button class="btn btn-ghost btn-sm" data-act="open-transfer" data-id="${voucher.id}">拆分转让</button>`);
        actions.push(`<button class="btn btn-primary btn-sm" data-act="open-discount" data-id="${voucher.id}">申请贴现</button>`);
      }
    }
    if ((voucher.status === 0 || voucher.status === 1) && voucher.matured) {
      actions.push(`<button class="btn btn-lime btn-sm" data-act="settle" data-id="${voucher.id}">到期结算</button>`);
    }
    return actions.join("");
  }

  function voucherRow(voucher) {
    const open = voucher.status === 0 || voucher.status === 1;
    return `
      <div class="order-row">
        <div class="order-main">
          <div class="order-title">
            #${voucher.id} ${esc(voucher.coreLabel)}
            <span class="${STATUS_CLASS[voucher.status] || "tag"}">${esc(voucher.statusLabel)}</span>
            ${voucher.matured && open ? '<span class="tag warn">已到期</span>' : ""}
          </div>
          <div class="order-sub">
            <span>持有人 ${esc(voucher.holderLabel)}</span>
            <span>面值 ${ccy(voucher.amount)}</span>
            <span>保证金 ${ccy(voucher.guarantee)}</span>
            <span>到期 ${util.date(voucher.maturity)}${open ? `（剩 ${voucher.daysLeft} 天）` : ""}</span>
            <span>贸易摘要 ${esc(util.shortHash(voucher.tradeHash))}</span>
            ${voucher.parentId ? `<span>来源凭证 #${voucher.parentId}</span>` : ""}
          </div>
        </div>
        <div class="order-actions">${voucherActions(voucher)}</div>
      </div>`;
  }

  function eventRow(event) {
    const summary = eventSummary(event);
    return `
      <div class="order-row">
        <div class="order-main">
          <div class="order-title">
            ${esc(summary.title)}
            <span class="tag">${esc(EVENT_LABELS[event.type] || event.type)}</span>
          </div>
          <div class="order-sub">
            <span>${esc(summary.sub)}</span>
            <span>区块 #${event.blockNumber}</span>
            <span>${util.time(event.at)}</span>
          </div>
        </div>
      </div>`;
  }

  // ------------------------------------------------------------------ 视图：总览
  function renderDashboard() {
    const snapshot = state.snapshot;
    if (!snapshot) return renderOffline();
    const stats = snapshot.stats || {};
    const token = snapshot.token || {};
    const members = snapshot.members || [];
    const vouchers = snapshot.vouchers || [];
    const open = vouchers.filter((item) => item.status === 0 || item.status === 1);
    const matured = open.filter((item) => item.matured).length;
    const dueSoon = open.filter((item) => !item.matured && item.daysLeft <= 7).length;
    const byCore = new Map();
    for (const voucher of open) {
      byCore.set(voucher.coreLabel, (byCore.get(voucher.coreLabel) || 0) + Number(voucher.amount));
    }
    const top = Array.from(byCore.entries()).sort((a, b) => b[1] - a[1])[0];
    const concentration = Number(stats.outstanding) > 0 && top ? top[1] / Number(stats.outstanding) : 0;
    const defaultRate = Number(stats.confirmed) > 0 ? Number(stats.defaulted) / Number(stats.confirmed) : 0;
    const events = (snapshot.events || []).slice(0, 8);

    return `
      ${pageHead(
        "联盟总览",
        "核心企业确权 → 多级拆分流转 → 银行贴现 → 到期兑付 / 违约处置，全链路状态来自链上事件与合约状态。",
        `<button class="btn btn-ghost btn-sm" data-act="refresh">刷新数据</button>`
      )}
      <div class="kpi-grid">
        ${kpi("累计确权", ccy(stats.confirmed), `${stats.vouchers || 0} 张凭证`)}
        ${kpi("未到期余额", ccy(stats.outstanding), `未贴现 ${ccy(open.filter((v) => v.status === 0).reduce((sum, v) => sum + Number(v.amount), 0))}`)}
        ${kpi("累计贴现", ccy(stats.discounted), `贴息收入 ${ccy(stats.discountFee || 0)}`)}
        ${kpi("已结清", ccy(stats.settled), `违约 ${ccy(stats.defaulted)}`)}
        ${kpi("违约损失", ccy(stats.loss), `保证金锁定 ${ccy(stats.guaranteeLocked)}`)}
        ${kpi("联盟成员", `${members.length}`, `结算币流通 ${ccy(token.totalSupply)}`)}
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-head"><h3>风险观察</h3><span class="kicker">RISK</span></div>
          <div class="card-body">
            <div class="order-row"><div class="order-main"><div class="order-title">累计违约率 <span class="tag ${defaultRate > 0.05 ? "warn" : ""}">${util.pct(defaultRate)}</span></div><div class="order-sub"><span>违约 ${ccy(stats.defaulted)} / 确权 ${ccy(stats.confirmed)}</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">未到期凭证集中度 <span class="tag ${concentration > 0.6 ? "warn" : ""}">${util.pct(concentration)}</span></div><div class="order-sub"><span>最大核心企业：${esc(top ? top[0] : "—")}</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">已到期未结清 <span class="tag ${matured > 0 ? "warn" : ""}">${matured} 笔</span></div><div class="order-sub"><span>7 天内到期 ${dueSoon} 笔</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">保证金锁定 <span class="tag">${ccy(stats.guaranteeLocked)}</span></div><div class="order-sub"><span>占未到期余额 ${util.pct(Number(stats.outstanding) > 0 ? Number(stats.guaranteeLocked) / Number(stats.outstanding) : 0)}</span></div></div></div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h3>链上状态</h3><span class="kicker">CHAIN</span></div>
          <div class="card-body">
            <div class="order-row"><div class="order-main"><div class="order-title">区块高度 <span class="tag info">#${snapshot.chain.blockNumber || 0}</span></div><div class="order-sub"><span>chainId ${snapshot.chain.chainId || "—"} · ${esc(snapshot.chain.rpcUrl || "")}</span><span>链时间 ${util.fullTime(snapshot.chain.chainTime || chainNow())}</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">运行模式 <span class="tag ${snapshot.deployment && snapshot.deployment.mode === "production" ? "em" : "info"}">${snapshot.deployment && snapshot.deployment.mode === "production" ? "正式模式" : "本地演示模式"}</span></div><div class="order-sub"><span>${snapshot.deployment && snapshot.deployment.mode === "production" ? "仅各参与方独立钱包签名，页面不持有私钥" : "单节点 Hardhat 本地链 + 公开测试私钥，仅用于教学原型演示"}</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">结算币 CCY 流通量 <span class="tag">${ccy(token.totalSupply)}</span></div><div class="order-sub"><span>发行 ${ccy(token.totalIssued)} · 回收 ${ccy(token.totalBurned)}</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">储备覆盖率 <span class="tag em">${(Number(token.reserveRatioBps || 0) / 100).toFixed(2)}%</span></div><div class="order-sub"><span>已登记储备 ${ccy(token.reserve)}（1 CCY = 1 元虚拟购买力）</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">多签治理 <span class="tag info">${snapshot.governor ? snapshot.governor.threshold : "—"}/${snapshot.governor ? snapshot.governor.signers.length : "—"}</span></div><div class="order-sub"><span>时间锁 ${snapshot.governor ? Math.round(snapshot.governor.delay / 60) : "—"} 分钟 · 提案 ${snapshot.governor ? snapshot.governor.proposalCount : 0} 个</span></div></div></div>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:18px">
        <div class="card-head"><h3>最近链上事件</h3><span class="kicker">EVENTS</span></div>
        <div class="card-body">
          ${events.length ? events.map(eventRow).join("") : empty("还没有链上事件。运行 npm run seed 或连接钱包发起第一笔确权。")}
        </div>
      </div>

      <div class="card" style="margin-top:18px">
        <div class="card-head"><h3>这个平台为什么必须用链</h3><span class="kicker">WHY CHAIN</span></div>
        <div class="card-body">
          <div class="hint-box">
            核心企业、N 级供应商、多家银行之间互不信任：核心企业不会把全部应付数据交给某一家银行，银行之间也不共享客户；平台运营方若既登记凭证又裁决纠纷，就可能伪造贸易背景或重复登记。
            链上凭证编号唯一、持有人与每一手转让都留痕，任何一方不能单方面改写——这是"重复融资"和"确权纠纷"在技术上被排除的前提。详见「关于」页与 <a class="link-btn" href="./guide.html">操作指南</a>。
          </div>
        </div>
      </div>`;
  }

  function renderOffline() {
    return `
      ${pageHead("无法读取链上数据", "请确认本地链与聚合服务已启动。", `<button class="btn btn-primary btn-sm" data-act="refresh">重试</button>`)}
      <div class="card"><div class="card-body">${empty(state.error || "请先运行 npm run start。")}</div></div>`;
  }

  // ------------------------------------------------------------------ 视图：贴现订单（持有人授权 → 银行执行）
  function renderDiscountOrders() {
    if (!state.account) return "";
    const orders = (state.snapshot && state.snapshot.discountOrders) || [];
    if (!orders.length) return "";
    const me = String(state.account || "").toLowerCase();
    const role = state.member ? Number(state.member.role) : 0;
    const now = chainNow();
    const visible = orders
      .filter((order) => {
        if (role === ROLE.BANK) return String(order.bank).toLowerCase() === me;
        if (role === ROLE.SUPPLIER) return String(order.holder).toLowerCase() === me;
        return order.state === "pending";
      })
      .slice()
      .reverse();
    if (!visible.length) return "";
    const STATE_LABEL = { pending: "待执行", used: "已成交", cancelled: "已撤销", expired: "已过期" };
    const rows = visible
      .map((order) => {
        const actions = [];
        if (role === ROLE.BANK && order.state === "pending" && now <= order.deadline && !selfBlocked()) {
          actions.push(`<button class="btn btn-primary btn-sm" data-act="execute-order" data-id="${order.id}">执行贴现</button>`);
        }
        if (role === ROLE.SUPPLIER && String(order.holder).toLowerCase() === me && order.state === "pending" && !selfBlocked()) {
          actions.push(`<button class="btn btn-ghost btn-sm" data-act="cancel-order" data-id="${order.id}">撤销申请</button>`);
        }
        return `
          <div class="order-row">
            <div class="order-main">
              <div class="order-title">贴现订单 #${order.id} · 凭证 #${order.voucherId} <span class="tag ${order.state === "pending" ? "info" : ""}">${STATE_LABEL[order.state] || order.state}</span></div>
              <div class="order-sub">
                <span>持有人 ${esc(order.holderLabel)} → 银行 ${esc(order.bankLabel)}</span>
                <span>面值 ${ccy(order.amount)}</span>
                <span>最低实收 ${ccy(order.minProceeds)}</span>
                <span>截止 ${util.time(order.deadline)}</span>
              </div>
            </div>
            <div class="order-actions">${actions.join("")}</div>
          </div>`;
      })
      .join("");
    const title =
      role === ROLE.BANK
        ? "待执行 / 历史贴现申请（银行工作台 · 仅显示指定本行的订单）"
        : "我的贴现申请（持有人授权 · 每笔订单仅指定 1 家银行）";
    return `
      <div class="card" style="margin-bottom:18px">
        <div class="card-head"><h3>${title}</h3><span class="kicker">${visible.length} 笔</span></div>
        <div class="card-body">${rows}</div>
      </div>`;
  }

  // ------------------------------------------------------------------ 视图：应收凭证
  function renderVouchers() {
    const snapshot = state.snapshot;
    if (!snapshot) return renderOffline();
    const vouchers = (snapshot.vouchers || []).slice().sort((a, b) => b.id - a.id);
    const filter = state.voucherFilter;
    const filtered = filter === "all" ? vouchers : vouchers.filter((item) => String(item.status) === filter);
    const counts = { all: vouchers.length, 0: 0, 1: 0, 2: 0, 3: 0 };
    for (const item of vouchers) counts[String(item.status)] = (counts[String(item.status)] || 0) + 1;

    const chips = [
      ["all", "全部"],
      ["0", "未贴现"],
      ["1", "已贴现"],
      ["2", "已结清"],
      ["3", "已违约"],
    ]
      .map(
        ([key, label]) =>
          `<button class="chip ${filter === key ? "active" : ""}" data-act="filter-voucher" data-filter="${key}">${label} ${counts[key] || 0}</button>`
      )
      .join("");

    const actions = isRole(ROLE.CORE)
      ? `<button class="btn btn-primary btn-sm" data-act="open-confirm">＋ 确权应收</button>`
      : "";

    // 已连接钱包但当前角色没有凭证操作权限时，明确告知原因，避免误以为页面坏了
    const role = state.member ? Number(state.member.role) : 0;
    const me = String(state.account || "").toLowerCase();
    const active = vouchers.filter((item) => item.status === 0 && !item.matured);
    let roleHint = "";
    if (state.account) {
      if (role === ROLE.BANK) {
        roleHint = "银行工作台：持有人申请贴现时从下拉框指定一家银行，每笔申请只生成 1 笔订单；下方「贴现申请」面板只显示指定本行的订单，非指定银行看不到也无权执行。按订单执行后贴现款 = 面值 − 按核心企业风险定价的贴息。";
      } else if (role === ROLE.CORE) {
        roleHint = "核心企业工作台：确权应付账款时按保证金比例锁定 20% 备付，到期由核心企业兑付；授信额度与已用余额见「我的」页。";
      } else if (role === ROLE.SUPPLIER) {
        roleHint = "供应商工作台：持有凭证可「拆分转让」给上游供应商，或「申请贴现」指定银行与最低实收；银行只能按你签署的订单执行，未经授权不能扣走凭证。";
      } else {
        roleHint = `当前连接的是「${esc(roleName(role))}」账户（${esc(short(state.account))}），该角色在应收凭证上只读，因此不会出现确权 / 拆分 / 贴现按钮。${
          role === ROLE.ADMIN || role === ROLE.RISK || role === ROLE.AUDITOR
            ? "你可以在「联盟治理」页参与成员管理与多签审批；"
            : ""
        }要操作凭证，请在 MetaMask 中切换到核心企业、供应商或银行账户（演示私钥见操作指南）。`;
      }
      if (selfBlocked()) {
        roleHint += " ⚠ 当前账户已被冻结或未通过 KYC，链上转让 / 贴现申请已被禁用。";
      }
    }

    return `
      ${pageHead(
        "应收凭证",
        "每一张凭证都对应核心企业的一笔应付账款；编号唯一、状态不可回退，拆分与贴现都会生成新的链上记录。",
        actions
      )}
      ${roleHint ? `<div class="hint-box" style="margin-bottom:14px">${roleHint}</div>` : ""}
      ${renderDiscountOrders()}
      <div class="toolbar">
        <div class="chip-group">${chips}</div>
      </div>
      ${
        Number(snapshot.voucherTotal || 0) > vouchers.length
          ? `<div class="hint-box" style="margin-bottom:14px">当前展示最近 ${vouchers.length} 张凭证（共 ${snapshot.voucherTotal} 张）；完整明细可通过 <code>/api/vouchers?page=1&amp;pageSize=50</code> 分页查询，统计与对账不受展示上限影响。</div>`
          : ""
      }
      <div class="card">
        <div class="card-body">
          ${filtered.length ? filtered.map(voucherRow).join("") : empty("当前筛选条件下没有凭证。")}
        </div>
      </div>`;
  }

  // ------------------------------------------------------------------ 视图：我的
  function renderMy() {
    const snapshot = state.snapshot;
    if (!snapshot) return renderOffline();
    if (!state.account) {
      return `
        ${pageHead("我的", "连接钱包后查看你持有的凭证、可发起的操作与结算币余额。", "")}
        <div class="card"><div class="card-body">
          ${empty("还没有连接钱包。点击右上角「连接钱包」，导入演示账户私钥即可。")}
          <div class="form-actions" style="justify-content:center"><button class="btn btn-primary" data-act="connect">连接钱包</button></div>
        </div></div>`;
    }
    const role = state.member ? Number(state.member.role) : 0;
    const me = String(state.account).toLowerCase();
    const vouchers = snapshot.vouchers || [];
    const held = vouchers.filter((item) => String(item.holder).toLowerCase() === me);
    const confirmed = role === ROLE.CORE ? vouchers.filter((item) => String(item.coreEnterprise).toLowerCase() === me) : [];
    const title = role === ROLE.CORE ? "我确权的凭证" : role === ROLE.BANK ? "我贴现持有的凭证" : "我持有的凭证";
    const list = role === ROLE.CORE ? confirmed : held;

    const stats = (snapshot.stats || {});
    const orders = (snapshot.discountOrders || []).filter((o) =>
      role === ROLE.BANK ? String(o.bank).toLowerCase() === me : String(o.holder).toLowerCase() === me
    );
    const snapshotMember = ((snapshot.members || []).find((m) => String(m.address).toLowerCase() === me)) || null;
    const claimable = Number(
      (state.member && state.member.claimableBalance) || (snapshotMember && snapshotMember.claimableBalance) || 0
    );
    const roleKpis = [];
    if (role === ROLE.BANK) {
      const bankPositions = held.filter((v) => v.status === 1);
      const exposure = bankPositions.reduce((sum, v) => sum + Number(v.amount), 0);
      roleKpis.push(kpi("贴现持仓", `${bankPositions.length} 张`, `在险敞口 ${ccy(exposure)}`));
      const bank = (snapshot.bankMetrics && snapshot.bankMetrics[me]) || { count: 0, discounted: 0, discountFee: 0 };
      roleKpis.push(
        kpi("本行累计贴息", ccy(bank.discountFee), `本行贴现 ${bank.count} 笔 / ${ccy(bank.discounted)} CCY（含未到期预扣贴息）`)
      );
      roleKpis.push(kpi("待执行贴现申请", `${orders.filter((o) => o.state === "pending").length} 笔`, `按订单定价，不能自行发起`));
    } else if (role === ROLE.CORE) {
      const depAccounts = (window.CHAINHUB_DEPLOYMENT && window.CHAINHUB_DEPLOYMENT.accounts) || [];
      const myKey = (depAccounts.find((a) => String(a.address).toLowerCase() === me) || {}).key;
      const creditLimits = (window.CHAINHUB_DEPLOYMENT && window.CHAINHUB_DEPLOYMENT.params && window.CHAINHUB_DEPLOYMENT.params.creditLimits) || {};
      const limit = Number(creditLimits[myKey] || 0);
      const ownOutstanding = confirmed.filter((v) => v.status <= 1).reduce((sum, v) => sum + Number(v.amount), 0);
      const ownGuarantee = confirmed.filter((v) => v.status <= 1).reduce((sum, v) => sum + Number(v.guarantee), 0);
      roleKpis.push(kpi("已确权未到期", ccy(ownOutstanding), `全局授信额度参考 ${ccy(limit)}`));
      roleKpis.push(kpi("锁定保证金", ccy(ownGuarantee), "到期正常兑付后全额退回"));
    } else if (role === ROLE.SUPPLIER) {
      const pending = orders.filter((o) => o.state === "pending").length;
      roleKpis.push(kpi("可融资凭证", `${held.filter((v) => v.status === 0 && !v.matured).length} 张`, "由持有人发起贴现申请"));
      roleKpis.push(kpi("我的贴现申请", `${pending} 笔待执行`, `累计 ${orders.length} 笔`));
    } else if (role === ROLE.ADMIN || role === ROLE.RISK || role === ROLE.AUDITOR) {
      const members = snapshot.members || [];
      roleKpis.push(kpi("联盟成员", `${members.length} 个`, `冻结 ${members.filter((m) => m.frozen).length} 个`));
      roleKpis.push(kpi("违约损失", ccy(stats.loss || 0), `保证金锁定 ${ccy(stats.guaranteeLocked || 0)}`));
    }
    if (claimable > 0) {
      roleKpis.push(kpi("隔离托管待领取", ccy(claimable), state.member && state.member.frozen ? "解冻后可领取" : "可立即领取"));
    }

    return `
      ${pageHead("我的", "当前钱包在联盟中的身份、余额与凭证；不同角色呈现各自的业务指标。", `<button class="btn btn-ghost btn-sm" data-act="refresh">刷新</button>`)}
      <div class="kpi-grid">
        ${kpi("当前身份", roleName(role), state.member ? (state.member.kyc ? "KYC 已通过" : "KYC 未通过") : "")}
        ${kpi("结算币余额", ccy(state.balance), short(state.account))}
        ${kpi("持有凭证", `${held.length} 张`, `面值合计 ${ccy(held.filter((v) => v.status <= 1).reduce((sum, v) => sum + Number(v.amount), 0))}`)}
        ${kpi("冻结状态", state.member && state.member.frozen ? "已冻结" : "正常", state.member ? `开户时间 ${util.date(state.member.openedAt)}` : "")}
        ${roleKpis.join("")}
      </div>

      ${claimable > 0 && !selfBlocked() ? `<div class="page-actions" style="margin:12px 0"><button class="btn btn-lime btn-sm" data-act="claim-withheld">领取隔离托管款 ${ccy(claimable)}</button></div>` : ""}
      ${role === ROLE.CORE ? `<div class="page-actions" style="margin:12px 0"><button class="btn btn-primary btn-sm" data-act="open-confirm">＋ 确权应收</button></div>` : ""}
      ${renderDiscountOrders()}
      <div class="card">
        <div class="card-head"><h3>${title}</h3><span class="kicker">${list.length} 张</span></div>
        <div class="card-body">
          ${list.length ? list.map(voucherRow).join("") : empty("这里还没有凭证。")}
        </div>
      </div>`;
  }

  // ------------------------------------------------------------------ 视图：联盟治理
  function describeProposal(proposal) {
    try {
      const parsed = window.Chain.hub.interface.parseTransaction({ data: proposal.data });
      const args = parsed.args;
      if (parsed.name === "setDiscountRate") {
        return `调整贴现率：${labelOf(args[0])} → ${Number(args[1]) / 100}%`;
      }
      if (parsed.name === "setParams") {
        return `调整参数：保证金 ${Number(args[0]) / 100}% · 宽限期 ${Number(args[1]) / 86400} 天 · 最长期限 ${Number(args[2]) / 86400} 天`;
      }
      if (parsed.name === "setCreditLimit") {
        return `调整授信：${labelOf(args[0])} → ${util.amount(Number(ethers.formatEther(args[1])))} CCY`;
      }
      return parsed.name;
    } catch {
      return util.shortHash(proposal.data);
    }
  }

  function renderMembers() {
    const snapshot = state.snapshot;
    if (!snapshot) return renderOffline();
    const members = snapshot.members || [];
    const governor = snapshot.governor || { threshold: 0, delay: 0, signers: [], proposalCount: 0 };
    const canManage = Boolean(state.account && state.member && state.member.canManageMembers);
    const canFreeze = Boolean(state.account && state.member && state.member.canFreeze);
    const signer = state.account && governor.signers.some((item) => String(item.address).toLowerCase() === String(state.account).toLowerCase());
    const proposals = (state.governorChain && state.governorChain.proposals) || [];

    const rows = members
      .map((member) => {
        const actions = [];
        if (canManage) {
          actions.push(
            `<button class="btn btn-ghost btn-sm" data-act="member-kyc" data-address="${member.address}" data-value="${member.kyc ? "false" : "true"}">${member.kyc ? "取消 KYC" : "通过 KYC"}</button>`
          );
        }
        if (member.frozen) {
          if (canFreeze) {
            actions.push(
              `<button class="btn btn-ghost btn-sm" data-act="member-unfreeze" data-address="${member.address}">解冻</button>`
            );
          }
        } else if (canFreeze) {
          actions.push(
            `<button class="btn btn-ghost btn-sm" data-act="member-freeze" data-address="${member.address}">冻结</button>`
          );
        }
        return `
          <tr>
            <td>${esc(member.label)}</td>
            <td class="mono-cell">${esc(short(member.address))}</td>
            <td>${esc(member.roleLabel)}</td>
            <td>${member.kyc ? '<span class="tag em">已通过</span>' : '<span class="tag warn">未通过</span>'}</td>
            <td>${member.frozen ? '<span class="tag warn">已冻结</span>' : '<span class="tag">正常</span>'}</td>
            <td class="mono-cell">${ccy(member.balance)}</td>
            <td class="mono-cell">${Number(member.claimableBalance || 0) > 0 ? `<span class="tag info">${ccy(member.claimableBalance)}</span>` : "—"}</td>
            <td>${actions.join(" ")}</td>
          </tr>`;
      })
      .join("");

    const proposalRows = proposals.length
      ? proposals
          .slice()
          .reverse()
          .map((proposal) => {
            const ready = proposal.approvals >= governor.threshold && proposal.eta > 0 && chainNow() >= proposal.eta;
            const status = proposal.executed
              ? '<span class="tag em">已执行</span>'
              : proposal.cancelled
              ? '<span class="tag warn">已取消</span>'
              : ready
              ? '<span class="tag info">可执行</span>'
              : proposal.approvals >= governor.threshold
              ? '<span class="tag info">时间锁中</span>'
              : '<span class="tag">待审批</span>';
            const buttons = [];
            if (signer && !proposal.executed && !proposal.cancelled && !proposal.approvedByMe) {
              buttons.push(`<button class="btn btn-ghost btn-sm" data-act="approve" data-id="${proposal.id}">审批</button>`);
            }
            if (signer && ready && !proposal.executed && !proposal.cancelled) {
              buttons.push(`<button class="btn btn-primary btn-sm" data-act="execute" data-id="${proposal.id}">执行</button>`);
            }
            return `
              <div class="order-row">
                <div class="order-main">
                  <div class="order-title">提案 #${proposal.id} ${status}</div>
                  <div class="order-sub">
                    <span>${esc(describeProposal(proposal))}</span>
                    <span>已审批 ${proposal.approvals}/${governor.threshold}</span>
                    <span>审批达标后可执行 ${util.time(proposal.eta)}</span>
                  </div>
                </div>
                <div class="order-actions">${buttons.join("")}</div>
              </div>`;
          })
          .join("")
      : empty("还没有治理提案。");

    return `
      ${pageHead(
        "联盟治理",
        "风控参数变更不靠单人拍板：2/3 多签 + 审批达标后起算的时间锁，提案与执行全部在链上留痕；成员准入、KYC 与解冻目前仍由管理员紧急权限执行。",
        canManage ? `<button class="btn btn-primary btn-sm" data-act="open-account">＋ 开立成员</button>` : ""
      )}
      <div class="card">
        <div class="card-head"><h3>联盟成员</h3><span class="kicker">${members.length} 个</span></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>名称</th><th>地址</th><th>角色</th><th>KYC</th><th>状态</th><th>结算币余额</th><th>隔离托管待领取</th><th>操作</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>

      <div class="card" style="margin-top:18px">
        <div class="card-head"><h3>多签治理</h3><span class="kicker">${governor.threshold}/${governor.signers.length} · 时间锁 ${Math.round(governor.delay / 60)} 分钟</span></div>
        <div class="card-body">
          <div class="order-sub" style="margin-bottom:10px">
            <span>签名人：${governor.signers.map((item) => esc(item.label)).join("、")}</span>
          </div>
          ${
            signer
              ? `<div class="page-actions" style="margin-bottom:10px">
                  <button class="btn btn-ghost btn-sm" data-act="open-propose-rate">提案：调整贴现率</button>
                  <button class="btn btn-ghost btn-sm" data-act="open-propose-params">提案：调整保证金/宽限期</button>
                  <button class="btn btn-ghost btn-sm" data-act="open-propose-limit">提案：调整授信额度</button>
                </div>`
              : `<div class="hint-box" style="margin-bottom:10px">当前钱包不是治理签名人，只能查看提案；切换为管理员 / 风控 / 审计账户后可发起与审批。</div>`
          }
          ${proposalRows}
        </div>
      </div>`;
  }

  // ------------------------------------------------------------------ 视图：账本
  function renderLedger() {
    const snapshot = state.snapshot;
    if (!snapshot) return renderOffline();
    const events = snapshot.events || [];
    return `
      ${pageHead("链上账本", "所有确权、拆分、贴现、结清、违约事件都按区块顺序追加，任何成员都可以独立重放核对。", `<button class="btn btn-ghost btn-sm" data-act="refresh">刷新</button>`)}
      <div class="card">
        <div class="card-head"><h3>事件流</h3><span class="kicker">${events.length} 条</span></div>
        <div class="card-body">
          ${events.length ? events.map(eventRow).join("") : empty("暂无事件。")}
        </div>
      </div>`;
  }

  // ------------------------------------------------------------------ 视图：日报
  function renderReports() {
    const reports = state.reports || [];
    const items = reports.length
      ? reports
          .map((report) => {
            const metrics = report.metrics || {};
            return `
              <div class="order-row" data-act="open-report" data-date="${report.date}" style="cursor:pointer">
                <div class="order-main">
                  <div class="order-title">${esc(report.title || report.date)} <span class="tag">${report.date}</span></div>
                  <div class="order-sub">
                    <span>确权 ${util.amount(metrics.confirmedAmount || 0)} CCY</span>
                    <span>贴现 ${util.amount(metrics.discountAmount || 0)} CCY</span>
                    <span>结清 ${util.amount(metrics.settledAmount || 0)} CCY</span>
                    <span>违约 ${util.amount(metrics.defaultAmount || 0)} CCY</span>
                    <span>活跃钱包 ${metrics.activeWallets || 0}</span>
                  </div>
                </div>
                <div class="order-actions"><span class="link-btn">查看</span></div>
              </div>`;
          })
          .join("")
      : empty("还没有日报。点击右上角「生成今日日报」即可生成。");
    return `
      ${pageHead("日报中心", "聚合服务每天按订阅时间把链上事件汇总成联盟日报，也支持手动生成。", `<button class="btn btn-primary btn-sm" data-act="generate-report">生成今日日报</button>`)}
      <div class="card"><div class="card-body">${items}</div></div>`;
  }

  async function renderReportDetail(date) {
    const root = $("viewRoot");
    if (!state.reportDetail || state.reportDetail.date !== date) {
      root.innerHTML = `<div class="boot-loading"><div class="boot-spinner"></div><p>正在加载日报…</p></div>`;
      try {
        state.reportDetail = await window.Api.report(date);
      } catch (error) {
        state.reportDetail = null;
        root.innerHTML = `${pageHead("日报不存在", "该日期尚未生成日报。", `<a class="btn btn-ghost btn-sm" href="#/reports">返回列表</a>`)}<div class="card"><div class="card-body">${empty(esc(error.message))}</div></div>`;
        return;
      }
    }
    const report = state.reportDetail;
    const metrics = report.metrics || {};
    root.innerHTML = `
      ${pageHead(report.title || date, `统计窗口 ${report.window ? report.window.label : ""}`, `<a class="btn btn-ghost btn-sm" href="#/reports">返回列表</a>`)}
      <div class="kpi-grid">
        ${kpi("当日确权", ccy(metrics.confirmedAmount || 0), `${metrics.confirmedCount || 0} 笔`)}
        ${kpi("当日贴现", ccy(metrics.discountAmount || 0), `贴息 ${ccy(metrics.discountFee || 0)}`)}
        ${kpi("当日结清", ccy(metrics.settledAmount || 0), `${metrics.settledCount || 0} 笔`)}
        ${kpi("当日违约", ccy(metrics.defaultAmount || 0), `${metrics.defaultCount || 0} 笔`)}
      </div>
      <div class="card"><div class="card-body md">${window.MiniMarkdown.render(report.markdown || "")}</div></div>`;
  }

  // ------------------------------------------------------------------ 视图：关于
  function renderAbout() {
    const snapshot = state.snapshot;
    const contracts = (snapshot && snapshot.deployment) || (window.CHAINHUB_DEPLOYMENT && window.CHAINHUB_DEPLOYMENT.contracts) || {};
    return `
      ${pageHead("关于链易融", "一个把「核心企业信用」沿多级供应链穿透的确权与流转平台。", `<a class="btn btn-primary btn-sm" href="./guide.html">查看操作指南</a>`)}
      <div class="card">
        <div class="card-head"><h3>为什么必须用区块链</h3><span class="kicker">WHY DECENTRALIZED</span></div>
        <div class="card-body">
          <div class="hint-box">
            <p><strong>一、资产本身可以在链上完整表达。</strong>应收账款就是一笔金额、到期日、付款人、收款人确定的债权，不需要依赖游戏厂商或某个平台的服务器，链上凭证可以完整描述它。</p>
            <p style="margin-top:8px"><strong>二、多方互不信任，没有天然权威。</strong>核心企业不能当账本（它有动机隐藏负债、拖延确权，自己记的账银行不信）；银行不能当账本（核心企业不会把全部应付数据交给某一家银行）；平台运营方不能当账本（它可能伪造贸易背景、重复登记）。只能要一个谁都不能单方面改写的共同账本。</p>
            <p style="margin-top:8px"><strong>三、低频高值，慢一点可以接受。</strong>一笔应收账款几十万到几千万，一天几笔到几十笔，要的是不可抵赖和可追溯，不是毫秒级。读路径全部走链下索引，只有确权、拆分、贴现、兑付上链。</p>
            <p style="margin-top:8px"><strong>四、违约与重复融资是真实痛点。</strong>凭证编号唯一、状态机不可回退，同一张凭证不能重复贴现；违约时保证金先行赔付、剩余记损失，全过程可审计。</p>
          </div>
        </div>
      </div>
      <div class="grid-2" style="margin-top:18px">
        <div class="card">
          <div class="card-head"><h3>合约地址</h3><span class="kicker">CONTRACTS</span></div>
          <div class="card-body">
            <div class="contract-list">
              <div class="contract-row"><span>成员名册 AccessRegistry</span><code class="mono">${esc(contracts.registry || "—")}</code></div>
              <div class="contract-row"><span>结算币 ChainYuan</span><code class="mono">${esc(contracts.token || "—")}</code></div>
              <div class="contract-row"><span>应收枢纽 ReceivableHub</span><code class="mono">${esc(contracts.hub || "—")}</code></div>
              <div class="contract-row"><span>多签治理 Governor</span><code class="mono">${esc(contracts.governor || "—")}</code></div>
            </div>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h3>角色与职责</h3><span class="kicker">ROLES</span></div>
          <div class="card-body">
            <div class="order-row"><div class="order-main"><div class="order-title">核心企业</div><div class="order-sub"><span>确权应付账款、锁定保证金、到期付款</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">供应商（多级）</div><div class="order-sub"><span>持有凭证、拆分转让、向银行贴现、到期收款</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">银行 / 保理商</div><div class="order-sub"><span>按核心企业风险与剩余期限定价贴现，到期收款</span></div></div></div>
            <div class="order-row"><div class="order-main"><div class="order-title">联盟管理员 / 风控 / 审计 / 监管</div><div class="order-sub"><span>开户与 KYC、冻结（仅风控/管理员）、多签治理、只读监管视图</span></div></div></div>
          </div>
        </div>
      </div>
      <div class="card" style="margin-top:18px">
        <div class="card-head"><h3>运行模式与信任边界</h3><span class="kicker">TRUST BOUNDARY</span></div>
        <div class="card-body">
          <div class="hint-box">
            <p><strong>当前定位：基于本地 EVM 开发链的多方应收账款 DApp 原型。</strong>默认演示模式运行单节点 Hardhat 链（chainId 31337），使用公开测试私钥实现毫秒级签名；接口 <code>/api/deployment</code> 仅输出白名单字段，不含私钥。正式模式可设置 <code>CHAINHUB_MODE=production</code>，页面不加载演示私钥，全部写操作由各参与方独立钱包签名。</p>
            <p style="margin-top:8px"><strong>尚未证明的部分：</strong>单节点演示不等于多方独立维护节点或共识容错；真实分权需部署 4 个验证节点的 Besu QBFT 联盟链（分别由核心企业、两家银行、独立机构维护）或公开测试网，并让多签私钥由不同组织分别保管。</p>
            <p style="margin-top:8px"><strong>链下信任仍然重要：</strong>「应收账款已在链上登记」不自动等于链下债权有效、贸易单据真实、储备真实或一定能兑付。KYC、储备登记与发票核验仍依赖受信任的链下机构；本系统排除的是「同一张已上链凭证被重复贴现」和「单方篡改持有人与流转记录」，不能承诺技术上彻底消除一切重复融资。</p>
          </div>
        </div>
      </div>`;
  }

  // ------------------------------------------------------------------ 渲染入口
  /** 当前界面状态的指纹：快照数据版本、路由、账户或治理提案有变化时才需要重绘 */
  function renderKey() {
    const { view, arg } = parseHash();
    const snapshot = state.snapshot;
    const rev = snapshot ? snapshot.revision || snapshot.updatedAt || "" : "none";
    const proposals = (state.governorChain && state.governorChain.proposals) || [];
    const gov = proposals
      .map((item) => `${item.id}:${item.approvals}:${item.executed ? 1 : 0}${item.cancelled ? 1 : 0}`)
      .join(",");
    return [view, arg || "", state.account || "", state.voucherFilter, rev, gov].join("|");
  }

  function render() {
    const { view, arg } = parseHash();
    state.view = view;
    state.renderKey = renderKey();
    document.querySelectorAll(".tabs a[data-tab]").forEach((link) => {
      link.classList.toggle("active", link.dataset.tab === view);
    });
    const root = $("viewRoot");
    if (!root) return;

    if (view === "reports" && arg) {
      renderReportDetail(arg);
      return;
    }
    switch (view) {
      case "vouchers":
        root.innerHTML = renderVouchers();
        break;
      case "my":
        root.innerHTML = renderMy();
        break;
      case "members":
        root.innerHTML = renderMembers();
        break;
      case "ledger":
        root.innerHTML = renderLedger();
        break;
      case "reports":
        root.innerHTML = renderReports();
        break;
      case "about":
        root.innerHTML = renderAbout();
        break;
      default:
        root.innerHTML = renderDashboard();
        break;
    }
  }

  // ------------------------------------------------------------------ 弹窗
  let warmupTimer = null;

  function stopWarmup() {
    if (warmupTimer) {
      clearInterval(warmupTimer);
      warmupTimer = null;
    }
  }

  function openModal(html) {
    const root = $("modalRoot");
    $("modalBox").innerHTML = html;
    root.classList.remove("hidden");
    // 打开弹窗时预热钱包后台；弹窗开着时每 20 秒续一次，避免用户停留超过 30 秒后扩展后台休眠
    if (window.Chain && window.Chain.warmup) {
      window.Chain.warmup();
      stopWarmup();
      warmupTimer = setInterval(() => {
        if (root.classList.contains("hidden")) return stopWarmup();
        window.Chain.warmup();
      }, 20000);
    }
  }

  function closeModal() {
    stopWarmup();
    $("modalRoot").classList.add("hidden");
    $("modalBox").innerHTML = "";
  }

  function supplierOptions(exclude) {
    const members = (state.snapshot && state.snapshot.members) || [];
    return members
      .filter((item) => Number(item.role) === ROLE.SUPPLIER && item.kyc && !item.frozen)
      .filter((item) => !exclude || String(item.address).toLowerCase() !== String(exclude).toLowerCase())
      .map((item) => `<option value="${item.address}">${esc(item.label)}（${esc(short(item.address))}）</option>`)
      .join("");
  }

  function bankOptions() {
    const members = (state.snapshot && state.snapshot.members) || [];
    return members
      .filter((item) => Number(item.role) === ROLE.BANK && item.kyc && !item.frozen)
      .map((item) => `<option value="${item.address}">${esc(item.label)}（${esc(short(item.address))}）</option>`)
      .join("");
  }

  function coreOptions() {
    const members = (state.snapshot && state.snapshot.members) || [];
    return members
      .filter((item) => Number(item.role) === ROLE.CORE)
      .map((item) => `<option value="${item.address}">${esc(item.label)}（${esc(short(item.address))}）</option>`)
      .join("");
  }

  function localDate(offsetDays) {
    const date = new Date(chainNow() + offsetDays * 86400000);
    const pad = (value) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function defaultMaturity(days) {
    return localDate(days);
  }

  function openConfirmModal() {
    openModal(`
      <div class="modal-head"><h3>确权应收</h3><button class="icon-btn" data-act="close-modal">✕</button></div>
      <p class="hint-box">确权会生成一张唯一编号的应收凭证，并按 ${Number((window.CHAINHUB_DEPLOYMENT && window.CHAINHUB_DEPLOYMENT.params && window.CHAINHUB_DEPLOYMENT.params.guaranteeRatioBps) || 2000) / 100}% 比例从你的账户锁定保证金。<strong>贸易摘要须为发票 / 应收明细级唯一编号</strong>，同一核心企业下不可重复登记，用于防止同一笔基础应收被重复确权融资。</p>
      <div class="form-grid">
        <label class="field"><span>供应商</span><select id="cfSupplier">${supplierOptions()}</select></label>
        <label class="field"><span>确权金额（CCY）</span><input id="cfAmount" type="number" min="1" step="1" value="100000" /></label>
        <label class="field"><span>到期日</span><input id="cfMaturity" type="date" min="${localDate(1)}" value="${defaultMaturity(90)}" /></label>
        <label class="field"><span>发票 / 应收明细唯一编号（写入链上 tradeHash）</span><input id="cfHash" type="text" value="INV-${Date.now().toString().slice(-8)}" /></label>
      </div>
      <div class="form-actions"><button class="btn btn-primary" data-act="submit-confirm">确认确权</button><button class="btn btn-ghost" data-act="close-modal">取消</button></div>`);
  }

  function openTransferModal(id) {
    const voucher = (state.snapshot.vouchers || []).find((item) => Number(item.id) === Number(id));
    if (!voucher) return;
    openModal(`
      <div class="modal-head"><h3>拆分转让 · 凭证 #${voucher.id}</h3><button class="icon-btn" data-act="close-modal">✕</button></div>
      <p class="hint-box">当前面值 ${ccy(voucher.amount)}，持有人 ${esc(voucher.holderLabel)}。部分转让会生成一张新凭证，保证金按比例拆分。</p>
      <div class="form-grid">
        <label class="field"><span>受让供应商</span><select id="tfTo">${supplierOptions(state.account)}</select></label>
        <label class="field"><span>转让金额（CCY）</span><input id="tfAmount" type="number" min="0.01" step="0.01" max="${voucher.amount}" value="${voucher.amount}" /></label>
      </div>
      <div class="form-actions"><button class="btn btn-primary" data-act="submit-transfer" data-id="${voucher.id}">确认转让</button><button class="btn btn-ghost" data-act="close-modal">取消</button></div>`);
  }

  function openDiscountModal(id) {
    const voucher = (state.snapshot.vouchers || []).find((item) => Number(item.id) === Number(id));
    if (!voucher) return;
    openModal(`
      <div class="modal-head"><h3>申请贴现 · 凭证 #${voucher.id}</h3><button class="icon-btn" data-act="close-modal">✕</button></div>
      <p class="hint-box">核心企业 ${esc(voucher.coreLabel)}，剩余期限 ${voucher.daysLeft} 天（按链上时间）。请从下方<strong>选择一家银行</strong>并填写金额与最低实收：提交后<strong>只生成 1 笔指定该银行的贴现订单</strong>，不会给其他银行自动生成订单，其他银行也看不到、无权执行；订单有效期从链上区块时间起算。最低实收已按当前试算预留 0.5% 余量，避免执行时贴息增加导致成交失败（可手动调整）。</p>
      <div class="form-grid">
        <label class="field"><span>指定银行</span><select id="dfBank">${bankOptions()}</select></label>
        <label class="field"><span>贴现金额（CCY）</span><input id="dfAmount" type="number" min="0.01" step="0.01" max="${voucher.amount}" value="${voucher.amount}" data-id="${voucher.id}" /></label>
        <label class="field"><span>最低实收（CCY，防止利率变动或滑点）</span><input id="dfMinProceeds" type="number" min="0" step="0.01" value="0" data-auto="1" /></label>
        <label class="field"><span>订单有效期（天）</span><input id="dfDeadline" type="number" min="1" max="30" step="1" value="7" /></label>
        <div class="field"><span>当前试算</span><div id="dfPreview" class="hint-box">计算中…</div></div>
      </div>
      <div class="form-actions"><button class="btn btn-primary" data-act="submit-discount" data-id="${voucher.id}">提交贴现申请</button><button class="btn btn-ghost" data-act="close-modal">取消</button></div>`);
    updateDiscountPreview(voucher.id);
  }

  async function updateDiscountPreview(id) {
    const voucher = (state.snapshot.vouchers || []).find((item) => Number(item.id) === Number(id));
    const input = $("dfAmount");
    const target = $("dfPreview");
    const minInput = $("dfMinProceeds");
    if (!voucher || !input || !target) return;
    const amount = Number(input.value || 0);
    if (!(amount > 0)) {
      target.textContent = "请输入金额";
      return;
    }
    try {
      const preview = await window.Chain.previewDiscount(voucher.coreEnterprise, amount, voucher.maturity);
      target.innerHTML = `扣息 <strong>${ccy(preview.fee)}</strong>，当前实付 <strong>${ccy(preview.proceeds)}</strong>`;
      if (minInput && minInput.dataset.auto === "1") {
        minInput.value = String(Number((preview.proceeds * 0.995).toFixed(2)));
      }
    } catch {
      target.textContent = "试算失败";
    }
  }

  function openExecuteOrderModal(orderId) {
    const order = ((state.snapshot && state.snapshot.discountOrders) || []).find((item) => Number(item.id) === Number(orderId));
    if (!order) return;
    openModal(`
      <div class="modal-head"><h3>执行贴现订单 #${order.id}</h3><button class="icon-btn" data-act="close-modal">✕</button></div>
      <p class="hint-box">凭证 #${order.voucherId} ｜ 持有人 ${esc(order.holderLabel)} → 银行 ${esc(order.bankLabel)}<br>订单面值 ${ccy(order.amount)}，持有人要求最低实收 ${ccy(order.minProceeds)}，截止 ${util.time(order.deadline)}（链时间）。</p>
      <div class="form-actions"><button class="btn btn-primary" data-act="submit-execute-order" data-id="${order.id}">按订单付款并完成贴现</button><button class="btn btn-ghost" data-act="close-modal">取消</button></div>`);
  }

  function openAccountModal() {
    openModal(`
      <div class="modal-head"><h3>开立联盟成员</h3><button class="icon-btn" data-act="close-modal">✕</button></div>
      <p class="hint-box">成员身份与 KYC 由联盟管理员登记，仅用于教学演示。</p>
      <div class="form-grid">
        <label class="field"><span>成员地址</span><input id="afAddress" type="text" placeholder="0x…" /></label>
        <label class="field"><span>角色</span><select id="afRole">
          <option value="1">供应商</option>
          <option value="2">核心企业</option>
          <option value="3">银行/保理商</option>
          <option value="4">监管方</option>
          <option value="5">风控</option>
          <option value="6">审计</option>
        </select></label>
        <label class="field"><span>KYC</span><select id="afKyc"><option value="true">已通过</option><option value="false">未通过</option></select></label>
      </div>
      <div class="form-actions"><button class="btn btn-primary" data-act="submit-account">确认开户</button><button class="btn btn-ghost" data-act="close-modal">取消</button></div>`);
  }

  function openProposeRateModal() {
    openModal(`
      <div class="modal-head"><h3>提案：调整贴现率</h3><button class="icon-btn" data-act="close-modal">✕</button></div>
      <p class="hint-box">提案需要 2/3 签名人审批，并经过 1 小时时间锁后才能执行。</p>
      <div class="form-grid">
        <label class="field"><span>核心企业</span><select id="prCore">${coreOptions()}</select></label>
        <label class="field"><span>年化贴现率（基点，600 = 6%）</span><input id="prRate" type="number" min="1" max="3000" step="10" value="700" /></label>
      </div>
      <div class="form-actions"><button class="btn btn-primary" data-act="submit-propose-rate">提交提案</button><button class="btn btn-ghost" data-act="close-modal">取消</button></div>`);
  }

  function openProposeParamsModal() {
    openModal(`
      <div class="modal-head"><h3>提案：调整保证金 / 宽限期</h3><button class="icon-btn" data-act="close-modal">✕</button></div>
      <p class="hint-box">保证金比例上限 50%，宽限期上限 30 天，最长期限 1–730 天。</p>
      <div class="form-grid">
        <label class="field"><span>保证金比例（基点，2000 = 20%）</span><input id="ppGuarantee" type="number" min="0" max="5000" step="100" value="2000" /></label>
        <label class="field"><span>宽限期（天）</span><input id="ppGrace" type="number" min="0" max="30" step="1" value="7" /></label>
        <label class="field"><span>最长期限（天）</span><input id="ppTenor" type="number" min="1" max="730" step="30" value="365" /></label>
      </div>
      <div class="form-actions"><button class="btn btn-primary" data-act="submit-propose-params">提交提案</button><button class="btn btn-ghost" data-act="close-modal">取消</button></div>`);
  }

  function openProposeLimitModal() {
    openModal(`
      <div class="modal-head"><h3>提案：调整授信额度</h3><button class="icon-btn" data-act="close-modal">✕</button></div>
      <p class="hint-box">授信额度决定核心企业最多可以确权多少未到期应付账款。</p>
      <div class="form-grid">
        <label class="field"><span>核心企业</span><select id="plCore">${coreOptions()}</select></label>
        <label class="field"><span>授信额度（CCY）</span><input id="plLimit" type="number" min="0" step="10000" value="5000000" /></label>
      </div>
      <div class="form-actions"><button class="btn btn-primary" data-act="submit-propose-limit">提交提案</button><button class="btn btn-ghost" data-act="close-modal">取消</button></div>`);
  }

  function openSettingsModal() {
    const settings = state.settings || { reportTime: "09:00", timezone: "Asia/Shanghai", pushEnabled: true };
    openModal(`
      <div class="modal-head"><h3>日报订阅设置</h3><button class="icon-btn" data-act="close-modal">✕</button></div>
      <div class="form-grid">
        <label class="field"><span>推送时间（HH:mm）</span><input id="stTime" type="time" value="${esc(settings.reportTime || "09:00")}" /></label>
        <label class="field"><span>时区</span><input id="stZone" type="text" value="${esc(settings.timezone || "Asia/Shanghai")}" /></label>
        <label class="field"><span>自动推送</span><select id="stPush"><option value="true" ${settings.pushEnabled ? "selected" : ""}>开启</option><option value="false" ${settings.pushEnabled ? "" : "selected"}>关闭</option></select></label>
      </div>
      <div class="form-actions"><button class="btn btn-primary" data-act="submit-settings">保存</button><button class="btn btn-ghost" data-act="close-modal">取消</button></div>`);
  }

  function renderNotifications() {
    const list = $("notifList");
    if (!list) return;
    if (!state.notifications.length) {
      list.innerHTML = `<div class="empty">还没有通知。</div>`;
      return;
    }
    list.innerHTML = state.notifications
      .map(
        (item) => `
        <div class="notif-item">
          <div class="notif-title">${esc(item.title)} ${item.read ? "" : '<span class="tag em">未读</span>'}</div>
          <div class="notif-body">${esc(item.body)}</div>
          <div class="notif-time">${util.time(item.createdAt)}</div>
        </div>`
      )
      .join("");
  }

  function openDrawer() {
    $("notifDrawer").classList.add("open");
    document.body.classList.add("drawer-open");
  }

  function closeDrawer() {
    $("notifDrawer").classList.remove("open");
    document.body.classList.remove("drawer-open");
  }

  // ------------------------------------------------------------------ 动作
  async function connect() {
    try {
      const result = await window.Chain.connect();
      state.account = result.account;
      state.member = window.Chain.member;
      state.balance = window.Chain.balance;
      state.mode = "chain";
      toast(`已连接 ${short(result.account)}（${roleName(state.member && state.member.role)}）`);
      await refreshSnapshot();
      if (window.Chain) {
        try {
          state.governorChain = await window.Chain.readGovernor();
        } catch {
          // 忽略
        }
      }
      updateChrome();
      render();
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function runAction(fn, successText) {
    if (state.busy) return;
    state.busy = true;
    // 立刻给出反馈：按钮变成「等待钱包确认…」，避免用户以为点击没生效而重复点
    const button = document.querySelector(".modal:not(.hidden) .btn-primary");
    const originalText = button ? button.textContent : "";
    const fastSigning = Boolean(window.Chain && window.Chain.isFastSigning && window.Chain.isFastSigning());
    if (button) {
      button.disabled = true;
      button.textContent = fastSigning ? "正在上链…" : "等待钱包确认…";
    }
    try {
      await fn();
    } catch (error) {
      state.busy = false;
      if (button) {
        button.disabled = false;
        button.textContent = originalText;
      }
      toast(error.message, "error");
      return;
    }
    // 交易回执一到就释放按钮锁：后续的数据刷新在后台进行，不阻塞下一次操作
    state.busy = false;
    toast(successText || "交易已上链");
    closeModal();
    await refreshAfterTx();
  }

  async function handleAction(target) {
    const act = target.dataset.act;
    const id = target.dataset.id;
    switch (act) {
      case "connect":
        return connect();
      case "toggle-sign-mode": {
        if (!window.Chain || !window.Chain.account) return;
        if (!window.Chain.hasDemoKey(window.Chain.account)) {
          return toast("当前钱包账户不在演示账户表里，只能由 MetaMask 签名", "error");
        }
        const mode = window.Chain.toggleSignMode();
        updateChrome();
        return toast(
          mode === "fast"
            ? "已切换：⚡ 本地演示私钥签名（不弹钱包，毫秒级上链）"
            : "已切换：🦊 MetaMask 弹窗确认（演示真实钱包交互）"
        );
      }
      case "refresh":
        await refreshSnapshot();
        render();
        return toast("已刷新");
      case "open-notifications":
        openDrawer();
        return loadNotifications();
      case "close-notifications":
        return closeDrawer();
      case "mark-read":
        await window.Api.markRead([]).catch(() => {});
        return loadNotifications();
      case "test-notification":
        await window.Api.testNotification().catch(() => {});
        return loadNotifications();
      case "open-settings":
        return openSettingsModal();
      case "close-modal":
        return closeModal();
      case "filter-voucher":
        state.voucherFilter = target.dataset.filter;
        return render();
      case "open-confirm":
        return openConfirmModal();
      case "open-transfer":
        return openTransferModal(id);
      case "open-discount":
        return openDiscountModal(id);
      case "execute-order":
        return openExecuteOrderModal(id);
      case "open-account":
        return openAccountModal();
      case "open-propose-rate":
        return openProposeRateModal();
      case "open-propose-params":
        return openProposeParamsModal();
      case "open-propose-limit":
        return openProposeLimitModal();
      case "submit-confirm": {
        const supplier = $("cfSupplier").value;
        const amountText = $("cfAmount").value;
        const amount = Number(amountText);
        const dateValue = $("cfMaturity").value;
        const hash = $("cfHash").value.trim();
        if (!supplier || !(amount > 0) || !dateValue || !hash) return toast("请填写完整的确权信息", "error");
        const maturityMs = new Date(`${dateValue}T12:00:00`).getTime();
        if (!(maturityMs > chainNow())) return toast("到期日必须晚于链上当前时间", "error");
        return runAction(
          () => window.Chain.confirmReceivable(supplier, amountText, maturityMs, hash),
          `确权 ${util.amount(amount)} CCY 已上链`
        );
      }
      case "submit-transfer": {
        const to = $("tfTo").value;
        const amountText = $("tfAmount").value;
        if (!to || !(Number(amountText) > 0)) return toast("请填写受让方与金额", "error");
        return runAction(
          () => window.Chain.transferVoucher(Number(id), to, amountText),
          `凭证 #${id} 已转让 ${util.amount(amountText)} CCY`
        );
      }
      case "submit-discount": {
        const bank = $("dfBank").value;
        const amountText = $("dfAmount").value;
        const minProceedsText = $("dfMinProceeds").value || "0";
        const days = Math.max(1, Math.min(30, Number($("dfDeadline").value) || 7));
        if (!bank || !(Number(amountText) > 0)) return toast("请填写银行与贴现金额", "error");
        return runAction(
          () => window.Chain.requestDiscount(Number(id), bank, amountText, minProceedsText, days),
          `凭证 #${id} 贴现申请已提交，等待 ${bank ? labelOf(bank) : "银行"} 按订单执行`
        );
      }
      case "submit-execute-order": {
        return runAction(
          () => window.Chain.discountVoucher(Number(id)),
          `贴现订单 #${id} 已成交`
        );
      }
      case "cancel-order": {
        return runAction(() => window.Chain.cancelDiscountRequest(Number(id)), `贴现申请 #${id} 已撤销`);
      }
      case "claim-withheld": {
        return runAction(() => window.Chain.claimWithheld(), "隔离托管款已领取");
      }
      case "settle":
        return runAction(() => window.Chain.settleVoucher(Number(id)), `凭证 #${id} 已触发到期结算`);
      case "submit-account": {
        const address = $("afAddress").value.trim();
        const role = Number($("afRole").value);
        const kyc = $("afKyc").value === "true";
        if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return toast("请输入合法的 0x 地址", "error");
        return runAction(() => window.Chain.openAccount(address, role, kyc), "成员已开立");
      }
      case "member-kyc":
        return runAction(
          () => window.Chain.setKyc(target.dataset.address, target.dataset.value === "true"),
          target.dataset.value === "true" ? "KYC 已通过" : "KYC 已取消"
        );
      case "member-freeze":
        return runAction(() => window.Chain.freeze(target.dataset.address), "账户已冻结");
      case "member-unfreeze":
        return runAction(() => window.Chain.unfreeze(target.dataset.address), "账户已解冻");
      case "submit-propose-rate": {
        const core = $("prCore").value;
        const rate = Number($("prRate").value);
        if (!core || !(rate > 0)) return toast("请填写核心企业与贴现率", "error");
        return runAction(() => window.Chain.proposeSetRate(core, rate), "贴现率调整提案已提交");
      }
      case "submit-propose-params": {
        const guarantee = Number($("ppGuarantee").value);
        const grace = Number($("ppGrace").value);
        const tenor = Number($("ppTenor").value);
        return runAction(
          () => window.Chain.proposeSetParams(guarantee, grace, tenor),
          "参数调整提案已提交"
        );
      }
      case "submit-propose-limit": {
        const core = $("plCore").value;
        const limit = Number($("plLimit").value);
        if (!core || !(limit >= 0)) return toast("请填写核心企业与授信额度", "error");
        return runAction(() => window.Chain.proposeSetLimit(core, limit), "授信额度提案已提交");
      }
      case "approve":
        return runAction(() => window.Chain.approve(Number(id)), `已审批提案 #${id}`);
      case "execute":
        return runAction(() => window.Chain.execute(Number(id)), `提案 #${id} 已执行`);
      case "open-report":
        location.hash = `#/reports/${target.dataset.date}`;
        return;
      case "generate-report":
        try {
          await window.Api.generateReport();
          await loadReports();
          await refreshSnapshot();
          render();
          toast("今日日报已生成");
        } catch (error) {
          toast(error.message, "error");
        }
        return;
      case "submit-settings": {
        try {
          const payload = {
            reportTime: $("stTime").value,
            timezone: $("stZone").value.trim(),
            pushEnabled: $("stPush").value === "true",
          };
          await window.Api.saveSettings(payload);
          state.settings = await window.Api.settings();
          closeModal();
          toast("订阅设置已保存");
        } catch (error) {
          toast(error.message, "error");
        }
        return;
      }
      default:
        return;
    }
  }

  // ------------------------------------------------------------------ 事件绑定
  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-act]");
    if (target) {
      event.preventDefault();
      handleAction(target).catch((error) => toast(error.message, "error"));
      return;
    }
    if (event.target && event.target.id === "modalRoot") closeModal();
  });

  document.addEventListener("input", (event) => {
    if (event.target && event.target.id === "dfAmount") {
      updateDiscountPreview(Number(event.target.dataset.id));
    }
  });

  window.addEventListener("hashchange", () => {
    render();
  });

  // ------------------------------------------------------------------ 启动
  async function boot() {
    if (!window.CHAINHUB_DEPLOYMENT) {
      try {
        const deployment = await window.Api.deployment();
        window.CHAINHUB_DEPLOYMENT = deployment;
        window.Chain.deployment = deployment;
      } catch {
        // 忽略
      }
    }
    if (window.Chain) {
      window.Chain.onAccountChange = async () => {
        const previous = state.account;
        state.account = window.Chain.account;
        state.member = window.Chain.member;
        state.balance = window.Chain.balance;
        await refreshSnapshot();
        if (window.Chain.account) {
          try {
            state.governorChain = await window.Chain.readGovernor();
          } catch {
            // 忽略
          }
        }
        updateChrome();
        render();
        if (window.Chain.account) {
          toast(`已切换到 ${short(window.Chain.account)}（${roleName(state.member && state.member.role)}）`);
        } else if (previous) {
          toast("钱包已断开连接", "error");
        }
      };
    }

    await refreshSnapshot();
    await loadReports();
    await loadNotifications();
    try {
      state.settings = await window.Api.settings();
    } catch {
      state.settings = null;
    }
    render();

    const closeStream = window.Api.stream({
      notification: async () => {
        await loadNotifications();
        toast("收到一条新通知");
      },
      report: async () => {
        await loadReports();
        if (state.view === "reports") render();
      },
      error: () => {},
    });
    window.addEventListener("pagehide", () => {
      try {
        closeStream();
      } catch {
        // 忽略
      }
    });

    // 窗口重新聚焦 / 切回标签页时主动核对钱包账户，兜底可能漏掉的 accountsChanged 事件
    const resyncWallet = () => {
      if (window.Chain && window.Chain.account && window.Chain.syncAccount) {
        window.Chain.syncAccount().catch(() => {});
      }
    };
    window.addEventListener("focus", resyncWallet);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) resyncWallet();
    });

    setInterval(async () => {
      if (state.busy) return;
      // 定时核对钱包账户：MetaMask 切换账户若漏发事件，这里 5 秒内也会同步过来
      if (window.Chain && window.Chain.account && window.Chain.syncAccount) {
        try {
          const changed = await window.Chain.syncAccount();
          if (changed) return; // onAccountChange 已经刷新并重绘
        } catch {
          // 忽略
        }
      }
      await refreshSnapshot();
      if (state.account) {
        try {
          state.governorChain = await window.Chain.readGovernor();
        } catch {
          // 忽略
        }
      }
      if (!document.querySelector(".modal:not(.hidden)") && renderKey() !== state.renderKey) render();
    }, window.APP_CONFIG.refreshMs || 5000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
