import test from "node:test";
import assert from "node:assert/strict";

import {
  CLICKABLE_ROLES,
  containsText,
  createWindowSource,
  lastStateOf,
  normalizeObservation,
  shrinkImage,
} from "../src/window.js";
import { testConfig } from "./fakes.js";

function rawState(overrides = {}) {
  return {
    app_name: "Calculator",
    window_title: "Calculator",
    pid: 11,
    window_id: 22,
    snapshot_id: "snap-1",
    capture_id: "cap-1",
    screenshot_file_path: "/tmp/fake-shot.png",
    elements_complete: true,
    truncated: false,
    window_bounds: { x: 0, y: 0, w: 400, h: 420 },
    screenshot_width: 400,
    screenshot_height: 420,
    screenshot_scale: 1,
    elements: [
      {
        element_index: 0,
        role: "AXStaticText",
        label: "42",
        value: "42",
        enabled: true,
        frame: { x: 20, y: 20, w: 300, h: 40 },
      },
      {
        element_index: 1,
        element_token: "sabcd1234:1",
        role: "push button",
        label: "a".repeat(120),
        value: "secret",
        enabled: false,
        frame: { x: 20, y: 100, w: 80, h: 40 },
        screenshot_frame: { x: 20, y: 100, w: 80, h: 40 },
      },
      { element_index: 2, role: "", label: "no role" },
      { element_index: 3, role: "AXUnknown", label: "unknown role" },
      {
        element_index: 4,
        role: "AXTextField",
        label: "Password",
        value: "hunter2",
        is_password: true,
        enabled: true,
        frame: { x: 20, y: 200, w: 200, h: 30 },
      },
      {
        element_index: 5,
        role: "AXSearchField",
        label: "Search",
        value: "coffee",
        value_description: "filled",
        selected: true,
        min: 0,
        max: 100,
        enabled: true,
        frame: { x: 20, y: 240, w: 200, h: 30 },
      },
    ],
    ...overrides,
  };
}

test("window: observation keeps control state but drops password values", () => {
  const view = normalizeObservation(rawState());
  assert.equal(view.elements.length, 5);
  assert.equal(view.elements[0].id, "el-0");
  assert.equal(view.elements[0].role, "static text");
  assert.equal(view.elements[0].label, "42");
  assert.equal(view.elements[0].value, "42");
  assert.equal(view.elements[1].value, "secret");
  assert.equal(view.elements[1].role, "push button");
  assert.equal(view.elements[1].label.length, 80);
  assert.equal(view.elements[1].enabled, false);
  assert.equal(view.elements[1].clickable, true);
  assert.equal(view.elements[1].token, "sabcd1234:1");
  assert.equal(view.elements[2].role, "axunknown");
  assert.equal(view.elements[2].clickable, false);
  assert.equal(view.elements[3].id, "el-4");
  assert.equal(view.elements[3].password, true);
  assert.equal(view.elements[3].value, null);
  assert.equal(view.elements[4].id, "el-5");
  assert.equal(view.elements[4].value, "coffee");
  assert.equal(view.elements[4].valueDescription, "filled");
  assert.equal(view.elements[4].selected, true);
  assert.equal(view.elements[4].min, 0);
  assert.equal(view.elements[4].max, 100);
  assert.deepEqual(view.elements[1].screenshotFrame, { x: 20, y: 100, w: 80, h: 40 });
  assert.deepEqual(view.windowBounds, { x: 0, y: 0, w: 400, h: 420 });
  assert.equal(view.captureId, "cap-1");
  assert.equal(view.snapshotId, "snap-1");
  assert.ok(view.observedAt > 0);
});

test("window: coordinates are derived when only one frame is present", () => {
  const raw = {
    window_bounds: { x: 100, y: 200, w: 400, h: 300 },
    screenshot_width: 800,
    screenshot_height: 600,
    screenshot_scale: 2,
    elements: [
      { element_index: 0, role: "push button", label: "A", frame: { x: 150, y: 250, w: 100, h: 50 } },
      { element_index: 1, role: "push button", label: "B", screenshot_frame: { x: 50, y: 50, w: 80, h: 40 } },
    ],
  };
  const view = normalizeObservation(raw);

  const a = view.elements[0];
  assert.deepEqual(a.frame, { x: 150, y: 250, w: 100, h: 50 });
  assert.deepEqual(a.screenshotFrame, { x: 100, y: 100, w: 200, h: 100 });
  assert.deepEqual(a.center, { x: 200, y: 150 });
  assert.deepEqual(a.screenCenter, { x: 200, y: 275 });

  const b = view.elements[1];
  assert.deepEqual(b.frame, { x: 125, y: 225, w: 40, h: 20 });
  assert.deepEqual(b.screenshotFrame, { x: 50, y: 50, w: 80, h: 40 });
  assert.deepEqual(b.center, { x: 90, y: 70 });
  assert.deepEqual(b.screenCenter, { x: 145, y: 235 });

  assert.equal(view.screenshotWidth, 800);
  assert.equal(view.screenshotHeight, 600);
  assert.equal(view.screenshotScale, 2);
});

