import { execFile } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export const MAX_LABEL = 80;
export const CAPTURE_TTL_MS = 45000;

const execFileAsync = promisify(execFile);
const DESKTOP_JPEG_QUALITY = 70;

export const CLICKABLE_ROLES = new Set([
  "push button",
  "button",
  "toolbar button",
  "check box",
  "radio button",
  "link",
  "tab",
  "menu item",
  "menu button",
  "combo box",
  "pop up button",
  "toggle",
  "text field",
  "search field",
]);

// 应用把可滚动的内容面板暴露成 WebArea / ScrollArea。它们不是点击控件，但 driver 的
// 定向滚轮可以把它们当成落点，滚的是这个面板本身而不是焦点所在的容器。
export const SCROLL_SURFACE_ROLES = new Set(["axwebarea", "web area", "scroll area", "axscrollarea", "scrollarea"]);

const ROLE_ALIASES = new Map([
  ["axbutton", "push button"],
  ["axlink", "link"],
  ["axtextfield", "text field"],
  ["axtextarea", "text field"],
  ["axsearchfield", "search field"],
  ["axcheckbox", "check box"],
  ["axradiobutton", "radio button"],
  ["axpopupbutton", "pop up button"],
  ["axmenuitem", "menu item"],
  ["axmenubutton", "menu button"],
  ["axcombobox", "combo box"],
  ["axslider", "slider"],
  ["axstepper", "stepper"],
  ["axtab", "tab"],
  ["axtabgroup", "tab group"],
  ["axcell", "cell"],
  ["axrow", "row"],
  ["axstatictext", "static text"],
  ["axtext", "text"],
  ["axwindow", "window"],
]);

