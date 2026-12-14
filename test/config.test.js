import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { gatewaySetupHint, loadGatewaySettings } from "../src/config.js";
import { createModelClient } from "../src/model.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempConfig(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cua-plugin-config-"));
  const file = path.join(dir, "config.json");
  if (content !== undefined) fs.writeFileSync(file, JSON.stringify(content));
  return file;
}

test("config: precedence is deps > env > file, and target overrides are kept", () => {
  const file = tempConfig({
    gateway: {
      baseUrl: "https://file.example.test",
      apiKey: "file-key",
      auth: "bearer",
      targets: { holo: { model: "file-holo" } },
    },
  });

  const fromFile = loadGatewaySettings({ env: {}, deps: { configFile: file } });
  assert.equal(fromFile.baseUrl, "https://file.example.test");
  assert.equal(fromFile.apiKey, "file-key");
  assert.equal(fromFile.auth, "bearer");
  assert.equal(fromFile.targets.holo.model, "file-holo");

  const envWins = loadGatewaySettings({
    env: { GATEWAY_BASE_URL: "https://env.example.test", GW_KEY: "env-key" },
    deps: { configFile: file },
  });
  assert.equal(envWins.baseUrl, "https://env.example.test");
  assert.equal(envWins.apiKey, "env-key");
  assert.equal(envWins.auth, "bearer");

  const depsWin = loadGatewaySettings({
    env: { GATEWAY_BASE_URL: "https://env.example.test" },
    deps: { configFile: file, baseUrl: "https://deps.example.test", apiKey: "deps-key", auth: "x-api-key" },
  });
  assert.equal(depsWin.baseUrl, "https://deps.example.test");
  assert.equal(depsWin.apiKey, "deps-key");
  assert.equal(depsWin.auth, "x-api-key");
});

test("config: malformed file is a config_invalid error", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cua-plugin-config-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, "{not json");
  assert.throws(
    () => loadGatewaySettings({ env: {}, deps: { configFile: file } }),
    (err) => err.code === "config_invalid" && /setup\.mjs/.test(err.message),
  );
});

test("config: a non-object gateway section is refused instead of silently ignored", () => {
  const file = tempConfig({ gateway: "https://gw.example.test" });
  assert.throws(
    () => loadGatewaySettings({ env: {}, deps: { configFile: file } }),
    (err) => err.code === "config_invalid" && /"gateway" must be a JSON object/.test(err.message),
  );
});

test("config: flat files, field aliases, BOM and sources are accepted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cua-plugin-config-"));
  const flat = path.join(dir, "flat.json");
  fs.writeFileSync(
    flat,
    `\uFEFF${JSON.stringify({ base_url: "https://flat.example.test/", api_key: "flat-key", authMode: "bearer" })}`,
  );
  const flatSettings = loadGatewaySettings({ env: {}, deps: { configFile: flat } });
  assert.equal(flatSettings.baseUrl, "https://flat.example.test");
  assert.equal(flatSettings.apiKey, "flat-key");
  assert.equal(flatSettings.auth, "bearer");
  assert.equal(flatSettings.fileExists, true);
  assert.deepEqual(flatSettings.sources, {
    baseUrl: `file:${flat}`,
    apiKey: `file:${flat}`,
    auth: `file:${flat}`,
  });

  // gateway 包装里的 url/key 也认；环境变量优先，并在 sources 里点名
  const wrapped = tempConfig({ gateway: { url: "https://wrapped.example.test/", key: "wrapped-key" } });
  const envWins = loadGatewaySettings({
    env: { GATEWAY_BASE_URL: "https://env.example.test", GW_KEY: "env-key" },
    deps: { configFile: wrapped },
  });
  assert.equal(envWins.baseUrl, "https://env.example.test");
  assert.equal(envWins.apiKey, "env-key");
  assert.equal(envWins.sources.baseUrl, "env:GATEWAY_BASE_URL");
  assert.equal(envWins.sources.apiKey, "env:GW_KEY");
  assert.equal(envWins.sources.auth, "default");
});

