#!/usr/bin/env node
/**
 * 一键启动：本地链 → 校验/部署合约 → 播种演示数据 → 聚合服务 → 终端区块观察器 → 打开浏览器
 *
 * 用法：
 *   npm run start                恢复服务（默认）：复用现有链与部署，不重复部署，不改动业务数据
 *   npm run start -- --reset     重置演示：显式重新部署合约并重新播种（需先关闭旧聚合服务）
 *   npm run start -- --fresh     强制新起一条链（端口被占则直接报错，不会误杀进程）
 *   npm run start -- --no-seed   重置时不播种演示数据
 *   npm run start -- --no-open   不自动打开浏览器
 *
 * 设计原则：
 * - 显式区分「恢复服务」与「重置演示」，避免重复部署后 8787 仍在索引旧合约地址；
 * - 恢复时核验 chainId、合约字节码与 Hub 的 registry/token/governor 绑定关系；
 * - 可中断：Ctrl+C 时只关闭本脚本启动的子进程，不影响用户自己开的终端。
 */
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8545";
const args = process.argv.slice(2);
const FLAGS = {
  fresh: args.includes("--fresh"),
  reset: args.includes("--reset"),
  seed: !args.includes("--no-seed"),
  open: !args.includes("--no-open"),
};

const children = [];
let shuttingDown = false;

const log = (...parts) => console.log("[start]", ...parts);
const line = () => console.log("─".repeat(58));

function spawnChild(command, commandArgs, options = {}) {
  const { quiet, ...spawnOptions } = options;
  const child = spawn(command, commandArgs, {
    cwd: ROOT,
    stdio: quiet ? ["inherit", "pipe", "pipe"] : "inherit",
    shell: process.platform === "win32",
    ...spawnOptions,
  });
  if (quiet) pipeFiltered(child.stdout, process.stdout, quiet);
  if (quiet) pipeFiltered(child.stderr, process.stderr, quiet);
  children.push(child);
  return child;
}

/** 逐行过滤子进程输出：hardhat 默认把每条 RPC 调用都打出来，会淹没启动提示 */
const ANSI = /\u001b\[[0-9;]*m/g;

function pipeFiltered(stream, out, predicate) {
  if (!stream) return;
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      // hardhat 的方法名带 ANSI 颜色码，必须先剥离再匹配
      if (predicate(line.replace(ANSI, ""))) out.write(line + "\n");
    }
  });
}

/** 保留节点启动横幅与账户列表，丢掉 RPC 调用日志（方法名 + 缩进的调用追踪块） */
function keepNodeLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^(eth_|net_|web3_|hardhat_|debug_|txpool_|evm_)/.test(trimmed)) return false;
  if (/^\(\d+\)$/.test(trimmed)) return false;
  // 调用追踪的细节行（Contract call / Contract deployment / From / To / Transaction / Value / Gas used / Block #）
  if (/^\s{2,}\S/.test(line)) return false;
  return true;
}