export function normalizeRole(role) {
  const lower = String(role || "").toLowerCase();
  return ROLE_ALIASES.get(lower) || lower;
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export const MAX_VALUE = 120;
export const MAX_VALUE_DESCRIPTION = 80;
export const MAX_APPS = 200;

function clean(text, limit) {
  if (typeof text !== "string") return "";
  const flat = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function cleanLabel(value) {
  return clean(value, MAX_LABEL);
}

function cleanOptional(text, limit) {
  const flat = clean(text, limit);
  return flat || null;
}

function intOrNull(value) {
  return Number.isFinite(value) ? Math.trunc(value) : null;
}

function normalizeBounds(raw) {
  if (!raw || typeof raw !== "object") return null;
  const x = intOrNull(raw.x);
  const y = intOrNull(raw.y);
  const w = intOrNull(raw.w ?? raw.width);
  const h = intOrNull(raw.h ?? raw.height);
  if (x === null || y === null || w === null || h === null || w < 1 || h < 1) return null;
  return { x, y, w, h };
}

function roundRect(rect) {
  return { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) };
}

function toScreenshotFrame(frame, windowBounds, scale) {
  if (!frame || !windowBounds || !scale) return null;
  return roundRect({
    x: (frame.x - windowBounds.x) * scale,
    y: (frame.y - windowBounds.y) * scale,
    w: frame.w * scale,
    h: frame.h * scale,
  });
}

function fromScreenshotFrame(shot, windowBounds, scale) {
  if (!shot || !windowBounds || !scale) return null;
  return roundRect({
    x: windowBounds.x + shot.x / scale,
    y: windowBounds.y + shot.y / scale,
    w: shot.w / scale,
    h: shot.h / scale,
  });
}

function centerOf(frame) {
  if (!frame) return null;
  return { x: Math.round(frame.x + frame.w / 2), y: Math.round(frame.y + frame.h / 2) };
}

// 文本叶子的身份：driver 的 elements 与 observations 可能给出同一条文本
function observationIdentity(el) {
  const label = el.label ?? el.title ?? el.text ?? el.name ?? "";
  return `${el.role || ""}|${label}|${el.value ?? ""}|${JSON.stringify(el.frame ?? el.bounds ?? null)}`;
}

export function normalizeObservation(raw) {
  const obs = raw && raw.result ? raw.result : raw;
  if (!obs || typeof obs !== "object") throw fail("driver_error", "window state is not an object");

  // driver 把无 token、不可操作的文本叶子（例如计算器的显示值）单独放在 observations。
  // 它们不能点，但属于屏幕证据：success_text 和 last_state 必须看得到。
  const listed = Array.isArray(obs.elements) ? obs.elements : [];
  const observations = Array.isArray(obs.observations) ? obs.observations : [];
  const elements = [...listed];
  const identities = new Set(listed.map(observationIdentity));
  let nextIndex =
    listed.reduce((max, el, i) => Math.max(max, Number.isInteger(el && el.element_index) ? el.element_index : i), -1) + 1;
  for (const el of observations) {
    if (!el || typeof el !== "object") continue;
    const identity = observationIdentity(el);
    if (identities.has(identity)) continue;
    identities.add(identity);
    elements.push({ ...el, element_index: nextIndex++ });
  }
  const seen = new Set();
  const normalized = [];

  const windowBounds = normalizeBounds(obs.window_bounds);
  const screenshotWidth = Number.isInteger(obs.screenshot_width) ? obs.screenshot_width : null;
  const screenshotHeight = Number.isInteger(obs.screenshot_height) ? obs.screenshot_height : null;
  const screenshotScale =
    Number.isFinite(obs.screenshot_scale) && obs.screenshot_scale > 0 ? obs.screenshot_scale : null;
  const shotScale =
    screenshotScale || (windowBounds && screenshotWidth ? screenshotWidth / windowBounds.w : null);

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!el || typeof el !== "object") continue;
    const index = Number.isInteger(el.element_index) ? el.element_index : i;
    if (seen.has(index)) continue;
    seen.add(index);

    const role = normalizeRole(el.role);
    if (!role) continue;

    const password = el.is_password === true;
    const value = password ? null : cleanOptional(el.value, MAX_VALUE);

    const frame = normalizeBounds(el.frame ?? el.bounds);
    const observedShot = normalizeBounds(el.screenshot_frame);
    const screenshotFrame = observedShot || toScreenshotFrame(frame, windowBounds, shotScale);
    const screenFrame = frame || fromScreenshotFrame(screenshotFrame, windowBounds, shotScale);

    normalized.push({
      id: `el-${index}`,
      element_index: index,
      index,
      token: typeof el.element_token === "string" && el.element_token ? el.element_token : null,
      scrollSurface: SCROLL_SURFACE_ROLES.has(role) && typeof el.element_token === "string" && Boolean(el.element_token),
      role,
      subrole: typeof el.subrole === "string" ? el.subrole : null,
      label: cleanLabel(el.label ?? el.title ?? el.text ?? el.name),
      value,
      valueDescription: password ? null : cleanOptional(el.value_description, MAX_VALUE_DESCRIPTION),
      selected: el.selected === true,
      password,
      enabled: el.enabled !== false,
      clickable: CLICKABLE_ROLES.has(role),
      actions: Array.isArray(el.actions) ? el.actions.filter((a) => typeof a === "string") : [],
      frame: screenFrame,
      screenshotFrame,
      center: centerOf(screenshotFrame),
      screenCenter: centerOf(screenFrame),
      min: Number.isFinite(el.min) ? el.min : null,
      max: Number.isFinite(el.max) ? el.max : null,
      depth: Number.isInteger(el.depth) ? el.depth : null,
    });
  }

  // 与控件同名的文本（链接内部的文字）优先用控件本身，文本行不再标成可点
  const controlLabels = new Set(
    normalized.filter((el) => isActionable(el)).map((el) => el.label.toLowerCase()).filter(Boolean),
  );
  // 输入框里显示的内容（草稿文字、其中的链接）也是文本行，点它只是聚焦输入框
  const fields = normalized.filter((el) => EDITABLE_ROLES.has(el.role) && el.frame);
  for (const el of normalized) {
    el.textClickable =
      isTextClickable(el) && !controlLabels.has(el.label.toLowerCase()) && !insideEditable(el, fields);
  }

  return {
    appName: typeof obs.app_name === "string" ? obs.app_name : "",
    windowTitle: typeof obs.window_title === "string" ? obs.window_title : "",
    pid: obs.pid,
    windowId: obs.window_id,
    captureId: typeof obs.capture_id === "string" ? obs.capture_id : null,
    snapshotId: typeof obs.snapshot_id === "string" ? obs.snapshot_id : null,
    elementsComplete: obs.elements_complete !== false,
    truncated: obs.truncated === true,
    windowBounds,
    screenshotWidth,
    screenshotHeight,
    screenshotScale: shotScale,
    observedAt: Date.now(),
    elements: normalized,
  };
}

