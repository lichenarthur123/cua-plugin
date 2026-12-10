const BUTTONS = ["C", "±", "%", "÷", "7", "8", "9", "×", "4", "5", "6", "−", "1", "2", "3", "+", "0", ".", "="];

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function createCalculatorDriver(options = {}) {
  const pid = options.pid || 4242;
  const windowId = options.windowId || 7001;
  const title = options.title || "Calculator";
  const appName = options.appName || "Calculator";
  let display = options.display || "0";
  let entry = display;
  let pendingOp = null;
  let epoch = 0;
  let staleFailures = options.failClicks || 0;
  const clicks = [];
  const clickArgs = [];
  const actions = [];
  let composerText = options.draft || "";

  function press(label) {
    if (/^[0-9]$/.test(label)) {
      entry = entry === "0" ? label : entry + label;
      display = entry;
      return;
    }
    if (label === ".") {
      if (!entry.includes(".")) entry = `${entry}.`;
      display = entry;
      return;
    }
    if (label === "C") {
      display = "0";
      entry = "0";
      pendingOp = null;
      return;
    }
    if (label === "±") {
      entry = entry.startsWith("-") ? entry.slice(1) : `-${entry}`;
      display = entry;
      return;
    }
    if (label === "%") {
      entry = String(Number(entry) / 100);
      display = entry;
      return;
    }
    if (["+", "−", "×", "÷"].includes(label)) {
      pendingOp = { value: Number(entry), op: label };
      entry = "0";
      return;
    }
    if (label === "=") {
      if (!pendingOp) return;
      const right = Number(entry);
      const left = pendingOp.value;
      let value = right;
      if (pendingOp.op === "+") value = left + right;
      else if (pendingOp.op === "−") value = left - right;
      else if (pendingOp.op === "×") value = left * right;
      else if (pendingOp.op === "÷") value = right === 0 ? NaN : left / right;
      pendingOp = null;
      display = Number.isFinite(value) ? String(Number(value.toFixed(6))) : "Error";
      entry = display === "Error" ? "0" : display;
    }
  }

  const state = (args) => {
    const windows = options.extraWindowId ? [windowId, options.extraWindowId] : [windowId];
    if (args.pid !== pid || !windows.includes(args.window_id)) throw fail("driver_refused", "window mismatch");
    epoch += 1;
    if (options.emptyElements) {
      return {
        app_name: appName,
        window_title: title,
        pid,
        window_id: windowId,
        snapshot_id: `snap-${epoch}`,
        elements: [],
        elements_complete: false,
        truncated: false,
      };
    }
    const elements = [
      {
        element_index: 0,
        role: "static text",
        label: display,
        value: display,
        enabled: true,
        frame: { x: 20, y: 20, w: 340, h: 60 },
        screenshot_frame: { x: 20, y: 20, w: 340, h: 60 },
        depth: 2,
      },
    ];
    BUTTONS.forEach((label, i) => {
      const frame = { x: 20 + (i % 4) * 90, y: 100 + Math.floor(i / 4) * 60, w: 80, h: 50 };
      elements.push({
        element_index: i + 1,
        element_token: `s${epoch}:${i + 1}`,
        role: "push button",
        label,
        enabled: true,
        actions: ["click"],
        frame,
        screenshot_frame: frame,
        depth: 3,
      });
    });
    elements.push({
      element_index: 20,
      role: "text field",
      label: "Display",
      value: display,
      value_description: "read only",
      selected: true,
      enabled: true,
      frame: { x: 20, y: 20, w: 340, h: 60 },
      screenshot_frame: { x: 20, y: 20, w: 340, h: 60 },
      depth: 2,
    });
    elements.push({
      element_index: 21,
      role: "text field",
      label: "Password",
      value: "hunter2",
      is_password: true,
      enabled: true,
      frame: { x: 20, y: 20, w: 340, h: 60 },
      screenshot_frame: { x: 20, y: 20, w: 340, h: 60 },
      depth: 2,
    });
    if (options.composer) {
      elements.push({
        element_index: 50,
        element_token: `s${epoch}:50`,
        role: "text field",
        label: composerText ? composerText.slice(0, 40) : "Message",
        value: composerText,
        enabled: true,
        actions: ["AXPress"],
        frame: { x: 20, y: 340, w: 300, h: 40 },
        screenshot_frame: { x: 20, y: 340, w: 300, h: 40 },
        depth: 3,
      });
    }
    if (options.iconButton) {
      elements.push({
        element_index: 99,
        element_token: `s${epoch}:99`,
        role: "push button",
        label: "",
        enabled: true,
        actions: ["AXPress"],
        frame: { x: 360, y: 400, w: 20, h: 20 },
        screenshot_frame: { x: 360, y: 400, w: 20, h: 20 },
        depth: 3,
      });
    }
    return {
      app_name: appName,
      window_title: title,
      pid,
      window_id: windowId,
      snapshot_id: `snap-${epoch}`,
      elements,
      elements_complete: true,
      truncated: false,
      window_bounds: { x: 0, y: 0, w: 400, h: 420 },
      screenshot_width: 400,
      screenshot_height: 420,
      screenshot_file_path: "/tmp/fake-shot.png",
    };
  };

  const client = {
    calls: [],
    async initialize() {},
    async callTool(name, args = {}) {
      client.calls.push({ name, args });
      if (name === "list_windows") {
        if (args.pid !== undefined && args.pid !== pid) return { windows: [] };
        return {
          windows: [
            {
              pid,
              window_id: windowId,
              title,
              app_name: appName,
              is_on_screen: true,
              z_index: 7,
              bounds: { x: 0, y: 0, width: 400, height: 420 },
            },
          ],
        };
      }
      if (name === "list_apps") {
        return {
          apps: [
            { pid, name: appName, running: true, active: true, bundle_id: "com.apple.calculator" },
            { pid: 9001, name: "Notes", running: true, active: false },
          ],
        };
      }
      if (name === "bring_to_front" || name === "launch_app" || name === "scroll") {
        actions.push({ name, args });
        if (name === "launch_app") {
          if (options.launchResult) return options.launchResult;
          return {
            effect: "confirmed",
            pid,
            windows: [
              {
                pid,
                window_id: windowId,
                app_name: appName,
                title,
                is_on_screen: true,
                layer: 0,
                z_index: 7,
                bounds: { x: 0, y: 0, width: 400, height: 420 },
              },
            ],
          };
        }
        if (name === "bring_to_front" && options.bringToFrontResult) return options.bringToFrontResult;
        return { effect: "confirmed", route: "driver" };
      }
      if (
        name === "type_text" ||
        name === "set_value" ||
        name === "press_key" ||
        name === "hotkey" ||
        name === "double_click" ||
        name === "right_click" ||
        name === "drag" ||
        name === "invoke_menu"
      ) {
        if (args.target && (args.target.kind !== "window" || args.target.pid !== pid)) {
          throw fail("driver_refused", `${name} window target mismatch`);
        }
        if (args.pid !== undefined && args.pid !== pid) throw fail("driver_refused", `${name} pid mismatch`);
        // 复现飞书：点开搜索面板后焦点归另一个窗口，driver 拒绝把键盘发进旧窗口
        if (options.focusErrorOnce && name === "type_text") {
          options.focusErrorOnce = false;
          throw fail(
            "driver_error",
            `type_text failed: exact target window did not become focused for foreground keyboard delivery, so nothing was typed: window_id ${options.extraWindowId} "" of the same app holds focus (an open dialog or panel); act on that window_id, or close it first`,
          );
        }
        actions.push({ name, args });
        // 假输入框：打字进去、回车发送（sendWorks=false 时不发，用来复现“点了发送但草稿还在”）
        const composed = /^s(\d+):(\d+)$/.exec(String(args.element_token || ""));
        if (options.composer && composed && Number(composed[2]) === 50) {
          composerText = name === "set_value" ? String(args.value ?? "") : composerText + String(args.text ?? "");
        }
        if (options.composer && name === "press_key" && args.key === "return" && options.sendWorks !== false) {
          composerText = "";
        }
        return { effect: "confirmed", route: "driver" };
      }
      if (name === "get_window_state") return state(args);
      if (name === "get_desktop_state") {
        return {
          platform: "macos",
          display: "primary",
          screenshot_width: 400,
          screenshot_height: 300,
          screen_width: 400,
          screen_height: 300,
          scale_factor: 1,
          screenshot_mime_type: "image/png",
          capture_id: "desk-1",
        };
      }
      if (name === "click") {
        if (!args.target || args.target.kind !== "window" || args.target.pid !== pid) {
          throw fail("driver_refused", "click needs an explicit window target");
        }
        if (args.delivery_mode !== "background" && args.delivery_mode !== "foreground") {
          throw fail("driver_refused", "click needs a delivery mode");
        }
        if (staleFailures > 0) {
          staleFailures -= 1;
          throw fail("stale_element_token", "element token is stale");
        }
        const match = /^s(\d+):(\d+)$/.exec(String(args.element_token || ""));
        if (!match || Number(match[1]) !== epoch) throw fail("stale_element_token", "element token is stale");
        const index = Number(match[2]);
        if (index === 99 && options.iconButton) {
          clicks.push("(icon)");
          clickArgs.push(args);
          return { effect: "confirmed", route: "accessibility" };
        }
        const label = index === 0 ? null : BUTTONS[index - 1];
        if (!label) throw fail("stale_element_token", "unknown element token");
        press(label);
        clicks.push(label);
        clickArgs.push(args);
        return { effect: "confirmed", route: "accessibility" };
      }
      throw fail("driver_error", `unknown tool: ${name}`);
    },
    async callToolWithMedia(name, args = {}) {
      const data = await client.callTool(name, args);
      const wantsImage = name === "get_desktop_state" || args.include_screenshot === true;
      const images = wantsImage ? [{ mimeType: "image/png", data: "iVBORw0KGgo=" }] : [];
      return { data, images };
    },
    close() {},
    clicks,
    clickArgs,
    actions,
    get display() {
      return display;
    },
    get draft() {
      return composerText;
    },
  };
  return client;
}

