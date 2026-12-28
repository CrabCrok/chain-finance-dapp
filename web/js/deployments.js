(function (root) {
  root.CHAINHUB_DEPLOYMENT = {
  "mode": "demo",
  "network": "localhost",
  "chainId": 31337,
  "rpcUrl": "http://127.0.0.1:8545",
  "deployedAt": "2026-12-28T03:46:57.713Z",
  "deployedBlock": 32,
  "contracts": {
    "registry": "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    "token": "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
    "governor": "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0",
    "hub": "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9"
  },
  "params": {
    "guaranteeRatioBps": 2000,
    "gracePeriodSeconds": 604800,
    "maxTenorSeconds": 31536000,
    "creditLimits": {
      "core1": "5000000.0",
      "core2": "1000000.0"
    },
    "discountRateBps": {
      "core1": 600,
      "core2": 900
    },
    "governor": {
      "threshold": 2,
      "delaySeconds": 3600,
      "signers": [
        "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
        "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
        "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
      ]
    }
  },
  "accounts": [
    {
      "key": "admin",
      "label": "联盟管理员",
      "address": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      "role": 7,
      "kyc": true,
      "initialFund": 0
    },
    {
      "key": "risk",
      "label": "风控专员",
      "address": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "role": 5,
      "kyc": true,
      "initialFund": 0
    },
    {
      "key": "auditor",
      "label": "审计专员",
      "address": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "role": 6,
      "kyc": true,
      "initialFund": 0
    },
    {
      "key": "regulator",
      "label": "监管观察员",
      "address": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "role": 4,
      "kyc": true,
      "initialFund": 0
    },
    {
      "key": "core1",
      "label": "核心企业 · 浙禾制造",
      "address": "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
      "role": 2,
      "kyc": true,
      "initialFund": 3000000
    },
    {
      "key": "core2",
      "label": "核心企业 · 远航建工",
      "address": "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
      "role": 2,
      "kyc": true,
      "initialFund": 300000
    },
    {
      "key": "s1",
      "label": "一级供应商 · 恒达材料",
      "address": "0x976EA74026E726554dB657fA54763abd0C3a0aa9",
      "role": 1,
      "kyc": true,
      "initialFund": 0
    },
    {
      "key": "s2",
      "label": "二级供应商 · 精锐配件",
      "address": "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955",
      "role": 1,
      "kyc": true,
      "initialFund": 0
    },
    {
      "key": "s3",
      "label": "三级供应商 · 小微工坊",
      "address": "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
      "role": 1,
      "kyc": true,
      "initialFund": 0
    },
    {
      "key": "bank1",
      "label": "银行 · 钱塘商行",
      "address": "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
      "role": 3,
      "kyc": true,
      "initialFund": 5000000
    },
    {
      "key": "bank2",
      "label": "银行 · 之江农商",
      "address": "0xBcd4042DE499D14e55001CcbB24a551F3b954096",
      "role": 3,
      "kyc": true,
      "initialFund": 3000000
    }
  ]
};
})(typeof self !== "undefined" ? self : this);
