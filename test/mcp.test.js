import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createProtocol, createRunGate, createServer, cuaRunTool, formatRunResult, startupNotes } from "../src/mcp.js";

function tempConfig(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cua-plugin-mcp-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(content));
  return file;
}

const DRY = { status: "dry_run", steps: 0, turns: 1, reason: null, decision: { label: "6" } };

test("mcp: initialize echoes a valid protocol version", async () => {
  const protocol = createProtocol({ run: async () => DRY });
  const answer = await protocol.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  assert.equal(answer.result.protocolVersion, "2025-06-18");
  assert.equal(answer.result.serverInfo.name, "cua-plugin");
  assert.ok(answer.result.capabilities.tools);

  const fallback = await protocol.handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} });
  assert.equal(fallback.result.protocolVersion, "2024-11-05");
});

test("mcp: tools/list exposes exactly one tool", async () => {
  const protocol = createProtocol({ run: async () => DRY });
  const answer = await protocol.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.equal(answer.result.tools.length, 1);
  assert.equal(answer.result.tools[0].name, "cua_run");
  assert.deepEqual(answer.result.tools[0].inputSchema.required, ["goal"]);
  assert.equal(answer.result.tools[0].inputSchema.properties.success_text, undefined);
  assert.equal(answer.result.tools[0].inputSchema.properties.execute.default, false);
  assert.equal(answer.result.tools[0].inputSchema.properties.max_steps.default, 100);
  assert.deepEqual(answer.result.tools[0].inputSchema.properties.window.anyOf, [
    { type: "string", minLength: 1, maxLength: 200 },
    { type: "integer", minimum: 1 },
  ]);
  assert.deepEqual(answer.result.tools[0].outputSchema.properties.status.enum, [
    "succeeded",
    "dry_run",
    "needs_input",
    "failed",
    "unsupported",
    "cancelled",
  ]);
  assert.match(answer.result.tools[0].description, /mcp__cua__cua_run/);
  assert.match(answer.result.tools[0].description, /toolCallTimeoutMs/);
  assert.match(answer.result.tools[0].description, /CUA_PLUGIN_CLIENT_TIMEOUT_MS/);
});

test("mcp: a namespaced tool name from the client is accepted", async () => {
  const protocol = createProtocol({ run: async () => DRY });
  const answer = await protocol.handle({
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: { name: "mcp__cua__cua_run", arguments: { goal: "g", window: "Calculator" } },
  });
  assert.equal(answer.result.isError, false);
  assert.equal(answer.result.structuredContent.status, "dry_run");
});

