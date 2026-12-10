import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { PassThrough } from "node:stream";

import { createServer } from "../src/mcp.js";
import { createRuntime } from "../src/index.js";
import { createCalculatorDriver, createScriptedModel, testConfig } from "./fakes.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP = path.join(ROOT, "src", "mcp.js");

function lineReader(stream) {
  const messages = [];
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) messages.push(JSON.parse(line));
    }
  });
  return messages;
}

async function waitFor(predicate, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = predicate();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for an MCP message");
}

function startChild() {
  const child = spawn(process.execPath, [MCP], {
    cwd: ROOT,
    env: {
      ...process.env,
      CUA_DRIVER_BIN: "/nonexistent/cua-driver",
      CUA_PLUGIN_LOG_PATH: "off",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages = lineReader(child.stdout);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  return { child, messages, send, stderr: () => stderr };
}

test("mcp stdio: a spawned server speaks initialize, tools/list and tools/call", async () => {
  const server = startChild();
  try {
    server.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
    const init = await waitFor(() => server.messages.find((message) => message.id === 1));
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "cua-plugin");
    assert.equal(init.result.capabilities.tools.listChanged, false);

    server.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const list = await waitFor(() => server.messages.find((message) => message.id === 2));
    assert.equal(list.result.tools.length, 1);
    assert.equal(list.result.tools[0].name, "cua_run");
    assert.ok(list.result.tools[0].outputSchema.properties.status);
    assert.ok(list.result.tools[0].outputSchema.properties.reason);

    server.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "cua_run", arguments: { goal: "g", execute: false } },
    });
    const call = await waitFor(() => server.messages.find((message) => message.id === 3));
    assert.equal(call.result.isError, true);
    assert.equal(call.result.structuredContent.status, "failed");
    assert.equal(typeof call.result.structuredContent.reason, "string");
    assert.match(call.result.structuredContent.conclusion, /^failed: /);

    const exited = new Promise((resolve) => server.child.once("exit", (code) => resolve(code)));
    server.child.stdin.end();
    assert.equal(await exited, 0);
  } finally {
    server.child.kill();
  }
});

test("mcp stdio: cancellation ends the call and stops later progress", async () => {
  const runtime = await createRuntime(testConfig({ s2Available: true, maxSteps: 5 }), {
    client: createCalculatorDriver(),
    model: createScriptedModel({ labels: [] }),
    s2: {
      enabled: true,
      decide({ signal }) {
        return new Promise((resolve, reject) => {
          const abort = () => reject(Object.assign(new Error("aborted"), { code: "cancelled" }));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      },
    },
  });
  runtime.stderr = { isTTY: false, write() {} };

  const server = createServer({
    env: { CUA_PLUGIN_LOG_PATH: "off" },
    runtimeFactory: async () => runtime,
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = lineReader(output);
  const served = server.serve(input, output);
  const send = (message) => input.write(`${JSON.stringify(message)}\n`);

  try {
    send({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "cua_run", arguments: { goal: "g", execute: true }, _meta: { progressToken: "p" } },
    });
    await waitFor(() => messages.find((message) => message.method === "notifications/progress"));

    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 10, reason: "test" } });
    const answer = await waitFor(() => messages.find((message) => message.id === 10));
    assert.equal(answer.result.isError, true);
    assert.equal(answer.result.structuredContent.status, "cancelled");
    assert.equal(answer.result.structuredContent.reason, "cancelled");

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      messages.some((message) => message.method === "notifications/progress" && message.params.progress > 0),
      false,
    );

    input.end();
    await served;
  } finally {
    input.destroy();
    await server.close();
  }
});

test("mcp stdio: a dry-run goes through the full serve path", async () => {
  const runtime = await createRuntime(testConfig({ s2Available: true, maxSteps: 5 }), {
    client: createCalculatorDriver(),
    model: createScriptedModel({ labels: [] }),
    s2: {
      enabled: true,
      async decide() {
        return {
          done: false,
          stepTask: 'Click the "6" button.',
          candidates: [{ action: "click", id: "el-11", description: 'Click the "6" button.' }],
        };
      },
    },
  });
  runtime.stderr = { isTTY: false, write() {} };

  const server = createServer({
    env: { CUA_PLUGIN_LOG_PATH: "off" },
    runtimeFactory: async () => runtime,
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = lineReader(output);
  const served = server.serve(input, output);

  try {
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "cua_run",
          arguments: { goal: "g", window: "Calculator", max_steps: 1, execute: false },
        },
      })}\n`,
    );
    const answer = await waitFor(() => messages.find((message) => message.id === 20));
    assert.equal(answer.result.isError, false);
    assert.equal(answer.result.structuredContent.status, "dry_run");
    assert.equal(answer.result.structuredContent.reason, null);
    assert.equal(answer.result.structuredContent.conclusion, 'dry_run: would Click the "6" button.');

    input.end();
    await served;
  } finally {
    input.destroy();
    await server.close();
  }
});

test("mcp stdio: an output error ends serve instead of hanging", async () => {
  const server = createServer({
    env: { CUA_PLUGIN_LOG_PATH: "off" },
    runtimeFactory: async () => ({ config: testConfig({ s2Available: false }), close() {} }),
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const served = server.serve(input, output);

  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  output.destroy(new Error("client went away"));

  await Promise.race([
    served,
    new Promise((_, reject) => setTimeout(() => reject(new Error("serve did not end")), 2000)),
  ]);

  input.destroy();
  await server.close();
});