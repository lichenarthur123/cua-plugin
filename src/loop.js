import { createHash } from "node:crypto";
import { lastStateOf } from "./window.js";

const NEEDS_INPUT = new Set([
  "s2_required",
  "low_confidence",
  "ambiguous_choice",
  "model_abstain",
  "model_error",
  "invalid_decision",
  "window_ambiguous",
  "window_not_ready",
  "plan_done_unverified",
  "stalled",
  "busy",
  "client_timeout",
]);
const ELEMENT_VERBS = new Set(["click", "double_click", "right_click", "type", "set_value", "drag"]);
const FAILED = new Set([
  "budget_exhausted",
  "capture_expired",
  "driver_refused",
  "driver_error",
  "api_unavailable",
  "invalid_request",
  "config_invalid",
  "window_not_found",
]);
const UNSUPPORTED = new Set(["unsupported", "no_candidates"]);

export function statusOf(code) {
  if (UNSUPPORTED.has(code)) return "unsupported";
  if (FAILED.has(code)) return "failed";
  if (NEEDS_INPUT.has(code)) return "needs_input";
  return "failed";
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// 客户端单次调用超时（CUA_PLUGIN_CLIENT_TIMEOUT_MS）留一点余量：结果要抢在客户端 abort 之前写回。
const CLIENT_TIMEOUT_RESERVE_MAX = 5000;
const CLIENT_TIMEOUT_RESERVE_MIN = 500;

// 实际任务预算：没声明客户端超时时等于 taskTimeoutMs；声明了就在它之前主动收尾。
export function taskBudget(config = {}) {
  const taskTimeoutMs = Number.isFinite(config.taskTimeoutMs) ? config.taskTimeoutMs : 600000;
  const declared = Number.isFinite(config.clientTimeoutMs) && config.clientTimeoutMs > 0 ? config.clientTimeoutMs : 0;
  if (!declared) return { budgetMs: taskTimeoutMs, source: "task", clientTimeoutMs: 0, taskTimeoutMs };
  const reserve = Math.min(
    CLIENT_TIMEOUT_RESERVE_MAX,
    Math.max(CLIENT_TIMEOUT_RESERVE_MIN, Math.round(declared * 0.1)),
  );
  const budgetMs = Math.min(taskTimeoutMs, Math.max(1000, declared - reserve));
  return {
    budgetMs,
    source: budgetMs < taskTimeoutMs ? "client" : "task",
    clientTimeoutMs: declared,
    taskTimeoutMs,
  };
}

function codeOf(err) {
  return err && typeof err.code === "string" ? err.code : "driver_error";
}

// launch_app 返回的窗口列表里挑最前面的一个；应用名可能是本地化的，所以按 pid/window_id 认
function frontWindow(list) {
  const windows = (Array.isArray(list) ? list : []).filter(
    (w) =>
      w &&
      Number.isInteger(w.window_id) &&
      w.is_on_screen !== false &&
      (!Number.isInteger(w.layer) || w.layer === 0) &&
      w.bounds &&
      w.bounds.width >= 200 &&
      w.bounds.height >= 120,
  );
  return windows.sort((a, b) => (Number(b.z_index) || 0) - (Number(a.z_index) || 0))[0] || null;
}

function summarize(labels) {
  if (!labels.length) return "no action taken";
  return labels.join(" -> ");
}

function choiceLabel(verb, action, element, dragTo) {
  if (verb === "bring_to_front" || verb === "launch_app") return action.app.name;
  if (verb === "scroll") return `scroll ${action.direction}`;
  if (verb === "key") return `press ${[...action.modifiers, action.key].join("+")}`;
  if (verb === "invoke_menu") return `menu ${action.path.join(" > ")}`;
  if (verb === "type") return `type "${clip(action.text, 40)}" into "${element.label}"`;
  if (verb === "set_value") return `set "${element.label}" to "${clip(action.text, 40)}"`;
  if (verb === "drag") return `drag "${element.label}" to "${dragTo.label}"`;
  if (verb === "double_click") return `double-click "${targetLabel(element, action)}"`;
  if (verb === "right_click") return `right-click "${targetLabel(element, action)}"`;
  return targetLabel(element, action);
}

function targetLabel(element, action) {
  const label = element && String(element.label || "").trim();
  if (label) return label;
  const described = action && typeof action.description === "string" ? action.description.trim() : "";
  return described || "icon";
}

// history 用完整动作描述：click 也要带动词，S2 才能从断言里读出做了什么
function actionText(verb, action, element, dragTo) {
  if (verb === "click") return `click "${targetLabel(element, action)}"`;
  if (verb === "bring_to_front" || verb === "launch_app") return `${verb} ${action.app.name}`;
  return choiceLabel(verb, action, element, dragTo);
}

// 同一个指针动作反复执行仍没成功，说明 S2 盯上了一个不生效的目标。
// 滚动也算：滚到没有滚动面的位置会连续 0 变化，不拦住就会一直空转。
// 按键、打字在正常流程里会合法地重复，不统计。
const POINTER_ACTION = /^(?:click|double-click|right-click|drag|scroll) /;
const STALL_ATTEMPTS = 2;
const STALL_FAILS = 1;

export function blockedActions(history) {
  const stats = new Map();
  for (const entry of Array.isArray(history) ? history : []) {
    const action = String((entry && entry.action) || "");
    if (!POINTER_ACTION.test(action)) continue;
    if (entry.assert === "confirmed") {
      stats.delete(action);
      continue;
    }
    const stat = stats.get(action) || { action, attempts: 0, fails: 0 };
    stat.attempts += 1;
    if (entry.assert === "fail") stat.fails += 1;
    stats.set(action, stat);
  }
  return [...stats.values()].filter((stat) => stat.attempts >= STALL_ATTEMPTS && stat.fails >= STALL_FAILS);
}

// 候选将来写进 history 的动作描述，用来和 blockedActions 的键对齐
function candidateActionKey(ctx, candidate) {
  const verb = candidate && candidate.action ? candidate.action : "click";
  const elementOf = (id) => ctx.view.elements.find((el) => (el.id || `el-${el.index}`) === id) || null;
  if (verb === "click") {
    const element = elementOf(candidate.id);
    return element ? actionText("click", candidate, element, null) : null;
  }
  if (verb === "double_click" || verb === "right_click") {
    const element = elementOf(candidate.elementId);
    return element ? actionText(verb, candidate, element, null) : null;
  }
  if (verb === "drag") {
    const from = elementOf(candidate.elementId);
    const to = elementOf(candidate.toElementId);
    return from && to ? actionText("drag", candidate, from, to) : null;
  }
  if (verb === "scroll") return `scroll ${candidate.direction}`;
  return null;
}

function dropBlocked(ctx, candidates, blocked) {
  if (!Array.isArray(candidates) || !blocked.length) return candidates;
  const keys = new Set(blocked.map((entry) => entry.action));
  const kept = candidates.filter((candidate) => !keys.has(candidateActionKey(ctx, candidate)));
  if (kept.length && kept.length !== candidates.length) {
    ctx.event("plan.blocked", { original: candidates.length, kept: kept.length });
  }
  return kept;
}

const RESET = "\x1b[0m";
const COLORS = {
  turn: "\x1b[1;37m",
  observe: "\x1b[36m",
  plan: "\x1b[35m",
  decide: "\x1b[32m",
  action: "\x1b[34m",
  verify: "\x1b[33m",
  history: "\x1b[90m",
  warn: "\x1b[91m",
  error: "\x1b[31m",
  done: "\x1b[2m",
};
// turn 内的固定步骤名，与 (1)…(7) 对应
const STAGES = {
  observe: "observe",
  plan: "plan",
  decide: "s1",
  pick: "pick",
  action: "act",
  verify: "verify",
  history: "history",
};
const STATUS_COLOR = {
  succeeded: "done",
  dry_run: "observe",
  needs_input: "warn",
  failed: "error",
  unsupported: "error",
  cancelled: "warn",
};

function clip(text, max = 90) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// 屏幕进度：只写 stderr（stdout 是 MCP 通道）；TTY 或 FORCE_COLOR 时带颜色
function printer(stream = process.stderr) {
  const force = process.env.FORCE_COLOR;
  const color = force ? force !== "0" : !process.env.NO_COLOR && stream.isTTY === true;
  return (kind, text) => {
    const head = color ? COLORS[kind] || "" : "";
    const tail = color ? RESET : "";
    stream.write(`${head}${text}${tail}\n`);
  };
}

function decisionView(decision, candidates, element) {
  const description = (candidates || []).find((c) => c.id === decision.selectedId);
  return {
    selected_id: decision.selectedId,
    description: description ? description.description : null,
    label: element ? element.label : null,
    role: element ? element.role : null,
    confidence: Number(decision.confidence.toFixed(4)),
    margin: Number(decision.margin.toFixed(4)),
    capture_id: decision.captureId,
    model: decision.model,
    attempts: decision.attempts,
    ...(decision.skipped ? { skipped: true } : {}),
  };
}

function toView(snap) {
  return {
    appName: snap.app.name,
    windowTitle: snap.window.title,
    pid: snap.window.pid,
    windowId: snap.window.windowId,
    captureId: null,
    snapshotId: snap.window.snapshotId,
    elementsComplete: snap.window.elementsComplete,
    truncated: snap.window.truncated,
    windowBounds: snap.window.bounds,
    screenshotWidth: snap.window.screenshotWidth,
    screenshotHeight: snap.window.screenshotHeight,
    screenshotScale: snap.window.screenshotScale,
    observedAt: snap.window.observedAt,
    elements: snap.controls.concat(snap.texts),
  };
}

// 没有可观察窗口时的统一形状：S2 看到空 Accessibility，只能从 Apps 里选应用
function emptyView(extra = {}) {
  return {
    appName: null,
    windowTitle: null,
    pid: null,
    windowId: null,
    captureId: null,
    snapshotId: null,
    elementsComplete: false,
    truncated: false,
    elements: [],
    none: true,
    ...extra,
  };
}

export async function runTask(request, env, options = {}) {
  const ctx = createContext(request, env, options);

  ctx.event("run.start", {
    goal_hash: createHash("sha256").update(String(request.goal)).digest("hex").slice(0, 16),
    goal_chars: request.goal.length,
    execute: request.execute,
    max_steps: request.maxSteps,
    s2: ctx.s2.enabled,
    delivery: ctx.action.deliveryMode || null,
  });

  if (ctx.signal && ctx.signal.aborted) return ctx.cancelled();

  if (request.execute && !ctx.s2.enabled) {
    return ctx.needsInput(
      "s2_required",
      "execute=true requires system 2: completion is verified from the observed window.",
    );
  }

  try {
    for (ctx.turn = 1; ctx.turn <= request.maxSteps; ctx.turn++) {
      if (ctx.signal && ctx.signal.aborted) return ctx.cancelled();
      if (ctx.now() >= ctx.deadline) return ctx.outOfTime();
      const stop = await runTurn(ctx);
      if (stop) return stop;
    }
    return ctx.failed("budget_exhausted", `max_steps=${request.maxSteps} turns reached without confirmation`);
  } catch (err) {
    if (ctx.signal && ctx.signal.aborted) return ctx.cancelled();
    const code = codeOf(err);
    ctx.event("run.error", { code, message: err && err.message });
    // 单次模型/driver 调用的超时也受 deadline 约束：到点了就按预算原因报告，不要伪装成网络错误
    if (ctx.now() >= ctx.deadline) return ctx.outOfTime();
    return ctx.finish(statusOf(code), {
      reason: code,
      message: err && err.message ? err.message : String(err),
      summary: summarize(ctx.labels),
      last_state: ctx.view ? lastStateOf(ctx.view) : null,
    });
  }
}

// 一个 turn：(1) observe → (2) S2 → (3) S1 decide（单候选时跳过）→ (4) action → (5) observe → (6) S1 verify → (7) history
async function runTurn(ctx) {
  ctx.turns += 1;
  ctx.turnHead();
  const before = await observe(ctx, { apps: true, no: 1 }); // (1)
  before.view = ctx.view; // 结构化 verify 要拿动作前的 AX 做对比，ctx.view 下一轮会被覆盖

  const blocked = blockedActions(ctx.history);
  const plan = await planTurn(ctx, before, blocked); // (2)
  if (plan.done) return doneOrReject(ctx, plan);
  if (plan.candidatesEmpty) {
    return ctx.needsInput("no_candidate", plan.reason || "system 2 found no clickable element for this step", null);
  }

  // S1 看不到 history，S2 偶尔把已确认点过的同一目标又列进来；多候选时先剔除，全被剔除则保留原样
  const candidates = dropConfirmed(ctx, plan.candidates);
  // 反复执行仍不成功的指针动作不再交给 S1；候选只剩它时停下，等人工决定
  const fresh = blocked.length ? dropBlocked(ctx, candidates, blocked) : candidates;
  if (blocked.length && Array.isArray(candidates) && candidates.length && !fresh.length) {
    ctx.event("plan.stalled", { blocked: blocked.map((entry) => entry.action) });
    return ctx.needsInput(
      "stalled",
      `repeated action made no progress: ${blocked
        .map((entry) => `${entry.action} (${entry.attempts}x, ${entry.fails} failed)`)
        .join(", ")}`,
    );
  }
  const turnPlan = fresh === plan.candidates ? plan : { ...plan, candidates: fresh };

  const picked =
    (turnPlan.candidates && turnPlan.candidates.length === 1 ? pickOnly(ctx, turnPlan) : null) ||
    (await decideTurn(ctx, turnPlan)); // (3)
  if (picked.stop) return picked.stop;
  if (picked.reobserve) {
    ctx.record(picked.step, "reobserve", "fail");
    return null;
  }

  // (4)(5)(6) 三行先缓冲：act 行尾要等 S1 verify 的结论，输出仍按编号顺序
  ctx.stageBuffer = [];
  try {
    const acted = await executeTurn(ctx, picked); // (4)
    // 动作已经改变了现场，上一轮“完成被打回”的提示不再适用，别让它污染后面的规划
    if (!acted.stale) ctx.note = null;
    if (acted.stale) {
      ctx.flushStages();
      ctx.record(picked.step, `${picked.text} (stale)`, "fail");
      return null;
    }
    if (acted.retargeted) {
      ctx.flushStages();
      ctx.record(picked.step, `${picked.text} (retarget)`, "unverified");
      return null;
    }

    const after = await observe(ctx, { apps: false, no: 5 }); // (5)
    const assert = await verifyTurn(ctx, picked, before, after); // (6)
    annotateActLine(ctx.stageBuffer, assert);
    ctx.flushStages();
    ctx.record(picked.step, picked.text, assert); // (7)
  } finally {
    if (ctx.stageBuffer) ctx.flushStages();
  }

  return null;
}

// act 行尾展示 S1 的判断，而不是 driver 的 effect
function annotateActLine(buffer, verdict) {
  const entry = (buffer || []).find((item) => item.no === 4 && item.kind === "action");
  if (entry) entry.text = `${entry.text} · ${verdict}`;
}

function createContext(request, env, options = {}) {
  const now = env.now || Date.now;
  const started = now();
  const excludedApps = new Set(
    (Array.isArray(env.config.excludeApps) ? env.config.excludeApps : []).map((name) => String(name).toLowerCase()),
  );
  const timeBudget = taskBudget(env.config);
  const ctx = {
    request,
    env,
    config: env.config,
    now,
    started,
    deadline: started + timeBudget.budgetMs,
    budget: timeBudget,
    windowSource: env.window,
    action: env.action,
    s1: env.s1,
    s2: env.s2,
    event: () => {},
    paint: printer(env.stderr || process.stderr),
    turn: 0,
    turns: 0,
    steps: 0,
    doneRejected: 0,
    note: null,
    composed: null,
    retargets: 0,
    history: [],
    labels: [],
    view: null,
    target: request.window || null,
    signal: options.signal || null,
    onEvent: typeof options.onEvent === "function" ? options.onEvent : null,
  };

  // 外部取消与单次调用超时合在一起：模型/驱动拿到的是同一个 signal
  ctx.abortSignal = (timeoutMs) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    if (!ctx.signal) return timeout;
    if (typeof AbortSignal.any === "function") return AbortSignal.any([timeout, ctx.signal]);
    // Node 20.0–20.2 没有 AbortSignal.any
    const controller = new AbortController();
    const abort = () => controller.abort();
    timeout.addEventListener("abort", abort, { once: true });
    ctx.signal.addEventListener("abort", abort, { once: true });
    return controller.signal;
  };

  ctx.isHostApp = (name) => Boolean(name) && excludedApps.has(String(name).toLowerCase());

  // 每个事件带相对开始时间与 turn，便于事后按阶段统计耗时
  ctx.event = (type, fields = {}) => {
    const payload = { turn: ctx.turn || 0, ts: ctx.now() - started, ...fields };
    if (typeof env.log === "function") env.log(type, payload);
    if (ctx.onEvent) {
      try {
        ctx.onEvent(type, payload);
      } catch {
        // 进度回调不能影响任务本身
      }
    }
  };

  // turn 内每一步：编号 + 固定名称，按阶段着色；warn=true 只改颜色，不改编号
  // stageBuffer 非空时先暂存，等 S1 verify 出来后再按原编号顺序输出
  ctx.stageBuffer = null;
  ctx.paintStage = ({ no, kind, text, warn }) => {
    const label = `${no} ${STAGES[kind] || kind}`.padEnd(10);
    ctx.paint(warn ? "warn" : kind, `   ${label} ${text}`);
  };
  ctx.stage = (no, kind, text, warn = false) => {
    const entry = { no, kind, text, warn };
    if (ctx.stageBuffer) ctx.stageBuffer.push(entry);
    else ctx.paintStage(entry);
  };
  ctx.flushStages = () => {
    const buffer = ctx.stageBuffer;
    ctx.stageBuffer = null;
    for (const entry of buffer || []) ctx.paintStage(entry);
  };
  ctx.turnHead = () => ctx.paint("turn", `▸ turn ${ctx.turn}`);

  ctx.finish = (status, fields = {}) => {
    const tail = [status, fields.reason, fields.message].filter(Boolean).join(" · ");
    ctx.paint(STATUS_COLOR[status] || "done", `▸ result  ${clip(tail, 140)}`);
    return {
      status,
      reason: null,
      message: null,
      steps: ctx.steps,
      turns: ctx.turns,
      duration_ms: ctx.now() - started,
      summary: null,
      last_state: null,
      history: ctx.history,
      window:
        ctx.target && Number.isInteger(ctx.target.windowId)
          ? {
              pid: ctx.target.pid,
              windowId: ctx.target.windowId,
              app: ctx.view ? ctx.view.appName : null,
              title: ctx.view ? ctx.view.windowTitle : null,
            }
          : null,
      decision: null,
      model_revision: null,
      ...fields,
    };
  };

  ctx.failed = (code, message, extra = {}) =>
    ctx.finish(statusOf(code), {
      reason: code,
      message,
      ...extra,
      last_state: ctx.view ? lastStateOf(ctx.view) : null,
    });

  ctx.needsInput = (reason, message, decision = null) =>
    ctx.finish("needs_input", {
      reason,
      message,
      decision,
      summary: summarize(ctx.labels),
      last_state: ctx.view ? lastStateOf(ctx.view) : null,
    });

  ctx.cancelled = () =>
    ctx.finish("cancelled", {
      reason: "cancelled",
      message: "task cancelled by the caller",
      summary: summarize(ctx.labels),
      last_state: ctx.view ? lastStateOf(ctx.view) : null,
    });

  // 到时间上限：客户端超时说明还能重划 goal 再来；任务预算用完就是失败。
  ctx.outOfTime = () => {
    if (ctx.budget.source !== "client") return ctx.failed("budget_exhausted", "task time budget exhausted");
    const elapsed = ctx.now() - started;
    return ctx.needsInput(
      "client_timeout",
      `stopped after ${elapsed} ms to answer before the client's per-call timeout ` +
        `(CUA_PLUGIN_CLIENT_TIMEOUT_MS=${ctx.budget.clientTimeoutMs}); ${ctx.turns} turns ran. ` +
        `Raise toolCallTimeoutMs (DeepSeek Harness) above ${ctx.budget.taskTimeoutMs} or split the goal; ` +
        "MCP_TIMEOUT means the client killed the call before this result could be sent.",
    );
  };

  ctx.record = (step, action, assert) => {
    const entry = { turn: ctx.turn, step, action, assert };
    ctx.history.push(entry);
    ctx.labels.push(action);
    ctx.event("history", { turn: entry.turn, step: clip(entry.step, 160), action: entry.action, assert: entry.assert });
    ctx.stage(7, "history", `${clip(action, 46)} -> ${assert}`, assert === "fail");
  };

  return ctx;
}