/** 部署/播种脚本：保留 ✓ 结果与状态行，丢掉合约调用追踪 */
function keepTaskLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^(eth_|net_|web3_|hardhat_)/.test(trimmed)) return false;
  if (/^\(\d+\)$/.test(trimmed)) return false;
  if (/^(Contract call|From|To|Transaction|Value|Gas used|Block #)/.test(trimmed)) return false;
  return true;
}

function runOnce(command, commandArgs, options = {}) {
  const { quiet, ...spawnOptions } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: ROOT,
      stdio: quiet ? ["inherit", "pipe", "pipe"] : "inherit",
      shell: process.platform === "win32",
      env: process.env,
      ...spawnOptions,
    });
    if (quiet) pipeFiltered(child.stdout, process.stdout, quiet);
    if (quiet) pipeFiltered(child.stderr, process.stderr, quiet);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} 退出码 ${code}`))));
    child.on("error", reject);
  });
}

/** 用 JSON-RPC 判断链是否在线，比 TCP 探测更可靠（端口通但进程卡死也能识别） */
function rpcAlive(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] });
    const request = http.request(
      RPC_URL,
      { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }, timeout: timeoutMs },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => {
          try {
            resolve(Boolean(JSON.parse(body).result));
          } catch {
            resolve(false);
          }
        });
      }
    );
    request.on("timeout", () => {
      request.destroy();
      resolve(false);
    });
    request.on("error", () => resolve(false));
    request.end(payload);
  });
}

/** 通用 JSON-RPC 调用，用于核验部署清单与链上真实状态 */
function rpc(method, params = [], timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params });
    const request = http.request(
      RPC_URL,
      { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }, timeout: timeoutMs },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (parsed.error) reject(new Error(parsed.error.message));
            else resolve(parsed.result);
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    request.on("timeout", () => {
      request.destroy();
      reject(new Error("RPC 超时"));
    });
    request.on("error", reject);
    request.end(payload);
  });
}

/** 核验部署清单与当前链是否一致：chainId、合约字节码、Hub 绑定关系 */
async function verifyDeployment() {
  const file = path.join(ROOT, "deployments", "core.json");
  let deployment;
  try {
    deployment = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, reason: `无法读取部署清单：${error.message}` };
  }
  const chainId = Number(await rpc("eth_chainId", []));
  if (chainId !== Number(deployment.chainId)) {
    return { ok: false, reason: `chainId 不一致（清单 ${deployment.chainId} / 链上 ${chainId}）` };
  }
  for (const [name, address] of Object.entries(deployment.contracts || {})) {
    const code = await rpc("eth_getCode", [address, "latest"]);
    if (!code || code === "0x") {
      return { ok: false, reason: `合约 ${name}（${address}）在链上不存在` };
    }
  }
  for (const [signature, key] of [
    ["registry()", "registry"],
    ["token()", "token"],
    ["governor()", "governor"],
  ]) {
    const selector = ethers.id(signature).slice(0, 10);
    const result = await rpc("eth_call", [{ to: deployment.contracts.hub, data: selector }, "latest"]);
    // eth_call 返回 32 字节 ABI 编码，地址在末 20 字节
    const returned = "0x" + String(result || "").slice(-40).toLowerCase();
    const expected = String(deployment.contracts[key]).toLowerCase();
    if (returned !== expected) {
      return { ok: false, reason: `ReceivableHub.${key} 指向的合约与部署清单不一致（${returned} ≠ ${expected}）` };
    }
  }
  return { ok: true, deployment };
}

/** 核验 8787 在线服务正在索引的合约与部署清单一致 */
async function verifyRunningService(port, hubAddress) {
  return new Promise((resolve) => {
    const request = http.get(
      { host: "127.0.0.1", port, path: "/api/health", timeout: 1500 },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => {
          try {
            const health = JSON.parse(body);
            const active = health && health.deployment && health.deployment.hub;
            resolve({ ok: Boolean(active && String(active).toLowerCase() === String(hubAddress).toLowerCase()), active });
          } catch {
            resolve({ ok: false, active: null });
          }
        });
      }
    );
    request.on("timeout", () => {
      request.destroy();
      resolve({ ok: false, active: null });
    });
    request.on("error", () => resolve({ ok: false, active: null }));
  });
}

function portAlive(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const request = http.request(
      { host: "127.0.0.1", port, path: "/", method: "GET", timeout: timeoutMs },
      (response) => {
        response.resume();
        resolve(true);
      }
    );
    request.on("timeout", () => {
      request.destroy();
      resolve(false);
    });
    request.on("error", () => resolve(false));
    request.end();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label, check, timeoutMs, intervalMs = 600) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  console.error(`[start] 等待${label}超时`);
  return false;
}

function openBrowser(url) {
  if (!FLAGS.open) return;
  const commands =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    spawn(commands[0], commands[1], { detached: true, stdio: "ignore" }).unref();
  } catch {
    log(`无法自动打开浏览器，请手动访问 ${url}`);
  }
}

function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\n[start] 正在关闭本次启动的进程…");
  for (const child of children) {
    if (!child.killed) {
      try {
        child.kill("SIGINT");
      } catch {
        /* ignore */
      }
    }
  }
  setTimeout(() => process.exit(0), 900);
}

process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);

async function main() {
  line();
  console.log("  链易融 DApp · 一键启动");
  line();

  // 1) 本地链
  const chainUp = await rpcAlive();
  if (chainUp && FLAGS.fresh) {
    throw new Error(`${RPC_URL} 已有链在运行。请先在原终端 Ctrl+C 关闭，或去掉 --fresh 以复用该链。`);
  }
  if (chainUp) {
    log(`检测到 ${RPC_URL} 已有本地链，直接复用（跳过 hardhat node）`);
  } else {
    log("启动 Hardhat 本地链…");
    spawnChild("npx", ["hardhat", "node"], { quiet: keepNodeLine });
    const ready = await waitFor("RPC", () => rpcAlive(), 60000);
    if (!ready) throw new Error("本地链启动超时。可手动执行 `npx hardhat node` 查看报错。");
    log(`本地链已就绪（${RPC_URL}）`);
  }

  // 2) 部署决策：默认复用已核验的部署；仅 --reset / --fresh 才重新部署
  const check = await verifyDeployment();
  if (FLAGS.reset || FLAGS.fresh || !chainUp) {
    log("编译并部署链易融联盟合约…");
    await runOnce("npx", ["hardhat", "compile"], { quiet: keepTaskLine });
    await runOnce("npx", ["hardhat", "run", "scripts/deploy.js", "--network", "localhost"], {
      quiet: keepTaskLine,
    });
  } else if (check.ok) {
    log(`复用已有部署（Hub ${check.deployment.contracts.hub}），不重复部署、不改动链上数据`);
  } else {
    throw new Error(`现有部署与链不一致：${check.reason}。如需重置演示，请先关闭旧服务后运行 npm run start -- --reset。`);
  }

  // 3) 播种演示数据（仅在重新部署后执行）
  const justDeployed = FLAGS.reset || FLAGS.fresh || !chainUp;
  if (justDeployed && FLAGS.seed) {
    log("写入演示数据（确权 / 拆分 / 贴现申请 / 结清 / 违约）…");
    await runOnce("npx", ["hardhat", "run", "scripts/seed.js", "--network", "localhost"], {
      quiet: keepTaskLine,
    });
  } else if (justDeployed) {
    log("已跳过播种（--no-seed）");
  }

  // 4) 聚合服务：在线服务必须与当前部署清单指向同一 Hub，避免前端连新合约、服务索引旧合约
  const port = Number(process.env.PORT || 8787);
  const updated = await verifyDeployment();
  if (!updated.ok) throw new Error(`部署核验失败：${updated.reason}`);
  const hubAddress = updated.deployment.contracts.hub;
  if (await portAlive(port)) {
    const service = await verifyRunningService(port, hubAddress);
    if (service.ok) {
      log(`端口 ${port} 已有服务在运行且索引地址一致，直接复用`);
    } else {
      throw new Error(
        `端口 ${port} 的旧服务正在索引 ${service.active || "未知"}，与当前 Hub ${hubAddress} 不一致。请先执行「停止链易融.bat」关闭旧服务后重新启动。`
      );
    }
  } else {
    log(`启动聚合服务（端口 ${port}）…`);
    spawnChild("node", ["server/server.js"]);
    const ready = await waitFor("聚合服务", () => portAlive(port), 30000);
    if (!ready) throw new Error("聚合服务启动超时，请查看上方日志。");
    log("聚合服务已就绪");
  }

  line();
  console.log(`  前端入口   http://127.0.0.1:${port}`);
  console.log(`  链上 RPC   ${RPC_URL}`);
  console.log(`  提示       页面右上角可连接 MetaMask；未安装钱包时自动进入只读模式`);
  console.log(`            按 Ctrl+C 结束本次启动的全部进程`);
  line();

  log("启动终端区块观察器：新区块会实时打印在下方…");
  spawnChild("node", ["scripts/watch-chain.js", "--tail=3"]);
  await sleep(300);

  openBrowser(`http://127.0.0.1:${port}`);
}

main().catch((error) => {
  console.error(`\n[start] 启动失败：${error.message}`);
  cleanup();
  process.exitCode = 1;
});
