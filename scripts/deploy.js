/**
 * 部署链易融联盟链完整栈：成员层 / 结算币 / 多签治理 / 应收账款枢纽
 * 用法：npx hardhat run scripts/deploy.js --network localhost
 */
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const CCY = (value) => ethers.parseEther(String(value));
const DAY = 86400;

const ROLE_SUPPLIER = 1;
const ROLE_CORE = 2;
const ROLE_BANK = 3;
const ROLE_REGULATOR = 4;
const ROLE_RISK = 5;
const ROLE_AUDITOR = 6;
const ROLE_ADMIN = 7;

const MODE = process.env.CHAINHUB_MODE === "production" ? "production" : "demo";
const RESERVE = CCY(20_000_000);
const GUARANTEE_RATIO_BPS = 2000;
const GRACE_PERIOD = 7 * DAY;
const MAX_TENOR = 365 * DAY;
const CREDIT_LIMITS = { core1: CCY(5_000_000), core2: CCY(1_000_000) };
const DISCOUNT_RATES = { core1: 600, core2: 900 };
const INITIAL_FUNDS = { core1: CCY(3_000_000), core2: CCY(300_000), bank1: CCY(5_000_000), bank2: CCY(3_000_000) };

// Hardhat 默认助记词派生出的演示私钥，仅用于本地教学链
const HARDHAT_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
  "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97",
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
  "0xf214f2b2cd398c806f84e317254e0f0b801d0643303237d97a22a48e01628897",
  "0x701b615bbdfb9de65240bc28bd21bbc0d996645a3dd57e7b12bc2bdf6f192c82",
];

function privateKeyOf(signer, index) {
  const candidate = HARDHAT_KEYS[index];
  if (!candidate) return null;
  try {
    return new ethers.Wallet(candidate).address.toLowerCase() === signer.address.toLowerCase() ? candidate : null;
  } catch {
    return null;
  }
}