export function letterFor(options, labelOrId) {
  const byId = options.find((option) => option.id === labelOrId);
  if (byId) return byId.letter;
  const byLabel = options.find((option) => option.description.includes(`"${labelOrId}"`));
  if (byLabel) return byLabel.letter;
  const sheet = options.map((option) => `${option.letter}:${option.description}`).join(" | ");
  throw new Error(`no option for "${labelOrId}" in ${sheet}`);
}

function isDoneCheck(messages) {
  const system = messages && messages[0] && messages[0].content;
  return typeof system === "string" && system.includes("completion checker");
}

// 默认通过：把观察里的第一条控件行原样当证据，正好满足“逐字来自观察”
function defaultDoneCheck(messages) {
  const content = messages && messages[1] && messages[1].content;
  const text = typeof content === "string" ? content : "";
  const observation = text.split("Observation:")[1] || "";
  const line = observation
    .split("\n")
    .map((row) => row.trim())
    .find(
      (row) =>
        row.startsWith("- ") &&
        row !== "- (no interactive elements in this window)" &&
        !/\((text field|search field|combo box)[,)]/.test(row),
    );
  if (!line) {
    return { complete: false, evidence: "", missing: "the observation lists no element to cite" };
  }
  return { complete: true, evidence: line.slice(2), missing: "" };
}

