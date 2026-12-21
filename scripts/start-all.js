#!/usr/bin/env node
/**
 * 一键启动：本地链 → 部署合约 → 播种演示数据 → 聚合服务 → 终端区块观察器 → 打开浏览器
 *
 * 用法：
 *   npm run start               完整流程
 *   npm run start -- --no-seed  不播种演示数据（保留自己造的数据）
 *   npm run start -- --no-open  不自动打开浏览器
 *   npm run start -- --fresh    强制新起一条链（端口被占则直接报错，不会误杀进程）
 *
 * 设计原则：
 * - 幂等：检测到 8545 已有链、8787 已有服务时复用而不是重复启动；
 * - 可中断：Ctrl+C 时只关闭本脚本启动的子进程，不影响用户自己开的终端；
 * - 零依赖：只用 Node 内置模块和 fetch。
 */
const { spawn } = require("child_process");
const path = require("path");
const http = require("http");

const ROOT = path.join(__dirname, "..");
const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8545";
const args = process.argv.slice(2);
const FLAGS = {
  fresh: args.includes("--fresh"),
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

  // 2) 部署合约（每次启动都重新部署，保证地址与 ABI 一致）
  log("编译并部署链易融联盟合约…");
  await runOnce("npx", ["hardhat", "compile"], { quiet: keepTaskLine });
  await runOnce("npx", ["hardhat", "run", "scripts/deploy.js", "--network", "localhost"], {
    quiet: keepTaskLine,
  });

  // 3) 播种演示数据
  if (FLAGS.seed) {
    log("写入演示数据（确权 / 拆分 / 贴现 / 结清 / 违约）…");
    await runOnce("npx", ["hardhat", "run", "scripts/seed.js", "--network", "localhost"], {
      quiet: keepTaskLine,
    });
  } else {
    log("已跳过播种（--no-seed）");
  }

  // 4) 聚合服务
  const port = Number(process.env.PORT || 8787);
  if (await portAlive(port)) {
    log(`端口 ${port} 已有服务在运行，直接复用（如需重启请先关闭旧进程）`);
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
