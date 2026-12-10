// System 1：闭集字母选择器，两种调用共用一条流水线。
//
//   decide  从 S2 给的候选里选一个动作（可带一张窗口截图）
//   verify  对比动作前后的两张截图，判断动作是否生效
//
// 云端只做原始生成，prompt 全在这里拼；模型只回一个字母（max_tokens=1 最干净），
// 没有概率可用（网关忽略 logprobs），所以默认单采样：temperature=0 直接取模型的最高概率选项。
//   s1Samples > 1 时才并行多次采样投票（第 1 次 temperature=0，其余 0.7）。
//   confidence = 最高票 / 采样数，margin = (最高票 - 次高票) / 采样数。
//
// 所有字母从 A 连续编号：候选 A..X（最多 24 个），末尾两个保留为“重新观察”“放弃”。

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const MAX_TASK_CHARS = 4000;
const MAX_AX_LINES = 80;
const MAX_AX_CHARS = 6000;
const MAX_PROMPT_CHARS = 12000;
const MAX_IMAGE_CHARS = 8 * 1024 * 1024;
const MAX_SAMPLES = 5;
const BASE64_IMAGE = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i;
const BARE_BASE64 = /^[A-Za-z0-9+/=\s]+$/;

export const MAX_OPTIONS = 24;

export const REOBSERVE = {
  id: "reobserve",
  description: "Re-observe: discard this screenshot and capture the screen again.",
};

export const ABSTAIN = {
  id: "abstain",
  description: "Give up: do nothing.",
};

const ROLE_NOUNS = new Map([
  ["push button", "button"],
  ["button", "button"],
  ["toolbar button", "button"],
  ["check box", "checkbox"],
  ["radio button", "radio button"],
  ["link", "link"],
  ["tab", "tab"],
  ["menu item", "menu item"],
  ["menu button", "menu button"],
  ["combo box", "combo box"],
  ["pop up button", "pop-up button"],
  ["toggle", "toggle"],
  ["text field", "text field"],
  ["search field", "search field"],
]);

const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

const VERDICT_OPTIONS = [
  {
    id: "confirmed",
    description: "confirmed - the screenshots show the action took effect: the screen changed, or the expected content appeared.",
  },
  {
    id: "unverified",
    description: "unverified - the two screenshots do not show whether the action worked.",
  },
  {
    id: "fail",
    description: "fail - the action clearly failed: an error, a refusal, or a screen that should have changed but did not.",
  },
];

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function cleanText(value, limit = 120) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

function quoted(value) {
  return `"${cleanText(value).replace(/"/g, "'")}"`;
}

function elementId(el) {
  return el && (el.id || `el-${el.index}`);
}

function roleNoun(el) {
  return ROLE_NOUNS.get(String(el && el.role)) || "element";
}

// S2 用它给候选补默认描述，保持英文旧格式。
export function describeCandidate(el) {
  const noun = ROLE_NOUNS.get(el && el.role) || "element";
  return `Click the "${cleanText(el && el.label).replace(/"/g, "'")}" ${noun}.`;
}

function elementById(view, id) {
  if (typeof id !== "string" || !id) return null;
  return view.elements.find((el) => elementId(el) === id) || null;
}

function usable(el) {
  return Boolean(el && el.enabled !== false && el.token);
}

function clickable(el) {
  return usable(el) && el.clickable !== false && Boolean(cleanText(el.label));
}

// 文本行不是控件（clickable=false），但 window.js 标了 textClickable，S2 可以把它列为点击目标
// 无 label 的图标按钮只有在 S2 给了视觉描述时才可点：描述就是它的身份
function pointerTarget(el, spec) {
  if (!usable(el)) return false;
  if (el.clickable === false && el.textClickable !== true) return false;
  if (cleanText(el.label)) return true;
  return Boolean(cleanText(spec && spec.description));
}

// ---------- 截图 ----------

function imageUrl(value, name) {
  const url = typeof value === "string" ? value : value && value.dataUrl;
  if (typeof url !== "string" || !url.trim()) throw fail("invalid_request", `${name}.dataUrl is required`);
  const text = url.trim();
  if (text.length > MAX_IMAGE_CHARS) throw fail("invalid_request", `${name} exceeds 8 MB of base64`);
  if (BASE64_IMAGE.test(text) || BARE_BASE64.test(text)) return text;
  throw fail("invalid_request", `${name} must be image base64 or a data URL`);
}