function promptText(messages) {
  const content = messages && messages[0] && messages[0].content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function parseOptions(text) {
  const options = [];
  for (const line of text.split("\n")) {
    const match = /^([A-Z])\. (.+)$/.exec(line);
    if (!match) continue;
    const description = match[2];
    const paren = /\(([^)]+)\)/.exec(description);
    let id = paren ? paren[1] : null;
    if (!id && description.startsWith("Re-observe")) id = "reobserve";
    if (!id && description.startsWith("Give up")) id = "abstain";
    if (!id) {
      for (const verdict of ["confirmed", "unverified", "fail"]) {
        if (description.startsWith(`${verdict} `)) id = verdict;
      }
    }
    options.push({ letter: match[1], id, description });
  }
  return options;
}

// 按 target 分流：s1 / s1mm 走 S1 的字母选项，其余（holo）走 S2 的 JSON 回复。
// 每个 S1 decide 会并行发出多个采样，同一个 messages 数组只算一次，标签也只取一次。
export function createScriptedModel({ labels = [], chatReplies = [], s1 = null, verify = null, doneChecks = [] } = {}) {
  let labelIndex = 0;
  const model = {
    s1Calls: [],
    chatCalls: [],
    doneCheckCalls: [],
    async chat(input, legacyOptions = {}) {
      const call = Array.isArray(input) ? { ...legacyOptions, messages: input } : input || {};
      // 完成校验走同一个 holo 通道，但用独立脚本：默认拿观察里的第一行当证据
      if (isDoneCheck(call.messages)) {
        model.doneCheckCalls.push({ messages: call.messages, options: call });
        const scripted = doneChecks.length ? doneChecks.shift() : null;
        if (scripted) {
          return { content: JSON.stringify(scripted), model: "fake-done", latencyMs: 4, attempts: 1 };
        }
        return { content: JSON.stringify(defaultDoneCheck(call.messages)), model: "fake-done", latencyMs: 4, attempts: 1 };
      }
      const target = call.target || "holo";
      if (target !== "s1" && target !== "s1mm") {
        model.chatCalls.push({ messages: call.messages, options: call });
        const reply = chatReplies.length
          ? chatReplies.shift()
          : '{"stepTask":"Click the \\"6\\" button.","candidates":[],"done":false,"reason":"start"}';
        return { content: String(reply), model: "fake-s2", latencyMs: 5, attempts: 1 };
      }

      let entry = model.s1Calls.find((item) => item.messages === call.messages);
      if (!entry) {
        const text = promptText(call.messages);
        entry = {
          target: call.target,
          messages: call.messages,
          text,
          options: parseOptions(text),
          isVerify: /You check whether a computer-use action worked/.test(text),
          calls: 0,
        };
        model.s1Calls.push(entry);
      }
      const sampleIndex = entry.calls;
      entry.calls += 1;

      let letter;
      if (entry.isVerify && typeof verify !== "function") {
        letter = entry.options[0].letter; // 默认 confirmed，避免 verify 吃掉 decide 的脚本标签
      } else if (typeof s1 === "function" && !entry.isVerify) {
        letter = s1(entry, sampleIndex, call);
      } else if (typeof verify === "function" && entry.isVerify) {
        letter = verify(entry, sampleIndex, call);
      } else {
        if (!entry.letter) {
          const label = labels[labelIndex++];
          if (label === undefined) throw new Error("scripted model ran out of labels");
          entry.letter = letterFor(entry.options, label);
        }
        letter = entry.letter;
      }
      return { content: typeof letter === "string" ? letter : null, model: entry.isVerify ? "fake-s1mm" : "fake-s1", latencyMs: 3, attempts: 1 };
    },
  };
  return model;
}

export function testConfig(overrides = {}) {
  return {
    s1ApiKey: "test-key",
    s1Revision: "16818868b0cc7813808aae4e87b417657046ab79",
    s2Available: false,
    driverBin: "cua-driver",
    driverArgs: ["mcp"],
    executeDefault: false,
    minConfidence: 0.6,
    minMargin: 0.2,
    maxSteps: 5,
    maxElements: 250,
    taskTimeoutMs: 45000,
    decideTimeoutMs: 30000,
    chatTimeoutMs: 30000,
    driverTimeoutMs: 20000,
    logPath: null,
    ...overrides,
  };
}