import { createAction, createDriverClient } from "./action.js";
import { runTask } from "./loop.js";
import { createModelClient } from "./model.js";
import { createS1 } from "./s1.js";
import { createS2 } from "./s2.js";
import { createWindowSource } from "./window.js";

export const DEFAULTS = {
  driverBin: "cua-driver",
  driverArgs: ["mcp"],
  executeDefault: false,
  minConfidence: 0.6,
  minMargin: 0.2,
  maxSteps: 100,
  maxElements: 10000,
  desktopMaxDimension: 1280,
  verifyImageDimension: 640,
  taskTimeoutMs: 600000,
  // MCP 客户端给单次 tool call 的硬超时。>0 时任务预算取 min(taskTimeoutMs, clientTimeoutMs - 余量)，
  // 让插件在客户端掐断之前自己返回可诊断的 client_timeout，而不是被记成 MCP_TIMEOUT。
  clientTimeoutMs: 0,
  decideTimeoutMs: 30000,
  chatTimeoutMs: 30000,
  driverTimeoutMs: 20000,
  s2Available: true,
  s2Thinking: true,
  s2ThinkingBudget: 128,
  s1Revision: "16818868b0cc7813808aae4e87b417657046ab79",
  // 宿主应用：System 2 自动定位目标应用时跳过它们，避免把任务落到 agent 自己的窗口上
  excludeApps: ["Kimi Code", "Cua Driver"],
};

export async function createRuntime(overrides = {}, deps = {}) {
  const config = { ...DEFAULTS, ...overrides };
  const client =
    deps.client ||
    (deps.window && deps.action
      ? null
      : createDriverClient({ command: config.driverBin, args: config.driverArgs, timeoutMs: config.driverTimeoutMs }));
  await client?.initialize?.();

  const model = deps.model || createModelClient(config);
  return {
    config,
    client,
    model,
    window: deps.window || createWindowSource({ client, config }),
    action: deps.action || createAction({ client, deliveryMode: config.delivery }),
    s1: deps.s1 || createS1({ model, config }),
    s2: deps.s2 || createS2({ model, config }),
    log: deps.log,
    close() {
      client?.close?.();
    },
  };
}

export function validateRunRequest(input, config) {
  const bad = (message) => Object.assign(new Error(message), { code: "invalid_request" });
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("arguments must be an object");

  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (!goal || goal.length > 500) throw bad("goal must be 1..500 characters");

  // window 可选：省略时由 System 2 从已安装/运行的应用里挑一个（没在跑就启动它）
  const rawWindow = typeof input.window === "number" ? String(input.window) : input.window;
  if (rawWindow !== undefined && rawWindow !== null && typeof rawWindow !== "string") {
    throw bad("window must be a window title, app name, or pid");
  }
  const window = typeof rawWindow === "string" ? rawWindow.trim() : "";
  if (window.length > 200) throw bad("window must be a window title, app name, or pid");

  if (input.success_text !== undefined) {
    throw bad("success_text was removed: completion is verified by system 2 from the observed window");
  }

  const maxSteps = input.max_steps ?? config.maxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 100) throw bad("max_steps must be an integer in 1..100");

  const execute = input.execute ?? config.executeDefault;
  if (typeof execute !== "boolean") throw bad("execute must be a boolean");

  return { goal, window, maxSteps, execute };
}

export function runCua(input, runtime, options = {}) {
  return runTask(validateRunRequest(input, runtime.config), runtime, options);
}