export function lastStateOf(view) {
  if (!view) return "";
  const display = view.elements.find((el) => (el.role === "static text" || el.role === "text") && el.label);
  const title = view.windowTitle || view.appName;
  if (!display) return title;
  return title ? `${title} · ${display.label}` : display.label;
}

export function containsText(view, needle) {
  if (!view || !needle) return false;
  const target = needle.toLowerCase();
  if ((view.windowTitle || "").toLowerCase().includes(target)) return true;
  return view.elements.some((el) => el.label && el.label.toLowerCase().includes(target));
}

function pickFrontmost(windows) {
  const visible = windows.filter((w) => w && w.is_on_screen !== false);
  const pool = visible.length ? visible : windows;
  let best = null;
  for (const w of pool) {
    if (Number.isInteger(w.z_index)) {
      if (!best || !Number.isInteger(best.z_index) || w.z_index > best.z_index) best = w;
    } else if (!best) {
      best = w;
    }
  }
  return best;
}

function matchScore(spec, window) {
  const title = typeof window.title === "string" ? window.title : "";
  const app = typeof window.app_name === "string" ? window.app_name : "";
  const lower = spec.toLowerCase();
  if (title.toLowerCase() === lower) return 2;
  if (title.toLowerCase().includes(lower) || app.toLowerCase().includes(lower)) return 1;
  return 0;
}

function toSession(window) {
  return {
    label: `cua-${window.pid}-${window.window_id}`,
    pid: window.pid,
    windowId: window.window_id,
    title: window.title || "",
    appName: window.app_name || "",
  };
}

function normalizeApps(result) {
  const list = Array.isArray(result) ? result : Array.isArray(result && result.apps) ? result.apps : [];
  const apps = [];
  for (const app of list.slice(0, MAX_APPS)) {
    if (!app || typeof app !== "object") continue;
    apps.push({
      pid: Number.isInteger(app.pid) ? app.pid : null,
      name: typeof app.name === "string" ? app.name : "",
      bundleId: typeof app.bundle_id === "string" ? app.bundle_id : null,
      running: app.running !== false,
      active: app.active === true,
    });
  }
  return apps;
}

// 只有这些动作说明元素能被操作；AXShowMenu / AXScrollToVisible 几乎挂在所有文本上，
// 不能拿来判断可交互，否则整页静态文本都会变成候选。
const ACTIVATION_ACTIONS = new Set(["AXPress", "AXConfirm", "AXOpen", "AXIncrement", "AXDecrement", "AXPick", "AXToggle"]);

export function isActionable(el) {
  if (!el) return false;
  if (el.clickable) return true;
  return Array.isArray(el.actions) && el.actions.some((action) => ACTIVATION_ACTIONS.has(action));
}

// 日期、时间这类纯值文本不是点击目标
const VALUE_ONLY_TEXT = /^(?:(?:\d{4}年)?\d{1,2}月(?:\d{1,2}日)?|\d{1,2}:\d{2}(?::\d{2})?|昨天|今天|前天|刚刚|星期一|星期二|星期三|星期四|星期五|星期六|星期日)$/;

// 输入框里的键盘提示（"Shift + Enter 换行"、"Enter 发送"）也是 AXStaticText 且带 token，
// 点它只是把焦点放回输入框，不会触发它描述的动作。
const KEY_HINT_TEXT =
  /^(?:(?:shift|ctrl|cmd|command|option|alt|⌘|⇧|⌃|⌥)\s*\+\s*(?:enter|return)\b|(?:enter|return)\s*(?:键)?\s*(?:发送|换行|send)|按\s*(?:enter|return|shift))/i;

