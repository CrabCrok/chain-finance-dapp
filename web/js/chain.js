/**
 * 真链适配层：MetaMask（EIP-1193） + ethers v6。
 * 两种模式：
 *   chain    —— 已连接钱包，写入走真实交易
 *   readonly —— 没有钱包，浏览聚合服务快照
 *
 * 性能设计：
 *   - 读路径（余额、身份、治理提案、贴现试算）直连本地 RPC，不经过 MetaMask，
 *     页面每 5 秒的定时刷新不会占用钱包后台，点击「确认」时弹窗更快；
 *   - 写路径支持两种签名方式（顶栏可切换）：
 *     · fast（默认）：页面内用该演示账户的 Hardhat 测试私钥签名后 eth_sendRawTransaction，
 *       全程不经过 MetaMask，点击到上链约 100ms；
 *     · metamask：预检 gas、gasPrice、nonce 全部直连节点取好，钱包只收到 1 次带全字段的
 *       eth_sendTransaction；回执直连节点轮询。速度受扩展自身模拟/安全服务影响；
 *   - 打开操作弹窗时预热钱包后台（eth_chainId），弹窗打开期间每 20 秒续一次（仅 metamask 模式）。
 */
(function () {
  const util = window.APP_UTIL;
  const HUB_ABI = window.RECEIVABLE_HUB_ABI;
  const TOKEN_ABI = window.CHAIN_YUAN_ABI;
  const REGISTRY_ABI = window.ACCESS_REGISTRY_ABI;
  const GOVERNOR_ABI = window.GOVERNOR_ABI;

  /** 从钱包 / ethers 的各种嵌套错误里找出 revert 数据（0x 开头） */
  function extractRevertData(error) {
    const queue = [error];
    const seen = new Set();
    while (queue.length) {
      const current = queue.shift();
      if (!current) continue;
      if (typeof current === "string") {
        if (current.startsWith("0x") && current.length >= 10) return current;
        continue;
      }
      if (typeof current !== "object" || seen.has(current)) continue;
      seen.add(current);
      if (typeof current.data === "string" && current.data.startsWith("0x") && current.data.length >= 10) {
        return current.data;
      }
      for (const key of ["data", "error", "info", "cause", "originalError"]) {
        if (current[key]) queue.push(current[key]);
      }
    }
    return null;
  }

  function decodeError(error, contracts) {
    if (error && (error.code === 4001 || /user rejected|用户拒绝|denied/i.test(String(error.message || "")))) {
      return "已取消交易";
    }
    const data = extractRevertData(error);
    if (data) {
      for (const contract of contracts) {
        if (!contract || !contract.interface) continue;
        try {
          const parsed = contract.interface.parseError(data);
          if (parsed) return parsed.name;
        } catch {
          // 继续尝试下一个合约
        }
      }
    }
    return (error && (error.shortMessage || error.reason || error.message)) || "交易失败";
  }

  /**
   * 直连本地节点发 JSON-RPC。
   * 预检（estimateGas）、取费率/序号、等回执都走这里，不占用 MetaMask 的后台队列。
   */
  async function rpcDirect(url, method, params = []) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
    });
    if (!response.ok) throw new Error(`RPC 节点返回 HTTP ${response.status}`);
    const payload = await response.json();
    if (payload.error) {
      const raw = payload.error.data;
      const revert = typeof raw === "string" ? raw : (raw && raw.data) || null;
      const error = new Error(payload.error.message || "RPC 调用失败");
      error.code = payload.error.code;
      error.data = revert;
      throw error;
    }
    return payload.result;
  }

  function toHex(value) {
    return `0x${BigInt(value).toString(16)}`;
  }

  const Chain = {
    mode: "readonly",
    deployment: window.CHAINHUB_DEPLOYMENT || null,
    readProvider: null,
    account: null,
    chainId: null,
    hub: null,
    token: null,
    registry: null,
    governor: null,
    member: null,
    balance: 0,

    hasWallet() {
      return typeof window.ethereum !== "undefined" && Boolean(window.ethereum);
    },

    hasDeployment() {
      return Boolean(this.deployment && this.deployment.contracts && this.deployment.contracts.hub);
    },

    async ensureNetwork() {
      const target = Number((this.deployment && this.deployment.chainId) || window.APP_CONFIG.demoNetwork.chainId);
      const targetHex = `0x${target.toString(16)}`;
      const current = Number(await window.ethereum.request({ method: "eth_chainId" }));
      if (current === target) return;
      try {
        await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: targetHex }] });
      } catch (error) {
        if (error && (error.code === 4902 || error.code === -32603)) {
          await window.ethereum.request({
            method: "wallet_addEthereumChain",
            params: [
              {
                chainId: targetHex,
                chainName: window.APP_CONFIG.demoNetwork.name,
                nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
                rpcUrls: [this.deployment.rpcUrl || window.APP_CONFIG.demoNetwork.rpcUrl],
              },
            ],
          });
        } else {
          throw new Error("请在钱包中切换到本地链（chainId 31337）后重试");
        }
      }
    },

    async connect() {
      if (!this.hasWallet()) {
        throw new Error("未检测到浏览器钱包。请安装 MetaMask，或继续使用只读模式浏览。");
      }
      if (!this.hasDeployment()) {
        throw new Error("未找到合约部署信息，请先运行 npm run start 部署合约。");
      }
      await this.ensureNetwork();
      const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
      this.account = accounts && accounts[0];
      if (!this.account) throw new Error("钱包没有返回可用账户");
      this.chainId = Number(await window.ethereum.request({ method: "eth_chainId" }));

      // 读路径直连本地 RPC：不经过 MetaMask，定时刷新不占用钱包后台
      const rpcUrl = this.deployment.rpcUrl || window.APP_CONFIG.demoNetwork.rpcUrl;
      const chainId = Number(this.deployment.chainId || window.APP_CONFIG.demoNetwork.chainId);
      this.readProvider = new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
      const c = this.deployment.contracts;
      this.hub = new ethers.Contract(c.hub, HUB_ABI, this.readProvider);
      this.token = new ethers.Contract(c.token, TOKEN_ABI, this.readProvider);
      this.registry = new ethers.Contract(c.registry, REGISTRY_ABI, this.readProvider);
      this.governor = new ethers.Contract(c.governor, GOVERNOR_ABI, this.readProvider);
      this.mode = "chain";

      this.bindWalletEvents();
      await this.refreshAccount();
      return { account: this.account, chainId: this.chainId };
    },

    /** 应用钱包当前账户（事件回调与主动核对共用），账户确实变化时返回 true */
    async applyWalletAccount(accounts) {
      const next = accounts && accounts[0] ? accounts[0] : null;
      if (next === this.account) return false;
      this.account = next;
      this.mode = next ? "chain" : "readonly";
      if (next) {
        try {
          await this.refreshAccount();
        } catch {
          // 忽略
        }
      } else {
        this.member = null;
        this.balance = 0;
      }
      if (this.onAccountChange) this.onAccountChange(this.account);
      return true;
    },

    bindWalletEvents() {
      if (!window.ethereum || !window.ethereum.on || this._bound) return;
      this._bound = true;
      window.ethereum.on("accountsChanged", (accounts) => {
        this.applyWalletAccount(accounts);
      });
      window.ethereum.on("chainChanged", () => {
        window.location.reload();
      });
    },

    /**
     * 主动向钱包核对当前账户（eth_accounts，不会弹窗）。
     * 某些情况下扩展的 accountsChanged 事件没有送达页面（例如在侧边栏切换账户、
     * 扩展后台休眠后唤醒），页面在窗口重新聚焦、切回标签页以及每次定时刷新时调用本方法兜底。
     */
    async syncAccount() {
      if (!this.hasWallet() || !this.account) return false;
      let accounts;
      try {
        accounts = await window.ethereum.request({ method: "eth_accounts" });
      } catch {
        return false;
      }
      return this.applyWalletAccount(accounts);
    },

    async refreshAccount() {
      if (!this.registry || !this.token || !this.account) return;
      const [member, balance, claimable, canFreeze, canManageMembers] = await Promise.all([
        this.registry.memberOf(this.account),
        this.token.balanceOf(this.account),
        this.hub ? this.hub.claimableBalance(this.account) : Promise.resolve(0n),
        this.registry.canFreeze(this.account),
        this.registry.canManageMembers(this.account),
      ]);
      this.member = {
        role: Number(member[0]),
        kyc: member[1],
        frozen: member[2],
        openedAt: Number(member[3]) * 1000,
        claimableBalance: Number(ethers.formatEther(claimable)),
        claimableBalanceWei: claimable.toString(),
        canFreeze,
        canManageMembers,
      };
      this.balance = Number(ethers.formatEther(balance));
    },

    // ------------------------------------------------------------ 签名方式
    /**
     * 两种签名方式：
     *   fast     —— 页面内用该账户对应的 Hardhat 公开测试私钥直接签名（本地演示用，毫秒级，不弹钱包）
     *   metamask —— 交给 MetaMask 弹窗确认（演示真实钱包交互，速度受扩展自身的模拟/安全服务影响）
     * 默认 fast；连接的钱包账户不在演示账户表里时自动回落到 metamask。
     */
    getSignMode() {
      try {
        const saved = window.localStorage.getItem("cy_sign_mode");
        if (saved === "fast" || saved === "metamask") return saved;
      } catch {
        // 忽略 localStorage 不可用
      }
      return "fast";
    },

    hasDemoKey(address) {
      const keys = window.CHAINHUB_DEMO_KEYS || {};
      return Boolean(address && keys[String(address).toLowerCase()]);
    },

    isFastSigning() {
      return this.getSignMode() === "fast" && this.account && this.hasDemoKey(this.account);
    },

    setSignMode(mode) {
      try {
        window.localStorage.setItem("cy_sign_mode", mode === "metamask" ? "metamask" : "fast");
      } catch {
        // 忽略
      }
      return this.getSignMode();
    },

    toggleSignMode() {
      return this.setSignMode(this.getSignMode() === "fast" ? "metamask" : "fast");
    },

    /**
     * 写交易：点击后只做 1 次「广播」调用，其余全部直连节点预计算好。
     *   1) 直连节点并行取 gas 预检、gasPrice、nonce（若预检 revert，直接解析出合约错误名，不广播）；
     *   2) fast 模式：ethers.Wallet 在页面内签名后 eth_sendRawTransaction，全程不经过 MetaMask；
     *      metamask 模式：eth_sendTransaction 带上 gas / gasPrice / nonce，弹窗不必再自己估算；
     *   3) 回执直连节点轮询（fast 模式 40ms，metamask 模式 100ms）。
     */
    async sendTx(contractKey, method, args) {
      if (!this.hasWallet() || !this.account) throw new Error("请先连接钱包");
      const contract = this[contractKey];
      const to = this.deployment.contracts[contractKey];
      if (!contract || !to) throw new Error("合约尚未部署，请刷新页面重试");
      const data = contract.interface.encodeFunctionData(method, args);
      const baseTx = { from: this.account, to, data, value: "0x0" };
      const rpcUrl = this.deployment.rpcUrl || window.APP_CONFIG.demoNetwork.rpcUrl;
      const contracts = [this.hub, this.token, this.registry, this.governor];

      let estimateHex;
      let gasPriceHex;
      let nonceHex;
      try {
        [estimateHex, gasPriceHex, nonceHex] = await Promise.all([
          rpcDirect(rpcUrl, "eth_estimateGas", [baseTx]),
          rpcDirect(rpcUrl, "eth_gasPrice", []),
          rpcDirect(rpcUrl, "eth_getTransactionCount", [this.account, "pending"]),
        ]);
      } catch (error) {
        throw new Error(decodeError(error, contracts));
      }

      const gasLimit = (BigInt(estimateHex) * 12n) / 10n + 2000n;
      const gasPrice = BigInt(gasPriceHex);
      const nonce = Number(BigInt(nonceHex));
      const fast = this.isFastSigning();

      let hash;
      if (fast) {
        try {
          const key = (window.CHAINHUB_DEMO_KEYS || {})[String(this.account).toLowerCase()];
          const wallet = new ethers.Wallet(key);
          const chainId = Number(this.deployment.chainId || window.APP_CONFIG.demoNetwork.chainId || 31337);
          const signed = await wallet.signTransaction({
            type: 0,
            chainId,
            nonce,
            to,
            data,
            value: 0n,
            gasLimit,
            gasPrice,
          });
          hash = await rpcDirect(rpcUrl, "eth_sendRawTransaction", [signed]);
        } catch (error) {
          throw new Error(decodeError(error, contracts));
        }
      } else {
        const tx = {
          ...baseTx,
          gas: toHex(gasLimit),
          gasPrice: gasPriceHex,
          nonce: nonceHex,
        };
        try {
          hash = await window.ethereum.request({ method: "eth_sendTransaction", params: [tx] });
        } catch (error) {
          throw new Error(decodeError(error, contracts));
        }
      }

      const interval = fast ? 40 : 100;
      const attempts = fast ? 150 : 200;
      for (let i = 0; i < attempts; i++) {
        try {
          const receipt = await rpcDirect(rpcUrl, "eth_getTransactionReceipt", [hash]);
          if (receipt) {
            if (receipt.status === "0x0") throw new Error("交易已上链但执行失败（revert）");
            return receipt;
          }
        } catch (error) {
          if (String(error.message || "").includes("执行失败")) throw error;
          // 单次读取失败忽略，继续轮询
        }
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
      throw new Error("等待交易回执超时，请刷新页面查看");
    },

    /** 预热钱包后台：打开弹窗时顺手调用，避免点击「确认」时才唤醒扩展（本地签名模式不需要） */
    warmup() {
      if (this.isFastSigning()) return;
      if (this.hasWallet()) {
        window.ethereum.request({ method: "eth_chainId" }).catch(() => {});
      }
    },

    /** 读取链上最新区块时间（秒），保证 deadline 等参数与合约 block.timestamp 同基准 */
    async chainTimestamp() {
      const url = (this.deployment && this.deployment.rpcUrl) || window.APP_CONFIG.demoNetwork.rpcUrl;
      try {
        const block = await rpcDirect(url, "eth_getBlockByNumber", ["latest", false]);
        if (block && block.timestamp) return Number(BigInt(block.timestamp));
      } catch {
        // 节点不可达时回退主机时间
      }
      return Math.floor(Date.now() / 1000);
    },

    // ------------------------------------------------------------ 写操作
    confirmReceivable(supplier, amountCcy, maturityMs, tradeHash) {
      const hash = ethers.id(tradeHash || `trade-${Date.now()}`);
      const maturity = BigInt(Math.floor(Number(maturityMs) / 1000));
      return this.sendTx("hub", "confirmReceivable", [
        supplier,
        ethers.parseEther(String(amountCcy)),
        maturity,
        hash,
      ]);
    },
    transferVoucher(voucherId, to, amountCcy) {
      return this.sendTx("hub", "transferVoucher", [voucherId, to, ethers.parseEther(String(amountCcy))]);
    },
    /** 持有人发起一次性贴现申请，指定银行、金额、最低实收与截止时间 */
    async requestDiscount(voucherId, bank, amountCcy, minProceedsCcy, deadlineDays = 7) {
      const voucher = await this.hub.voucherOf(voucherId);
      const amount = ethers.parseEther(String(amountCcy));
      const minProceeds = ethers.parseEther(String(minProceedsCcy || "0"));
      const nowSec = await this.chainTimestamp();
      const deadline = BigInt(nowSec + Number(deadlineDays) * 86400);
      return this.sendTx("hub", "requestDiscount", [voucherId, bank, amount, minProceeds, deadline]);
    },
    cancelDiscountRequest(orderId) {
      return this.sendTx("hub", "cancelDiscountRequest", [Number(orderId)]);
    },
    /** 银行凭持有人签署的订单执行贴现 */
    discountVoucher(orderId) {
      return this.sendTx("hub", "discountVoucher", [Number(orderId)]);
    },
    claimWithheld() {
      return this.sendTx("hub", "claimWithheld", []);
    },
    settleVoucher(voucherId) {
      return this.sendTx("hub", "settleVoucher", [voucherId]);
    },
    openAccount(address, role, kyc) {
      return this.sendTx("registry", "openAccount", [address, role, kyc]);
    },
    setKyc(address, kyc) {
      return this.sendTx("registry", "setKyc", [address, kyc]);
    },
    freeze(address) {
      return this.sendTx("registry", "freeze", [address]);
    },
    unfreeze(address) {
      return this.sendTx("registry", "unfreeze", [address]);
    },
    approve(proposalId) {
      return this.sendTx("governor", "approve", [proposalId]);
    },
    execute(proposalId) {
      return this.sendTx("governor", "execute", [proposalId]);
    },
    proposeSetRate(core, rateBps) {
      const data = this.hub.interface.encodeFunctionData("setDiscountRate", [core, Number(rateBps)]);
      return this.sendTx("governor", "propose", [this.deployment.contracts.hub, 0, data]);
    },
    proposeSetParams(guaranteeBps, graceDays, maxTenorDays) {
      const data = this.hub.interface.encodeFunctionData("setParams", [
        Number(guaranteeBps),
        Number(graceDays) * 86400,
        Number(maxTenorDays) * 86400,
      ]);
      return this.sendTx("governor", "propose", [this.deployment.contracts.hub, 0, data]);
    },
    proposeSetLimit(core, limitCcy) {
      const data = this.hub.interface.encodeFunctionData("setCreditLimit", [core, ethers.parseEther(String(limitCcy))]);
      return this.sendTx("governor", "propose", [this.deployment.contracts.hub, 0, data]);
    },

    async previewDiscount(core, amountCcy, maturityMs) {
      if (!this.hub) return { fee: 0, proceeds: Number(amountCcy) };
      const [fee, proceeds] = await this.hub.discountPreview(
        core,
        ethers.parseEther(String(amountCcy)),
        BigInt(Math.floor(Number(maturityMs) / 1000))
      );
      return { fee: Number(ethers.formatEther(fee)), proceeds: Number(ethers.formatEther(proceeds)) };
    },

    async readGovernor() {
      if (!this.governor) return null;
      const threshold = Number(await this.governor.threshold());
      const delay = Number(await this.governor.delay());
      const count = Number(await this.governor.proposalCount());
      const proposals = [];
      for (let i = 1; i <= count; i++) {
        const p = await this.governor.proposalOf(i);
        proposals.push({
          id: i,
          target: p.target,
          data: p.data,
          eta: Number(p.readyAt || p.eta) * 1000,
          readyAt: Number(p.readyAt) * 1000,
          queued: p.queued,
          approvals: Number(p.approvals),
          executed: p.executed,
          cancelled: p.cancelled,
          approvedByMe: this.account ? await this.governor.approvedBy(i, this.account) : false,
        });
      }
      return { threshold, delay, count, proposals };
    },

    /**
     * 服务不可用时的直连兜底：直接从合约读取快照（不含事件流）。
     */
    async readDirect() {
      if (!this.hasDeployment()) throw new Error("缺少部署信息");
      const provider =
        this.readProvider ||
        new ethers.JsonRpcProvider(
          this.deployment.rpcUrl || window.APP_CONFIG.demoNetwork.rpcUrl,
          Number(this.deployment.chainId || window.APP_CONFIG.demoNetwork.chainId),
          { staticNetwork: true }
        );
      const c = this.deployment.contracts;
      const hub = new ethers.Contract(c.hub, HUB_ABI, provider);
      const token = new ethers.Contract(c.token, TOKEN_ABI, provider);
      const registry = new ethers.Contract(c.registry, REGISTRY_ABI, provider);
      const governor = new ethers.Contract(c.governor, GOVERNOR_ABI, provider);

      const anchor = await provider.getBlock("latest");
      const tag = anchor.number;
      const chainTime = anchor.timestamp * 1000;
      const opts = { blockTag: tag };
      const raw = await hub.stats(opts);
      const feeWei = await hub.totalDiscountFee(opts);
      const stats = {
        confirmed: Number(ethers.formatEther(raw[0])),
        outstanding: Number(ethers.formatEther(raw[1])),
        discounted: Number(ethers.formatEther(raw[2])),
        settled: Number(ethers.formatEther(raw[3])),
        defaulted: Number(ethers.formatEther(raw[4])),
        loss: Number(ethers.formatEther(raw[5])),
        guaranteeLocked: Number(ethers.formatEther(raw[6])),
        vouchers: Number(raw[7]),
        discountFee: Number(ethers.formatEther(feeWei)),
      };
      const labels = new Map();
      for (const account of this.deployment.accounts || []) labels.set(account.address.toLowerCase(), account.label);
      const labelOf = (address) => labels.get(String(address).toLowerCase()) || util.short(address);

      // 动态成员发现：从 MemberOpened 事件补充部署清单之外的账户
      const addressSet = new Map();
      for (const account of this.deployment.accounts || []) {
        addressSet.set(account.address.toLowerCase(), { key: account.key, label: account.label, address: account.address });
      }
      try {
        const opened = await registry.queryFilter(registry.filters.MemberOpened(), this.deployment.deployedBlock || 0);
        for (const log of opened) {
          const address = String(log.args.account).toLowerCase();
          if (!addressSet.has(address)) {
            addressSet.set(address, { key: "dynamic", label: `成员 ${util.short(address)}`, address });
          }
        }
      } catch {
        // 单次事件查询失败不影响直连快照
      }

      const vouchers = [];
      for (let i = 1; i <= Math.min(stats.vouchers, 300); i++) {
        const v = await hub.voucherOf(i, opts);
        const status = Number(v.status);
        const maturityMs = Number(v.maturity) * 1000;
        vouchers.push({
          id: Number(v.id),
          coreEnterprise: v.coreEnterprise,
          coreLabel: labelOf(v.coreEnterprise),
          holder: v.holder,
          holderLabel: labelOf(v.holder),
          amount: Number(ethers.formatEther(v.amount)),
          amountWei: v.amount.toString(),
          guarantee: Number(ethers.formatEther(v.guarantee)),
          guaranteeWei: v.guarantee.toString(),
          maturity: maturityMs,
          createdAt: Number(v.createdAt) * 1000,
          settledAt: Number(v.settledAt) * 1000,
          status,
          statusLabel: ["未贴现", "已贴现", "已结清", "已违约", "待领取（隔离托管）"][status] || "未知",
          tradeHash: v.tradeHash,
          parentId: Number(v.parentId),
          daysLeft: Math.max(0, Math.ceil((maturityMs - chainTime) / 86400000)),
          matured: maturityMs <= chainTime,
        });
      }
      const orderCount = Number(await hub.discountOrderCount(opts));
      const discountOrders = [];
      for (let i = 1; i <= Math.min(orderCount, 300); i++) {
        const o = await hub.discountOrderOf(i, opts);
        const deadline = Number(o.deadline) * 1000;
        discountOrders.push({
          id: Number(o.id),
          voucherId: Number(o.voucherId),
          holder: o.holder,
          holderLabel: labelOf(o.holder),
          bank: o.bank,
          bankLabel: labelOf(o.bank),
          amount: Number(ethers.formatEther(o.amount)),
          amountWei: o.amount.toString(),
          minProceeds: Number(ethers.formatEther(o.minProceeds)),
          minProceedsWei: o.minProceeds.toString(),
          deadline,
          state: o.used ? "used" : o.cancelled ? "cancelled" : chainTime > deadline ? "expired" : "pending",
        });
      }
      const members = [];
      for (const account of addressSet.values()) {
        const [member, balance, claimable] = await Promise.all([
          registry.memberOf(account.address, opts),
          token.balanceOf(account.address, opts),
          hub.claimableBalance(account.address, opts),
        ]);
        if (Number(member[3]) === 0) continue;
        members.push({
          key: account.key,
          label: account.label,
          address: account.address,
          role: Number(member[0]),
          roleLabel: ["合约账户", "供应商", "核心企业", "银行/保理商", "监管方", "风控", "审计", "管理员"][Number(member[0])],
          kyc: member[1],
          frozen: member[2],
          balance: Number(ethers.formatEther(balance)),
          balanceWei: balance.toString(),
          claimableBalance: Number(ethers.formatEther(claimable)),
          claimableBalanceWei: claimable.toString(),
          canFreeze: Number(member[0]) === 5 || Number(member[0]) === 7,
        });
      }
      const signers = await governor.signers(opts);
      return {
        updatedAt: new Date().toISOString(),
        revision: `direct:${tag}:${stats.vouchers}:${stats.confirmed}:${stats.discounted}:${stats.settled}:${stats.defaulted}:${discountOrders.length}:${members.length}`,
        chain: {
          connected: true,
          chainId: Number(this.deployment.chainId),
          blockNumber: tag,
          chainTime,
          rpcUrl: this.deployment.rpcUrl,
        },
        deployment: {
          mode: this.deployment.mode || "demo",
          hub: c.hub,
          token: c.token,
          registry: c.registry,
          governor: c.governor,
          deployedAt: this.deployment.deployedAt,
          deployedBlock: this.deployment.deployedBlock,
        },
        stats,
        statsWei: {
          confirmed: raw[0].toString(),
          outstanding: raw[1].toString(),
          discounted: raw[2].toString(),
          settled: raw[3].toString(),
          defaulted: raw[4].toString(),
          loss: raw[5].toString(),
          guaranteeLocked: raw[6].toString(),
          discountFee: feeWei.toString(),
        },
        token: {
          symbol: "CCY",
          totalSupply: Number(ethers.formatEther(await token.totalSupply(opts))),
          totalIssued: Number(ethers.formatEther(await token.totalIssued(opts))),
          totalBurned: Number(ethers.formatEther(await token.totalBurned(opts))),
          reserve: Number(ethers.formatEther(await token.reserveBalance(opts))),
          reserveRatioBps: Number(await token.reserveRatioBps(opts)),
        },
        governor: {
          threshold: Number(await governor.threshold(opts)),
          delay: Number(await governor.delay(opts)),
          proposalCount: Number(await governor.proposalCount(opts)),
          signers: signers.map((address) => ({ address, label: labelOf(address) })),
        },
        members,
        vouchers,
        discountOrders,
        events: [],
        error: null,
      };
    },
  };

  window.Chain = Chain;
})();