test("config: the missing-gateway hint names the checked file and the dsh env scrub", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cua-plugin-config-")), "absent.json");
  const settings = loadGatewaySettings({ env: {}, deps: { configFile: file } });
  assert.equal(settings.baseUrl, "");
  assert.equal(settings.fileExists, false);
  const hint = gatewaySetupHint(settings);
  assert.match(hint, /gateway URL is not configured/);
  assert.ok(hint.includes(`${file} (not found)`));
  assert.match(hint, /GATEWAY_BASE_URL \(unset\)/);
  assert.match(hint, /GW_KEY/);
  assert.match(hint, /\/KEY\|PASSWORD\|SECRET\|TOKEN\/i/);
  assert.match(hint, /setup\.mjs/);
});

test("config: a 401 without any key explains dsh env scrubbing", async () => {
  const model = createModelClient(
    {},
    {
      gateway: {
        baseUrl: "https://gw.example.test",
        apiKey: "",
        auth: "x-api-key",
        targets: {},
        file: "/home/u/.cua-plugin/config.json",
        fileExists: false,
        sources: { baseUrl: "env:GATEWAY_BASE_URL", apiKey: null, auth: "default" },
      },
      fetchImpl: async () => ({
        status: 401,
        ok: false,
        headers: { get: () => null },
        text: async () => "unauthorized",
      }),
    },
  );
  await assert.rejects(
    model.chat({ target: "holo", messages: [{ role: "user", content: "hi" }], maxRetries: 0 }),
    (err) =>
      err.code === "config_invalid" &&
      /check the API key/.test(err.message) &&
      /no API key reached the plugin/.test(err.message) &&
      /GW_KEY and CUA_CLOUD_API_KEY are unset/.test(err.message) &&
      /DeepSeek Harness/.test(err.message),
  );
});

test("config: missing gateway URL is reported when the first request runs", async () => {
  const previous = process.env.GATEWAY_BASE_URL;
  delete process.env.GATEWAY_BASE_URL;
  try {
    const model = createModelClient({}, { configFile: null, fetchImpl: async () => {
      throw new Error("must not fetch");
    } });
    await assert.rejects(
      model.chat({ target: "holo", messages: [{ role: "user", content: "hi" }] }),
      (err) =>
        err.code === "config_invalid" &&
        /gateway URL is not configured/.test(err.message) &&
        /GATEWAY_BASE_URL/.test(err.message) &&
        /GW_KEY/.test(err.message) &&
        /setup\.mjs/.test(err.message),
    );
  } finally {
    if (previous !== undefined) process.env.GATEWAY_BASE_URL = previous;
  }
});

test("config: auth=bearer sends Authorization and full target url can override baseUrl", async () => {
  const seen = [];
  const model = createModelClient(
    {},
    {
      gateway: {
        baseUrl: "https://ignored.example.test",
        apiKey: "secret",
        auth: "bearer",
        targets: { holo: { url: "https://custom.example.test/v1/chat/completions", model: "custom" } },
      },
      fetchImpl: async (url, init) => {
        seen.push({ url, headers: init.headers });
        return {
          status: 200,
          ok: true,
          headers: { get: () => null },
          text: async () => JSON.stringify({ model: "custom", choices: [{ message: { content: "OK" } }] }),
        };
      },
    },
  );
  await model.chat({ target: "holo", messages: [{ role: "user", content: "hi" }] });
  assert.equal(seen[0].url, "https://custom.example.test/v1/chat/completions");
  assert.equal(seen[0].headers.Authorization, "Bearer secret");
  assert.equal("X-Api-Key" in seen[0].headers, false);
});

test("setup: writes a 0600 config from flags and preserves unrelated keys", () => {
  const file = tempConfig({ driver: { bin: "custom-driver" }, gateway: { targets: { holo: { model: "m" } } } });
  const result = spawnSync(
    process.execPath,
    ["scripts/setup.mjs", "--url", "https://gw.example.test/", "--key", "k-123456", "--auth", "bearer", "--config", file],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(written.gateway.baseUrl, "https://gw.example.test");
  assert.equal(written.gateway.apiKey, "k-123456");
  assert.equal(written.gateway.auth, "bearer");
  assert.equal(written.gateway.targets.holo.model, "m");
  assert.deepEqual(written.driver, { bin: "custom-driver" });
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

test("setup: refuses invalid urls and missing values in non-interactive mode", () => {
  const file = tempConfig();
  const missing = spawnSync(process.execPath, ["scripts/setup.mjs", "--config", file], {
    cwd: ROOT,
    encoding: "utf8",
    input: "",
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--url/);

  const invalid = spawnSync(
    process.execPath,
    ["scripts/setup.mjs", "--url", "ftp://x", "--key", "k", "--config", file],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /http/);
});