const EDITABLE_ROLES = new Set(["text field", "text area", "combo box", "search field"]);

// 文本行的中心落在某个可编辑控件的框内，说明它只是该控件当前显示的内容
function insideEditable(el, fields) {
  const point = el.screenCenter || (el.frame ? centerOf(el.frame) : null);
  if (!point) return false;
  return fields.some((field) => {
    const f = field.frame;
    return point.x >= f.x && point.x <= f.x + f.w && point.y >= f.y && point.y <= f.y + f.h;
  });
}

// 有的应用把「可点的文本行」暴露成 AXStaticText：有 label、有 token、有坐标，动作只有
// AXShowMenu，role 却不是控件（飞书的消息列表项、聊天标题）。driver 按 token 能点中它，
// 所以单独标出来；但它仍留在 texts 里，只有文本本身就是目标时才该被点。
export function isTextClickable(el) {
  if (!el || !el.label || !el.token || !el.screenCenter) return false;
  if (el.role !== "static text" && el.role !== "text") return false;
  if (el.enabled === false) return false;
  // 纯数字、价格、符号是值：没有字母就不可能是「某一项的名字」
  if (!/\p{L}/u.test(el.label)) return false;
  if (KEY_HINT_TEXT.test(el.label.trim())) return false;
  return !VALUE_ONLY_TEXT.test(el.label.trim());
}

// 纯符号/emoji（¥、★★★★★、🎧）不提供语义，留着只会挤占 S2 的候选名额
function isDecorative(el) {
  const text = `${el.label || ""} ${el.value || ""}`.trim();
  return text === "" || !/[\p{L}\p{N}]/u.test(text);
}

function isInteractive(el) {
  return isActionable(el);
}

function windowArea(window) {
  const bounds = window && window.bounds;
  const width = Number(bounds && (bounds.width ?? bounds.w));
  const height = Number(bounds && (bounds.height ?? bounds.h));
  if (!Number.isFinite(width) || !Number.isFinite(height)) return 0;
  return width * height;
}

// 一个应用可能有多个 layer-0 窗口（浏览器的 33px 工具条、1x1 辅助窗等），
// bring_to_front 只带 pid 时 driver 会拒绝，所以先替它挑一个主窗口：有标题 > 面积大 >
// 在屏上 > z 序高 > window_id 小。
function preferWindow(a, b) {
  // 有标题 > 在屏 > 面积大 > z 序高。
  // 工具条/辅助窗通常没标题；同一应用的多窗口里，离屏的（另一个桌面、最小化）不应优先。
  const titled = (w) => (typeof w.title === "string" && w.title.trim() ? 1 : 0);
  if (titled(a) !== titled(b)) return titled(a) - titled(b);
  const onScreen = (w) => (w.is_on_screen === true ? 1 : 0);
  if (onScreen(a) !== onScreen(b)) return onScreen(a) - onScreen(b);
  const area = windowArea(a) - windowArea(b);
  if (area !== 0) return area;
  const zIndex = (w) => (Number.isInteger(w.z_index) ? w.z_index : -1);
  if (zIndex(a) !== zIndex(b)) return zIndex(a) - zIndex(b);
  return (b.window_id ?? 0) - (a.window_id ?? 0);
}

function pickAppWindow(windows) {
  let best = null;
  for (const window of windows) {
    if (!window || !Number.isInteger(window.window_id)) continue;
    if (Number.isInteger(window.layer) && window.layer !== 0) continue;
    if (!best || preferWindow(window, best) > 0) best = window;
  }
  return best;
}

function describeControl(el) {
  const label = el.label ? `"${el.label}"` : "(no label)";
  return `${el.role} ${label}`;
}

function controlState(el) {
  return {
    enabled: el.enabled,
    selected: el.selected,
    value: el.value,
    valueDescription: el.valueDescription,
    min: el.min,
    max: el.max,
    password: el.password,
  };
}

function decorate(el) {
  return { ...el, description: describeControl(el), state: controlState(el) };
}

