/**
 * 链上索引器：轮询本地 Hardhat 节点，把 ReceivableHub 的事件与凭证状态重放成结构化数据，
 * 供看板、日报与推送使用。索引落盘到 data/cache/events.json，服务重启后不会丢历史统计。
 *
 * 设计取舍：
 * - 只读，不掌握任何私钥；
 * - 事件用于流水与统计，凭证状态按需从合约读取（数量小，直接读状态更可靠）；
 * - 检测到链重启（区块高度回退）时自动清空索引重新同步。
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const store = require("./store");

const HUB_ABI = require("../web/js/abi/receivable-hub.js");
const TOKEN_ABI = require("../web/js/abi/chain-yuan.js");
const REGISTRY_ABI = require("../web/js/abi/access-registry.js");
const GOVERNOR_ABI = require("../web/js/abi/governor.js");

const STATUS_LABELS = ["未贴现", "已贴现", "已结清", "已违约"];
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
const MAX_EVENTS = 2000;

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
    this.members = [];
    this.stats = null;
    this.tokenInfo = null;
    this.governorInfo = null;
    this.labels = new Map();
    this.lastBlock = 0;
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
      cache.chainId === this.chainId && cache.hub === (this.deployment && this.deployment.contracts.hub);
    if (!sameChain) {
      console.log("[index] 检测到合约地址或链 ID 变化，丢弃旧索引");
      this.events = [];
      this.lastBlock = 0;
      return;
    }
    this.events = Array.isArray(cache.events) ? cache.events : [];
    this.lastBlock = Number(cache.lastBlock) || 0;
    if (this.events.length) {
      console.log(`[index] 恢复 ${this.events.length} 条历史事件（至区块 ${this.lastBlock}）`);
    }
  }

  persist() {
    if (!this.deployment) return;
    store.saveEventCache({
      chainId: this.chainId,
      hub: this.deployment.contracts.hub,
      lastBlock: this.lastBlock,
      updatedAt: new Date().toISOString(),
      events: this.events.slice(-MAX_EVENTS),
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

      const latest = await this.provider.getBlockNumber();
      if (latest < this.lastBlock) {
        console.log("[index] 链高度回退，判定为本地链重启，重建索引");
        this.events = [];
        this.blockTimes = new Map();
        this.lastBlock = 0;
      }

      const fromBlock = this.lastBlock > 0 ? this.lastBlock + 1 : this.deployment.deployedBlock || 0;
      if (fromBlock <= latest) {
        const logs = await this.hub.queryFilter("*", fromBlock, latest);
        const blocks = [...new Set(logs.map((log) => log.blockNumber))];
        await Promise.all(blocks.map((number) => this.blockTime(number)));
        const fresh = [];
        for (const log of logs) {
          const at = await this.blockTime(log.blockNumber);
          const normalized = this.normalize(log, at);
          if (normalized) fresh.push(normalized);
        }
        fresh.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
        for (const event of fresh) this.events.push(event);
        if (this.events.length > MAX_EVENTS) this.events = this.events.slice(-MAX_EVENTS);
        if (fresh.length) {
          console.log(`[index] 新增 ${fresh.length} 条事件（区块 ${fromBlock}-${latest}）`);
        }
        this.lastBlock = latest;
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
          maturity: Number(args.maturity) * 1000,
          tradeHash: args.tradeHash,
          guarantee: toNumber(args.guarantee),
          actor: args.coreEnterprise,
        };
      case "VoucherTransferred":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          from: args.from,
          to: args.to,
          amount: toNumber(args.amount),
          newVoucherId: Number(args.newVoucherId),
          actor: args.from,
        };
      case "VoucherDiscounted":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          bank: args.bank,
          amount: toNumber(args.amount),
          proceeds: toNumber(args.proceeds),
          fee: toNumber(args.fee),
          rateBps: Number(args.rateBps),
          actor: args.bank,
        };
      case "VoucherSettled":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          coreEnterprise: args.coreEnterprise,
          holder: args.holder,
          amount: toNumber(args.amount),
          guaranteeReleased: toNumber(args.guaranteeReleased),
          actor: args.holder,
        };
      case "VoucherDefaulted":
        return {
          ...base,
          voucherId: Number(args.voucherId),
          coreEnterprise: args.coreEnterprise,
          holder: args.holder,
          guaranteePaid: toNumber(args.guaranteePaid),
          loss: toNumber(args.loss),
          actor: args.holder,
        };
      default:
        return null;
    }
  }

  async refreshState() {
    if (!this.hub) return;
    // 合约 view 调用彼此独立，并行发出，避免几十次 RPC 串行累加轮询耗时
    const [rawStats, discountFee, totalSupply, totalIssued, totalBurned, reserve, reserveRatioBps] =
      await Promise.all([
        this.hub.stats(),
        this.hub.totalDiscountFee(),
        this.token.totalSupply(),
        this.token.totalIssued(),
        this.token.totalBurned(),
        this.token.reserveBalance(),
        this.token.reserveRatioBps(),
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

    const voucherCount = Math.min(this.stats.vouchers, 300);
    const rawVouchers = await Promise.all(
      Array.from({ length: voucherCount }, (_, index) => this.hub.voucherOf(index + 1))
    );
    const now = Date.now();
    this.vouchers = rawVouchers.map((voucher) => {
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
        guarantee: toNumber(voucher.guarantee),
        maturity: maturityMs,
        createdAt: Number(voucher.createdAt) * 1000,
        settledAt: Number(voucher.settledAt) * 1000,
        status,
        statusLabel: STATUS_LABELS[status] || "未知",
        tradeHash: voucher.tradeHash,
        daysLeft,
        matured: maturityMs <= now,
      };
    });

    this.tokenInfo = {
      symbol: "CCY",
      totalSupply: toNumber(totalSupply),
      totalIssued: toNumber(totalIssued),
      totalBurned: toNumber(totalBurned),
      reserve: toNumber(reserve),
      reserveRatioBps: Number(reserveRatioBps),
    };

    const [threshold, delay, proposalCount, signers] = await Promise.all([
      this.governor.threshold(),
      this.governor.delay(),
      this.governor.proposalCount(),
      this.governor.signers(),
    ]);
    this.governorInfo = {
      threshold: Number(threshold),
      delay: Number(delay),
      proposalCount: Number(proposalCount),
      signers: signers.map((address) => ({ address, label: this.labelOf(address) })),
    };

    const members = await Promise.all(
      (this.deployment.accounts || []).map(async (account) => {
        try {
          const [member, balance] = await Promise.all([
            this.registry.memberOf(account.address),
            this.token.balanceOf(account.address),
          ]);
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
          };
        } catch {
          // 单个成员读取失败不影响整体
          return null;
        }
      })
    );
    this.members = members.filter(Boolean);
    this.blockNumber = await this.provider.getBlockNumber();
  }

  /** 数据版本号：区块、事件数或任意统计口径变化时才递增，前端据此判断是否需要重绘 */
  revision() {
    const stats = this.stats || {};
    return [
      this.lastBlock,
      this.events.length,
      stats.vouchers || 0,
      stats.confirmed || 0,
      stats.discounted || 0,
      stats.settled || 0,
      stats.defaulted || 0,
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
        rpcUrl: this.config.chain.rpcUrl,
        latencyMs: this.latencyMs,
        lastPolledAt: this.lastPolledAt,
      },
      deployment: this.deployment
        ? {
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
      token: this.tokenInfo || { symbol: "CCY", totalSupply: 0, totalIssued: 0, totalBurned: 0, reserve: 0, reserveRatioBps: 0 },
      governor: this.governorInfo || { threshold: 0, delay: 0, proposalCount: 0, signers: [] },
      members: this.members,
      vouchers: this.vouchers,
      events: this.events.slice(-300).reverse(),
      error: this.lastError,
    };
  }
}

module.exports = { ChainIndex, STATUS_LABELS, ROLE_LABELS };
