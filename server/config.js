/**
 * 配置加载：config.json 提供默认值，环境变量可覆盖，data/settings.json 保存运行时可调项。
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");

const DEFAULTS = {
  mode: "demo", // demo=本地演示链（含公开测试私钥）；production=正式模式（仅钱包签名）
  server: { host: "127.0.0.1", port: 8787, autoOpen: false },
  chain: {
    rpcUrl: "http://127.0.0.1:8545",
    chainId: 31337,
    deploymentFile: "deployments/core.json",
    pollIntervalMs: 4000,
  },
  report: {
    time: "09:00",
    timezone: "Asia/Shanghai",
    pushEnabled: true,
    keepDays: 180,
  },
};

function isPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function merge(base, override) {
  const output = Array.isArray(base) ? base.slice() : { ...base };
  if (!isPlainObject(override)) return output;
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(value) && isPlainObject(output[key])) {
      output[key] = merge(output[key], value);
    } else if (value !== undefined) {
      output[key] = value;
    }
  }
  return output;
}

function loadConfig() {
  const configPath = process.env.CHAINHUB_CONFIG || path.join(ROOT, "config.json");
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn(`[config] 读取 ${configPath} 失败，使用默认配置：${error.message}`);
    }
  }

  const config = merge(DEFAULTS, fileConfig);
  if (process.env.PORT) config.server.port = Number(process.env.PORT);
  if (process.env.HOST) config.server.host = process.env.HOST;
  if (process.env.RPC_URL) config.chain.rpcUrl = process.env.RPC_URL;
  if (process.env.REPORT_TIME) config.report.time = process.env.REPORT_TIME;
  if (process.env.CHAINHUB_TZ) config.report.timezone = process.env.CHAINHUB_TZ;
  if (process.env.CHAINHUB_MODE === "production") config.mode = "production";
  config.root = ROOT;
  return config;
}

module.exports = { loadConfig, ROOT, DEFAULTS };