test("window: a scale is inferred from the screenshot width when it is missing", () => {
  const view = normalizeObservation({
    window_bounds: { x: 0, y: 0, w: 400, h: 300 },
    screenshot_width: 800,
    elements: [{ element_index: 0, role: "push button", label: "A", frame: { x: 10, y: 10, w: 100, h: 50 } }],
  });
  assert.equal(view.screenshotScale, 2);
  assert.deepEqual(view.elements[0].screenshotFrame, { x: 20, y: 20, w: 200, h: 100 });
});

test("window: coordinates stay null when nothing can place the element", () => {
  const view = normalizeObservation({
    elements: [{ element_index: 0, role: "push button", label: "A" }],
  });
  assert.equal(view.elements[0].frame, null);
  assert.equal(view.elements[0].screenshotFrame, null);
  assert.equal(view.elements[0].center, null);
  assert.equal(view.elements[0].screenCenter, null);
  assert.equal(view.screenshotScale, null);
});

test("window: raw AX roles are normalized before matching", () => {
  assert.equal(CLICKABLE_ROLES.has("axbutton"), false);
  const view = normalizeObservation(rawState());
  assert.equal(view.elements[1].clickable, true);
  assert.equal(view.elements[0].clickable, false);
});

test("window: a pressable text row is marked text-clickable, values and control copies are not", () => {
  const frame = { x: 10, y: 10, w: 90, h: 20 };
  const view = normalizeObservation({
    window_bounds: { x: 0, y: 0, w: 400, h: 300 },
    screenshot_width: 400,
    elements: [
      { element_index: 0, element_token: "t0", role: "AXStaticText", label: "gamma讨论", actions: ["AXShowMenu", "AXScrollToVisible"], frame },
      { element_index: 1, element_token: "t1", role: "AXStaticText", label: "399.00", actions: ["AXShowMenu"], frame },
      { element_index: 2, element_token: "t2", role: "AXStaticText", label: "12月1日", actions: ["AXShowMenu"], frame },
      { element_index: 3, element_token: "t3", role: "AXLink", label: "查看详情", actions: ["AXPress"], frame },
      { element_index: 4, element_token: "t4", role: "AXStaticText", label: "查看详情", actions: ["AXShowMenu"], frame },
      { element_index: 5, element_token: "t5", role: "AXStaticText", label: "没有坐标", actions: ["AXShowMenu"] },
      { element_index: 6, element_token: "t6", role: "AXStaticText", label: "不可用", enabled: false, actions: ["AXShowMenu"], frame },
    ],
  });

  assert.equal(view.elements[0].textClickable, true);
  assert.equal(view.elements[1].textClickable, false);
  assert.equal(view.elements[2].textClickable, false);
  assert.equal(view.elements[3].textClickable, false);
  assert.equal(view.elements[4].textClickable, false);
  assert.equal(view.elements[5].textClickable, false);
  assert.equal(view.elements[6].textClickable, false);
});

test("window: containsText matches labels and the title", () => {
  const view = normalizeObservation(rawState());
  assert.equal(containsText(view, "42"), true);
  assert.equal(containsText(view, "Calc"), true);
  assert.equal(containsText(view, "nope"), false);
  assert.equal(containsText(view, ""), false);
});

test("window: lastStateOf prefers the first static text", () => {
  const view = normalizeObservation(rawState());
  assert.equal(lastStateOf(view), "Calculator · 42");
  assert.equal(lastStateOf(null), "");
});