function budget(ctx, cap) {
  return Math.max(1000, Math.min(cap, ctx.deadline - ctx.now()));
}

async function listApps(ctx) {
  if (typeof ctx.windowSource.listApps !== "function") return [];
  try {
    return await ctx.windowSource.listApps();
  } catch (err) {
    ctx.event("apps.error", { code: codeOf(err), message: err && err.message });
    return [];
  }
}

// (1)/(5)：先截图、再取 AX（driver 的 element_token 绑定最近一次观察），最后拍桌面；空 AX 重试一次
async function observe(ctx, { apps = true, no = 1 } = {}) {
  const list = apps ? await listApps(ctx) : null;
  let shot = await capture(ctx, no);

  if (!ctx.view.none && ctx.view.elements.length === 0) {
    ctx.event("observe.empty", { window: ctx.target && Number.isInteger(ctx.target.windowId) ? ctx.target.windowId : null });
    try {
      if (ctx.target && Number.isInteger(ctx.target.windowId)) await ctx.action.bringToFront(ctx.target);
    } catch (err) {
      ctx.event("front.error", { code: codeOf(err), message: err && err.message });
    }
    shot = await capture(ctx, no);
    // 关掉搜索面板/对话框后，旧窗口可能还在但已经没有 AX：换到同一 app 还活着的另一个窗口
    if (!ctx.view.none && ctx.view.elements.length === 0 && (await siblingWindow(ctx, list))) {
      shot = await capture(ctx, no);
    }
    if (!ctx.view.none && ctx.view.elements.length === 0) {
      throw fail(
        "window_not_ready",
        "target window exposes no accessibility elements (minimized, closed, or on another desktop)",
      );
    }
  }

  return { appshot: shot.appshot, screenshot: shot.screenshot, apps: list };
}

