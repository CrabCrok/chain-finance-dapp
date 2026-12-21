/**
 * 从 Hardhat 编译产物导出前端/服务端共用的 ABI（UMD 形式，浏览器与 Node 都能加载）。
 * 用法：node scripts/export-abi.js
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const OUT_DIR = path.join(ROOT, "web", "js", "abi");

const TARGETS = [
  { name: "ReceivableHub", file: "receivable-hub.js", global: "RECEIVABLE_HUB_ABI" },
  { name: "AccessRegistry", file: "access-registry.js", global: "ACCESS_REGISTRY_ABI" },
  { name: "ChainYuan", file: "chain-yuan.js", global: "CHAIN_YUAN_ABI" },
  { name: "Governor", file: "governor.js", global: "GOVERNOR_ABI" },
];

fs.mkdirSync(OUT_DIR, { recursive: true });

for (const target of TARGETS) {
  const artifactPath = path.join(ROOT, "artifacts", "contracts", "core", `${target.name}.sol`, `${target.name}.json`);
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`缺少编译产物：${artifactPath}，请先运行 npx hardhat compile`);
  }
  const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
  const body = `(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.${target.global} = factory();
})(typeof self !== "undefined" ? self : this, function () {
  return ${JSON.stringify(artifact.abi, null, 2)};
});
`;
  fs.writeFileSync(path.join(OUT_DIR, target.file), body, "utf8");
  console.log(`导出 ${target.name} → web/js/abi/${target.file}（${artifact.abi.length} 项）`);
}