test("window: text leaves under observations count as screen evidence", () => {
  const view = normalizeObservation(
    rawState({
      elements: [
        {
          element_index: 1,
          element_token: "sabcd1234:1",
          role: "AXScrollArea",
          label: "编辑字段",
          frame: { x: 20, y: 20, w: 300, h: 40 },
        },
        {
          element_index: 2,
          role: "AXStaticText",
          label: "‎7",
          value: "‎7",
          frame: { x: 20, y: 200, w: 40, h: 40 },
        },
      ],
      observations: [
        { role: "AXStaticText", label: "‎42", value: "‎42", frame: { x: 20, y: 20, w: 300, h: 40 } },
        { role: "AXStaticText", label: "‎7", value: "‎7", frame: { x: 20, y: 200, w: 40, h: 40 } },
      ],
    }),
  );

  assert.deepEqual(
    view.elements.map((el) => el.label),
    ["编辑字段", "‎7", "‎42"],
  );
  assert.equal(view.elements[2].role, "static text");
  assert.equal(view.elements[2].token, null);
  assert.equal(containsText(view, "42"), true);
  assert.equal(lastStateOf(view), "Calculator · ‎7");
});

test("window: listApps maps the driver app list and attaches the main window id", async () => {
  const seen = [];
  const client = {
    async callTool(name, args) {
      seen.push(name);
      if (name === "list_apps") {
        return {
          apps: [
            { pid: 11, name: "Calculator", running: true, active: true, bundle_id: "com.apple.calculator" },
            { pid: 12, name: "Notes" },
            { pid: 0, name: "Safari", running: false },
          ],
        };
      }
      if (name === "list_windows") {
        assert.deepEqual(args, {});
        return {
          windows: [
            { pid: 11, window_id: 22, title: "Calculator", layer: 0, z_index: 3, bounds: { width: 400, height: 420 } },
          ],
        };
      }
      throw new Error(`unexpected tool: ${name}`);
    },
  };
  const apps = await createWindowSource({ client, config: testConfig() }).listApps();
  assert.deepEqual(seen, ["list_apps", "list_windows"]);
  assert.deepEqual(apps, [
    { pid: 11, name: "Calculator", bundleId: "com.apple.calculator", running: true, active: true, windowId: 22 },
    // Notes 进程在跑，但 list_windows 里没有它的窗口 → 降级为未运行，S2 会选 launch_app
    { pid: 12, name: "Notes", bundleId: null, running: false, active: false },
    { pid: 0, name: "Safari", bundleId: null, running: false, active: false },
  ]);
});

test("window: an app with several layer-0 windows gets its titled main window", async () => {
  const bars = [
    { pid: 4185, window_id: 199, title: "", layer: 0, is_on_screen: true, z_index: 55, bounds: { width: 1512, height: 33 } },
    { pid: 4185, window_id: 198, title: "", layer: 0, is_on_screen: true, z_index: 54, bounds: { width: 1512, height: 33 } },
    { pid: 4185, window_id: 195, title: "", layer: 0, is_on_screen: false, z_index: 53, bounds: { width: 64, height: 64 } },
    { pid: 4185, window_id: 194, title: "", layer: 0, is_on_screen: false, z_index: 52, bounds: { width: 1, height: 1 } },
  ];
  const main = { pid: 4185, window_id: 192, title: "AmaShop · 电商仿真平台", layer: 0, is_on_screen: false, z_index: 50, bounds: { width: 1512, height: 863 } };
  const client = {
    async callTool(name) {
      if (name === "list_apps") return { apps: [{ pid: 4185, name: "Google Chrome", running: true }] };
      return { windows: [...bars, main, { pid: 4185, window_id: 400, title: "菜单栏", layer: 25, bounds: { width: 10, height: 10 } }] };
    },
  };
  const apps = await createWindowSource({ client, config: testConfig() }).listApps();
  assert.equal(apps[0].windowId, 192);
});

test("window: listApps keeps working when the driver cannot list windows", async () => {
  const client = {
    async callTool(name) {
      if (name === "list_apps") return { apps: [{ pid: 11, name: "Calculator", running: true }] };
      throw new Error("boom");
    },
  };
  const apps = await createWindowSource({ client, config: testConfig() }).listApps();
  assert.deepEqual(apps, [{ pid: 11, name: "Calculator", bundleId: null, running: true, active: false }]);
});