// 目标窗口是弹出来又被关掉的面板时，continue 在没有 AX 的窗口上必然失败。
// 这里只换到同一 app 的另一个已解析窗口，不动用户钉死的 window，也不跨 app。
async function siblingWindow(ctx, list) {
  if (ctx.request.window) return false;
  if (!ctx.target || !Number.isInteger(ctx.target.pid) || ctx.retargets >= MAX_RETARGETS) return false;
  const apps = Array.isArray(list) && list.length ? list : await listApps(ctx);
  const app = apps.find((item) => item && item.pid === ctx.target.pid && Number.isInteger(item.windowId));
  if (!app || app.windowId === ctx.target.windowId) return false;
  ctx.event("retarget", { from: ctx.target.windowId, to: app.windowId, reason: "empty_window" });
  ctx.target = { pid: ctx.target.pid, windowId: app.windowId, title: "", appName: ctx.view ? ctx.view.appName : "" };
  ctx.retargets += 1;
  return true;
}

async function capture(ctx, no = 1) {
  let appshot = null;
  try {
    appshot = await ctx.windowSource.screenshot({ scope: "window", target: ctx.target });
  } catch (err) {
    ctx.event("screenshot.error", { scope: "window", code: codeOf(err), message: err && err.message });
  }

  let snap;
  try {
    snap = await ctx.windowSource.listControls(ctx.target);
  } catch (err) {
    // 用户显式指定了窗口却找不到：直接失败，不要退化成“没有窗口”
    if (codeOf(err) !== "window_not_found" || ctx.request.window) throw err;
    ctx.target = null;
    ctx.view = emptyView();
    let screenshot = null;
    try {
      screenshot = await ctx.windowSource.screenshot({ scope: "desktop" });
    } catch (shotErr) {
      ctx.event("screenshot.error", { scope: "desktop", code: codeOf(shotErr), message: shotErr && shotErr.message });
    }
    ctx.event("observe", {
      snapshot_id: null,
      elements: 0,
      controls: 0,
      appshot: false,
      screenshot: Boolean(screenshot),
      truncated: false,
      elements_complete: false,
      none: true,
    });
    ctx.stage(no, "observe", "(no target window)");
    return { appshot: null, screenshot, none: true };
  }

  ctx.target = { pid: snap.window.pid, windowId: snap.window.windowId };
  ctx.view = toView(snap);
  // 窗口截图与元素同属一个坐标系：S2 要按截图像素坐标描述图标控件
  if (appshot) {
    ctx.view.imageBounds = appshot.bounds || null;
    ctx.view.imageWidth = appshot.width || null;
    ctx.view.imageHeight = appshot.height || null;
  }

  // 没有指定窗口时，宿主应用（agent 自己的窗口）不放进 S2 的观察
  if (!ctx.request.window && ctx.isHostApp(ctx.view.appName)) {
    ctx.event("observe.host", { app: ctx.view.appName, window: ctx.target.windowId });
    ctx.stage(no, "observe", `${ctx.view.appName} · host window skipped`);
    ctx.view = emptyView({ hostApp: ctx.view.appName });
    return { appshot: null, screenshot: null, none: true };
  }

  let screenshot = null;
  try {
    screenshot = await ctx.windowSource.screenshot({ scope: "desktop" });
  } catch (err) {
    ctx.event("screenshot.error", { scope: "desktop", code: codeOf(err), message: err && err.message });
  }

  ctx.event("observe", {
    snapshot_id: ctx.view.snapshotId,
    elements: ctx.view.elements.length,
    controls: snap.controls.length,
    appshot: Boolean(appshot),
    screenshot: Boolean(screenshot),
    truncated: ctx.view.truncated,
    elements_complete: ctx.view.elementsComplete,
  });
  ctx.stage(no, "observe", `${ctx.view.appName} · ${clip(ctx.view.windowTitle, 50)} · ${snap.controls.length} controls`);
  return { appshot, screenshot, none: false };
}

