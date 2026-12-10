// ---- 安装配置：~/.cua-plugin/config.json ----
//
// 网关地址和 key 在安装时由用户输入（scripts/setup.mjs），落在这个文件里；
// 环境变量仍然可用，并且优先于文件，方便 CI / MCP 客户端临时覆盖。
//
// 文件形状：
//   {
//     "gateway": {
//       "baseUrl": "https://gateway.example.com",
//       "apiKey": "...",
//       "auth": "x-api-key" | "bearer",
//       "targets": {
//         "holo": { "path": "/holo/v1/chat/completions", "model": "..." },
//         "s1":   { "path": "/s1/v1/chat/completions", "model": "..." },
//         "s1mm": { "path": "/s1/mm/v1/chat/completions", "model": "..." }
//       }
//     }
//   }
//
// targets 可省略；也允许用完整 "url" 代替 "path"。
// 仓库里不保存任何真实地址或密钥。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function expandHome(value) {
  return String(value || "").replace(/^~(?=$|\/)/, os.homedir());
}

export function configFilePath(env = process.env) {
  return expandHome(env.CUA_PLUGIN_CONFIG || path.join(os.homedir(), ".cua-plugin", "config.json"));
}

function configError(message) {
  const err = new Error(message);
  err.code = "config_invalid";
  return err;
}

// 文件不存在返回 null；内容坏了直接抛 config_invalid，避免静默用错配置。
export function readConfig(file = configFilePath()) {
  const target = expandHome(file);
  let text;
  try {
    text = fs.readFileSync(target, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw configError(`cannot read ${target}: ${err && err.message ? err.message : String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw configError(`${target} is not valid JSON; rerun node scripts/setup.mjs`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw configError(`${target} must contain a JSON object; rerun node scripts/setup.mjs`);
  }
  return parsed;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

export function normalizeBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

export function normalizeAuth(value) {
  const auth = firstNonEmpty(value, "x-api-key").toLowerCase();
  if (auth !== "x-api-key" && auth !== "bearer") {
    throw configError(`gateway.auth must be "x-api-key" or "bearer" (got ${JSON.stringify(value)})`);
  }
  return auth;
}

// 优先级：显式 deps > 运行时 config > 环境变量 > 配置文件。
// 安装器只写文件；环境变量留给 CI/客户端覆盖。
export function loadGatewaySettings({ config = {}, deps = {}, env = process.env } = {}) {
  const file = deps.configFile === undefined ? configFilePath(env) : deps.configFile;
  const fileConfig = file === null ? null : readConfig(file);
  const gateway =
    fileConfig && fileConfig.gateway && typeof fileConfig.gateway === "object" && !Array.isArray(fileConfig.gateway)
      ? fileConfig.gateway
      : {};

  const baseUrl = normalizeBaseUrl(
    firstNonEmpty(deps.baseUrl, config.baseUrl, env.GATEWAY_BASE_URL, gateway.baseUrl),
  );
  const apiKey = firstNonEmpty(
    deps.apiKey,
    config.apiKey,
    env.GW_KEY,
    env.CUA_CLOUD_API_KEY,
    gateway.apiKey,
  );
  const auth = normalizeAuth(firstNonEmpty(deps.auth, config.auth, env.CUA_PLUGIN_GATEWAY_AUTH, gateway.auth));
  const targets =
    gateway.targets && typeof gateway.targets === "object" && !Array.isArray(gateway.targets)
      ? gateway.targets
      : {};

  return { baseUrl, apiKey, auth, targets, file: file === null ? null : expandHome(file) };
}