import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_STDERR = 8192;

const STALE_CODES = new Set(["stale_element_token", "invalidated_snapshot_ids", "element_token_stale"]);
const EXPIRED_CODES = new Set(["capture_expired"]);
const REFUSED_CODES = new Set([
  "background_unavailable",
  "select_menu_would_raise_window",
  "point_outside_window",
  "window_id_not_found",
  "window_owner_pid_mismatch",
]);

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function codeFromText(text) {
  if (typeof text !== "string" || !text) return null;
  const quoted = text.match(/"code"\s*:\s*"([a-z_]+)"/);
  if (quoted) return quoted[1];
  for (const code of [...STALE_CODES, ...EXPIRED_CODES, ...REFUSED_CODES, "accessibility_not_available"]) {
    if (text.includes(code)) return code;
  }
  return null;
}

export function toDriverError(code, message) {
  if (STALE_CODES.has(code)) return fail("stale_element_token", message || "element token is stale");
  if (EXPIRED_CODES.has(code)) return fail("capture_expired", message || "capture expired");
  if (REFUSED_CODES.has(code)) return fail("driver_refused", message || `driver refused: ${code}`);
  if (code === "accessibility_not_available") return fail("unsupported", message || "accessibility tree is not available");
  return fail("driver_error", message || `driver error: ${code || "unknown"}`);
}

export function unwrapToolResult(response) {
  if (!response || typeof response !== "object") throw fail("driver_error", "empty tool response");
  if (response.isError) {
    const text = Array.isArray(response.content)
      ? response.content.filter((part) => part && part.type === "text").map((part) => part.text).join("\n")
      : "";
    const structured = response.structuredContent;
    const code =
      (structured && typeof structured.code === "string" && structured.code) ||
      (structured && structured.error && structured.error.code) ||
      codeFromText(text);
    throw toDriverError(code, text.slice(0, 600) || "tool call failed");
  }
  if (response.structuredContent && typeof response.structuredContent === "object") {
    return response.structuredContent;
  }
  const text = Array.isArray(response.content)
    ? response.content.filter((part) => part && part.type === "text").map((part) => part.text).join("\n")
    : "";
  if (!text) throw fail("driver_error", "tool response has no content");
  try {
    return JSON.parse(text);
  } catch {
    throw fail("driver_error", `tool response is not JSON: ${text.slice(0, 200)}`);
  }
}

export function extractImages(response) {
  if (!response || !Array.isArray(response.content)) return [];
  const images = [];
  for (const part of response.content) {
    if (!part || part.type !== "image" || typeof part.data !== "string" || !part.data) continue;
    images.push({
      mimeType: typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "image/png",
      data: part.data,
    });
  }
  return images;
}

export function createDriverClient({ command, args = [], env = process.env, cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!command) throw fail("config_invalid", "driver command is required");

  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

  let nextId = 1;
  let buffer = "";
  let stderr = "";
  let closed = false;
  const pending = new Map();

  const failAll = (err) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id === undefined || message.id === null) continue;
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(fail("driver_error", `${message.error.message || "rpc error"} (${message.error.code})`));
      } else {
        entry.resolve(message.result);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR);
  });

  child.on("error", (err) => {
    closed = true;
    failAll(fail("driver_error", `cannot start ${command}: ${err.message}`));
  });

  child.on("exit", (code, signal) => {
    closed = true;
    const detail = stderr.trim().slice(-600);
    failAll(fail("driver_error", `driver exited (code=${code}, signal=${signal})${detail ? `: ${detail}` : ""}`));
  });

  function request(method, params = {}, { timeout = timeoutMs } = {}) {
    if (closed) return Promise.reject(fail("driver_error", "driver process is not running"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(fail("driver_error", `driver call timed out: ${method}`));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    if (closed) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  return {
    request,
    notify,
    async initialize() {
      const result = await request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "cua-plugin", version: "0.1.0" },
      });
      notify("notifications/initialized");
      return result;
    },
    async callTool(name, toolArgs, options) {
      const response = await request("tools/call", { name, arguments: toolArgs }, options);
      return unwrapToolResult(response);
    },
    async callToolWithMedia(name, toolArgs, options) {
      const response = await request("tools/call", { name, arguments: toolArgs }, options);
      return { data: unwrapToolResult(response), images: extractImages(response) };
    },
    stderrTail() {
      return stderr;
    },
    close() {
      closed = true;
      try {
        child.stdin.end();
      } catch {
        // already gone
      }
      if (!child.killed) child.kill();
    },
  };
}