// (2)：S2 拿全量 history 和已失败的指针动作，给出下一步和候选
async function planTurn(ctx, obs, blocked = []) {
  const timeoutMs = budget(ctx, ctx.config.chatTimeoutMs);
  const plan = await ctx.s2.decide({
    task: ctx.request.goal,
    history: ctx.history,
    blocked,
    note: ctx.note || null,
    view: ctx.view,
    apps: obs.apps || [],
    appshot: obs.appshot,
    screenshot: obs.screenshot,
    timeoutMs,
    signal: ctx.abortSignal(timeoutMs),
  });

  ctx.event("plan", {
    done: plan.done,
    step_task: plan.stepTask ? plan.stepTask.slice(0, 160) : null,
    candidates: plan.candidates ? plan.candidates.length : null,
    blocked: blocked.length,
    reason: plan.reason || null,
    degraded: plan.degraded === true,
    focus_restored: plan.focusRestored === true,
  });
  ctx.stage(
    2,
    "plan",
    (plan.done
      ? `done${plan.reason ? ` · ${clip(plan.reason, 60)}` : ""}`
      : `${clip(plan.stepTask || "(no step)")}${plan.candidates ? ` · ${plan.candidates.length} candidates` : ""}`),
  );
  return plan;
}

// S2 说完成：没有窗口时拒绝；完成校验找不到证据时，最多拒绝三次
async function doneOrReject(ctx, plan) {
  if (ctx.view && ctx.view.none) {
    return ctx.needsInput("window_not_ready", "system 2 claimed completion without an observed window");
  }

  // 完成声明必须有屏上证据：model 只允许从这次观察里逐字引用一行，窗口还得是任务点名的那个对象
  if (ctx.s2.enabled && typeof ctx.s2.confirmDone === "function") {
    const timeoutMs = budget(ctx, ctx.config.chatTimeoutMs);
    let check = null;
    try {
      check = await ctx.s2.confirmDone({
        task: ctx.request.goal,
        history: ctx.history,
        view: ctx.view,
        reason: plan.reason,
        timeoutMs,
        signal: ctx.abortSignal(timeoutMs),
      });
    } catch (err) {
      // 校验本身挂了不拦流程：还按原来的完成处理，别把一次网络抖动变成假失败
      ctx.event("plan.check_error", { code: codeOf(err), message: err && err.message });
    }
    if (check && check.complete === true) {
      ctx.event("plan.checked", { evidence: check.evidence, model: check.model || null, latency_ms: check.latencyMs ?? null });
    }
    if (check && check.complete === false) {
      ctx.event("plan.unverified", { reason: plan.reason || null, missing: check.missing || null });
      ctx.stage(2, "plan", `done rejected · ${clip(check.missing || "no evidence on screen", 50)}`, true);
      ctx.doneRejected += 1;
      if (ctx.doneRejected >= 3) {
        return ctx.needsInput(
          "plan_done_unverified",
          `system 2 claimed completion three times without evidence: ${check.missing || "nothing on screen proves it"}`,
        );
      }
      ctx.note = `Your completion claim was rejected: ${check.missing || "the observation does not show the task done."} Do not claim done again until the observation proves it.`;
      return null;
    }
  }

  return ctx.finish("succeeded", {
    reason: null,
    message: plan.reason || "system 2 confirmed the goal",
    summary: summarize(ctx.labels),
    last_state: lastStateOf(ctx.view),
    model_revision: plan.model || null,
  });
}