// ---------- 候选 -> 选项 ----------

function renderOption(cand) {
  const el = cand.element;
  const label = el ? quoted(el.label) : "";
  const noun = el ? roleNoun(el) : "element";
  const at = `(${cand.id})`;
  // 无 label 的图标按钮：S2 的视觉描述就是选项文本
  const described = cand.spec && cleanText(cand.spec.description);
  const hasLabel = Boolean(el && cleanText(el.label));
  const anonymous = (text) => (hasLabel ? text : described ? `Click the ${described} ${at}` : text);
  switch (cand.action) {
    case "click":
      return anonymous(`Click the ${label} ${noun} ${at}`);
    case "double_click":
      return anonymous(`Double-click the ${label} ${noun} ${at}`);
    case "right_click":
      return anonymous(`Right-click the ${label} ${noun} ${at}`);
    case "type":
      return `Type ${quoted(cand.text)} into the ${label} ${noun} ${at}`;
    case "set_value":
      return `Set the ${label} ${noun} ${at} to ${quoted(cand.text)}`;
    case "drag":
      return `Drag the ${label} ${noun} ${at} to the ${quoted(cand.toElement && cand.toElement.label)} ${cand.toElement ? roleNoun(cand.toElement) : "element"} (${cand.toElementId})`;
    case "key":
      return `Press ${[...cand.modifiers, cand.key].join("+")} ${at}`;
    case "scroll":
      return `Scroll ${cand.direction} ${cand.amount} ${cand.by === "page" ? "pages" : "lines"}${el ? ` in the ${label} area` : ""} ${at}`;
    case "invoke_menu":
      return `Open the menu ${cand.path.join(" > ")} ${at}`;
    case "bring_to_front":
      return `Bring ${quoted(cand.app.name)} to the front ${at}`;
    case "launch_app":
      return `Launch ${quoted(cand.app.name)} ${at}`;
    default:
      return cand.id;
  }
}

function buildCandidate(view, spec) {
  const action = cleanText(spec.action || "click", 40).toLowerCase() || "click";
  if (typeof spec.id !== "string" || !spec.id) return null;
  const plan = { ...spec, action };

  if (action === "click" || action === "double_click" || action === "right_click") {
    const pointerId = action === "click" ? spec.id : typeof spec.elementId === "string" ? spec.elementId : typeof spec.from === "string" ? spec.from : spec.id;
    const target = elementById(view, pointerId);
    if (!pointerTarget(target, spec)) return null;
    return { id: spec.id, action, element: target, spec: plan };
  }

  const targetId = typeof spec.elementId === "string" ? spec.elementId : typeof spec.from === "string" ? spec.from : null;
  const target = targetId ? elementById(view, targetId) : null;

  if (action === "type" || action === "set_value") {
    if (!usable(target) || typeof spec.text !== "string" || !spec.text) return null;
    return { id: spec.id, action, element: target, text: spec.text, spec: plan };
  }

  if (action === "drag") {
    const toElement = elementById(view, spec.toElementId);
    if (!usable(target) || !usable(toElement)) return null;
    return { id: spec.id, action, element: target, toElement, toElementId: spec.toElementId, spec: plan };
  }

  if (action === "key") {
    const key = cleanText(spec.key, 40);
    if (!key) return null;
    const modifiers = Array.isArray(spec.modifiers) ? spec.modifiers.filter((m) => typeof m === "string" && m) : [];
    return { id: spec.id, action, modifiers, key, spec: plan };
  }

  if (action === "scroll") {
    const direction = cleanText(spec.direction, 10).toLowerCase();
    if (!SCROLL_DIRECTIONS.has(direction)) return null;
    const by = spec.by === "page" ? "page" : "line";
    const amount = Number.isInteger(spec.amount) ? Math.min(50, Math.max(1, spec.amount)) : by === "page" ? 1 : 10;
    const anchorId =
      typeof spec.elementId === "string"
        ? spec.elementId
        : typeof spec.id === "string" && /^el-\d+$/.test(spec.id)
          ? spec.id
          : null;
    const anchor = anchorId ? elementById(view, anchorId) : null;
    return { id: spec.id, action, direction, amount, by, element: usable(anchor) ? anchor : null, spec: plan };
  }

  if (action === "invoke_menu") {
    const path = Array.isArray(spec.path) ? spec.path.filter((item) => typeof item === "string" && item) : [];
    if (!path.length) return null;
    return { id: spec.id, action, path, spec: plan };
  }

  if (action === "bring_to_front" || action === "launch_app") {
    const app = spec.app && typeof spec.app.name === "string" && spec.app.name ? spec.app : null;
    if (!app) return null;
    return { id: spec.id, action, app, spec: plan };
  }

  return null;
}

