#!/usr/bin/env node
// 安装器：向用户要网关地址和 key，写到 ~/.cua-plugin/config.json（0600）。
// 交互模式直接运行；agent/CI 用参数：
//   node scripts/setup.mjs --url https://gw.example --key-stdin
//   printf '%s' "$KEY" | node scripts/setup.mjs --url https://gw.example --key-stdin
// key 从不回显、不写进仓库。

import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { configFilePath, expandHome, normalizeBaseUrl } from "../src/config.js";

const USAGE = [
  "cua-plugin 安装配置",
  "",
  "用法：",
  "  node scripts/setup.mjs                 # 交互输入网关地址和 API key",
  "  node scripts/setup.mjs --url <url> --key <key>",
  "  printf '%s' \"$KEY\" | node scripts/setup.mjs --url <url> --key-stdin",
  "",
  "参数：",
  "  --url <url>       网关地址，例如 https://gateway.example.com",
  "  --key <key>       API key（会出现在 shell 历史/进程列表里，优先用 --key-stdin）",
  "  --key-stdin       从 stdin 读一行作为 key",
  "  --auth <mode>     鉴权方式：x-api-key（默认）或 bearer",
  "  --config <path>   配置文件路径，默认 $CUA_PLUGIN_CONFIG 或 ~/.cua-plugin/config.json",
  "  --force           已有配置时不确认，直接覆盖",
  "  --check           写完后用一次极小的请求验证网关和 key",
  "  --help            打印本说明",
].join("\n");

function fail(message, code = 2) {
  process.stderr.write(`cua-plugin setup: ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const args = { check: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const [flag, inline] = raw.startsWith("--") && raw.includes("=") ? raw.split(/=(.*)/s, 2) : [raw, undefined];
    const take = () => {
      if (inline !== undefined) return inline;
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) fail(`${flag} needs a value`);
      i += 1;
      return value;
    };
    if (flag === "--url") args.url = take();
    else if (flag === "--key") args.key = take();
    else if (flag === "--auth") args.auth = take();
    else if (flag === "--config") args.config = take();
    else if (flag === "--key-stdin") args.keyStdin = true;
    else if (flag === "--check") args.check = true;
    else if (flag === "--force") args.force = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else fail(`unknown argument: ${raw}\n\n${USAGE}`);
  }
  return args;
}

function validateUrl(raw) {
  const baseUrl = normalizeBaseUrl(raw);
  if (!baseUrl) fail("网关地址不能为空");
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    fail(`不是合法 URL：${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail("网关地址必须是 http:// 或 https://");
  if (parsed.username || parsed.password) fail("网关地址里不要带用户名/密码");
  if (parsed.search || parsed.hash) fail("网关地址里不要带查询参数或锚点");
  if (parsed.protocol === "http:") {
    process.stderr.write("注意：http 是明文传输，截图和页面内容不会加密。能用 https 就用 https。\n");
  }
  return baseUrl;
}

function validateAuth(raw) {
  const auth = String(raw || "").trim().toLowerCase();
  if (!auth) return "";
  if (auth !== "x-api-key" && auth !== "bearer") fail('--auth 只接受 "x-api-key" 或 "bearer"');
  return auth;
}

function readStdinLine() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.on("end", () => {
      const first = Buffer.concat(chunks).toString("utf8").split(/\r?\n/, 1)[0].trim();
      if (!first) reject(new Error("stdin 里没有 key"));
      else resolve(first);
    });
    process.stdin.on("error", reject);
  });
}

function createPrompter() {
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: tty });
  return {
    tty,
    ask(question) {
      return new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())));
    },
    // 隐藏输入：typed characters 不写回终端，回车时只打印换行
    askHidden(question) {
      if (!tty) return this.ask(question);
      return new Promise((resolve) => {
        process.stdout.write(question);
        const original = rl._writeToOutput;
        rl._writeToOutput = (chunk) => {
          if (chunk.includes("\n") || chunk.includes("\r")) process.stdout.write("\n");
        };
        rl.question("", (answer) => {
          rl._writeToOutput = original;
          resolve(answer.trim());
        });
      });
    },
    close() {
      rl.close();
    },
  };
}