// (3)：S1 在 S2 的候选闭集里选一个动作；所有守卫都在这里收口
async function decideTurn(ctx, plan) {
  const step = plan.stepTask || ctx.request.goal;
  const captureId = `t${ctx.turn}`;
  ctx.view.captureId = captureId;
  const timeoutMs = budget(ctx, ctx.config.decideTimeoutMs);
  const result = await ctx.s1.decide({
    task: step,
    view: ctx.view,
    candidates: plan.candidates,
    captureId,
    timeoutMs,
    signal: ctx.abortSignal(timeoutMs),
  });
  const decision = result.decision;
  ctx.event("decide", {
    capture_id: captureId,
    kind: decision.kind,
    selected_id: decision.selectedId,
    confidence: decision.kind === "error" ? null : Number(decision.confidence.toFixed(4)),
    margin: decision.kind === "error" ? null : Number(decision.margin.toFixed(4)),
    model: decision.model,
    latency_ms: decision.latencyMs,
    attempts: decision.attempts,
  });
  ctx.stage(
    3,
    "decide",
    decision.kind === "selected"
      ? `${decision.selectedId} ${result.element ? clip(targetLabel(result.element, result.action), 40) : ""} · ${decision.confidence.toFixed(2)}`
      : decision.kind,
  );

  if (decision.kind === "reobserve") return { reobserve: true, step };
  if (decision.kind === "abstain") {
    return { stop: ctx.needsInput("model_abstain", "model abstained: no supplied action is safe", decisionView(decision, result.candidates)) };
  }

  const chosenAction = result.action || null;
  const verb = chosenAction ? chosenAction.action : "click";
  if (decision.kind !== "selected" || (ELEMENT_VERBS.has(verb) && !result.element)) {
    return {
      stop: ctx.needsInput(
        "invalid_decision",
        "selected candidate is not part of this observation",
        decisionView(decision, result.candidates, result.element),
      ),
    };
  }
  if (decision.confidence < ctx.config.minConfidence) {
    return {
      stop: ctx.needsInput(
        "low_confidence",
        `confidence ${decision.confidence.toFixed(3)} < ${ctx.config.minConfidence}`,
        decisionView(decision, result.candidates, result.element),
      ),
    };
  }
  if (decision.margin < ctx.config.minMargin) {
    return {
      stop: ctx.needsInput(
        "ambiguous_choice",
        `margin ${decision.margin.toFixed(3)} < ${ctx.config.minMargin}`,
        decisionView(decision, result.candidates, result.element),
      ),
    };
  }

  const elementOf = (id) => ctx.view.elements.find((el) => (el.id || `el-${el.index}`) === id) || null;
  const dragTo = verb === "drag" ? elementOf(chosenAction.toElementId) : null;
  if (verb === "drag" && (!dragTo || !dragTo.center || !result.element.center)) {
    throw fail("invalid_request", "drag needs two elements with centre points");
  }
  // scroll 的 element 不是被操作对象，而是定向滚轮的落点
  const element =
    verb === "scroll" && !result.element && chosenAction.elementId
      ? elementOf(chosenAction.elementId)
      : result.element;
  const label = choiceLabel(verb, chosenAction, element, dragTo);
  const text = actionText(verb, chosenAction, element, dragTo);

  if (!ctx.request.execute) {
    return {
      stop: ctx.finish("dry_run", {
        reason: null,
        message: "decided but not executed (execute=false)",
        decision: decisionView(decision, result.candidates, result.element),
        summary: "dry run",
        last_state: lastStateOf(ctx.view),
        model_revision: decision.model,
      }),
    };
  }

  return { step, decision, element, action: chosenAction, verb, dragTo, label, text, candidates: result.candidates };
}

