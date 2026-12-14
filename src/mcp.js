#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { createRuntime, runCua } from "./index.js";
import { statusOf, taskBudget } from "./loop.js";
import {
  DSH_ENV_SCRUB_NOTE,
  ENV_SCRUB,
  gatewayKeyHint,
  gatewaySetupHint,
  loadGatewaySettings,
} from "./config.js";

const USAGE = [
  "cua-plugin: one MCP tool (cua_run) around a cloud System 2 + System 1 executor.",
  "Run src/mcp.js over stdio, or call cua_run from an MCP client.",
  "One task runs at a time per server process; cua_run is synchronous.",
  "Configure the gateway with node scripts/setup.mjs (writes ~/.cua-plugin/config.json), or set GATEWAY_BASE_URL and GW_KEY/CUA_CLOUD_API_KEY in the environment.",
  "Environment also accepts CUA_PLUGIN_CONFIG (config file path), CUA_PLUGIN_GATEWAY_AUTH, CUA_PLUGIN_CLIENT_TIMEOUT_MS, CUA_DRIVER_BIN, CUA_DRIVER_ARGS, CUA_PLUGIN_* tuning knobs.",
].join("\n");

// [环境变量名, 下限, 上限, 是否整数]；只覆盖默认值，缺省时用 index.js 的 DEFAULTS
const KNOBS = {
  minConfidence: ["CUA_PLUGIN_MIN_CONFIDENCE", 0, 1, false],
  minMargin: ["CUA_PLUGIN_MIN_MARGIN", 0, 1, false],
  maxSteps: ["CUA_PLUGIN_MAX_STEPS", 1, 100, true],
  maxElements: ["CUA_PLUGIN_MAX_ELEMENTS", 1, 10000, true],
  desktopMaxDimension: ["CUA_PLUGIN_DESKTOP_MAX_DIM", 0, 4000, true],
  verifyImageDimension: ["CUA_PLUGIN_VERIFY_IMAGE_DIM", 0, 4000, true],
  s2ThinkingBudget: ["CUA_PLUGIN_S2_THINKING_BUDGET", 0, 4000, true],
  taskTimeoutMs: ["CUA_PLUGIN_TASK_TIMEOUT_MS", 1000, 1800000, true],
  clientTimeoutMs: ["CUA_PLUGIN_CLIENT_TIMEOUT_MS", 1000, 3600000, true],
  decideTimeoutMs: ["CUA_PLUGIN_DECIDE_TIMEOUT_MS", 1000, 60000, true],
  chatTimeoutMs: ["CUA_PLUGIN_CHAT_TIMEOUT_MS", 1000, 60000, true],
  driverTimeoutMs: ["CUA_PLUGIN_DRIVER_TIMEOUT_MS", 1000, 120000, true],
};

const PROTOCOL_VERSION = "2024-11-05";
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "cua-plugin", version: "0.1.0" };
// 这些状态在 MCP 层算工具执行失败；needs_input 是“等人工决定”，不算协议错误
const ERROR_STATUSES = new Set(["failed", "unsupported", "cancelled"]);
const RUN_STATUSES = ["succeeded", "dry_run", "needs_input", "failed", "unsupported", "cancelled"];
const RUN_STATUS_SET = new Set(RUN_STATUSES);

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function negotiateVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION;
}

function envOverrides(env) {
  const overrides = {};
  for (const [key, [name, min, max, integer]] of Object.entries(KNOBS)) {
    const raw = env[name];
    if (raw === undefined || raw === "") continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw fail("config_invalid", `${name} must be a number in [${min}, ${max}]`);
    }
    overrides[key] = integer ? Math.trunc(value) : value;
  }
  if (env.CUA_DRIVER_BIN) overrides.driverBin = env.CUA_DRIVER_BIN;
  if (env.CUA_DRIVER_ARGS) overrides.driverArgs = env.CUA_DRIVER_ARGS.split(/\s+/).filter(Boolean);
  if (env.CUA_PLUGIN_S2_THINKING) {
    const value = env.CUA_PLUGIN_S2_THINKING.toLowerCase();
    overrides.s2Thinking = value === "1" || value === "true" || value === "yes";
  }
  // 逗号分隔；设为空字符串表示不排除任何应用
  if (env.CUA_PLUGIN_EXCLUDE_APPS !== undefined) {
    overrides.excludeApps = env.CUA_PLUGIN_EXCLUDE_APPS.split(",").map((name) => name.trim()).filter(Boolean);
  }
  return overrides;
}