test("mcp: startup notes report config sources and the client-timeout setup without leaking the key", () => {
  const secret = "sk-live-do-not-print";
  const file = tempConfig({
    gateway: { baseUrl: "https://gw.example.test", apiKey: secret, auth: "bearer" },
  });
  const text = startupNotes({ CUA_PLUGIN_CONFIG: file, CUA_PLUGIN_LOG_PATH: "off" }).join("\n");
  assert.match(text, /gateway config: file /);
  assert.ok(text.includes(file));
  assert.match(text, new RegExp(`baseUrl file:${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(text, /apiKey file:/);
  assert.match(text, /auth bearer/);
  assert.doesNotMatch(text, new RegExp(secret));
  assert.match(text, /timeouts: task budget 600000 ms/);
  assert.match(text, /CUA_PLUGIN_CLIENT_TIMEOUT_MS/);
  assert.match(text, /tool name: cua_run/);
  assert.match(text, /mcp__cua__cua_run/);
});

test("mcp: startup notes warn that an env-only key will be stripped by dsh", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cua-plugin-mcp-")), "absent.json");
  const text = startupNotes({
    CUA_PLUGIN_CONFIG: file,
    GATEWAY_BASE_URL: "https://gw.example.test",
    GW_KEY: "sk-live-env-secret",
    CUA_PLUGIN_CLIENT_TIMEOUT_MS: "590000",
  }).join("\n");
  assert.match(text, /apiKey env:GW_KEY/);
  assert.match(text, /DeepSeek Harness \(dsh\) strips subprocess environment variables/);
  assert.doesNotMatch(text, /sk-live-env-secret/);
  assert.match(text, /client 590000 ms/);
  assert.match(text, /returns needs_input\/client_timeout/);
});

test("mcp: tools/call returns structured content", async () => {
  const seen = [];
  const protocol = createProtocol({
    run: async (args) => {
      seen.push(args);
      return DRY;
    },
  });
  const answer = await protocol.handle({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "cua_run", arguments: { goal: "g", window: "Calculator", execute: false } },
  });
  assert.equal(answer.result.isError, false);
  assert.deepEqual(answer.result.structuredContent, {
    task: "g",
    status: "dry_run",
    reason: null,
    process: [],
    conclusion: "dry_run: would take no action",
  });
  assert.deepEqual(seen[0], { goal: "g", window: "Calculator", execute: false });
});

test("mcp: unknown tools and failing runs are tool errors, not protocol errors", async () => {
  const protocol = createProtocol({ run: async () => { throw Object.assign(new Error("no key"), { code: "config_invalid" }); } });

  const unknown = await protocol.handle({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "nope", arguments: {} },
  });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.result.structuredContent.status, "failed");
  assert.equal(unknown.result.structuredContent.reason, "invalid_request");
  assert.deepEqual(unknown.result.structuredContent.process, []);
  assert.match(unknown.result.structuredContent.conclusion, /^failed: invalid_request — unknown tool: nope; this server exposes "cua_run"/);
  assert.match(unknown.result.structuredContent.conclusion, /mcp__<serverName>__cua_run/);

  const failed = await protocol.handle({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "cua_run", arguments: { goal: "g", window: "w" } },
  });
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.structuredContent.task, "g");
  assert.equal(failed.result.structuredContent.status, "failed");
  assert.equal(failed.result.structuredContent.reason, "config_invalid");
  assert.match(failed.result.structuredContent.conclusion, /^failed: config_invalid — no key$/);
});

test("mcp: unknown methods and malformed messages are protocol errors", async () => {
  const protocol = createProtocol({ run: async () => DRY });
  const unknown = await protocol.handle({ jsonrpc: "2.0", id: 7, method: "nope" });
  assert.equal(unknown.error.code, -32601);

  // Prototype members are not handlers: `method in handlers` would have accepted these.
  for (const method of ["toString", "constructor", "hasOwnProperty"]) {
    const inherited = await protocol.handle({ jsonrpc: "2.0", id: 8, method });
    assert.equal(inherited.error.code, -32601, method);
  }

  const malformed = await protocol.handle("not an object");
  assert.equal(malformed.error.code, -32600);

  const notification = await protocol.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notification, undefined);
});

test("mcp: a runtime that cannot start is reported through tools/call instead of crashing", async () => {
  const server = createServer({ env: { CUA_DRIVER_BIN: "/nonexistent/cua-driver", CUA_PLUGIN_LOG_PATH: "off" } });
  assert.equal(server.configError, null);
  const init = await server.protocol.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(init.result.serverInfo.name, "cua-plugin");

  const call = await server.protocol.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: cuaRunTool.name, arguments: { goal: "g", window: "Calculator", execute: false } },
  });
  assert.equal(call.result.isError, true);
  assert.equal(call.result.structuredContent.status, "failed");
  assert.equal(call.result.structuredContent.reason, "driver_error");
  assert.match(call.result.structuredContent.conclusion, /^failed: driver_error — /);
  assert.deepEqual(call.result.structuredContent.process, []);
  await server.close();
});

test("mcp: notifications/cancelled aborts an in-flight tools/call", async () => {
  const protocol = createProtocol({
    run: async (args, context) =>
      new Promise((resolve) => {
        context.signal.addEventListener(
          "abort",
          () => resolve({ status: "cancelled", reason: "cancelled", message: "cancelled" }),
          { once: true },
        );
      }),
  });

  const call = protocol.handle({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: cuaRunTool.name, arguments: { goal: "g" } },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const cancelled = await protocol.handle({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 10, reason: "user" },
  });
  assert.equal(cancelled, undefined);

  const answer = await call;
  assert.equal(answer.result.isError, true);
  assert.deepEqual(answer.result.structuredContent, {
    task: "g",
    status: "cancelled",
    reason: "cancelled",
    process: [],
    conclusion: "cancelled: cancelled — cancelled",
  });
});

test("mcp: progress notifications follow run.start and turn history", async () => {
  const sent = [];
  const protocol = createProtocol({
    run: async (args, context) => {
      context.onEvent("run.start", {});
      context.onEvent("history", { turn: 1, action: 'click "6"', assert: "confirmed" });
      context.onEvent("history", { turn: 2, action: 'click "="', assert: "confirmed" });
      return DRY;
    },
    notify: (message) => sent.push(message),
  });

  const answer = await protocol.handle({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: cuaRunTool.name,
      arguments: { goal: "g", max_steps: 5 },
      _meta: { progressToken: "p1" },
    },
  });

  assert.equal(answer.result.isError, false);
  assert.deepEqual(
    sent.map((message) => message.params.progress),
    [0, 1, 2],
  );
  assert.deepEqual(
    sent.map((message) => message.params.total),
    [5, 5, 5],
  );
  assert.equal(sent[0].method, "notifications/progress");
  assert.equal(sent[0].params.progressToken, "p1");
});

test("mcp: only one task runs at a time and the next call gets busy", async () => {
  const gate = createRunGate(async (args) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { ...DRY, goal: args.goal };
  });

  const first = gate.run({ goal: "a" }, { id: 1 });
  await assert.rejects(
    () => gate.run({ goal: "b" }, { id: 2 }),
    (err) => err.code === "busy" && /request 1/.test(err.message),
  );
  assert.equal((await first).goal, "a");

  // 第一个任务结束后闸门重新打开
  assert.equal((await gate.run({ goal: "c" }, { id: 3 })).goal, "c");
});

test("mcp: formatRunResult projects a run down to task, status, reason, process and conclusion", () => {
  const result = formatRunResult(
    {
      status: "succeeded",
      message: "6 x 7 = 42 is on screen",
      last_state: "Calculator showing 42",
      history: [
        { turn: 1, action: 'click "6"', assert: "confirmed" },
        { turn: 2, action: 'click "×"', assert: "confirmed" },
        { turn: 3, action: 'click "7"', assert: "confirmed" },
      ],
    },
    "compute 6 x 7",
  );
  assert.deepEqual(Object.keys(result), ["task", "status", "reason", "process", "conclusion"]);
  assert.equal(result.status, "succeeded");
  assert.equal(result.reason, null);
  assert.deepEqual(result.process, [
    '1. click "6" -> confirmed',
    '2. click "×" -> confirmed',
    '3. click "7" -> confirmed',
  ]);
  assert.equal(result.conclusion, "succeeded: 6 x 7 = 42 is on screen (Calculator showing 42)");
});

test("mcp: formatRunResult caps task, process and conclusion length", () => {
  const history = Array.from({ length: 105 }, (_, i) => ({
    turn: i + 1,
    action: "a".repeat(400),
    assert: "confirmed",
  }));
  const result = formatRunResult(
    { status: "failed", reason: "budget_exhausted", message: "m".repeat(400), history },
    "t".repeat(600),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(result.process.length, 101);
  assert.match(result.process[0], /^1\. a+… -> confirmed$/);
  assert.ok(result.process[0].length < 200);
  assert.equal(result.process[100], "... (5 more turns omitted)");
  assert.equal(result.task.length, 500);
  assert.ok(result.task.endsWith("…"));
  assert.equal(result.conclusion.length, 300);
  assert.ok(result.conclusion.endsWith("…"));
});

test("mcp: dry-run conclusion falls back to a grammatical sentence", () => {
  const missing = formatRunResult(
    { status: "dry_run", message: "decided but not executed (execute=false)", history: [] },
    "g",
  );
  assert.equal(missing.status, "dry_run");
  assert.equal(missing.reason, null);
  assert.equal(missing.conclusion, "dry_run: would take no action");

  const described = formatRunResult(
    { status: "dry_run", decision: { description: 'Click the "6" button.' }, history: [] },
    "g",
  );
  assert.equal(described.conclusion, 'dry_run: would Click the "6" button.');
});

test("mcp: an unknown run status is projected as failed", () => {
  const result = formatRunResult({ status: "weird", reason: "x", history: [] }, "g");
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "x");
  assert.match(result.conclusion, /^failed: x/);
});

test("mcp: progress omits total when max_steps is not supplied", async () => {
  const sent = [];
  const protocol = createProtocol({
    run: async (args, context) => {
      context.onEvent("run.start", {});
      context.onEvent("history", { turn: 1, action: 'click "6"', assert: "confirmed" });
      return DRY;
    },
    notify: (message) => sent.push(message),
  });

  await protocol.handle({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: cuaRunTool.name, arguments: { goal: "g" }, _meta: { progressToken: "p2" } },
  });

  assert.equal(sent.length, 2);
  assert.equal("total" in sent[0].params, false);
  assert.equal("total" in sent[1].params, false);
});

test("mcp: busy is needs_input, not a tool error", async () => {
  const protocol = createProtocol({
    run: async () => {
      throw Object.assign(new Error("another task is running"), { code: "busy" });
    },
  });

  const answer = await protocol.handle({
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: { name: cuaRunTool.name, arguments: { goal: "g" } },
  });

  assert.equal(answer.result.isError, false);
  assert.equal(answer.result.structuredContent.status, "needs_input");
  assert.equal(answer.result.structuredContent.reason, "busy");
  assert.match(answer.result.structuredContent.conclusion, /^needs_input: busy — /);
});

test("mcp: CUA_PLUGIN_EXECUTE_DEFAULT no longer changes the MCP default", async () => {
  const server = createServer({
    env: { CUA_PLUGIN_EXECUTE_DEFAULT: "true", CUA_PLUGIN_LOG_PATH: "off" },
  });
  assert.equal(server.config.executeDefault, undefined);
  assert.equal(cuaRunTool.inputSchema.properties.execute.default, false);
  await server.close();
});

test("mcp: CUA_PLUGIN_CLIENT_TIMEOUT_MS is validated and lands in the runtime config", async () => {
  const server = createServer({
    env: { CUA_PLUGIN_CLIENT_TIMEOUT_MS: "nope", CUA_PLUGIN_LOG_PATH: "off" },
  });
  assert.equal(server.configError.code, "config_invalid");
  assert.match(server.configError.message, /CUA_PLUGIN_CLIENT_TIMEOUT_MS must be a number in \[1000, 3600000\]/);
  const call = await server.protocol.handle({
    jsonrpc: "2.0",
    id: 40,
    method: "tools/call",
    params: { name: cuaRunTool.name, arguments: { goal: "g" } },
  });
  assert.equal(call.result.isError, true);
  assert.equal(call.result.structuredContent.reason, "config_invalid");
  assert.match(call.result.structuredContent.conclusion, /CUA_PLUGIN_CLIENT_TIMEOUT_MS/);
  await server.close();

  const valid = createServer({
    env: { CUA_PLUGIN_CLIENT_TIMEOUT_MS: "590000", CUA_PLUGIN_LOG_PATH: "off" },
  });
  assert.equal(valid.configError, null);
  assert.equal(valid.config.clientTimeoutMs, 590000);
  await valid.close();
});