// 多候选时剔除 history 里已经 confirmed 点过的同一元素（S1 没有 history，只靠 S2 过滤并不可靠）。
// 只处理 click：返回/翻页这类动作通常单独成候选，数量为 1 时不受影响。
function dropConfirmed(ctx, candidates) {
  if (!Array.isArray(candidates) || candidates.length < 2) return candidates;
  const done = new Set();
  for (const entry of ctx.history) {
    if (entry.assert !== "confirmed") continue;
    const match = /^click "(.+)"$/.exec(entry.action);
    if (match) done.add(match[1]);
  }
  if (!done.size) return candidates;
  const kept = candidates.filter((candidate) => {
    if ((candidate.action || "click") !== "click") return true;
    const el = ctx.view.elements.find((item) => (item.id || `el-${item.index}`) === candidate.id);
    return !el || !done.has(el.label);
  });
  if (!kept.length || kept.length === candidates.length) return candidates;
  ctx.event("plan.filtered", { original: candidates.length, kept: kept.length });
  return kept;
}

// (3) 只有一个候选时没有选择余地：不调 S1，直接把候选解析成动作；解析不了才回退给 S1
function pickOnly(ctx, plan) {
  const step = plan.stepTask || ctx.request.goal;
  const candidate = plan.candidates[0];
  if (!candidate || typeof candidate !== "object") return null;
  const verb = candidate.action || "click";
  const elementOf = (id) => ctx.view.elements.find((el) => (el.id || `el-${el.index}`) === id) || null;
  const element = ELEMENT_VERBS.has(verb)
    ? elementOf(verb === "click" ? candidate.id : candidate.elementId)
    : verb === "scroll" && candidate.elementId
      ? elementOf(candidate.elementId)
      : null;
  if (ELEMENT_VERBS.has(verb) && !element) return null;
  const dragTo = verb === "drag" ? elementOf(candidate.toElementId) : null;
  if (verb === "drag" && (!dragTo || !dragTo.center || !element.center)) return null;

  const captureId = `t${ctx.turn}`;
  ctx.view.captureId = captureId;
  const decision = {
    kind: "selected",
    selectedId: candidate.id,
    confidence: 1,
    margin: 1,
    model: null,
    captureId,
    latencyMs: 0,
    attempts: 0,
    skipped: true,
  };
  const label = choiceLabel(verb, candidate, element, dragTo);
  const text = actionText(verb, candidate, element, dragTo);

  ctx.event("decide", {
    capture_id: captureId,
    kind: "selected",
    selected_id: candidate.id,
    confidence: 1,
    margin: 1,
    model: null,
    latency_ms: 0,
    attempts: 0,
    skipped: true,
  });
  ctx.stage(3, "pick", `${candidate.id} ${clip(label, 40)} · single candidate`);

  if (!ctx.request.execute) {
    return {
      stop: ctx.finish("dry_run", {
        reason: null,
        message: "decided but not executed (execute=false)",
        decision: decisionView(decision, [candidate], element),
        summary: "dry run",
        last_state: lastStateOf(ctx.view),
        model_revision: null,
      }),
    };
  }

  return { step, decision, element, action: candidate, verb, dragTo, label, text, candidates: plan.candidates };
}