function buildCandidates(view, specs) {
  const out = [];

  if (Array.isArray(specs)) {
    for (const raw of specs) {
      if (out.length >= MAX_OPTIONS) break;
      const spec = typeof raw === "string" ? { id: raw } : raw;
      if (!spec || typeof spec !== "object") continue;
      const cand = buildCandidate(view, spec);
      if (cand) out.push(cand);
    }
    return { candidates: out, fromPlan: true };
  }

  for (const el of view.elements) {
    if (out.length >= MAX_OPTIONS) break;
    if (!clickable(el)) continue;
    const id = elementId(el);
    out.push({ id, action: "click", element: el, spec: { id, action: "click" } });
  }
  return { candidates: out, fromPlan: false };
}

// 字母连续编号：候选 A..，末尾两个保留选项接在后面（满 24 个候选时正好是 Y/Z）。
function withLetters(candidates) {
  const options = candidates.map((cand, index) => ({
    ...cand,
    letter: LETTERS[index],
    description: renderOption(cand),
  }));
  for (const reserved of [REOBSERVE, ABSTAIN]) {
    options.push({
      ...reserved,
      action: reserved.id,
      element: null,
      spec: null,
      letter: LETTERS[options.length],
    });
  }
  return options;
}

// ---------- 无障碍上下文 ----------

function stateText(el) {
  if (el.enabled === false) return "disabled";
  const role = String(el.role || "").toLowerCase();
  if (role.includes("check box") || role === "toggle") return el.selected ? "checked" : "unchecked";
  if (role.includes("radio")) return el.selected ? "selected" : "not_selected";
  if (role.includes("text field") || role.includes("search field")) {
    if (el.password) return "password";
    const value = cleanText(el.value, 60).replace(/"/g, "'");
    return value ? `text="${value}"` : "empty";
  }
  return el.selected ? "selected" : "enabled";
}

function axLine(el) {
  const label = cleanText(el.label);
  const head = `${elementId(el)}  ${cleanText(el.role, 40) || "element"}  ${label ? `"${label.replace(/"/g, "'")}"` : "(no label)"}`;
  return `${head}  ${stateText(el)}${el.textClickable ? "  text-clickable" : ""}`;
}

function axLines(view, options) {
  const preferred = new Set(options.filter((opt) => opt.element).map((opt) => elementId(opt.element)));
  const rows = [];
  let chars = 0;
  for (const el of view.elements) {
    if (rows.length >= MAX_AX_LINES) break;
    if (!cleanText(el.label) && !cleanText(el.value) && !preferred.has(elementId(el))) continue;
    rows.push({ el, preferred: preferred.has(elementId(el)) });
  }
  rows.sort((a, b) => Number(b.preferred) - Number(a.preferred));
  const lines = [];
  for (const row of rows) {
    if (lines.length >= MAX_AX_LINES) break;
    const line = axLine(row.el);
    if (chars + line.length > MAX_AX_CHARS) break;
    chars += line.length;
    lines.push(line);
  }
  return lines;
}

// ---------- prompt ----------

function decideHead(goal, task, lines) {
  return [
    "You pick the next action for a computer-use agent.",
    "Read the task, the current step, the accessibility controls and the screenshot, then choose the single option that best advances this step.",
    "Reply with one letter only. Do not explain.",
    "",
    `Task: ${goal}`,
    `Current step: ${task}`,
    "",
    "Accessibility controls:",
    ...(lines.length ? lines : ["(none)"]),
    "",
  ].join("\n");
}

function optionsTail(options) {
  return [
    "Options:",
    ...options.map((opt) => `${opt.letter}. ${opt.description}`),
    "",
    "Reply with one letter, for example A.",
    "Answer:",
  ].join("\n");
}

function imagePart(url) {
  return { type: "image_url", image_url: { url } };
}

function decideMessages(head, tail, shot) {
  if (!shot) {
    const text = `${head}${tail}`;
    if (text.length > MAX_PROMPT_CHARS) throw fail("invalid_request", "decision prompt is too long");
    return [{ role: "user", content: text }];
  }
  return [
    {
      role: "user",
      content: [{ type: "text", text: `${head}Screenshot of the frontmost window:` }, imagePart(shot), { type: "text", text: tail }],
    },
  ];
}