async function main() {
  const signers = await ethers.getSigners();
  const [admin, risk, auditor, regulator, core1, core2, s1, s2, s3, bank1, bank2] = signers;

  console.log("1/6 部署成员层 AccessRegistry ...");
  const Registry = await ethers.getContractFactory("AccessRegistry");
  const registry = await Registry.deploy();
  await registry.waitForDeployment();

  console.log("2/6 部署结算币 ChainYuan ...");
  const Token = await ethers.getContractFactory("ChainYuan");
  const token = await Token.deploy(await registry.getAddress(), admin.address);
  await token.waitForDeployment();

  console.log("3/6 部署多签治理 Governor（2/3，时间锁 1 小时）...");
  const Governor = await ethers.getContractFactory("Governor");
  const governor = await Governor.deploy([admin.address, risk.address, auditor.address], 2, 3600);
  await governor.waitForDeployment();

  console.log("4/6 部署应收账款枢纽 ReceivableHub ...");
  const Hub = await ethers.getContractFactory("ReceivableHub");
  const hub = await Hub.deploy(await registry.getAddress(), await token.getAddress());
  await hub.waitForDeployment();

  const registryAddress = await registry.getAddress();
  const tokenAddress = await token.getAddress();
  const governorAddress = await governor.getAddress();
  const hubAddress = await hub.getAddress();

  console.log("5/6 登记联盟成员、注入结算币与授信参数 ...");
  await (await registry.openAccount(risk.address, ROLE_RISK, true)).wait();
  await (await registry.openAccount(auditor.address, ROLE_AUDITOR, true)).wait();
  await (await registry.openAccount(regulator.address, ROLE_REGULATOR, true)).wait();
  await (await registry.openAccount(core1.address, ROLE_CORE, true)).wait();
  await (await registry.openAccount(core2.address, ROLE_CORE, true)).wait();
  await (await registry.openAccount(s1.address, ROLE_SUPPLIER, true)).wait();
  await (await registry.openAccount(s2.address, ROLE_SUPPLIER, true)).wait();
  await (await registry.openAccount(s3.address, ROLE_SUPPLIER, true)).wait();
  await (await registry.openAccount(bank1.address, ROLE_BANK, true)).wait();
  await (await registry.openAccount(bank2.address, ROLE_BANK, true)).wait();
  // 枢纽合约本身作为保证金托管地址，需要在名册里标记 KYC
  await (await registry.openAccount(hubAddress, 0, true)).wait();

  await (await hub.setParams(GUARANTEE_RATIO_BPS, GRACE_PERIOD, MAX_TENOR)).wait();
  await (await hub.setCreditLimit(core1.address, CREDIT_LIMITS.core1)).wait();
  await (await hub.setCreditLimit(core2.address, CREDIT_LIMITS.core2)).wait();
  await (await hub.setDiscountRate(core1.address, DISCOUNT_RATES.core1)).wait();
  await (await hub.setDiscountRate(core2.address, DISCOUNT_RATES.core2)).wait();
  await (await hub.setGovernor(governorAddress)).wait();

  // 保证金托管专户保护：管理员回收路径不得销毁 Hub 余额
  await (await token.setCustodyAccount(hubAddress)).wait();
  await (await token.setReserve(RESERVE)).wait();
  await (await token.issue(core1.address, INITIAL_FUNDS.core1)).wait();
  await (await token.issue(core2.address, INITIAL_FUNDS.core2)).wait();
  await (await token.issue(bank1.address, INITIAL_FUNDS.bank1)).wait();
  await (await token.issue(bank2.address, INITIAL_FUNDS.bank2)).wait();

  // 初始发行完成后将结算币政策（发行 / 储备 / 暂停 / 管理员迁移）交由多签治理
  await (await token.transferAdmin(governorAddress)).wait();

  for (const signer of [core1, core2, bank1, bank2]) {
    await (await token.connect(signer).approve(hubAddress, ethers.MaxUint256)).wait();
  }

  console.log("6/6 写入部署清单 deployments/core.json ...");
  const accounts = [
    { key: "admin", label: "联盟管理员", signer: admin, role: ROLE_ADMIN, kyc: true, initialFund: 0, index: 0 },
    { key: "risk", label: "风控专员", signer: risk, role: ROLE_RISK, kyc: true, initialFund: 0, index: 1 },
    { key: "auditor", label: "审计专员", signer: auditor, role: ROLE_AUDITOR, kyc: true, initialFund: 0, index: 2 },
    { key: "regulator", label: "监管观察员", signer: regulator, role: ROLE_REGULATOR, kyc: true, initialFund: 0, index: 3 },
    { key: "core1", label: "核心企业 · 浙禾制造", signer: core1, role: ROLE_CORE, kyc: true, initialFund: 3_000_000, index: 4 },
    { key: "core2", label: "核心企业 · 远航建工", signer: core2, role: ROLE_CORE, kyc: true, initialFund: 300_000, index: 5 },
    { key: "s1", label: "一级供应商 · 恒达材料", signer: s1, role: ROLE_SUPPLIER, kyc: true, initialFund: 0, index: 6 },
    { key: "s2", label: "二级供应商 · 精锐配件", signer: s2, role: ROLE_SUPPLIER, kyc: true, initialFund: 0, index: 7 },
    { key: "s3", label: "三级供应商 · 小微工坊", signer: s3, role: ROLE_SUPPLIER, kyc: true, initialFund: 0, index: 8 },
    { key: "bank1", label: "银行 · 钱塘商行", signer: bank1, role: ROLE_BANK, kyc: true, initialFund: 5_000_000, index: 9 },
    { key: "bank2", label: "银行 · 之江农商", signer: bank2, role: ROLE_BANK, kyc: true, initialFund: 3_000_000, index: 10 },
  ];

  const deployment = {
    mode: MODE,
    network: network.name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    rpcUrl: "http://127.0.0.1:8545",
    deployedAt: new Date().toISOString(),
    deployedBlock: await ethers.provider.getBlockNumber(),
    deployer: admin.address,
    reserve: ethers.formatEther(RESERVE),
    totalSupply: ethers.formatEther(await token.totalSupply()),
    contracts: {
      registry: registryAddress,
      token: tokenAddress,
      governor: governorAddress,
      hub: hubAddress,
    },
    params: {
      guaranteeRatioBps: GUARANTEE_RATIO_BPS,
      gracePeriodSeconds: GRACE_PERIOD,
      maxTenorSeconds: MAX_TENOR,
      creditLimits: Object.fromEntries(
        Object.entries(CREDIT_LIMITS).map(([key, value]) => [key, ethers.formatEther(value)])
      ),
      discountRateBps: DISCOUNT_RATES,
      governor: { threshold: 2, delaySeconds: 3600, signers: [admin.address, risk.address, auditor.address] },
    },
    accounts: accounts.map((item) => ({
      key: item.key,
      label: item.label,
      address: item.signer.address,
      role: item.role,
      kyc: item.kyc,
      initialFund: item.initialFund,
      ...(MODE === "demo" ? { privateKey: privateKeyOf(item.signer, item.index) } : {}),
    })),
  };

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "core.json");
  fs.writeFileSync(outFile, JSON.stringify(deployment, null, 2) + "\n", "utf8");

  // 同步一份前端可加载的部署信息（不含私钥）
  const frontendDeployment = {
    mode: deployment.mode,
    network: deployment.network,
    chainId: deployment.chainId,
    rpcUrl: deployment.rpcUrl,
    deployedAt: deployment.deployedAt,
    deployedBlock: deployment.deployedBlock,
    contracts: deployment.contracts,
    params: deployment.params,
    accounts: deployment.accounts.map(({ privateKey, ...rest }) => rest),
  };
  const webDeploymentFile = path.join(__dirname, "..", "web", "js", "deployments.js");
  fs.writeFileSync(
    webDeploymentFile,
    `(function (root) {\n  root.CHAINHUB_DEPLOYMENT = ${JSON.stringify(frontendDeployment, null, 2)};\n})(typeof self !== "undefined" ? self : this);\n`,
    "utf8"
  );

  // 仅本地演示模式写出公开测试私钥；正式模式明确禁用页面内快速签名
  const demoKeys = MODE === "demo"
    ? Object.fromEntries(
        accounts.map((item) => {
          const key = privateKeyOf(item.signer, item.index);
          return key ? [item.signer.address.toLowerCase(), key] : null;
        }).filter(Boolean)
      )
    : {};
  fs.writeFileSync(
    path.join(__dirname, "..", "web", "js", "demo-keys.js"),
    `(function (root) {\n  root.CHAINHUB_DEMO_KEYS = ${JSON.stringify(demoKeys, null, 2)};\n})(typeof self !== "undefined" ? self : this);\n`,
    "utf8"
  );

  console.log("\n链易融部署完成：");
  console.log(`  运行模式     ${MODE === "demo" ? "本地演示（含公开测试私钥，仅用于 31337 本地链）" : "正式模式（页面不持有私钥，全部由各参与方钱包签名）"}`);
  console.log(`  AccessRegistry  ${registryAddress}`);
  console.log(`  ChainYuan       ${tokenAddress}`);
  console.log(`  Governor        ${governorAddress}  (2/3 多签 + 1 小时时间锁)`);
  console.log(`  ReceivableHub   ${hubAddress}`);
  console.log(`  储备 ${ethers.formatEther(RESERVE)} CCY ｜ 流通 ${ethers.formatEther(await token.totalSupply())} CCY`);
  console.log(`  保证金比例 ${GUARANTEE_RATIO_BPS / 100}% ｜ 宽限期 ${GRACE_PERIOD / DAY} 天 ｜ 核心企业授信 ${ethers.formatEther(CREDIT_LIMITS.core1)} / ${ethers.formatEther(CREDIT_LIMITS.core2)} CCY`);
  console.log(`\n地址与参数已写入 ${path.relative(process.cwd(), outFile)}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