// 可见文本快照：scroll 后完全没变说明滚轮没落到任何滚动容器上（例如落在输入框提示文字）。
// 只用来判定“零变化”，不参与其它判断。
function visibleSignature(view) {
  const items = [];
  for (const el of (view && view.elements) || []) {
    if (!el || !el.label || !el.screenCenter) continue;
    items.push(`${el.label}@${Math.round(el.screenCenter.x)},${Math.round(el.screenCenter.y)}`);
  }
  return items.sort().join("|");
}

// 点开一个独立窗口后最多跟几次焦点，防止在两个窗口之间来回打转
const MAX_RETARGETS = 4;

// (4)：执行一次动作；stale token 不抛错，记进 history 后下一 turn 重观察
async function executeTurn(ctx, picked) {
  const { verb, action: chosenAction, element, dragTo, label } = picked;
  const beforeSignature = verb === "scroll" ? visibleSignature(ctx.view) : null;
  picked.beforeSignature = beforeSignature;
  let effect = null;
  try {
    if (verb === "click") effect = await ctx.action.click(ctx.target, element);
    else if (verb === "bring_to_front") effect = await ctx.action.bringToFront(chosenAction.app);
    else if (verb === "launch_app") effect = await ctx.action.launchApp(chosenAction.app);
    else if (verb === "scroll") effect = await ctx.action.scroll(ctx.target, { ...chosenAction, element });
    else if (verb === "double_click") effect = await ctx.action.doubleClick(ctx.target, element);
    else if (verb === "right_click") effect = await ctx.action.rightClick(ctx.target, element);
    else if (verb === "type") effect = await ctx.action.typeText(ctx.target, element, chosenAction.text);
    else if (verb === "set_value") effect = await ctx.action.setValue(ctx.target, element, chosenAction.text);
    else if (verb === "key")
      effect = chosenAction.modifiers.length
        ? await ctx.action.hotkey(ctx.target, [...chosenAction.modifiers, chosenAction.key])
        : await ctx.action.pressKey(ctx.target, chosenAction);
    else if (verb === "drag") effect = await ctx.action.drag(ctx.target, element.center, dragTo.center);
    else if (verb === "invoke_menu") effect = await ctx.action.invokeMenu(ctx.target, chosenAction.path);
    else throw fail("unsupported", `action is not dispatchable: ${verb}`);
  } catch (err) {
    const code = codeOf(err);
    if (code === "stale_element_token" || code === "capture_expired") {
      ctx.event("click.stale", { capture_id: ctx.view.captureId, element: element ? element.index : null, code });
      ctx.stage(4, "action", `stale ${code} · re-observe`, true);
      return { stale: true, label };
    }
    // 点开对话框/搜索面板后，飞书把焦点交给同一 app 的另一个窗口，driver 拒绝把键盘发进旧窗口。
    // 这不是死局：跟着焦点换 target，下一轮在新窗口上重新规划（stale token 同样的处理方式）。
    const moved = code === "driver_error" ? /did not become focused|holds focus/i.exec(String(err.message || "")) : null;
    const focusWindow = moved ? /window_id\s+(\d+)/.exec(String(err.message || "")) : null;
    if (focusWindow && ctx.retargets < MAX_RETARGETS) {
      const windowId = Number(focusWindow[1]);
      const pid = ctx.target && ctx.target.pid;
      if (pid && windowId && windowId !== ctx.target.windowId) {
        try {
          await ctx.windowSource.listControls({ pid, windowId });
          ctx.event("retarget", { from: ctx.target.windowId, to: windowId, verb });
          ctx.stage(4, "action", `${verb} retargeted to window ${windowId}`, true);
          ctx.retargets += 1;
          ctx.target = { pid, windowId, title: "", appName: ctx.view ? ctx.view.appName : "" };
          return { retargeted: true, label };
        } catch {
          // 拿不到那个窗口的 AX：按原错误上报，别把一次真正的失败吞掉
        }
      }
    }
    throw err;
  }

  picked.effect = effect;

  if (verb === "launch_app") {
    const win = effect && frontWindow(effect.windows);
    ctx.target = win ? { pid: win.pid, windowId: win.window_id } : null;
  } else if (verb === "bring_to_front") {
    const app = chosenAction.app;
    ctx.target =
      app && Number.isInteger(app.pid) && Number.isInteger(app.windowId)
        ? { pid: app.pid, windowId: app.windowId }
        : null;
  }

  ctx.steps += 1;
  ctx.event("action", {
    selected_id: picked.decision.selectedId,
    action: verb,
    label,
    role: element ? element.role : null,
    effect: effect && typeof effect.effect === "string" ? effect.effect : null,
    last_state: lastStateOf(ctx.view),
  });
  ctx.stage(4, "action", `${verb} ${clip(label, 40)}`);
  return { stale: false, label, beforeSignature };
}

// verify 的 action 描述：动词 + 目标 + 元素 id + 输入文本，S1 才能看懂做了什么
function verifyAction(picked) {
  const { verb, action, element, dragTo } = picked;
  const base = {
    verb,
    label: element ? targetLabel(element, action) : action && action.app ? action.app.name : null,
    elementId: element ? element.id || `el-${element.index}` : null,
  };
  if (verb === "key") base.label = [...action.modifiers, action.key].join("+");
  else if (verb === "scroll")
    base.label = element
      ? `${action.direction} ${action.amount} in "${element.label}"`
      : `${action.direction} ${action.amount}`;
  else if (verb === "invoke_menu") base.label = action.path.join(" > ");
  else if (verb === "drag" && dragTo) base.label = `${element.label} -> ${dragTo.label}`;
  if ((verb === "type" || verb === "set_value") && action.text) base.text = action.text;
  return base;
}

// app 类动作改变的是桌面层级，目标窗口画面往往一模一样：用 driver 的回执判定，
// 不去问 S1（它会因为“画面没变”给出假 fail，再把整轮拖进 stalled）
function appVerdict(verb, effect) {
  if (!effect) return "unverified";
  if (frontWindow(effect.windows)) return "confirmed"; // launch 的新窗口 / bringToFront 回退成 launch
  if (verb === "launch_app") return "unverified";
  if (effect.activated === true) return "confirmed";
  if (effect.effect === "confirmed") return "confirmed";
  return "unverified";
}

// ---- 结构化后置条件：能从 AX 直接读出来的结论，不问 S1 看截图 ----

function elementIdOf(el) {
  return el ? el.id || `el-${el.index}` : null;
}

