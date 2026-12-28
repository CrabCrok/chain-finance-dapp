#!/usr/bin/env node
/**
 * 浏览器端隔离托管领取端到端测试：
 * 冻结收款方 → 到期结算进入隔离托管 → 解冻 → 个人页出现余额与领取按钮 → 点击领取到账。
 * 使用 Edge headless + CDP 驱动真实前端；仅用轻量钱包账户源 mock 替代 MetaMask 弹窗，
 * 所有写交易走页面默认的「⚡ 本地签名」真实链路。
 * 用法：node scripts/claim-e2e.js（需 8545 / 8787 在线，建议测试后重置演示链）
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const BASE = process.env.BASE_URL || "http://127.0.0.1:8787";
const CDP_PORT = Number(process.env.CDP_PORT || 9788);
const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/microsoft-edge",
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const core = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "core.json"), "utf8"));

class Client {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.seq = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", (event) => reject(new Error(`CDP 连接失败：${event.message || ""}`)));
    });
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 30000);
    });
  }
}

async function rpc(method, params = []) {
  const res = await fetch(core.rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || "RPC 失败");
  return json.result;
}

async function main() {
  const snap = await (await fetch(`${BASE}/api/snapshot`)).json();
  const admin = core.accounts.find((a) => a.key === "admin");
  const s2 = core.accounts.find((a) => a.key === "s2");
  const target = (snap.vouchers || []).find(
    (v) => Number(v.status) === 0 && String(v.holder).toLowerCase() === s2.address.toLowerCase()
  );
  if (!target) throw new Error("没有可用于隔离托管演示的二级供应商未贴现凭证");

  const binary = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!binary) throw new Error("未找到 Microsoft Edge");
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-e2e-"));
  const edge = spawn(
    binary,
    [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profileDir}`,
      "--window-size=1440,1000", "about:blank",
    ],
    { stdio: "ignore" }
  );

  let client;
  try {
    let wsUrl = null;
    for (let i = 0; i < 60 && !wsUrl; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        const page = list.find((item) => item.type === "page");
        if (page) wsUrl = page.webSocketDebuggerUrl;
      } catch {
        // 等待调试端口
      }
      if (!wsUrl) await sleep(250);
    }
    if (!wsUrl) throw new Error("Edge 调试端口未就绪");
    client = new Client(wsUrl);
    await client.ready;
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        let current = null;
        const listeners = {};
        window.ethereum = {
          isMetaMask: true,
          request: async ({ method }) => {
            if (method === 'eth_chainId') return '0x7a69';
            if (method === 'eth_accounts' || method === 'eth_requestAccounts') return current ? [current] : [];
            return null;
          },
          on: (event, cb) => { (listeners[event] = listeners[event] || []).push(cb); },
          removeListener: () => {},
        };
        window.__setMockAccount = (addr) => {
          current = addr;
          for (const cb of (listeners.accountsChanged || [])) cb(addr ? [addr] : []);
        };
      })()`,
    });
    await client.send("Page.navigate", { url: `${BASE}/index.html#/my` });

    const evaluate = async (expression) => {
      const result = await client.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error(`页面执行异常（${String(expression).slice(0, 160)}）：${result.exceptionDetails.exception?.description || ""}`);
      }
      return result.result.value;
    };
    const waitFor = async (fn, label, timeoutMs = 20000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await sleep(200);
      }
      throw new Error(`等待超时：${label}`);
    };

    await waitFor(
      () => evaluate(`Boolean(window.Chain && window.Api && document.querySelector('#viewRoot h1'))`),
      "前端初始化"
    );
    await evaluate(`(async () => { window.Chain.setSignMode("fast"); window.__setMockAccount(${JSON.stringify(admin.address)}); return await window.Chain.connect(); })()`);
    await waitFor(() => evaluate(`Boolean(window.Chain.member && window.Chain.member.canFreeze)`), "管理员账户刷新");

    const steps = [];
    console.log("[e2e] 1/4 冻结收款方…");
    // 1. 风控冻结收款方（由管理员执行）
    await evaluate(`window.Chain.sendTx("registry", "freeze", [${JSON.stringify(s2.address)}])`);
    steps.push(`冻结收款方 ${s2.label}`);
    await evaluate(`window.Api.refreshIndex()`);

    console.log("[e2e] 2/4 推进链时间并结算到隔离托管…");
    // 2. 推进链时间到凭证到期后 2 天，触发到期结算
    const delta = Math.ceil((Number(target.maturity) + 2 * 86400000 - Number(snap.chain.chainTime)) / 1000);
    await rpc("evm_increaseTime", [delta]);
    await rpc("evm_mine", []);
    await evaluate(`window.Chain.sendTx("hub", "settleVoucher", [${target.id}])`);
    await evaluate(`window.Api.refreshIndex()`);
    const heldWei = String(
      await evaluate(`(async () => (await window.Chain.hub.claimableBalance(${JSON.stringify(s2.address)})).toString())()`)
    );
    const expectedWei = BigInt(target.amountWei);
    if (BigInt(heldWei) !== expectedWei) throw new Error(`隔离托管金额不符：${heldWei} ≠ ${expectedWei}`);
    steps.push(`凭证 #${target.id} 到期结算进入隔离托管 ${target.amount} CCY`);

    console.log("[e2e] 3/4 解冻并切换收款方账户，检查领取按钮…");
    // 3. 解冻收款方，切换到收款方账户，检查个人页出现余额与领取按钮
    await evaluate(`window.Chain.sendTx("registry", "unfreeze", [${JSON.stringify(s2.address)}])`);
    await evaluate(`window.Api.refreshIndex(); window.__setMockAccount(${JSON.stringify(s2.address)});`);
    await waitFor(
      () => evaluate(`Boolean(document.querySelector('[data-act="claim-withheld"]'))`),
      "个人页出现隔离托管领取按钮"
    );
    const buttonText = await evaluate(`document.querySelector('[data-act="claim-withheld"]').textContent.trim()`);
    const memberClaimable = await evaluate(`window.Chain.member.claimableBalance`);
    if (!(Number(memberClaimable) >= target.amount)) {
      throw new Error(`refreshAccount 未读到 claimableBalance：${memberClaimable}`);
    }
    steps.push(`解冻后个人页出现领取按钮「${buttonText}」，账户余额 ${memberClaimable} CCY`);

    console.log("[e2e] 4/4 点击领取按钮并验证到账…");
    // 4. 点击真实领取按钮，等待到账与按钮消失
    const beforeBalance = await evaluate(`window.Chain.balance`);
    await evaluate(`document.querySelector('[data-act="claim-withheld"]').click(); true`);
    await waitFor(
      () => evaluate(`!document.querySelector('[data-act="claim-withheld"]') && window.Chain.member.claimableBalance === 0`),
      "领取到账并清空待领取余额"
    );
    const afterBalance = await evaluate(`window.Chain.balance`);
    if (!(afterBalance >= beforeBalance + target.amount)) {
      throw new Error(`领取后余额未增加：${beforeBalance} → ${afterBalance}`);
    }
    steps.push(`点击领取到账：钱包余额 ${beforeBalance} → ${afterBalance} CCY，待领取清零`);

    console.log("=".repeat(64));
    console.log("浏览器端隔离托管领取端到端测试：全部通过");
    console.log("=".repeat(64));
    for (const step of steps) console.log(`  ✓ ${step}`);
  } finally {
    if (client) client.ws.close();
    edge.kill();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // 忽略临时目录清理失败
    }
  }
}

main().catch((error) => {
  console.error("浏览器端端到端测试失败：", error.message || error);
  process.exitCode = 1;
});
