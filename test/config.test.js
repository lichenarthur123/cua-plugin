import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadGatewaySettings } from "../src/config.js";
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

test("config: missing gateway URL is reported when the first request runs", async () => {
  const previous = process.env.GATEWAY_BASE_URL;
  delete process.env.GATEWAY_BASE_URL;
  try {
    const model = createModelClient({}, { configFile: null, fetchImpl: async () => {
      throw new Error("must not fetch");
    } });
    await assert.rejects(
      model.chat({ target: "holo", messages: [{ role: "user", content: "hi" }] }),
      (err) => err.code === "config_invalid" && /setup\.mjs/.test(err.message),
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