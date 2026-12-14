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
// 为了少让用户猜字段名，gateway 里也接受 base_url / baseURL / url、api_key / key、
// authMode；没有 gateway 包装时直接把这些键写在顶层也可以。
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

// dsh 清洗子进程环境：变量名命中这个正则的不会传给插件。GW_KEY / CUA_CLOUD_API_KEY 都会命中。
export const DSH_ENV_SCRUB_NOTE =
  "DeepSeek Harness (dsh) strips subprocess environment variables matching /KEY|PASSWORD|SECRET|TOKEN/i, " +
  "so GW_KEY and CUA_CLOUD_API_KEY never reach the plugin; put the key in the config file or set it in the " +
  "dsh entry's env block.";

export const ENV_SCRUB = /KEY|PASSWORD|SECRET|TOKEN/i;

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
    // Windows 编辑器常留 BOM，JSON.parse 会直接失败
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw configError(`${target} is not valid JSON; rerun node scripts/setup.mjs`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw configError(`${target} must contain a JSON object; rerun node scripts/setup.mjs`);
  }
  return parsed;
}

function textValue(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function firstSource(entries) {
  for (const [value, source] of entries) {
    const text = textValue(value);
    if (text) return { value: text, source };
  }
  return { value: "", source: null };
}

function pickField(object, names) {
  for (const name of names) {
    const text = textValue(object ? object[name] : undefined);
    if (text) return text;
  }
  return "";
}

// gateway 段可以是 { gateway: {...} }，也可以直接平铺在顶层。
// 声明了 gateway 却不是对象时直接报错，避免静默忽略。
function gatewaySection(fileConfig, label) {
  if (!fileConfig) return {};
  const gateway = fileConfig.gateway;
  if (gateway === undefined || gateway === null) return fileConfig;
  if (typeof gateway !== "object" || Array.isArray(gateway)) {
    throw configError(`${label}: "gateway" must be a JSON object; rerun node scripts/setup.mjs`);
  }
  return gateway;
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
// sources 记录每一层最后是谁生效的，错误信息和启动日志靠它说清楚实际配置来源。
export function loadGatewaySettings({ config = {}, deps = {}, env = process.env } = {}) {
  const file = deps.configFile === undefined ? configFilePath(env) : deps.configFile;
  const fileConfig = file === null ? null : readConfig(file);
  const target = file === null ? "config" : expandHome(file);
  const gateway = gatewaySection(fileConfig, target);
  const fileExists = file !== null && fs.existsSync(expandHome(file));
  const fromFile = `file:${expandHome(file)}`;

  const baseUrlSource = firstSource([
    [deps.baseUrl, "deps"],
    [config.baseUrl, "runtime config"],
    [env.GATEWAY_BASE_URL, "env:GATEWAY_BASE_URL"],
    [pickField(gateway, ["baseUrl", "base_url", "baseURL", "url"]), fromFile],
  ]);
  const apiKeySource = firstSource([
    [deps.apiKey, "deps"],
    [config.apiKey, "runtime config"],
    [env.GW_KEY, "env:GW_KEY"],
    [env.CUA_CLOUD_API_KEY, "env:CUA_CLOUD_API_KEY"],
    [pickField(gateway, ["apiKey", "api_key", "key"]), fromFile],
  ]);
  const authSource = firstSource([
    [deps.auth, "deps"],
    [config.auth, "runtime config"],
    [env.CUA_PLUGIN_GATEWAY_AUTH, "env:CUA_PLUGIN_GATEWAY_AUTH"],
    [pickField(gateway, ["auth", "authMode", "auth_mode"]), fromFile],
  ]);
  const targets =
    gateway.targets && typeof gateway.targets === "object" && !Array.isArray(gateway.targets)
      ? gateway.targets
      : {};

  return {
    baseUrl: normalizeBaseUrl(baseUrlSource.value),
    apiKey: apiKeySource.value,
    auth: normalizeAuth(authSource.value),
    targets,
    file: file === null ? null : expandHome(file),
    fileExists,
    sources: {
      baseUrl: baseUrlSource.source,
      apiKey: apiKeySource.source,
      auth: authSource.source || "default",
    },
  };
}

function fileState(settings) {
  if (!settings || settings.file === null || settings.file === undefined) return "config file disabled";
  return `${settings.file}${settings.fileExists === false ? " (not found)" : ""}`;
}

// 缺少网关地址时的完整诊断：查过哪里、当前来源、dsh 清洗环境变量的事实、下一步命令。
export function gatewaySetupHint(settings = loadGatewaySettings()) {
  const sources = (settings && settings.sources) || {};
  const envState = sources.baseUrl ? `set via ${sources.baseUrl}` : "unset";
  return (
    `gateway URL is not configured; checked ${fileState(settings)} and GATEWAY_BASE_URL (${envState}). ` +
    "Run node scripts/setup.mjs to write the config file, or set GATEWAY_BASE_URL. " +
    DSH_ENV_SCRUB_NOTE
  );
}

// 有地址但没有 key：最常见的接入错误。没有 key 时网关通常回 401，单说 "check the API key"
// 解释不了“shell 里明明 export 过 GW_KEY”。
export function gatewayKeyHint(settings = {}) {
  if (settings.apiKey) return "";
  const sources = settings.sources || {};
  const envState =
    sources.apiKey === null || sources.apiKey === undefined ? "GW_KEY and CUA_CLOUD_API_KEY are unset" : `key came from ${sources.apiKey}`;
  return `no API key reached the plugin (${envState}; checked ${fileState(settings)}). ${DSH_ENV_SCRUB_NOTE}`;
}