function readExisting(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    if (err && err.code === "ENOENT") return {};
    fail(`${file} 已存在但不是合法 JSON；加 --force 覆盖，或先手动修好`);
  }
}

function writeConfig(file, gateway) {
  const existing = readExisting(file);
  const previousGateway =
    existing.gateway && typeof existing.gateway === "object" && !Array.isArray(existing.gateway) ? existing.gateway : {};
  const next = {
    ...existing,
    gateway: { ...previousGateway, ...gateway },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  return next;
}

function maskKey(key) {
  if (!key) return "（未设置）";
  if (key.length <= 8) return "****";
  return `${key.slice(0, 3)}…${key.slice(-2)}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const file = expandHome(args.config || configFilePath());
  const existing = readExisting(file);
  const existingGateway =
    existing.gateway && typeof existing.gateway === "object" && !Array.isArray(existing.gateway) ? existing.gateway : {};
  const auth = validateAuth(args.auth) || validateAuth(existingGateway.auth) || "x-api-key";

  let url = args.url ? validateUrl(args.url) : "";
  let key = args.key ? String(args.key).trim() : "";
  if (args.keyStdin) key = await readStdinLine();
  if (key && /\s/.test(key)) fail("key 里不能包含空白字符");

  const interactive = Boolean(process.stdin.isTTY);
  let prompter = null;
  if (!url || !key) {
    if (!interactive) {
      fail(`非交互模式需要同时提供 --url 和 --key/--key-stdin\n\n${USAGE}`);
    }
    prompter = createPrompter();
    process.stdout.write("cua-plugin 安装配置\n\n");
    if (!url) {
      if (existingGateway.baseUrl) process.stdout.write(`当前网关：${existingGateway.baseUrl}\n`);
      url = validateUrl(await prompter.ask("网关地址（如 https://gateway.example.com）："));
    }
    if (!key) {
      if (existingGateway.apiKey) process.stdout.write(`当前 key：${maskKey(existingGateway.apiKey)}\n`);
      key = await prompter.askHidden("API key（输入不回显）：");
      if (!key) fail("key 不能为空");
    }
  }

  if (fs.existsSync(file) && !args.force && prompter) {
    const answer = await prompter.ask(`\n将更新 ${file}\n继续？[Y/n] `);
    if (answer && !/^y(es)?$/i.test(answer)) {
      process.stdout.write("已取消，未写入。\n");
      return;
    }
  }
  prompter?.close();

  writeConfig(file, { baseUrl: url, apiKey: key, auth });
  process.stdout.write(`\n已写入 ${file}（权限 0600）\n`);
  process.stdout.write(`网关：${url}\n鉴权：${auth}\nkey：${maskKey(key)}\n`);

  if (args.check) {
    const { createModelClient } = await import("../src/model.js");
    const model = createModelClient({}, { baseUrl: url, apiKey: key, auth, configFile: file });
    process.stdout.write("\n验证网关…\n");
    try {
      const reply = await model.chat({
        target: "holo",
        messages: [{ role: "user", content: "Reply with OK." }],
        maxTokens: 1,
        maxRetries: 0,
        timeoutMs: 20000,
      });
      process.stdout.write(`网关可用：${reply.model}，${reply.latencyMs} ms\n`);
    } catch (err) {
      process.stderr.write(
        `验证失败：${err && err.code ? `${err.code}: ` : ""}${err && err.message ? err.message : String(err)}\n`,
      );
      process.stderr.write("配置已保存；可先修地址/key，再运行 node scripts/doctor.mjs\n");
      process.exit(1);
    }
  }

  const mcp = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "mcp.js");
  process.stdout.write(
    [
      "",
      "下一步：",
      "  1. 安装 cua-driver ≥ 0.73.6 并授权（macOS）：",
      '     /bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"',
      "     cua-driver permissions grant",
      "  2. 自检：node scripts/doctor.mjs",
      "  3. 把 MCP 服务注册到你的 agent（绝对路径）：",
      `     {"command":${JSON.stringify(process.execPath)},"args":[${JSON.stringify(mcp)}],"transport":"stdio"}`,
      "",
    ].join("\n"),
  );
}

main().catch((err) => {
  process.stderr.write(`cua-plugin setup: ${err && err.stack ? err.stack : String(err)}\n`);
  process.exit(1);
});