function createLog(env) {
  const raw = env.CUA_PLUGIN_LOG_PATH ?? path.join(os.homedir(), ".cua-plugin", "events.jsonl");
  if (!raw || raw === "off") return undefined;
  const logPath = raw.replace(/^~(?=\/)/, os.homedir());
  let ready = false;
  return (type, fields = {}) => {
    try {
      if (!ready) {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        ready = true;
      }
      fs.appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), type, ...fields })}\n`);
    } catch {
      // auditing must never break a run
    }
  };
}

// 启动自检：把“实际生效的配置来源”和 dsh 相关的两个硬约束写到 stderr（stdout 是 MCP 通道）。
// 只报来源，不打印 key 的值。
export function startupNotes(env = process.env) {
  const notes = [];
  let settings = null;
  try {
    settings = loadGatewaySettings({ env });
  } catch (err) {
    notes.push(`config_invalid: ${err && err.message ? err.message : String(err)}`);
  }
  if (settings) {
    const file = settings.file ? `${settings.file}${settings.fileExists ? "" : " (not found)"}` : "(disabled)";
    notes.push(
      `gateway config: file ${file}; baseUrl ${settings.sources.baseUrl || "unset"}; ` +
        `apiKey ${settings.sources.apiKey || "unset"}; auth ${settings.auth}`,
    );
    if (!settings.baseUrl) notes.push(gatewaySetupHint(settings));
    else if (!settings.apiKey) notes.push(gatewayKeyHint(settings));
    else if (ENV_SCRUB.test(settings.sources.apiKey || "")) {
      notes.push(`API key comes from ${settings.sources.apiKey}; ${DSH_ENV_SCRUB_NOTE}`);
    }
  }

  let overrides = {};
  try {
    overrides = envOverrides(env);
  } catch (err) {
    notes.push(`config_invalid: ${err && err.message ? err.message : String(err)}`);
  }
  const budget = taskBudget(overrides);
  if (budget.clientTimeoutMs) {
    notes.push(
      budget.source === "client"
        ? `timeouts: client ${budget.clientTimeoutMs} ms; plugin task budget ${budget.budgetMs} ms; ` +
            "a slow goal returns needs_input/client_timeout before the client kills the call"
        : `timeouts: client ${budget.clientTimeoutMs} ms, task budget ${budget.budgetMs} ms; ` +
            "the task budget wins, the client timeout leaves room",
    );
  } else {
    notes.push(
      `timeouts: task budget ${budget.budgetMs} ms, no client timeout declared; if your MCP client caps a tool call ` +
        "(DeepSeek Harness toolCallTimeoutMs defaults to 60000 ms), set CUA_PLUGIN_CLIENT_TIMEOUT_MS just below " +
        "that or raise the client cap, or a slow goal is killed as MCP_TIMEOUT",
    );
  }
  notes.push("tool name: cua_run (dsh shows it as mcp__<serverName>__cua_run, e.g. mcp__cua__cua_run)");
  return notes;
}

// ---- cua_run：对外的唯一工具 ----

const MAX_TASK_CHARS = 500;
const MAX_PROCESS_LINES = 100;
const MAX_PROCESS_CHARS = 160;
const MAX_CONCLUSION_CHARS = 300;

// 对外只给五样东西：原始任务、状态、原因、过程（每 turn 一行）、最终结论。
// 完整结果仍保留在 index.js / loop.js 里给日志和测试用。
const RUN_RESULT_SCHEMA = {
  type: "object",
  properties: {
    task: { type: "string", description: "The original goal, unchanged (capped at 500 characters)." },
    status: {
      type: "string",
      enum: RUN_STATUSES,
      description:
        "Final run status: succeeded, dry_run, needs_input, failed, unsupported, or cancelled. Branch on it: succeeded → continue with your next goal; needs_input → ask the user or replan; failed/unsupported → inspect reason, then replan or take over.",
    },
    reason: {
      type: ["string", "null"],
      description: "Machine-readable reason code (for example busy, low_confidence, config_invalid); null when none.",
    },
    process: {
      type: "array",
      items: { type: "string" },
      description: "One compact line per executed turn: `<turn>. <action> -> <assert>`.",
    },
    conclusion: { type: "string", description: "Final status and outcome in one sentence (capped at 300 characters)." },
  },
  required: ["task", "status", "reason", "process", "conclusion"],
  additionalProperties: false,
};

export const cuaRunTool = {
  name: "cua_run",
  title: "Run one short computer-use goal",
  description:
    "Execute ONE short computer-use goal on the local desktop, synchronously. A goal is a predictable sequence " +
    "inside one window and may take several internal turns. You choose the goal boundary, and this tool keeps no " +
    "memory between calls, so the boundary decides how much work one call carries.\n\n" +
    "CALLING NAME: this server registers the tool as `cua_run`. Clients that namespace MCP tools (DeepSeek Harness) " +
    "show it as `mcp__<serverName>__cua_run`, for example `mcp__cua__cua_run`; arguments and results are unchanged.\n\n" +
    "WHERE TO DRAW THE BOUNDARY\n" +
    "- One goal: you can list the full action sequence from the current screen and no step changes what comes next " +
    "(form fills, calculations, fixed dialogs, known shortcut chains). Extra calls add latency and round-trips but " +
    "no reliability, so prefer the fewest goals.\n" +
    "- Split: the next action depends on content that appears only after the current one (search results, a link " +
    "with an unknown target, a page you must read before choosing). End the goal there, read status, then send the " +
    "next goal.\n" +
    "- Split before irreversible actions (submit, delete, pay) so the user can approve them.\n\n" +
    "Good goal: \"Fill the signup form with name Ada and email a@b.com, then click Create.\" (one window, " +
    "predictable). Good split: \"Open example.com and search for laptops\" -> read results -> \"Open the first " +
    "result.\" Bad goal: \"Buy the cheapest laptop and pay\" (unknown pages, irreversible). Bad split: one goal per " +
    "keystroke of a calculator.\n\n" +
    "Sizing: set max_steps to the expected action count + 1 (3-10 typical), not 1. 100 is the hard ceiling.\n\n" +
    "TIME BUDGET: one goal may run up to the plugin's task budget (600 s by default). MCP clients often cap each " +
    "tool call (DeepSeek Harness toolCallTimeoutMs defaults to 60 s) and kill it as MCP_TIMEOUT. If your client has " +
    "such a cap, raise it above 600000 ms, or set CUA_PLUGIN_CLIENT_TIMEOUT_MS just below the client cap: the plugin " +
    "then stops itself with status needs_input and reason client_timeout, keeping the progress it made.\n\n" +
    "Each turn observes the window (screenshot + accessibility tree), System 2 plans one action, System 1 picks an " +
    "element, cua-driver performs it, and the result is verified. One task at a time per server process: a " +
    "concurrent call returns `needs_input: busy`.\n\n" +
    "Returns {task, status, reason, process, conclusion}. Branch on status: succeeded -> send the next goal; " +
    "needs_input -> ask the user or change approach; failed/unsupported -> inspect reason, then replan or take " +
    "over. Dry-run by default: pass execute=true for the goal you intend to perform; execute=true requires " +
    "System 2, which checks the completion claim against the observation. Cancel with " +
    "notifications/cancelled; send _meta.progressToken for progress.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      goal: {
        type: "string",
        minLength: 1,
        maxLength: 500,
        description:
          "One short goal for a single window: a predictable sequence of actions (usually 1-10) that does not require new information mid-way. Describe the actions and the end state you expect (1-500 characters). Bundle fixed sequences such as filling a form or running a calculation into one goal; split only where the next step depends on newly displayed content.",
      },
      window: {
        anyOf: [{ type: "string", minLength: 1, maxLength: 200 }, { type: "integer", minimum: 1 }],
        description:
          "Window title, app name, or pid (string or integer). Pass it explicitly for every goal when known. Omit only when the target app is unknown, which lets System 2 pick and launch an application. Ambiguous titles are refused.",
      },
      max_steps: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        default: 100,
        description:
          "Turn budget for this goal; one turn is one action. Set it to the expected action count + 1 (3-10 typical). The schema default of 100 is a ceiling, not a budget. If the goal needs more, stop at a decision boundary and send the next goal instead.",
      },
      execute: {
        type: "boolean",
        default: false,
        description:
          "Actually perform the actions. Default is a dry run. Set true only after you have chosen the goal and intend to execute it.",
      },
    },
    required: ["goal"],
  },
  outputSchema: RUN_RESULT_SCHEMA,
  annotations: {
    title: "Run one short computer-use goal",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
};

function cancelledResult() {
  return { status: "cancelled", reason: "cancelled", message: "task cancelled by the client" };
}

function clip(text, max) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function runStatus(result) {
  const status = result && typeof result.status === "string" ? result.status : "failed";
  return RUN_STATUS_SET.has(status) ? status : "failed";
}

function runReason(result) {
  return result && result.reason ? String(result.reason) : null;
}

function conclusionOf(result, status, reason) {
  const message = result && result.message ? String(result.message) : "";
  const last = result && result.last_state ? String(result.last_state) : "";
  if (status === "succeeded") {
    return clip(`succeeded: ${message || "task completed"}${last ? ` (${last})` : ""}`, MAX_CONCLUSION_CHARS);
  }
  if (status === "dry_run") {
    const description = result && result.decision && result.decision.description;
    const detail = description || (message && !/^decided but not executed/i.test(message) ? message : "");
    return clip(`dry_run: would ${detail || "take no action"}`, MAX_CONCLUSION_CHARS);
  }
  if (status === "needs_input") {
    return clip(`needs_input: ${reason || "input required"}${message ? ` — ${message}` : ""}`, MAX_CONCLUSION_CHARS);
  }
  return clip(`${status}: ${reason || "unknown"}${message ? ` — ${message}` : ""}`, MAX_CONCLUSION_CHARS);
}

export function formatRunResult(result, task = "") {
  const history = Array.isArray(result && result.history) ? result.history : [];
  const status = runStatus(result);
  const reason = runReason(result);
  const process = history.slice(0, MAX_PROCESS_LINES).map((entry) => {
    const turn = entry && entry.turn !== undefined && entry.turn !== null ? entry.turn : "?";
    const action = clip(entry && entry.action, MAX_PROCESS_CHARS) || "(no action)";
    const assert = entry && entry.assert ? String(entry.assert) : "unverified";
    return `${turn}. ${action} -> ${assert}`;
  });
  if (history.length > MAX_PROCESS_LINES) {
    process.push(`... (${history.length - MAX_PROCESS_LINES} more turns omitted)`);
  }
  return {
    task: clip(task, MAX_TASK_CHARS),
    status,
    reason,
    process,
    conclusion: conclusionOf(result, status, reason),
  };
}

function toolResult(payload, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: Boolean(isError),
  };
}

function toolFailure(err, task = "") {
  const code = err && typeof err.code === "string" ? err.code : "driver_error";
  const status = statusOf(code);
  const payload = formatRunResult(
    { status, reason: code, message: err && err.message ? err.message : String(err), history: [] },
    task,
  );
  return toolResult(payload, ERROR_STATUSES.has(status));
}

// 单任务闸门：同一进程同一时间只允许一个 cua_run / observe / act。
// 第二个请求立即返回 busy，而不是排队——调用方可以马上换策略。
export function createRunGate(run, { label = "task" } = {}) {
  if (typeof run !== "function") throw fail("config_invalid", "createRunGate needs a run function");
  let active = null;
  return {
    get active() {
      return active;
    },
    async run(args, context = {}) {
      if (active) {
        throw fail("busy", `another ${label} is running (request ${active.id}); this server runs one task at a time`);
      }
      const token = Symbol("run");
      active = { id: context.id, startedAt: Date.now(), token };
      try {
        return await run(args, context);
      } finally {
        if (active && active.token === token) active = null;
      }
    },
  };
}

// ---- JSON-RPC / MCP 协议层 ----

export function createProtocol({
  run,
  serverInfo = SERVER_INFO,
  notify = () => {},
} = {}) {
  if (typeof run !== "function") throw fail("config_invalid", "createProtocol needs a run function");

  const inflight = new Map();

  const sendProgress = (progressToken, payload) => {
    if (progressToken === undefined || progressToken === null) return;
    try {
      notify({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken, ...payload },
      });
    } catch {
      // progress must never break the task
    }
  };

  const handlers = {
    async initialize(params) {
      const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : null;
      return {
        protocolVersion: negotiateVersion(requested),
        capabilities: { tools: { listChanged: false } },
        serverInfo,
        instructions:
          "You draw the goal boundaries. cua_run runs ONE short, predictable goal per call (usually 1-10 actions) and " +
          "keeps no memory between calls. If you can list the actions before acting and nothing in them changes what " +
          "comes next, send them as one goal — form fill, calculation, fixed dialog, key sequence — and set max_steps " +
          "to actions + 1. Split only where the next step depends on newly displayed content (search results, unknown " +
          "links), and before irreversible actions. Pass window when known. Completion is verified from the observed " +
          "window by System 2, so execute=true requires System 2. Dry-run by default; execute=true to act. Send " +
          "_meta.progressToken for turn progress; send notifications/cancelled to stop.",
      };
    },
    async "tools/list"() {
      return { tools: [cuaRunTool] };
    },
    async "tools/call"(params, context = {}) {
      const name = params && params.name;
      // 有的客户端会把命名空间一起发回来（mcp__cua__cua_run）；只要求最后一段是 cua_run，
      // 避免升级客户端后因为前缀变化整条链路失效。
      const known =
        name === cuaRunTool.name || (typeof name === "string" && name.endsWith(`__${cuaRunTool.name}`));
      if (!known) {
        throw fail(
          "invalid_request",
          `unknown tool: ${String(name)}; this server exposes "${cuaRunTool.name}" ` +
            "(DeepSeek Harness shows it as mcp__<serverName>__cua_run, e.g. mcp__cua__cua_run)",
        );
      }
      const args = params && params.arguments && typeof params.arguments === "object" ? params.arguments : {};

      const controller = new AbortController();
      const requestId = context.id;
      if (requestId !== undefined && requestId !== null) inflight.set(requestId, controller);

      const progressToken = params && params._meta ? params._meta.progressToken : undefined;
      // max_steps is an upper bound, not a known total: only report it when the caller named one.
      const total = Number.isInteger(args.max_steps) ? args.max_steps : null;
      const progressPayload = (payload) => (total === null ? payload : { ...payload, total });
      const onEvent =
        progressToken === undefined || progressToken === null
          ? undefined
          : (type, fields = {}) => {
              if (controller.signal.aborted) return;
              if (type === "run.start") {
                sendProgress(progressToken, progressPayload({ progress: 0, message: "task started" }));
                return;
              }
              if (type !== "history") return;
              const turn = Number(fields.turn) || 0;
              sendProgress(
                progressToken,
                progressPayload({
                  progress: turn,
                  message: fields.action ? `${fields.action} -> ${fields.assert}` : `turn ${turn}`,
                }),
              );
            };

      try {
        const result = await run(args, { id: requestId, signal: controller.signal, onEvent });
        return toolResult(formatRunResult(result, args.goal), ERROR_STATUSES.has(runStatus(result)));
      } catch (err) {
        if (controller.signal.aborted) {
          // Deliberate deviation: MCP asks the receiver not to answer a cancelled
          // request, but a final cancelled result gives clients that still await
          // the call a definite outcome. Documented in MCP.md.
          return toolResult(formatRunResult(cancelledResult(), args.goal), true);
        }
        throw err;
      } finally {
        if (requestId !== undefined && requestId !== null) inflight.delete(requestId);
      }
    },
    ping() {
      return {};
    },
  };

  async function handle(message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
    }
    const { id, method, params } = message;
    const notification = id === undefined || id === null;
    if (typeof method !== "string") {
      return notification ? undefined : { jsonrpc: "2.0", id, error: { code: -32600, message: "invalid request" } };
    }
    if (notification) {
      // MCP 的取消是通知：不发响应，只中断对应的 tools/call
      if (method === "notifications/cancelled") {
        const requestId = params && (params.requestId ?? params.request_id);
        const controller = inflight.get(requestId);
        if (controller) controller.abort(params && params.reason ? params.reason : "cancelled");
      }
      return undefined;
    }
    if (!Object.hasOwn(handlers, method)) {
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
    }
    try {
      const result = await handlers[method](params, { id });
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      if (method === "tools/call") {
        const task = params && params.arguments && typeof params.arguments.goal === "string" ? params.arguments.goal : "";
        return { jsonrpc: "2.0", id, result: toolFailure(err, task) };
      }
      return { jsonrpc: "2.0", id, error: { code: -32603, message: err && err.message ? err.message : "internal error" } };
    }
  }

  function cancelAll(reason = "cancelled") {
    for (const controller of inflight.values()) controller.abort(reason);
  }

  return { handle, handlers, cancelAll };
}

// ---- stdio 传输层 ----

function writeLine(stream, message) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (typeof stream.off === "function") {
        stream.off("drain", finish);
        stream.off("error", finish);
        stream.off("close", finish);
      }
      resolve();
    };
    try {
      const line = `${JSON.stringify(message)}\n`;
      if (typeof stream.once === "function") {
        stream.once("drain", finish);
        // A closed pipe emits 'error'/'close' asynchronously; without these the
        // promise and the serve loop wait for a 'drain' that never comes.
        stream.once("error", finish);
        stream.once("close", finish);
      }
      if (stream.write(line)) finish();
    } catch {
      finish();
    }
  });
}

export function createServer({ env = process.env, runtimeFactory = createRuntime } = {}) {
  if (typeof runtimeFactory !== "function") throw fail("config_invalid", "createServer needs a runtimeFactory function");
  let overrides = {};
  let configError = null;
  try {
    overrides = envOverrides(env);
  } catch (err) {
    configError = err;
  }
  const log = createLog(env);

  let runtimePromise = null;
  const getRuntime = () => {
    if (configError) return Promise.reject(configError);
    if (!runtimePromise) {
      runtimePromise = runtimeFactory(overrides, { log }).catch((err) => {
        runtimePromise = null;
        throw err;
      });
    }
    return runtimePromise;
  };

  const gate = createRunGate(async (args, context = {}) => {
    const runtime = await getRuntime();
    return runCua(args, runtime, { signal: context.signal, onEvent: context.onEvent });
  });

  let writeMessage = () => Promise.resolve();
  const protocol = createProtocol({
    run: gate.run,
    notify: (message) => {
      void writeMessage(message);
    },
  });

  async function serve(input = process.stdin, output = process.stdout) {
    writeMessage = (message) => writeLine(output, message);
    const rl = createInterface({ input, crlfDelay: Infinity });
    const pending = new Set();

    // A dead client is a normal shutdown: stop reading and let in-flight calls abort.
    const stop = () => {
      protocol.cancelAll("output_error");
      rl.close();
    };
    if (typeof output.on === "function") output.on("error", stop);

    for await (const line of rl) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        void writeMessage({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        continue;
      }
      // 控制面（initialize / tools/list / ping）不排队；执行面由 gate 保证单任务
      const task = protocol
        .handle(message)
        .then((response) => (response ? writeMessage(response) : undefined))
        .catch((err) =>
          writeMessage({
            jsonrpc: "2.0",
            id: message && message.id !== undefined ? message.id : null,
            error: { code: -32603, message: err && err.message ? err.message : "internal error" },
          }),
        );
      pending.add(task);
      task.finally(() => pending.delete(task));
    }

    if (typeof output.off === "function") output.off("error", stop);
    protocol.cancelAll("shutdown");
    await Promise.allSettled([...pending]);
    await close();
  }

  let closed = false;
  async function close() {
    protocol.cancelAll("shutdown");
    if (closed) return;
    closed = true;
    if (!runtimePromise) return;
    try {
      const runtime = await runtimePromise;
      if (runtime && typeof runtime.close === "function") runtime.close();
    } catch {
      // runtime never started
    }
    runtimePromise = null;
  }

  return { config: overrides, configError, protocol, serve, close, gate };
}

export async function main() {
  const notes = startupNotes();
  for (const note of notes) process.stderr.write(`cua-plugin: ${note}\n`);
  const server = createServer();
  if (server.configError) process.stderr.write(`${USAGE}\n`);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
  process.stdout.on("error", shutdown);
  await server.serve();
}

const isMain = process.argv[1] && process.argv[1].endsWith("mcp.js");
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`cua-plugin: ${err && err.stack ? err.stack : String(err)}\n`);
    process.exit(1);
  });
}