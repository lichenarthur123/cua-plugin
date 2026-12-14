#!/usr/bin/env node
// 安装自检：配置、cua-driver 版本、macOS 权限、网关连通性。
// 用法：node scripts/doctor.mjs [--offline] [--config <path>]

import fs from "node:fs";
import { execFileSync } from "node:child_process";

import { configFilePath, expandHome, loadGatewaySettings, readConfig } from "../src/config.js";
import { createModelClient } from "../src/model.js";

const MIN_DRIVER = [0, 73, 6];
const MAC_DRIVER = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver";

const USAGE = [
  "cua-plugin 自检",
  "",
  "  node scripts/doctor.mjs             # 检查配置、驱动、权限、网关",
  "  node scripts/doctor.mjs --offline   # 跳过网关请求",
  "  node scripts/doctor.mjs --config <path>",
].join("\n");

function parseArgs(argv) {
  const args = { offline: false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === "--offline") args.offline = true;
    else if (raw === "--config") {
      args.config = argv[i + 1];
      if (!args.config) throw new Error("--config needs a path");
      i += 1;
    } else if (raw === "--help" || raw === "-h") args.help = true;
    else throw new Error(`unknown argument: ${raw}\n\n${USAGE}`);
  }
  return args;
}

function parseVersion(text) {
  const match = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1).map(Number) : null;
}

function versionAtLeast(actual, minimum) {
  for (let i = 0; i < minimum.length; i += 1) {
    if (actual[i] > minimum[i]) return true;
    if (actual[i] < minimum[i]) return false;
  }
  return true;
}

function showPath(file) {
  const home = process.env.HOME;
  return home && file.startsWith(home) ? `~${file.slice(home.length)}` : file;
}

function driverPath() {
  if (process.env.CUA_DRIVER_BIN) return process.env.CUA_DRIVER_BIN;
  if (process.platform === "darwin" && fs.existsSync(MAC_DRIVER)) return MAC_DRIVER;
  return "cua-driver";
}

function checkNode() {
  const major = Number(process.versions.node.split(".")[0]);
  return major >= 20
    ? { status: "pass", detail: `Node ${process.versions.node}` }
    : { status: "fail", detail: `Node ${process.versions.node}`, fix: "升级到 Node.js 20 或更新版本" };
}

function checkConfig(file) {
  let parsed;
  try {
    parsed = readConfig(file);
  } catch (err) {
    return { status: "fail", detail: err.message, fix: "重新运行 node scripts/setup.mjs" };
  }
  if (!parsed) {
    return {
      status: "fail",
      detail: `${showPath(file)} 不存在`,
      fix: "运行 node scripts/setup.mjs 输入网关地址和 API key",
    };
  }
  const gateway = parsed.gateway && typeof parsed.gateway === "object" ? parsed.gateway : {};
  if (!gateway.baseUrl) {
    return {
      status: "fail",
      detail: `${showPath(file)} 里没有 gateway.baseUrl`,
      fix: "运行 node scripts/setup.mjs 重新配置",
    };
  }
  if (!gateway.apiKey) {
    return { status: "warn", detail: "没有配置 apiKey（如果网关允许匿名访问可以忽略）" };
  }
  if (process.platform !== "win32") {
    const mode = fs.statSync(expandHome(file)).mode & 0o777;
    if (mode & 0o077) {
      return {
        status: "warn",
        detail: `${showPath(file)} 权限是 ${mode.toString(8)}，建议 600`,
        fix: `chmod 600 ${showPath(file)}`,
      };
    }
  }
  return { status: "pass", detail: `${showPath(file)}（${gateway.baseUrl}）` };
}

// 网关配置的来源检查：dsh 会清洗 GW_KEY 一类的环境变量，所以“当前 shell 能用”不等于
// “接入 dsh 后还能用”。这里把最终生效的来源直接摆出来。
function checkGatewaySources(settings) {
  const sources = settings.sources || {};
  const scrub = /KEY|PASSWORD|SECRET|TOKEN/i;
  if (!settings.baseUrl) {
    return {
      status: "fail",
      detail: "没有配置网关地址",
      fix: "运行 node scripts/setup.mjs 写入配置文件；DeepSeek Harness 会清洗 GW_KEY/CUA_CLOUD_API_KEY，不要只依赖环境变量",
    };
  }
  if (!settings.apiKey) {
    return {
      status: "warn",
      detail: `地址来自 ${sources.baseUrl}，但没有 API key（配置文件：${settings.file || "未启用"}）`,
      fix: "把 key 写进配置文件，或在 dsh 条目的 env 块里显式设置；dsh 会清洗 GW_KEY 和 CUA_CLOUD_API_KEY",
    };
  }
  if (scrub.test(sources.apiKey || "")) {
    return {
      status: "warn",
      detail: `key 来自 ${sources.apiKey}；dsh 会丢弃匹配 /KEY|PASSWORD|SECRET|TOKEN/i 的子进程环境变量，接 dsh 时传不进去`,
      fix: "改用 ~/.cua-plugin/config.json，或在 dsh 条目的 env 块里显式设置 GW_KEY",
    };
  }
  return { status: "pass", detail: `地址 ← ${sources.baseUrl}；key ← ${sources.apiKey}；鉴权 ← ${sources.auth}` };
}