function shotFrom(data, images) {
  const image = Array.isArray(images) ? images.find((part) => part && typeof part.data === "string" && part.data) : null;
  const mimeType = (image && image.mimeType) || (data && data.screenshot_mime_type) || "image/png";
  return {
    mimeType,
    dataUrl: image ? `data:${mimeType};base64,${image.data}` : null,
    filePath: data && typeof data.screenshot_file_path === "string" ? data.screenshot_file_path : null,
    width: data && Number.isFinite(data.screenshot_width) ? data.screenshot_width : null,
    height: data && Number.isFinite(data.screenshot_height) ? data.screenshot_height : null,
    // 截图对应的窗口屏幕矩形：把元素的屏幕坐标换算成图像像素坐标要用它
    bounds: normalizeBounds(data && data.window_bounds),
    captureId: data && typeof data.capture_id === "string" ? data.capture_id : null,
  };
}

// 已捕获的截图降精度：写给 sips 重新编码成更小的 JPEG，失败时原样返回。
// verify 只需要判断“画面有没有变”，640 宽足够，视觉 token 能降到约 1/4。
export async function shrinkImage(shot, maxDimension = 640) {
  const maxDim = Number.isFinite(maxDimension) && maxDimension > 0 ? Math.round(maxDimension) : 0;
  if (!shot || typeof shot.dataUrl !== "string" || !maxDim || process.platform !== "darwin") return shot;
  const match = /^data:image\/([a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(shot.dataUrl);
  if (!match) return shot;
  const ext = /^jpe?g$/i.test(match[1]) ? "jpg" : "png";
  const base = path.join(os.tmpdir(), `cua-shrink-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const src = `${base}.${ext}`;
  const out = `${base}.jpg`;
  try {
    await writeFile(src, Buffer.from(match[2].replace(/\s+/g, ""), "base64"));
    const size = await execFileAsync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", src]);
    const srcWidth = Number((/pixelWidth:\s*(\d+)/.exec(size.stdout) || [])[1]);
    const srcHeight = Number((/pixelHeight:\s*(\d+)/.exec(size.stdout) || [])[1]);
    // sips -Z 会把小图放大到上限，图片本身已经够小就直接原样返回
    if (Number.isFinite(srcWidth) && Number.isFinite(srcHeight) && srcWidth <= maxDim && srcHeight <= maxDim) return shot;
    await execFileAsync("sips", [
      "-Z",
      String(maxDim),
      "-s",
      "format",
      "jpeg",
      "-s",
      "formatOptions",
      String(DESKTOP_JPEG_QUALITY),
      src,
      "--out",
      out,
    ]);
    const buffer = await readFile(out);
    const meta = await execFileAsync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", out]);
    const width = Number((/pixelWidth:\s*(\d+)/.exec(meta.stdout) || [])[1]);
    const height = Number((/pixelHeight:\s*(\d+)/.exec(meta.stdout) || [])[1]);
    return {
      ...shot,
      mimeType: "image/jpeg",
      dataUrl: `data:image/jpeg;base64,${buffer.toString("base64")}`,
      filePath: null,
      width: Number.isFinite(width) ? width : null,
      height: Number.isFinite(height) ? height : null,
    };
  } catch {
    return shot;
  } finally {
    await unlink(src).catch(() => {});
    await unlink(out).catch(() => {});
  }
}

export function createWindowSource({ client, config }) {
  async function desktopShot(maxDimension) {
    const maxDim = Number.isFinite(maxDimension) && maxDimension > 0 ? Math.round(maxDimension) : 0;
    if (!maxDim || process.platform !== "darwin") return null;
    const base = path.join(os.tmpdir(), `cua-desktop-${process.pid}-${Date.now()}`);
    const pngPath = `${base}.png`;
    const jpgPath = `${base}.jpg`;
    try {
      const data = await client.callTool(
        "get_desktop_state",
        { screenshot_out_file: pngPath, max_image_dimension: maxDim },
        { timeout: config.driverTimeoutMs },
      );
      await execFileAsync("sips", [
        "-Z",
        String(maxDim),
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        String(DESKTOP_JPEG_QUALITY),
        pngPath,
        "--out",
        jpgPath,
      ]);
      const buffer = await readFile(jpgPath);
      const meta = await execFileAsync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", jpgPath]);
      const width = Number((/pixelWidth:\s*(\d+)/.exec(meta.stdout) || [])[1]);
      const height = Number((/pixelHeight:\s*(\d+)/.exec(meta.stdout) || [])[1]);
      return {
        mimeType: "image/jpeg",
        dataUrl: `data:image/jpeg;base64,${buffer.toString("base64")}`,
        filePath: null,
        width: Number.isFinite(width) ? width : null,
        height: Number.isFinite(height) ? height : null,
        captureId: data && typeof data.capture_id === "string" ? data.capture_id : null,
      };
    } finally {
      await unlink(pngPath).catch(() => {});
      await unlink(jpgPath).catch(() => {});
    }
  }

  function stateArgs(pid, windowId) {
    return {
      pid,
      window_id: windowId,
      tree_format: "elements",
      include_accessibility_tree: true,
      include_screenshot: false,
      max_elements: config.maxElements,
    };
  }

  async function listApps() {
    const apps = normalizeApps(await client.callTool("list_apps", {}));
    let windows;
    try {
      const result = await client.callTool("list_windows", {});
      windows = Array.isArray(result) ? result : Array.isArray(result && result.windows) ? result.windows : [];
    } catch {
      // 拿不到窗口列表就退回旧行为：只带 pid，由 driver 报错兜底
      return apps;
    }
    const byPid = new Map();
    for (const window of windows) {
      if (!window || !Number.isInteger(window.pid)) continue;
      if (!byPid.has(window.pid)) byPid.set(window.pid, []);
      byPid.get(window.pid).push(window);
    }
    for (const app of apps) {
      if (!Number.isInteger(app.pid) || app.running === false) continue;
      const window = pickAppWindow(byPid.get(app.pid) || []);
      if (window) app.windowId = window.window_id;
      // 进程还在但一个顶层窗口都没有（关掉最后一个窗口后的 Chrome）：标成未运行，
      // S2 才会选 launch_app 重新开窗，而不是 bring_to_front 撞 driver 的 no-window 错误
      else app.running = false;
    }
    return apps;
  }

  async function resolveWindow(spec) {
    const raw = String(spec).trim();
    if (!raw) throw fail("invalid_request", "window must not be empty");
    const byPid = /^\d+$/.test(raw);
    const result = await client.callTool("list_windows", byPid ? { pid: Number(raw) } : { on_screen_only: true });
    const list = Array.isArray(result) ? result : Array.isArray(result && result.windows) ? result.windows : [];
    if (!list.length) throw fail("window_not_found", "driver reported no windows");

    if (byPid) {
      const window = pickFrontmost(list);
      if (!window) throw fail("window_not_found", `no window for pid ${raw}`);
      return toSession(window);
    }

    const scored = list.map((window) => ({ window, score: matchScore(raw, window) })).filter((e) => e.score > 0);
    if (!scored.length) throw fail("window_not_found", `no window matching "${raw}"`);

    const exact = scored.filter((entry) => entry.score === 2);
    const pool = exact.length ? exact : scored;
    if (pool.length > 1 && !pool.every((entry) => Number.isInteger(entry.window.z_index))) {
      throw fail("window_ambiguous", `"${raw}" matches ${pool.length} windows; pass a pid`);
    }
    const window = pickFrontmost(pool.map((entry) => entry.window));
    if (!window) throw fail("window_not_found", `no window matching "${raw}"`);
    return toSession(window);
  }

  async function frontmostApp() {
    const apps = await listApps();
    const active = apps.find((app) => app.active && app.running);
    if (active) return active;
    const running = apps.find((app) => app.running);
    if (!running) throw fail("window_not_found", "list_apps reported no running app");
    return running;
  }

  async function resolveTarget(target) {
    if (target && typeof target === "object" && !Array.isArray(target)) {
      const pid = Number(target.pid);
      const windowId = Number(target.windowId ?? target.window_id);
      if (!Number.isInteger(pid) || !Number.isInteger(windowId) || pid <= 0 || windowId <= 0) {
        throw fail("invalid_request", "target needs integer pid and windowId");
      }
      return { pid, windowId, title: target.title || "", appName: target.appName || "", active: null };
    }
    if (typeof target === "string" && target.trim()) {
      return { ...(await resolveWindow(target)), active: null };
    }
    if (target !== undefined && target !== null) {
      throw fail("invalid_request", "target must be a window spec or {pid, windowId}");
    }
    const app = await frontmostApp();
    const result = await client.callTool("list_windows", { pid: app.pid });
    const list = Array.isArray(result) ? result : Array.isArray(result && result.windows) ? result.windows : [];
    const window = pickFrontmost(list);
    if (!window) throw fail("window_not_found", `no window for frontmost app "${app.name}"`);
    return { ...toSession(window), active: app.active };
  }

  return {
    listApps,

    shrink(shot, maxDimension = 640) {
      return shrinkImage(shot, maxDimension);
    },

    async listControls(target) {
      const resolved = await resolveTarget(target);
      const raw = await client.callTool("get_window_state", stateArgs(resolved.pid, resolved.windowId));
      const view = normalizeObservation(raw);

      const controls = [];
      const texts = [];
      // 第一遍只收可交互控件，同时记下它们的 label
      for (const el of view.elements) {
        if (isInteractive(el)) controls.push(decorate(el));
      }
      const controlLabels = new Set(controls.map((el) => String(el.label || "").trim().toLowerCase()).filter(Boolean));

      // 第二遍收只读文本：丢掉与控件同名的副本（链接下的同名文本）和纯符号
      for (const el of view.elements) {
        if (isInteractive(el) || isDecorative(el)) continue;
        const label = String(el.label || "").trim().toLowerCase();
        if (label && controlLabels.has(label)) continue;
        texts.push(decorate(el));
      }

      return {
        app: {
          pid: resolved.pid,
          name: view.appName || resolved.appName,
          active: resolved.active,
        },
        window: {
          pid: view.pid === undefined ? resolved.pid : view.pid,
          windowId: view.windowId === undefined ? resolved.windowId : view.windowId,
          title: view.windowTitle || resolved.title,
          bounds: view.windowBounds,
          screenshotWidth: view.screenshotWidth,
          screenshotHeight: view.screenshotHeight,
          screenshotScale: view.screenshotScale,
          snapshotId: view.snapshotId,
          elementsComplete: view.elementsComplete,
          truncated: view.truncated,
          observedAt: view.observedAt,
        },
        controls,
        texts,
      };
    },

    async screenshot({ scope = "desktop", target, maxImageDimension = 1280 } = {}) {
      if (scope === "desktop") {
        const requested = config.desktopMaxDimension === undefined ? maxImageDimension : config.desktopMaxDimension;
        try {
          const downscaled = await desktopShot(requested);
          if (downscaled) return downscaled;
        } catch {
          // sips / 临时文件不可用时退回 driver 原图
        }
        if (typeof client.callToolWithMedia !== "function") {
          throw fail("unsupported", "driver client cannot return image content");
        }
        const args = Number.isFinite(requested) && requested > 0 ? { max_image_dimension: Math.round(requested) } : {};
        const { data, images } = await client.callToolWithMedia("get_desktop_state", args, {
          timeout: config.driverTimeoutMs,
        });
        return shotFrom(data, images);
      }

      if (scope !== "window") throw fail("invalid_request", `unknown screenshot scope: ${scope}`);
      const resolved = await resolveTarget(target);
      const args = {
        ...stateArgs(resolved.pid, resolved.windowId),
        include_screenshot: true,
        max_dimension: maxImageDimension,
      };
      if (typeof client.callToolWithMedia === "function") {
        const { data, images } = await client.callToolWithMedia("get_window_state", args, {
          timeout: config.driverTimeoutMs,
        });
        return shotFrom(data, images);
      }
      return shotFrom(await client.callTool("get_window_state", args), []);
    },
  };
}