function verifyMessages(head, middle, tail, before, after) {
  return [
    {
      role: "user",
      content: [
        { type: "text", text: head },
        imagePart(before),
        { type: "text", text: middle },
        imagePart(after),
        { type: "text", text: tail },
      ],
    },
  ];
}

// ---------- 字母解析与投票 ----------

function halfWidth(text) {
  return text.replace(/[\uFF21-\uFF3A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

// 兼容 think 模板残留（如 "<th" "ink>A"）、全角字母、以及“The answer is B”这类解释。
export function parseLetter(content, letterCount) {
  if (typeof content !== "string" || !content) return null;
  let text = halfWidth(content);
  const marker = "</" + "think>";
  const cut = text.lastIndexOf(marker);
  if (cut !== -1) text = text.slice(cut + marker.length);
  const tokens = text.split(/[^A-Z]+/).filter((token) => token.length === 1);
  const unique = [...new Set(tokens)].filter((letter) => LETTERS.indexOf(letter) < letterCount);
  return unique.length === 1 ? unique[0] : null;
}

export function tally(letters, options) {
  const counts = new Map();
  const order = [];
  const allowed = new Set(options.map((opt) => opt.letter));
  for (const letter of letters) {
    if (!letter || !allowed.has(letter)) continue;
    if (!counts.has(letter)) {
      counts.set(letter, 0);
      order.push(letter);
    }
    counts.set(letter, counts.get(letter) + 1);
  }
  if (!order.length) throw fail("model_error", "system 1 reply has no usable letter");
  const ranked = order
    .map((letter) => ({ letter, count: counts.get(letter) }))
    .sort((a, b) => b.count - a.count);
  const winner = ranked[0];
  const runner = ranked[1];
  return {
    letter: winner.letter,
    votes: Object.fromEntries(order.map((letter) => [letter, counts.get(letter)])),
    confidence: winner.count / letters.length,
    margin: (winner.count - (runner ? runner.count : 0)) / letters.length,
  };
}

// ---------- 动作描述（verify 用） ----------

function describeAction(action) {
  if (!action || typeof action !== "object") throw fail("invalid_request", "action is required");
  const verb = cleanText(action.verb || action.action || "action", 40) || "action";
  const label = action.label ? ` ${quoted(action.label)}` : "";
  const element = action.elementId ? ` (${action.elementId})` : "";
  const text = action.text ? ` ${quoted(action.text)}` : "";
  return `${verb}${label}${element}${text}`;
}

// ---------- 主流程 ----------

export function createS1({ model, config = {} }) {
  if (!model || typeof model.chat !== "function") throw fail("config_invalid", "model.chat is required");

  const samples = (() => {
    const value = Number(config.s1Samples ?? 1);
    if (!Number.isFinite(value)) return 1;
    return Math.min(MAX_SAMPLES, Math.max(1, Math.trunc(value)));
  })();
  const sampleTemperature = Number.isFinite(config.s1SampleTemperature) ? config.s1SampleTemperature : 0.7;

  // 第 1 个样本贪心，其余加温；任何一个样本解析失败时用 4 个 token 再试一次。
  const askSample = async (target, messages, index, letterCount, timeoutMs, signal) => {
    const temperature = index === 0 ? 0 : sampleTemperature;
    let reply = await model.chat({ target, messages, maxTokens: 1, temperature, timeoutMs, signal });
    let letter = parseLetter(reply && reply.content, letterCount);
    if (!letter) {
      reply = await model.chat({ target, messages, maxTokens: 4, temperature, timeoutMs, signal });
      letter = parseLetter(reply && reply.content, letterCount);
    }
    return { letter, reply: reply || null };
  };

  const collect = async (target, messages, letterCount, timeoutMs, signal) => {
    const started = Date.now();
    const results = await Promise.all(
      Array.from({ length: samples }, (_, index) => askSample(target, messages, index, letterCount, timeoutMs, signal)),
    );
    const attempts = results.reduce((sum, item) => sum + ((item.reply && item.reply.attempts) || 1), 0);
    const modelId = results.find((item) => item.reply && item.reply.model);
    return {
      results,
      attempts,
      latencyMs: Date.now() - started,
      model: modelId ? modelId.reply.model : null,
    };
  };

  return {
    async decide(input = {}) {
      const { view, captureId, timeoutMs, signal } = input;
      const task = cleanText(input.task, MAX_TASK_CHARS);
      if (!task) throw fail("invalid_request", "task must be a non-empty string");
      if (input.task.length > MAX_TASK_CHARS) throw fail("invalid_request", `task must be at most ${MAX_TASK_CHARS} characters`);
      const goal = cleanText(input.goal, MAX_TASK_CHARS) || task;
      if (!view || !Array.isArray(view.elements)) throw fail("invalid_request", "view.elements is required");
      if (typeof captureId !== "string" || !captureId.trim()) throw fail("invalid_request", "captureId is required");

      const specs = input.candidates === undefined ? input.candidateIds : input.candidates;
      const { candidates, fromPlan } = buildCandidates(view, specs);
      if (!candidates.length) {
        if (fromPlan) throw fail("invalid_decision", "no planner candidate is executable in this observation");
        throw fail("no_candidates", "no clickable labeled element inside the window");
      }

      const options = withLetters(candidates);
      const shot = input.screenshot ? imageUrl(input.screenshot, "screenshot") : null;
      const target = shot ? "s1mm" : "s1";
      const lines = axLines(view, options);
      const messages = decideMessages(decideHead(goal, task, lines), optionsTail(options), shot);

      const outcome = await collect(target, messages, options.length, timeoutMs, signal);
      const result = tally(outcome.results.map((item) => item.letter), options);
      const option = options.find((item) => item.letter === result.letter);

      const kind = option.id === REOBSERVE.id ? "reobserve" : option.id === ABSTAIN.id ? "abstain" : "selected";

      return {
        decision: {
          kind,
          selectedId: option.id,
          letter: option.letter,
          confidence: result.confidence,
          margin: result.margin,
          votes: result.votes,
          model: outcome.model,
          captureId: String(captureId),
          latencyMs: outcome.latencyMs,
          attempts: outcome.attempts,
        },
        element: kind === "selected" ? option.element || null : null,
        action: kind === "selected" ? option.spec : null,
        candidates: options,
        stats: {
          controls: lines.length,
          options: options.length,
          images: shot ? 1 : 0,
          samples,
        },
      };
    },

    async verify(input = {}) {
      const { captureId, timeoutMs, signal } = input;
      const task = cleanText(input.task, MAX_TASK_CHARS);
      if (!task) throw fail("invalid_request", "task must be a non-empty string");
      if (input.task.length > MAX_TASK_CHARS) throw fail("invalid_request", `task must be at most ${MAX_TASK_CHARS} characters`);
      const step = describeAction(input.action);
      const before = imageUrl(input.before, "before");
      const after = imageUrl(input.after, "after");

      const options = VERDICT_OPTIONS.map((item, index) => ({ ...item, letter: LETTERS[index], element: null }));
      const head = [
        "You check whether a computer-use action worked.",
        "Two screenshots follow in order: the first was taken before the action, the second after it.",
        "Read the step goal and the action, compare the two screenshots, and choose one option. Reply with one letter only.",
        "",
        "Screenshot before the action:",
      ].join("\n");
      const middle = [`Step goal: ${task}`, `Action: ${step}`, "", "Screenshot after the action:"].join("\n");
      const messages = verifyMessages(head, middle, optionsTail(options), before, after);

      const outcome = await collect("s1mm", messages, options.length, timeoutMs, signal);
      const result = tally(outcome.results.map((item) => item.letter), options);
      const selected = options.find((item) => item.letter === result.letter).id;

      const minConfidence = config.verifyMinConfidence ?? 0.5;
      const minMargin = config.verifyMinMargin ?? 0.15;
      let verdict = selected;
      let reason = null;
      if (verdict !== "unverified" && (result.confidence < minConfidence || result.margin < minMargin)) {
        verdict = "unverified";
        reason = `low confidence ${result.confidence.toFixed(3)} margin ${result.margin.toFixed(3)}`;
      }

      return {
        verdict,
        selectedId: selected,
        letter: result.letter,
        confidence: result.confidence,
        margin: result.margin,
        votes: result.votes,
        reason,
        model: outcome.model,
        captureId: String(captureId || ""),
        latencyMs: outcome.latencyMs,
        attempts: outcome.attempts,
        stats: { options: options.length, images: 2, samples },
      };
    },
  };
}