test("window: listControls resolves an exact title and turns off the screenshot", async () => {
  const calls = [];
  const client = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "list_windows") {
        assert.deepEqual(args, { on_screen_only: true });
        return {
          windows: [
            { pid: 1, window_id: 2, title: "Calculator Pro", app_name: "Calc", is_on_screen: true, z_index: 9 },
            { pid: 3, window_id: 4, title: "Calculator", app_name: "Calc", is_on_screen: true, z_index: 1 },
          ],
        };
      }
      if (name === "get_window_state") {
        return rawState({ pid: args.pid, window_id: args.window_id, app_name: "Calc", window_title: "Calculator" });
      }
      throw new Error(`unexpected tool: ${name}`);
    },
  };
  const snap = await createWindowSource({ client, config: testConfig() }).listControls("Calculator");
  assert.equal(snap.window.pid, 3);
  assert.equal(snap.window.windowId, 4);
  assert.equal(snap.window.title, "Calculator");
  assert.equal(snap.app.name, "Calc");
  assert.equal(snap.window.bounds.w, 400);
  const stateCall = calls.find((call) => call.name === "get_window_state");
  assert.equal(stateCall.args.include_screenshot, false);
});

test("window: ambiguous titles without stacking order are refused", async () => {
  const client = {
    async callTool() {
      return {
        windows: [
          { pid: 1, window_id: 2, title: "Notes", app_name: "Notes", is_on_screen: true, z_index: null },
          { pid: 3, window_id: 4, title: "Notes", app_name: "Notes", is_on_screen: true, z_index: null },
        ],
      };
    },
  };
  await assert.rejects(
    createWindowSource({ client, config: testConfig() }).listControls("Notes"),
    (err) => err.code === "window_ambiguous",
  );
});

test("window: a pid resolves to its frontmost window", async () => {
  const calls = [];
  const client = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "list_windows") {
        assert.deepEqual(args, { pid: 1 });
        return {
          windows: [
            { pid: 1, window_id: 2, title: "Back", app_name: "App", is_on_screen: true, z_index: 1 },
            { pid: 1, window_id: 3, title: "Front", app_name: "App", is_on_screen: true, z_index: 8 },
          ],
        };
      }
      return rawState({ pid: args.pid, window_id: args.window_id });
    },
  };
  const snap = await createWindowSource({ client, config: testConfig() }).listControls("1");
  assert.equal(snap.window.windowId, 3);
  assert.deepEqual(calls[0], { name: "list_windows", args: { pid: 1 } });
});

test("window: listControls defaults to the frontmost app and splits controls from texts", async () => {
  const calls = [];
  const client = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "list_apps") {
        return { apps: [{ pid: 11, name: "Calculator", running: true, active: true }, { pid: 12, name: "Notes" }] };
      }
      if (name === "list_windows") {
        if (!Object.keys(args).length) {
          return { windows: [{ pid: 11, window_id: 22, title: "Calculator", layer: 0, z_index: 1 }] };
        }
        assert.deepEqual(args, { pid: 11 });
        return { windows: [{ pid: 11, window_id: 22, title: "Calculator", app_name: "Calculator", z_index: 1 }] };
      }
      if (name === "get_window_state") {
        assert.equal(args.include_screenshot, false);
        return rawState({ pid: 11, window_id: 22 });
      }
      throw new Error(`unexpected tool: ${name}`);
    },
  };
  const snap = await createWindowSource({ client, config: testConfig({ maxElements: 100 }) }).listControls();
  assert.equal(snap.app.pid, 11);
  assert.equal(snap.app.name, "Calculator");
  assert.equal(snap.app.active, true);
  assert.equal(snap.window.windowId, 22);
  assert.equal(snap.window.screenshotWidth, 400);
  assert.equal(snap.window.screenshotHeight, 420);
  assert.equal(snap.window.screenshotScale, 1);

  assert.deepEqual(snap.controls.map((el) => el.element_index), [1, 4, 5]);
  const button = snap.controls[0];
  assert.ok(button.description.startsWith('push button "'));
  assert.equal(button.state.enabled, false);
  assert.equal(button.state.value, "secret");

  const password = snap.controls[1];
  assert.equal(password.state.password, true);
  assert.equal(password.state.value, null);

  const search = snap.controls[2];
  assert.equal(search.state.value, "coffee");
  assert.equal(search.state.selected, true);
  assert.equal(search.state.valueDescription, "filled");
  assert.equal(search.state.min, 0);
  assert.equal(search.state.max, 100);

  assert.deepEqual(snap.texts.map((el) => el.element_index), [0, 3]);
  assert.equal(snap.texts[0].label, "42");
  const stateCall = calls.find((call) => call.name === "get_window_state");
  assert.deepEqual(stateCall.args, {
    pid: 11,
    window_id: 22,
    tree_format: "elements",
    include_accessibility_tree: true,
    include_screenshot: false,
    max_elements: 100,
  });
});