function checkDriver() {
  const bin = driverPath();
  let output;
  try {
    output = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 15000 }).trim();
  } catch (err) {
    return {
      status: "fail",
      detail: `找不到可运行的 cua-driver（${bin}）：${err && err.message ? err.message.split("\n")[0] : "unknown error"}`,
      fix: 'macOS: /bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"；然后 cua-driver permissions grant',
    };
  }
  const version = parseVersion(output);
  if (!version) return { status: "warn", detail: `无法解析版本输出：${output}` };
  if (!versionAtLeast(version, MIN_DRIVER)) {
    return {
      status: "fail",
      detail: `cua-driver ${version.join(".")}，需要 ≥ ${MIN_DRIVER.join(".")}`,
      fix: "重新运行官方安装脚本升级到最新版",
    };
  }
  return { status: "pass", detail: `${output}（${bin}）` };
}

function checkPermissions() {
  if (process.platform !== "darwin") return null;
  const bin = driverPath();
  let output;
  try {
    output = execFileSync(bin, ["permissions", "status"], { encoding: "utf8", timeout: 15000 }).trim();
  } catch (err) {
    return {
      status: "warn",
      detail: `无法读取权限状态：${err && err.message ? err.message.split("\n")[0] : "unknown error"}`,
      fix: "运行 cua-driver permissions grant",
    };
  }
  const missing = /(accessibility|screen recording)[^\n]*(off|denied|missing|not granted)/i.test(output);
  if (missing) {
    return { status: "fail", detail: output.replace(/\s+/g, " "), fix: "运行 cua-driver permissions grant，并在系统设置里打开两项开关" };
  }
  return { status: "pass", detail: output.replace(/\s+/g, " ") };
}

async function checkGateway(settings) {
  if (!settings.baseUrl) {
    return {
      status: "fail",
      detail: "没有配置网关地址",
      fix: "运行 node scripts/setup.mjs；dsh 里只设环境变量不够，GW_KEY 会被清洗",
    };
  }
  const model = createModelClient({}, { gateway: settings });
  const checks = [
    ["System 2 (holo)", { target: "holo", messages: [{ role: "user", content: "Reply with OK." }], maxTokens: 1 }],
    ["System 1 (s1)", { target: "s1", messages: [{ role: "user", content: "A. OK\nAnswer: " }], maxTokens: 1 }],
  ];
  const parts = [];
  for (const [label, request] of checks) {
    try {
      const reply = await model.chat({ ...request, maxRetries: 0, timeoutMs: 20000 });
      parts.push(`${label} ${reply.model} ${reply.latencyMs}ms`);
    } catch (err) {
      return {
        status: "fail",
        detail: `${label}: ${err && err.code ? `${err.code}: ` : ""}${err && err.message ? err.message : String(err)}`,
        fix: "检查网关地址、apiKey、鉴权方式（--auth bearer）以及 /holo、/s1 路径",
      };
    }
  }
  return { status: "pass", detail: parts.join("；") };
}

function print(name, result) {
  const label = result.status.toUpperCase().padEnd(4);
  process.stdout.write(`[${label}] ${name}: ${result.detail}\n`);
  if (result.fix) process.stdout.write(`         修复：${result.fix}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const file = expandHome(args.config || configFilePath());
  const results = [];

  results.push(["Node", checkNode()]);
  results.push(["配置", checkConfig(file)]);
  results.push(["cua-driver", checkDriver()]);
  const permissions = checkPermissions();
  if (permissions) results.push(["macOS 权限", permissions]);

  let settings = null;
  try {
    settings = loadGatewaySettings({ deps: { configFile: file } });
    results.push(["网关来源", checkGatewaySources(settings)]);
  } catch (err) {
    results.push(["网关配置", { status: "fail", detail: err.message, fix: "运行 node scripts/setup.mjs" }]);
  }
  if (settings) {
    if (args.offline) {
      results.push(["网关", { status: "warn", detail: "已跳过（--offline）" }]);
    } else {
      results.push(["网关", await checkGateway(settings)]);
    }
  }

  process.stdout.write("\n");
  for (const [name, result] of results) print(name, result);

  const failed = results.filter(([, result]) => result.status === "fail").length;
  process.stdout.write(`\n${failed ? `有 ${failed} 项失败` : "全部通过"}\n`);
  if (failed) process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`cua-plugin doctor: ${err && err.stack ? err.stack : String(err)}\n`);
  process.exit(1);
});