function fieldValue(el) {
  const value = el && el.value !== null && el.value !== undefined ? String(el.value) : "";
  return value || String((el && el.label) || "");
}

// type / set_value：字段里到底有没有这段文字，AX 有确定答案
function typedVerdict(picked, beforeView, afterView) {
  if (picked.verb !== "type" && picked.verb !== "set_value") return null;
  const text = String((picked.action && picked.action.text) || "");
  if (!text) return null;
  const id = elementIdOf(picked.element);
  const beforeField = ((beforeView && beforeView.elements) || []).find((el) => elementIdOf(el) === id);
  const afterField = ((afterView && afterView.elements) || []).find((el) => elementIdOf(el) === id);
  if (!afterField) return null;
  // 输入前字段里已经有这段字：结果无法区分“刚写的”和“原来就有”，交回 S1
  if (beforeField && fieldValue(beforeField).includes(text)) return null;
  return fieldValue(afterField).includes(text)
    ? { verdict: "confirmed", code: "field holds the typed text" }
    : { verdict: "fail", code: "field does not hold the typed text" };
}

// 发送类步骤的硬条件：本次运行打进输入框的草稿，点完/回车后原样还在，这一步就没有发生。
// 画面变化可能来自工具栏、附件面板或浮层，不能算成功；最多 unverified。
// 只认“这一趟自己打进去的字”，不去猜窗口里别的输入框，避免误伤搜索框。
function draftSurvivedCap(picked, afterView, composed) {
  if (!composed || !composed.id) return null;
  if (!/send|submit|post|publish|发送|提交/i.test(String(picked.step || ""))) return null;
  if (!["click", "double_click", "key", "hotkey"].includes(picked.verb)) return null;
  const later = ((afterView && afterView.elements) || []).find((el) => elementIdOf(el) === composed.id);
  if (!later) return null;
  return String(later.value || "") === composed.value
    ? `the draft "${String(composed.value).slice(0, 40)}" is still in the composer after ${picked.verb}`
    : null;
}

// (6)：前后两张图交给 S1 判 confirmed/unverified/fail；没有图或调用失败一律 unverified
async function verifyTurn(ctx, picked, before, after) {
  if (picked.verb === "launch_app" || picked.verb === "bring_to_front") {
    const effect = picked.effect || null;
    const verdict = appVerdict(picked.verb, effect);
    ctx.event("verify", {
      verdict,
      source: "driver",
      activated: effect && typeof effect.activated === "boolean" ? effect.activated : null,
      code: effect && typeof effect.code === "string" ? effect.code : null,
    });
    ctx.stage(6, "verify", `${verdict} · app switch (driver)`, verdict !== "confirmed");
    return verdict;
  }
  // 零变化的滚动直接判 fail：S1 看截图往往只能给 unverified，S2 就不知道要换锚点
  if (picked.verb === "scroll" && picked.beforeSignature) {
    const current = visibleSignature(ctx.view);
    if (current && current === picked.beforeSignature) {
      ctx.event("verify", { verdict: "fail", reason: "scroll had no visible effect" });
      ctx.stage(6, "verify", "fail · scroll had no visible effect", true);
      return "fail";
    }
  }
  // 结构化结论优先：AX 能直接读出来的，不再让 S1 看截图猜
  const structural = typedVerdict(picked, before.view, ctx.view);
  if (structural) {
    // 记住这一趟自己打进去的草稿，后面发不出去就能立刻指出来
    if (structural.verdict === "confirmed") {
      const id = elementIdOf(picked.element);
      const field = ((ctx.view && ctx.view.elements) || []).find((el) => elementIdOf(el) === id);
      if (field) ctx.composed = { id, value: String(field.value || "") };
    }
    ctx.event("verify", { verdict: structural.verdict, source: "ax", code: structural.code });
    ctx.stage(6, "verify", `${structural.verdict} · ${structural.code}`, structural.verdict !== "confirmed");
    return structural.verdict;
  }

  const beforeShot = before.appshot || before.screenshot;
  const afterShot = after.appshot || after.screenshot;
  if (!beforeShot || !afterShot) {
    ctx.event("verify", { verdict: "unverified", reason: "screenshot missing" });
    ctx.stage(6, "verify", "unverified · screenshot missing", true);
    return "unverified";
  }

  // verify 只判断“画面有没有变”，两张图统一降到 640 宽，视觉 token 约 220/张
  const dimension = Number.isFinite(ctx.config.verifyImageDimension) ? ctx.config.verifyImageDimension : 640;
  const compact = async (shot) => {
    try {
      return (await ctx.windowSource?.shrink?.(shot, dimension)) || shot;
    } catch {
      return shot;
    }
  };
  const [verifyBefore, verifyAfter] = await Promise.all([compact(beforeShot), compact(afterShot)]);

  const timeoutMs = budget(ctx, ctx.config.decideTimeoutMs);
  try {
    const result = await ctx.s1.verify({
      task: picked.step,
      action: verifyAction(picked),
      before: verifyBefore,
      after: verifyAfter,
      captureId: `v${ctx.turn}`,
      timeoutMs,
      signal: ctx.abortSignal(timeoutMs),
    });
    // 发送类动作的硬证据：草稿还在输入框里，就不能因为“画面变了”判成功
    const cap = draftSurvivedCap(picked, ctx.view, ctx.composed);
    const verdict = cap && result.verdict === "confirmed" ? "unverified" : result.verdict;
    ctx.event("verify", {
      verdict,
      confidence: Number(result.confidence.toFixed(4)),
      margin: Number(result.margin.toFixed(4)),
      model: result.model,
      latency_ms: result.latencyMs,
      attempts: result.attempts,
      image_dim: dimension,
      capped: cap || null,
      reason: result.reason || null,
    });
    ctx.stage(
      6,
      "verify",
      cap && verdict !== result.verdict ? `${verdict} · ${clip(cap, 40)}` : `${verdict} · ${result.confidence.toFixed(2)}`,
      verdict !== "confirmed",
    );
    return verdict;
  } catch (err) {
    ctx.event("verify.error", { code: codeOf(err), message: err && err.message });
    ctx.stage(6, "verify", `unverified · ${codeOf(err)}`, true);
    return "unverified";
  }
}