test("window: AX 噪声文本不进入控件，重复文本和纯符号被过滤", async () => {
  const client = {
    async callTool(name, args) {
      if (name === "get_window_state") {
        return rawState({
          pid: 11,
          window_id: 22,
          elements: [
            { element_index: 0, role: "AXStaticText", label: "SoundCore", actions: ["AXShowMenu", "AXScrollToVisible"] },
            { element_index: 1, role: "AXLink", label: "SoundCore", actions: ["AXPress", "AXShowMenu"] },
            { element_index: 2, role: "AXStaticText", label: "¥", actions: ["AXShowMenu"] },
            { element_index: 3, role: "AXStaticText", label: "399.00", actions: ["AXScrollToVisible"] },
            { element_index: 4, role: "AXStaticText", label: "SoundCore", actions: ["AXShowMenu"] },
            { element_index: 5, role: "AXButton", label: "加入购物车", actions: ["AXPress"] },
          ],
        });
      }
      if (name === "list_windows") {
        return { windows: [{ pid: 11, window_id: 22, title: "Shop", app_name: "Safari", z_index: 1 }] };
      }
      if (name === "list_apps") {
        return { apps: [{ pid: 11, name: "Safari", running: true, active: true }] };
      }
      throw new Error(`unexpected tool: ${name}`);
    },
  };
  const snap = await createWindowSource({ client, config: testConfig() }).listControls("11");
  assert.deepEqual(snap.controls.map((el) => el.element_index), [1, 5]);
  // el-0/el-4 与控件同名；el-2 是纯符号；只有价格文本值得留给 success_text / last_state
  assert.deepEqual(snap.texts.map((el) => el.element_index), [3]);
});

test("window: screenshot captures the desktop through get_desktop_state", async () => {
  const seen = [];
  const client = {
    async callTool(name) {
      throw new Error(`unexpected tool: ${name}`);
    },
    async callToolWithMedia(name, args) {
      seen.push({ name, args });
      return {
        data: {
          platform: "macos",
          display: "primary",
          screenshot_width: 2560,
          screenshot_height: 1600,
          screen_width: 1280,
          screen_height: 800,
          screenshot_mime_type: "image/png",
          capture_id: "cap-9",
        },
        images: [{ mimeType: "image/png", data: "abc" }],
      };
    },
  };
  const shot = await createWindowSource({ client, config: testConfig() }).screenshot();
  // 降采样走 sips 失败时才回退到 driver 原图，回退也要带上尺寸上限
  assert.deepEqual(seen[0], { name: "get_desktop_state", args: { max_image_dimension: 1280 } });
  assert.equal(shot.mimeType, "image/png");
  assert.equal(shot.dataUrl, "data:image/png;base64,abc");
  assert.equal(shot.captureId, "cap-9");
  assert.equal(shot.width, 2560);
  assert.equal(shot.filePath, null);
});

test("window: screenshot can target one window", async () => {
  const seen = [];
  const client = {
    async callTool() {
      throw new Error("an exact target must not call list_windows");
    },
    async callToolWithMedia(name, args) {
      seen.push({ name, args });
      return { data: rawState({ pid: 11, window_id: 22 }), images: [{ mimeType: "image/png", data: "xyz" }] };
    },
  };
  const shot = await createWindowSource({ client, config: testConfig() }).screenshot({
    scope: "window",
    target: { pid: 11, windowId: 22 },
  });
  assert.equal(seen[0].name, "get_window_state");
  assert.equal(seen[0].args.include_screenshot, true);
  assert.equal(seen[0].args.max_dimension, 1280);
  assert.equal(shot.dataUrl, "data:image/png;base64,xyz");
});

test("window: the frontmost app survives a long installed-app list", async () => {
  const apps = [];
  for (let i = 0; i < 40; i++) apps.push({ pid: 0, name: `Installed ${i}`, running: false, active: false });
  apps.push({ pid: 99, name: "Calculator", running: true, active: true });

  const client = {
    async callTool(name, args) {
      if (name === "list_apps") return { apps };
      if (name === "list_windows") {
        if (!Object.keys(args).length) {
          return { windows: [{ pid: 99, window_id: 7, title: "Calculator", layer: 0, z_index: 1 }] };
        }
        assert.deepEqual(args, { pid: 99 });
        return { windows: [{ pid: 99, window_id: 7, title: "Calculator", app_name: "Calculator", z_index: 1 }] };
      }
      return rawState({ pid: 99, window_id: 7 });
    },
  };
  const snap = await createWindowSource({ client, config: testConfig() }).listControls();
  assert.equal(snap.app.pid, 99);
  assert.equal(snap.app.active, true);
  assert.equal(snap.window.windowId, 7);
});