const DELIVERY_MODES = new Set(["background", "foreground"]);

function resolveDeliveryMode(explicit) {
  const raw = explicit || process.env.CUA_PLUGIN_DELIVERY || "background";
  const mode = String(raw).trim().toLowerCase();
  if (!DELIVERY_MODES.has(mode)) {
    throw fail("config_invalid", `delivery mode must be background or foreground, got ${raw}`);
  }
  return mode;
}

export function createAction({ client, deliveryMode } = {}) {
  const delivery = resolveDeliveryMode(deliveryMode);
  const windowTarget = (target) => ({ kind: "window", pid: target.pid, window_id: target.windowId });
  const launch = (app) =>
    client.callTool("launch_app", app.bundleId ? { bundle_id: app.bundleId } : { name: app.name });

  return {
    deliveryMode: delivery,

    async click(target, element) {
      const result = await client.callTool("click", {
        target: windowTarget(target),
        element_token: element.token,
        delivery_mode: delivery,
      });
      if (result && result.effect === "refused") {
        throw fail("driver_refused", result.summary || result.hint || "click was refused");
      }
      return result;
    },

    async scroll(target, { direction, by = "line", amount = by === "page" ? 1 : 10, element = null }) {
      const args = {
        target: windowTarget(target),
        direction,
        amount,
        by,
        delivery_mode: delivery,
      };
      // 有锚点就走定向滚轮（落点在该元素上），否则 driver 只能按键滚焦点所在的容器
      if (element && element.token) args.element_token = element.token;
      return client.callTool("scroll", args);
    },

    async bringToFront(app) {
      const args = { pid: app.pid };
      if (Number.isInteger(app.windowId)) args.window_id = app.windowId;
      try {
        return await client.callTool("bring_to_front", args);
      } catch (err) {
        const message = String(err && err.message);
        // 进程还在但没有顶层窗口：driver 拒绝激活，改用 launch 让它开一个新窗
        if (/no eligible top-level windows/i.test(message)) return launch(app);
        // 同一个 pid 有多个顶层窗口时 driver 要求显式 window_id：挑最前面的那个再试一次
        if (Number.isInteger(args.window_id) || !/more than one eligible/i.test(message)) throw err;
        const list = await client.callTool("list_windows", { pid: app.pid });
        const windows = (Array.isArray(list) ? list : list && Array.isArray(list.windows) ? list.windows : []).filter(
          (w) => w && Number.isInteger(w.window_id) && (!Number.isInteger(w.layer) || w.layer === 0),
        );
        const front = windows.sort((a, b) => (Number(b.z_index) || 0) - (Number(a.z_index) || 0))[0];
        if (!front) throw err;
        return await client.callTool("bring_to_front", { ...args, window_id: front.window_id });
      }
    },

    async launchApp(app) {
      return launch(app);
    },

    async typeText(target, element, text) {
      return client.callTool("type_text", {
        target: windowTarget(target),
        element_token: element.token,
        text,
        delivery_mode: delivery,
      });
    },

    async setValue(target, element, value) {
      return client.callTool("set_value", {
        pid: target.pid,
        window_id: target.windowId,
        element_token: element.token,
        value,
      });
    },

    async pressKey(target, { key, modifiers = [] }) {
      const args = { target: windowTarget(target), key, delivery_mode: delivery };
      if (modifiers.length) args.modifiers = modifiers;
      return client.callTool("press_key", args);
    },

    async hotkey(target, keys) {
      return client.callTool("hotkey", { target: windowTarget(target), keys, delivery_mode: delivery });
    },

    async doubleClick(target, element) {
      return client.callTool("double_click", {
        pid: target.pid,
        window_id: target.windowId,
        element_token: element.token,
        delivery_mode: delivery,
      });
    },

    async rightClick(target, element) {
      return client.callTool("right_click", {
        pid: target.pid,
        window_id: target.windowId,
        element_token: element.token,
        delivery_mode: delivery,
      });
    },

    async drag(target, from, to) {
      return client.callTool("drag", {
        pid: target.pid,
        window_id: target.windowId,
        from_x: from.x,
        from_y: from.y,
        to_x: to.x,
        to_y: to.y,
        delivery_mode: delivery,
      });
    },

    async invokeMenu(target, path) {
      return client.callTool("invoke_menu", { pid: target.pid, window_id: target.windowId, path });
    },
  };
}