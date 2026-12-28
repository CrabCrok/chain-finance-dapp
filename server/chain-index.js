/**
 * 链上索引器：轮询本地 Hardhat 节点，把 ReceivableHub 的事件与凭证状态重放成结构化数据，
 * 供看板、日报与推送使用。索引落盘到 data/cache/events.json，服务重启后不会丢历史统计。
 *
 * 设计取舍：
 * - 只读，不掌握任何私钥；
 * - 事件用于流水与统计，凭证状态按需从合约读取（数量小，直接读状态更可靠）；
 * - 检测到链重启（区块高度回退或同高度区块哈希变化）时自动清空索引重新同步；
 * - 成员列表从 MemberOpened 事件动态发现，不局限于部署清单中的初始账户；
 * - 全量事件持久化到缓存并供日报统计，快照仅输出最近 300 条给界面。
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const store = require("./store");

const HUB_ABI = require("../web/js/abi/receivable-hub.js");
const TOKEN_ABI = require("../web/js/abi/chain-yuan.js");
const REGISTRY_ABI = require("../web/js/abi/access-registry.js");
const GOVERNOR_ABI = require("../web/js/abi/governor.js");

const STATUS_LABELS = ["未贴现", "已贴现", "已结清", "已违约", "待领取（隔离托管）"];
const ROLE_LABELS = {
  0: "合约账户",
  1: "供应商",
  2: "核心企业",
  3: "银行/保理商",
  4: "监管方",
  5: "风控",
  6: "审计",
  7: "管理员",
};
const MAX_EVENTS = 50_000; // 完整事件持久化上限；快照展示仍只取最近 300 条
const SNAPSHOT_EVENTS = 300;

function toNumber(value) {
  return Number(ethers.formatEther(value));
}

function shortAddress(address) {
  const text = String(address || "");
  if (text.length <= 12) return text || "—";
  return `${text.slice(0, 6)}…${text.slice(-4)}`;
}

class ChainIndex {
  constructor(config) {
    this.config = config;
    this.provider = null;
    this.hub = null;
    this.token = null;
    this.registry = null;
    this.governor = null;
    this.deployment = null;
    this.chainId = null;
    this.events = [];
    this.vouchers = [];
    this.discountOrders = [];
    this.members = [];
    this.stats = null;
    this.statsWei = null;
    this.tokenInfo = null;
    this.governorInfo = null;
    this.labels = new Map();
    this.knownAddresses = new Set();
    this.lastBlock = 0;
    this.lastBlockHash = null;
    this.registryLastBlock = 0;
    this.chainTime = Date.now();
    this.blockTimes = new Map();
    this.lastError = null;
    this.lastPolledAt = null;
    this.polling = false;
    this._inflight = null;
    this.timer = null;
    this.listeners = new Set();
    this.connected = false;
    this.latencyMs = null;
  }

  onUpdate(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit() {
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot());
      } catch (error) {
        console.warn(`[index] 监听器异常：${error.message}`);
      }
    }
  }

  loadDeployment() {
    const file = path.join(store.ROOT, this.config.chain.deploymentFile);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw.contracts || !raw.contracts.hub) throw new Error("部署文件缺少 contracts.hub 地址");
    return raw;
  }

  async start() {
    try {
      this.deployment = this.loadDeployment();
      this.buildLabels();
    } catch (error) {
      this.lastError = `读取部署文件失败：${error.message}`;
      console.warn(`[index] ${this.lastError}`);
    }

    const interval = Math.max(1500, Number(this.config.chain.pollIntervalMs) || 4000);
    await this.tick();
    this.timer = setInterval(() => {
      this.tick().catch((error) => console.warn(`[index] 轮询失败：${error.message}`));
    }, interval);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  buildLabels() {
    this.labels = new Map();
    if (!this.deployment) return;
    for (const account of this.deployment.accounts || []) {
      this.labels.set(String(account.address).toLowerCase(), account.label);
    }
    this.labels.set(String(this.deployment.contracts.hub).toLowerCase(), "应收枢纽合约");
  }

  labelOf(address) {
    if (!address) return "—";
    return this.labels.get(String(address).toLowerCase()) || shortAddress(address);
  }

  async ensureConnected() {
    if (this.provider && this.connected) return true;
    if (!this.deployment) {
      try {
        this.deployment = this.loadDeployment();
        this.buildLabels();
      } catch (error) {
        this.lastError = `未找到部署文件（${this.config.chain.deploymentFile}）：${error.message}`;
        return false;
      }
    }

    try {
      const provider = new ethers.JsonRpcProvider(this.config.chain.rpcUrl, this.config.chain.chainId, {
        staticNetwork: true,
      });
      const network = await provider.getNetwork();
      const blockNumber = await provider.getBlockNumber();

      this.provider = provider;
      this.chainId = Number(network.chainId);
      this.hub = new ethers.Contract(this.deployment.contracts.hub, HUB_ABI, provider);
      this.token = new ethers.Contract(this.deployment.contracts.token, TOKEN_ABI, provider);
      this.registry = new ethers.Contract(this.deployment.contracts.registry, REGISTRY_ABI, provider);
      this.governor = new ethers.Contract(this.deployment.contracts.governor, GOVERNOR_ABI, provider);
      this.connected = true;
      this.lastError = null;
      this.restoreCache();
      console.log(
        `[index] 已连接 ${this.config.chain.rpcUrl}（chainId ${this.chainId}，区块 ${blockNumber}）`
      );
      return true;
    } catch (error) {
      this.connected = false;
      this.lastError = `链节点不可用：${error.message}`;
      return false;
    }
  }

  restoreCache() {
    const cache = store.loadEventCache();
    if (!cache) return;
    const sameChain =
      cache.chainId === this.chainId &&
      cache.hub === (this.deployment && this.deployment.contracts.hub) &&
      cache.registry === (this.deployment && this.deployment.contracts.registry);
    if (!sameChain) {
      console.log("[index] 检测到合约地址或链 ID 变化，丢弃旧索引");
      this.events = [];
      this.lastBlock = 0;
      this.lastBlockHash = null;
      this.knownAddresses = new Set();
      this.registryLastBlock = 0;
      return;
    }
    this.events = Array.isArray(cache.events) ? cache.events : [];
    this.lastBlock = Number(cache.lastBlock) || 0;
    this.lastBlockHash = cache.lastBlockHash || null;
    this.registryLastBlock = Number(cache.registryLastBlock) || 0;
    this.knownAddresses = new Set(Array.isArray(cache.knownAddresses) ? cache.knownAddresses : []);
    if (this.events.length) {
      console.log(`[index] 恢复 ${this.events.length} 条历史事件（至区块 ${this.lastBlock}）`);
    }
  }

  persist() {
    if (!this.deployment) return;
    store.saveEventCache({
      chainId: this.chainId,
      hub: this.deployment.contracts.hub,
      registry: this.deployment.contracts.registry,
      lastBlock: this.lastBlock,
      lastBlockHash: this.lastBlockHash,
      registryLastBlock: this.registryLastBlock,
      knownAddresses: [...this.knownAddresses],
      updatedAt: new Date().toISOString(),
      events: this.events.slice(-MAX_EVENTS),
    });
  }

  /** 全量事件（供日报统计，不受快照展示截断影响） */
  allEvents() {
    return this.events;
  }

  formatVoucher(voucher, now) {
    const status = Number(voucher.status);
    const maturityMs = Number(voucher.maturity) * 1000;
    const daysLeft = Math.max(0, Math.ceil((maturityMs - now) / 86400000));
    return {
      id: Number(voucher.id),
      coreEnterprise: voucher.coreEnterprise,
      coreLabel: this.labelOf(voucher.coreEnterprise),
      holder: voucher.holder,
      holderLabel: this.labelOf(voucher.holder),
      amount: toNumber(voucher.amount),
      amountWei: voucher.amount.toString(),
      guarantee: toNumber(voucher.guarantee),
      guaranteeWei: voucher.guarantee.toString(),
      maturity: maturityMs,
      createdAt: Number(voucher.createdAt) * 1000,
      settledAt: Number(voucher.settledAt) * 1000,
      status,
      statusLabel: STATUS_LABELS[status] || "未知",
      tradeHash: voucher.tradeHash,
      parentId: Number(voucher.parentId),
      daysLeft,
      matured: maturityMs <= now,
    };
  }

  formatOrder(order, now) {
    const deadline = Number(order.deadline) * 1000;
    let state = "pending";
    if (order.used) state = "used";
    else if (order.cancelled) state = "cancelled";
    else if (now > deadline) state = "expired";
    return {
      id: Number(order.id),
      voucherId: Number(order.voucherId),
      holder: order.holder,
      holderLabel: this.labelOf(order.holder),
      bank: order.bank,
      bankLabel: this.labelOf(order.bank),
      amount: toNumber(order.amount),
      amountWei: order.amount.toString(),
      minProceeds: toNumber(order.minProceeds),
      minProceedsWei: order.minProceeds.toString(),
      deadline,
      state,
    };
  }

  /** 全量分页查询：不受快照最近 300 条展示上限影响，固定区块 tag 保证口径一致 */
  async pageItems(kind, page, pageSize) {
    if (!this.hub || !this.provider) throw new Error("索引尚未连接链节点");
    const anchor = await this.provider.getBlock("latest");
    const opts = { blockTag: anchor.number };
    const total = kind === "vouchers" ? Number((await this.hub.stats(opts))[7]) : Number(await this.hub.discountOrderCount(opts));
    const start = Math.max(1, (page - 1) * pageSize + 1);
    const end = Math.min(total, page * pageSize);
    const ids = [];
    for (let id = start; id <= end; id++) ids.push(id);
    const raw = await Promise.all(
      ids.map((id) => (kind === "vouchers" ? this.hub.voucherOf(id, opts) : this.hub.discountOrderOf(id, opts)))
    );
    const now = anchor.timestamp * 1000;
    return {
      items: raw.map((item) => (kind === "vouchers" ? this.formatVoucher(item, now) : this.formatOrder(item, now))),
      total,
      page,
      pageSize,
    };
  }

  /** 按银行地址聚合完整贴现成交历史，供「我的」页展示本行业绩而非全平台汇总 */
  bankMetrics() {
    const result = {};
    for (const event of this.events) {
      if (event.type !== "VoucherDiscounted") continue;
      const key = String(event.bank || "").toLowerCase();
      if (!key) continue;
      const item = result[key] || (result[key] = { count: 0, discounted: 0, discountFee: 0, discountFeeWei: "0" });
      item.count += 1;
      item.discounted += Number(event.amount || 0);
      item.discountFee += Number(event.fee || 0);
      item.discountFeeWei = (BigInt(item.discountFeeWei) + BigInt(event.feeWei || "0")).toString();
    }
    return result;
  }

  /** 按时间区间筛选事件；无有效时间的事件视为兼容项保留 */
  eventsInWindow(fromMs, toMs) {
    return this.events.filter((event) => {
      const at = Number(event && event.at);
      if (!Number.isFinite(at) || at <= 0) return true;
      return at >= fromMs && at <= toMs + 5 * 60 * 1000;
    });
  }

  async blockTime(blockNumber) {
    if (this.blockTimes.has(blockNumber)) return this.blockTimes.get(blockNumber);
    const block = await this.provider.getBlock(blockNumber);
    const time = block ? block.timestamp * 1000 : Date.now();
    this.blockTimes.set(blockNumber, time);
    return time;
  }

  /**
   * 轮询入口。若上一轮还没跑完，直接复用同一轮的 Promise，
   * 这样主动刷新（/api/index/refresh）与定时轮询不会并发打架。
   */
  tick() {
    if (this.polling) return this._inflight || Promise.resolve();
    this.polling = true;
    this._inflight = this.runTick().finally(() => {
      this.polling = false;
      this._inflight = null;
    });
    return this._inflight;
  }

  /** 主动刷新：等待当前这一轮索引完成（交易回执后前端调用，不必等下一个轮询周期） */
  refresh() {
    return this.tick();
  }

  async runTick() {
    const startedAt = Date.now();
    try {
      const ok = await this.ensureConnected();
      if (!ok) {
        this.emit();
        return;
      }

      const latestBlock = await this.provider.getBlock("latest");
      const latest = latestBlock.number;
      this.chainTime = latestBlock.timestamp * 1000;
      const anchor = this.lastBlock > 0 ? await this.provider.getBlock(this.lastBlock).catch(() => null) : null;
      const reorg = latest < this.lastBlock || (this.lastBlockHash && anchor && anchor.hash !== this.lastBlockHash);
      if (reorg) {
        console.log("[index] 检测到链高度回退或同高度区块哈希变化，重建索引");
        this.events = [];
        this.blockTimes = new Map();
        this.lastBlock = 0;
        this.lastBlockHash = null;
        this.registryLastBlock = 0;
        this.knownAddresses = new Set();
      }

      const fromBlock = this.lastBlock > 0 ? this.lastBlock + 1 : this.deployment.deployedBlock || 0;
      const registryFrom = this.registryLastBlock > 0 ? this.registryLastBlock + 1 : this.deployment.deployedBlock || 0;
      if (fromBlock <= latest || registryFrom <= latest) {
        const [logs, registryLogs] = await Promise.all([
          fromBlock <= latest ? this.hub.queryFilter("*", fromBlock, latest) : Promise.resolve([]),
          registryFrom <= latest ? this.registry.queryFilter("*", registryFrom, latest) : Promise.resolve([]),
        ]);
        const blocks = [...new Set([...logs, ...registryLogs].map((log) => log.blockNumber))];
        await Promise.all(blocks.map((number) => this.blockTime(number)));

        // 从 MemberOpened 事件动态发现新开户成员，名称作为独立元数据管理
        for (const log of registryLogs) {
          const name = log.fragment && log.fragment.name;
          if (name === "MemberOpened" && log.args && log.args.account) {
            const address = String(log.args.account).toLowerCase();
            this.knownAddresses.add(address);
            if (!this.labels.has(address)) {
              this.labels.set(address, `成员 ${shortAddress(address)}`);
            }
          }
        }

        const fresh = [];
        for (const log of logs) {
          const at = await this.blockTime(log.blockNumber);
          const normalized = this.normalize(log, at);
          if (normalized) fresh.push(normalized);
        }
        fresh.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
        for (const event of fresh) this.events.push(event);
        if (this.events.length > MAX_EVENTS) this.events = this.events.slice(-MAX_EVENTS);
        if (fresh.length || registryLogs.length) {
          console.log(`[index] 新增 ${fresh.length} 条业务事件、${registryLogs.length} 条成员事件（区块 ${fromBlock}-${latest}）`);
        }
        this.lastBlock = latest;
        this.lastBlockHash = latestBlock.hash;
        this.registryLastBlock = latest;
        if (this.blockTimes.size > 5000) {
          const keep = new Set([...this.blockTimes.keys()].sort((a, b) => b - a).slice(0, 5000));
          for (const key of this.blockTimes.keys()) if (!keep.has(key)) this.blockTimes.delete(key);
        }
        this.persist();
      }

      await this.refreshState();
      this.lastPolledAt = new Date().toISOString();
      this.lastError = null;
      this.latencyMs = Date.now() - startedAt;
      this.emit();
    } catch (error) {
      this.lastError = error.message;
      this.connected = false;
      this.provider = null;
      this.emit();
    }
  }

  normalize(log, at) {
    const name = log.fragment && log.fragment.name;
    const args = log.args;
    if (!name || !args) return null;
    const base = {
      type: name,
      at,
      blockNumber: log.blockNumber,
      logIndex: log.index,
      txHash: log.transactionHash,
    };

    switch (name) {
      case "ReceivableConfirmed":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          coreEnterprise: args.coreEnterprise,
          supplier: args.supplier,
          amount: toNumber(args.amount),
          amountWei: args.amount.toString(),
          maturity: Number(args.maturity) * 1000,
          tradeHash: args.tradeHash,
          guarantee: toNumber(args.guarantee),
          guaranteeWei: args.guarantee.toString(),
          actor: args.coreEnterprise,
        };
      case "VoucherTransferred":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          from: args.from,
          to: args.to,
          amount: toNumber(args.amount),
          amountWei: args.amount.toString(),
          newVoucherId: Number(args.newVoucherId),
          actor: args.from,
        };
      case "DiscountRequested":
        return {
          ...base,
          orderId: Number(args.orderId),
          voucherId: Number(args.voucherId),
          holder: args.holder,
          bank: args.bank,
          amount: toNumber(args.amount),
          amountWei: args.amount.toString(),
          minProceeds: toNumber(args.minProceeds),
          minProceedsWei: args.minProceeds.toString(),
          deadline: Number(args.deadline) * 1000,
          actor: args.holder,
        };
      case "DiscountRequestCancelled":
        return {
          ...base,
          orderId: Number(args.orderId),
          holder: args.holder,
          actor: args.holder,
        };
      case "VoucherDiscounted":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          bank: args.bank,
          amount: toNumber(args.amount),
          amountWei: args.amount.toString(),
          proceeds: toNumber(args.proceeds),
          proceedsWei: args.proceeds.toString(),
          fee: toNumber(args.fee),
          feeWei: args.fee.toString(),
          rateBps: Number(args.rateBps),
          orderId: Number(args.orderId),
          actor: args.bank,
        };
      case "VoucherSettled":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          coreEnterprise: args.coreEnterprise,
          holder: args.holder,
          amount: toNumber(args.amount),
          amountWei: args.amount.toString(),
          guaranteeReleased: toNumber(args.guaranteeReleased),
          guaranteeReleasedWei: args.guaranteeReleased.toString(),
          actor: args.holder,
        };
      case "VoucherDefaulted":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          coreEnterprise: args.coreEnterprise,
          holder: args.holder,
          guaranteePaid: toNumber(args.guaranteePaid),
          guaranteePaidWei: args.guaranteePaid.toString(),
          loss: toNumber(args.loss),
          lossWei: args.loss.toString(),
          actor: args.holder,
        };
      case "VoucherHeld":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          coreEnterprise: args.coreEnterprise,
          holder: args.holder,
          amount: toNumber(args.amount),
          amountWei: args.amount.toString(),
          guaranteeReleased: toNumber(args.guaranteeReleased),
          guaranteeReleasedWei: args.guaranteeReleased.toString(),
          actor: args.holder,
        };
      case "WithheldClaimed":
        return {
          ...base,
          holder: args.holder,
          amount: toNumber(args.amount),
          amountWei: args.amount.toString(),
          actor: args.holder,
        };
      default:
        return null;
    }
  }

  async refreshState() {
    if (!this.hub) return;
    // 固定同一个区块 tag 读取全部状态，避免跨块读取导致统计口径不一致
    const anchorBlock = await this.provider.getBlock("latest");
    const tag = anchorBlock.number;
    this.chainTime = anchorBlock.timestamp * 1000;
    const opts = { blockTag: tag };

    // 合约 view 调用彼此独立，并行发出，避免几十次 RPC 串行累加轮询耗时
    const [rawStats, discountFee, totalSupply, totalIssued, totalBurned, reserve, reserveRatioBps, orderCount] =
      await Promise.all([
        this.hub.stats(opts),
        this.hub.totalDiscountFee(opts),
        this.token.totalSupply(opts),
        this.token.totalIssued(opts),
        this.token.totalBurned(opts),
        this.token.reserveBalance(opts),
        this.token.reserveRatioBps(opts),
        this.hub.discountOrderCount(opts),
      ]);
    this.stats = {
      confirmed: toNumber(rawStats[0]),
      outstanding: toNumber(rawStats[1]),
      discounted: toNumber(rawStats[2]),
      settled: toNumber(rawStats[3]),
      defaulted: toNumber(rawStats[4]),
      loss: toNumber(rawStats[5]),
      guaranteeLocked: toNumber(rawStats[6]),
      vouchers: Number(rawStats[7]),
      discountFee: toNumber(discountFee),
    };
    this.orderTotal = Number(orderCount);
    this.statsWei = {
      confirmed: rawStats[0].toString(),
      outstanding: rawStats[1].toString(),
      discounted: rawStats[2].toString(),
      settled: rawStats[3].toString(),
      defaulted: rawStats[4].toString(),
      loss: rawStats[5].toString(),
      guaranteeLocked: rawStats[6].toString(),
      discountFee: discountFee.toString(),
    };

    // 快照只展示最近 300 条，保证第 301 条之后的新业务总能出现；完整查询走分页接口
    const voucherTotal = Number(this.stats.vouchers);
    const voucherStart = Math.max(1, voucherTotal - SNAPSHOT_EVENTS + 1);
    const rawVouchers = await Promise.all(
      Array.from({ length: voucherTotal - voucherStart + 1 }, (_, index) => this.hub.voucherOf(voucherStart + index, opts))
    );
    const now = this.chainTime;
    this.vouchers = rawVouchers.map((voucher) => this.formatVoucher(voucher, now));

    const orderTotal = Number(orderCount);
    const orderStart = Math.max(1, orderTotal - SNAPSHOT_EVENTS + 1);
    const rawOrders = await Promise.all(
      Array.from({ length: orderTotal - orderStart + 1 }, (_, index) => this.hub.discountOrderOf(orderStart + index, opts))
    );
    this.discountOrders = rawOrders.map((order) => this.formatOrder(order, now));

    this.tokenInfo = {
      symbol: "CCY",
      totalSupply: toNumber(totalSupply),
      totalIssued: toNumber(totalIssued),
      totalBurned: toNumber(totalBurned),
      reserve: toNumber(reserve),
      reserveRatioBps: Number(reserveRatioBps),
      totalSupplyWei: totalSupply.toString(),
      reserveWei: reserve.toString(),
    };

    const [threshold, delay, proposalCount, signers] = await Promise.all([
      this.governor.threshold(opts),
      this.governor.delay(opts),
      this.governor.proposalCount(opts),
      this.governor.signers(opts),
    ]);
    this.governorInfo = {
      threshold: Number(threshold),
      delay: Number(delay),
      proposalCount: Number(proposalCount),
      signers: signers.map((address) => ({ address, label: this.labelOf(address) })),
    };

    // 成员集合 = 部署清单账户 ∪ MemberOpened 事件动态发现的账户
    const addressSet = new Map();
    for (const account of this.deployment.accounts || []) {
      addressSet.set(String(account.address).toLowerCase(), {
        key: account.key,
        label: account.label,
        address: account.address,
      });
    }
    for (const address of this.knownAddresses) {
      if (!addressSet.has(address)) {
        addressSet.set(address, {
          key: "dynamic",
          label: this.labels.get(address) || `成员 ${shortAddress(address)}`,
          address,
        });
      }
    }
    this.members = (await Promise.all(
      [...addressSet.values()].map(async (account) => {
        try {
          const [member, balance, claimable] = await Promise.all([
            this.registry.memberOf(account.address, opts),
            this.token.balanceOf(account.address, opts),
            this.hub.claimableBalance(account.address, opts),
          ]);
          if (Number(member[3]) === 0) return null;
          return {
            key: account.key,
            label: account.label,
            address: account.address,
            role: Number(member[0]),
            roleLabel: ROLE_LABELS[Number(member[0])] || "未知",
            kyc: member[1],
            frozen: member[2],
            openedAt: Number(member[3]) * 1000,
            balance: toNumber(balance),
            balanceWei: balance.toString(),
            claimableBalance: toNumber(claimable),
            claimableBalanceWei: claimable.toString(),
            canFreeze: Number(member[0]) === 5 || Number(member[0]) === 7,
          };
        } catch {
          return null;
        }
      })
    )).filter(Boolean);
    this.blockNumber = tag;
  }

  /** 数据版本号：区块、事件数或任意统计口径变化时才递增，前端据此判断是否需要重绘 */
  revision() {
    const stats = this.stats || {};
    const orders = (this.discountOrders || []).map((o) => `${o.id}:${o.state}`).join(",");
    return [
      this.lastBlock,
      this.events.length,
      stats.vouchers || 0,
      stats.confirmed || 0,
      stats.discounted || 0,
      stats.settled || 0,
      stats.defaulted || 0,
      this.members.length,
      orders,
    ].join(":");
  }

  snapshot() {
    return {
      updatedAt: new Date().toISOString(),
      revision: this.revision(),
      chain: {
        connected: this.connected,
        chainId: this.chainId,
        blockNumber: this.lastBlock,
        chainTime: this.chainTime,
        rpcUrl: this.config.chain.rpcUrl,
        latencyMs: this.latencyMs,
        lastPolledAt: this.lastPolledAt,
      },
      deployment: this.deployment
        ? {
            mode: this.deployment.mode || "demo",
            hub: this.deployment.contracts.hub,
            token: this.deployment.contracts.token,
            registry: this.deployment.contracts.registry,
            governor: this.deployment.contracts.governor,
            deployedAt: this.deployment.deployedAt,
            deployedBlock: this.deployment.deployedBlock,
          }
        : null,
      stats: this.stats || {
        confirmed: 0,
        outstanding: 0,
        discounted: 0,
        settled: 0,
        defaulted: 0,
        loss: 0,
        guaranteeLocked: 0,
        vouchers: 0,
        discountFee: 0,
      },
      statsWei: this.statsWei || {},
      token: this.tokenInfo || { symbol: "CCY", totalSupply: 0, totalIssued: 0, totalBurned: 0, reserve: 0, reserveRatioBps: 0 },
      governor: this.governorInfo || { threshold: 0, delay: 0, proposalCount: 0, signers: [] },
      members: this.members,
      vouchers: this.vouchers,
      voucherTotal: this.stats ? this.stats.vouchers : 0,
      discountOrders: this.discountOrders,
      discountOrderTotal: this.orderTotal || 0,
      bankMetrics: this.bankMetrics(),
      allEventsCount: this.events.length,
      events: this.events.slice(-SNAPSHOT_EVENTS).reverse(),
      error: this.lastError,
    };
  }
}

module.exports = { ChainIndex, STATUS_LABELS, ROLE_LABELS };