test("window: listControls without a target fails when no app is running", async () => {
  const client = {
    async callTool(name) {
      assert.equal(name, "list_apps");
      return { apps: [] };
    },
  };
  await assert.rejects(
    createWindowSource({ client, config: testConfig() }).listControls(),
    (err) => err.code === "window_not_found",
  );
});

test("window: shrinkImage downscales a screenshot and falls back on bad input", async (t) => {
  if (process.platform !== "darwin") return t.skip("sips is macOS-only");
  const onePixel =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const shot = { mimeType: "image/png", dataUrl: onePixel, width: 1, height: 1, captureId: "c1" };

  // 已经小于上限的图不能被放大
  assert.equal(await shrinkImage(shot, 640), shot);

  const broken = { mimeType: "image/png", dataUrl: "data:image/png;base64,not-an-image" };
  assert.equal(await shrinkImage(broken, 640), broken);
  assert.equal(await shrinkImage(shot, 0), shot);
});

test("window: scroll surfaces are marked only when they carry an element token", () => {
  const view = normalizeObservation({
    ...rawState(),
    elements: [
      {
        element_index: 0,
        element_token: "sabcd1234:0",
        role: "AXWebArea",
        label: "messenger",
        enabled: true,
        frame: { x: 0, y: 0, w: 200, h: 400 },
      },
      {
        element_index: 1,
        role: "AXWebArea",
        label: "no-token",
        enabled: true,
        frame: { x: 0, y: 0, w: 100, h: 100 },
      },
      {
        element_index: 2,
        element_token: "sabcd1234:2",
        role: "AXScrollArea",
        label: "list",
        enabled: true,
        frame: { x: 0, y: 0, w: 100, h: 300 },
      },
    ],
  });

  assert.deepEqual(
    view.elements.map((el) => [el.role, el.scrollSurface]),
    [
      ["axwebarea", true],
      ["axwebarea", false],
      ["axscrollarea", true],
    ],
  );
});

test("window: keyboard hints in a composer are not text-clickable", () => {
  const frame = { x: 10, y: 10, w: 120, h: 12 };
  const view = normalizeObservation({
    window_bounds: { x: 0, y: 0, w: 400, h: 300 },
    screenshot_width: 400,
    elements: [
      { element_index: 0, element_token: "t0", role: "AXStaticText", label: "Shift + Enter 换行", actions: ["AXShowMenu"], frame },
      { element_index: 1, element_token: "t1", role: "AXStaticText", label: "Enter 发送", actions: ["AXShowMenu"], frame },
      { element_index: 2, element_token: "t2", role: "AXStaticText", label: "⌘ + Return", actions: ["AXShowMenu"], frame },
      { element_index: 3, element_token: "t3", role: "AXStaticText", label: "发送", actions: ["AXShowMenu"], frame },
      { element_index: 4, element_token: "t4", role: "AXStaticText", label: "Enter 会议纪要", actions: ["AXShowMenu"], frame },
    ],
  });

  assert.deepEqual(
    view.elements.map((el) => el.textClickable),
    [false, false, false, true, true],
  );
});

test("window: text shown inside a text field is not text-clickable", () => {
  const view = normalizeObservation({
    window_bounds: { x: 0, y: 0, w: 400, h: 300 },
    screenshot_width: 400,
    elements: [
      { element_index: 0, element_token: "f0", role: "AXTextField", label: "发送给 gamma讨论", value: "第一行草稿", frame: { x: 100, y: 200, w: 200, h: 80 } },
      { element_index: 1, element_token: "t1", role: "AXStaticText", label: "草稿里的链接", frame: { x: 110, y: 240, w: 100, h: 16 } },
      { element_index: 2, element_token: "t2", role: "AXStaticText", label: "列表里的名字", frame: { x: 110, y: 100, w: 100, h: 16 } },
    ],
  });

  assert.equal(view.elements[1].textClickable, false);
  assert.equal(view.elements[2].textClickable, true);
});
