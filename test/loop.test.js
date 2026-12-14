import test from "node:test";
import assert from "node:assert/strict";

import { createRuntime, runCua, validateRunRequest } from "../src/index.js";
import { blockedActions, runTask } from "../src/loop.js";
import { createS2 } from "../src/s2.js";
import { createCalculatorDriver, createScriptedModel, letterFor, testConfig } from "./fakes.js";

const WINDOW = "Calculator";
const decideCalls = (model) => model.s1Calls.filter((call) => !call.isVerify);
const verifyCalls = (model) => model.s1Calls.filter((call) => call.isVerify);

function showsText(view, text) {
  return (
    Boolean(view) &&
    ((view.windowTitle || "").includes(text) ||
      (view.elements || []).some((el) => typeof el.label === "string" && el.label.includes(text)))
  );
}

// 完成只由 S2 声明、再由 confirmDone 对照观察确认。passiveS2 只让 execute 通过前置检查，从不宣告完成。
function passiveS2() {
  return {
    enabled: true,
    async decide() {
      return { done: false, stepTask: null, candidates: null };
    },
    async confirmDone() {
      return { complete: true, evidence: null, missing: null };
    },
  };
}

// 观察里出现指定文本时宣告完成，并让 confirmDone 接受它。
function doneWhen(text) {
  return {
    enabled: true,
    async decide({ view }) {
      return showsText(view, text)
        ? { done: true, stepTask: null, candidates: [], reason: `the screen shows ${text}` }
        : { done: false, stepTask: null, candidates: null };
    },
    async confirmDone({ view }) {
      return showsText(view, text)
        ? { complete: true, evidence: `${text} is on screen`, missing: null }
        : { complete: false, evidence: null, missing: `${text} is not on screen` };
    },
  };
}

// 取 S2 用户消息里的纯文本（带图时 content 是分片数组）
function promptOf(messages) {
  const content = messages && messages[1] && messages[1].content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && part.type === "text" ? part.text : ""))
    .join("\n");
}

async function run({ driver, model, s2, input, config = {}, log }) {
  const runtime = await createRuntime(testConfig(config), { client: driver || createCalculatorDriver(), model, s2, log });
  try {
    return await runCua(input, runtime);
  } finally {
    runtime.close();
  }
}

// 捕获 stderr 的步骤行，用来断言终端输出
async function runCapturing({ driver, model, s2, input, config = {} }) {
  const runtime = await createRuntime(testConfig(config), { client: driver || createCalculatorDriver(), model, s2 });
  const lines = [];
  const stderr = { isTTY: false, write: (chunk) => lines.push(String(chunk)) };
  try {
    const result = await runTask(validateRunRequest(input, runtime.config), { ...runtime, stderr });
    return { result, text: lines.join("") };
  } finally {
    runtime.close();
  }
}

test("loop: 6 x 7 = succeeds after four clicks", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6", "×", "7", "="] });
  const result = await run({
    driver,
    model,
    s2: doneWhen("42"),
    input: { goal: "Compute 6 x 7 in the calculator.", window: WINDOW, max_steps: 5, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.steps, 4);
  assert.equal(result.last_state, "Calculator · 42");
  assert.deepEqual(driver.clicks, ["6", "×", "7", "="]);
  assert.equal(decideCalls(model).length, 4);
  assert.equal(verifyCalls(model).length, 4);
  assert.match(decideCalls(model)[0].text, /Task: Compute 6 x 7 in the calculator\./);
});

test("loop: a turn records step, action, assert and verify sees both screenshots", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6"] });
  const plans = [
    { done: false, stepTask: 'Click the "6" button.' },
    { done: true, stepTask: null, candidates: [], reason: "the display shows 6" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const result = await run({
    driver,
    model,
    s2,
    input: { goal: 'Click the "6" button.', window: WINDOW, max_steps: 2, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.turns, 2);
  assert.equal(result.steps, 1);
  assert.deepEqual(result.history, [
    { turn: 1, step: 'Click the "6" button.', action: 'click "6"', assert: "confirmed" },
  ]);

  assert.equal(verifyCalls(model).length, 1);
  const prompt = verifyCalls(model)[0].text;
  assert.match(prompt, /Screenshot before the action:/);
  assert.match(prompt, /Step goal: Click the "6" button\./);
  assert.match(prompt, /Action: click "6"/);
  assert.match(prompt, /Screenshot after the action:/);
  assert.deepEqual(
    verifyCalls(model)[0].options.map((option) => option.id),
    ["confirmed", "unverified", "fail"],
  );
});

test("loop: a failed assertion is recorded and the run continues", async () => {
  const driver = createCalculatorDriver();
  let verdictIndex = 0;
  const model = createScriptedModel({
    labels: ["6", "×", "7", "="],
    verify: (entry) => {
      if (!entry.verdict) entry.verdict = verdictIndex++ === 0 ? "fail" : "confirmed";
      return letterFor(entry.options, entry.verdict);
    },
  });
  const result = await run({
    driver,
    model,
    s2: doneWhen("42"),
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 5, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.history.map((entry) => entry.assert), ["fail", "confirmed", "confirmed", "confirmed"]);
  assert.equal(verifyCalls(model).length, 4);
});

test("loop: a verify error degrades to unverified", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({
    labels: ["6"],
    verify: () => {
      throw new Error("verify boom");
    },
  });
  const plans = [
    { done: false, stepTask: 'Click the "6" button.' },
    { done: true, stepTask: null, candidates: [], reason: "the display shows 6" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const result = await run({
    driver,
    model,
    s2,
    input: { goal: 'Click the "6" button.', window: WINDOW, max_steps: 2, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.history[0].assert, "unverified");
});

test("loop: reobserve is recorded as a failed turn", async () => {
  const driver = createCalculatorDriver();
  const ids = ["reobserve", "6", "×", "7", "="];
  const model = createScriptedModel({
    s1: (entry) => {
      if (!entry.pickedId) entry.pickedId = ids.shift();
      return letterFor(entry.options, entry.pickedId);
    },
  });
  const result = await run({
    driver,
    model,
    s2: doneWhen("42"),
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 6, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.turns, 6);
  assert.equal(result.steps, 4);
  assert.deepEqual(result.history[0], {
    turn: 1,
    step: "Compute 6 x 7.",
    action: "reobserve",
    assert: "fail",
  });
  assert.deepEqual(driver.clicks, ["6", "×", "7", "="]);
});

test("loop: a window without accessibility asks for a human instead of planning", async () => {
  const driver = createCalculatorDriver({ emptyElements: true });
  const model = createScriptedModel({ labels: ["6"] });
  const result = await run({
    driver,
    model,
    s2: passiveS2(),
    input: { goal: 'Click the "6" button.', window: WINDOW, execute: true },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "window_not_ready");
  assert.equal(result.turns, 1);
  assert.equal(driver.actions.filter((a) => a.name === "bring_to_front").length, 1);
});

test("loop: configured delivery mode is passed to every action", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6", "×", "7", "="] });
  const result = await run({
    driver,
    model,
    s2: doneWhen("42"),
    config: { delivery: "foreground" },
    input: { goal: "Compute 6 x 7 in the calculator.", window: WINDOW, max_steps: 5, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(driver.clickArgs.length, 4);
  assert.deepEqual([...new Set(driver.clickArgs.map((a) => a.delivery_mode))], ["foreground"]);
});

test("loop: dry run decides but does not click", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6"] });
  const result = await run({
    driver,
    model,
    input: { goal: 'Click the "6" button.', window: WINDOW, execute: false },
  });

  assert.equal(result.status, "dry_run");
  assert.equal(result.steps, 0);
  assert.equal(result.decision.label, "6");
  assert.deepEqual(driver.clicks, []);
});

test("loop: low confidence stops for a human", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({
    s1: (_entry, sample) => ["A", "B", "C"][sample],
  });
  const result = await run({
    driver,
    model,
    s2: passiveS2(),
    input: { goal: 'Click the "6" button.', window: WINDOW, execute: true },
    config: { s1Samples: 3 },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "low_confidence");
  assert.deepEqual(driver.clicks, []);
});

test("loop: max_steps stops the run", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6", "×"] });
  const result = await run({
    driver,
    model,
    s2: passiveS2(),
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 2, execute: true },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(result.steps, 2);
});

test("loop: a declared client timeout stops before the call is killed and says what to change", async () => {
  const runtime = await createRuntime(
    testConfig({ clientTimeoutMs: 60000, taskTimeoutMs: 600000 }),
    { client: createCalculatorDriver(), model: createScriptedModel({ labels: [] }), s2: passiveS2() },
  );
  let clock = 0;
  try {
    const result = await runTask(
      validateRunRequest({ goal: "Compute 6 x 7.", window: WINDOW, execute: true }, runtime.config),
      { ...runtime, now: () => (clock++ === 0 ? 0 : 60000) },
    );
    assert.equal(result.status, "needs_input");
    assert.equal(result.reason, "client_timeout");
    assert.equal(result.turns, 0);
    assert.match(result.message, /CUA_PLUGIN_CLIENT_TIMEOUT_MS=60000/);
    assert.match(result.message, /toolCallTimeoutMs/);
    assert.match(result.message, /MCP_TIMEOUT/);
    assert.match(result.message, /split the goal/);
  } finally {
    runtime.close();
  }
});

test("loop: without a client timeout the task budget still reports budget_exhausted", async () => {
  const runtime = await createRuntime(
    testConfig({ clientTimeoutMs: 0, taskTimeoutMs: 45000 }),
    { client: createCalculatorDriver(), model: createScriptedModel({ labels: [] }), s2: passiveS2() },
  );
  let clock = 0;
  try {
    const result = await runTask(
      validateRunRequest({ goal: "Compute 6 x 7.", window: WINDOW, execute: true }, runtime.config),
      { ...runtime, now: () => (clock++ === 0 ? 0 : 100000) },
    );
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "budget_exhausted");
    assert.equal(result.message, "task time budget exhausted");
  } finally {
    runtime.close();
  }
});

test("loop: a stale token is retried once with a fresh observation", async () => {
  const driver = createCalculatorDriver({ failClicks: 1 });
  const model = createScriptedModel({ labels: ["6", "6", "×", "7", "="] });
  const result = await run({
    driver,
    model,
    s2: doneWhen("42"),
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 6, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(driver.clicks, ["6", "×", "7", "="]);
  assert.equal(result.steps, 4);
});

test("loop: repeated stale tokens consume the step budget", async () => {
  const driver = createCalculatorDriver({ failClicks: 2 });
  const model = createScriptedModel({ labels: ["6", "6"] });
  const result = await run({
    driver,
    model,
    s2: passiveS2(),
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 2, execute: true },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(result.steps, 0);
  assert.deepEqual(driver.clicks, []);
});

test("loop: the removed success_text input is refused", () => {
  assert.throws(
    () => validateRunRequest({ goal: "Compute 6 x 7.", success_text: "42" }, testConfig()),
    (err) => err.code === "invalid_request" && /success_text was removed/.test(err.message),
  );
});

test("loop: execute needs System 2 to verify completion", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: [] });
  const result = await run({
    driver,
    model,
    input: { goal: "Compute 6 x 7.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "s2_required");
  assert.equal(driver.calls.length, 0);
});

test("loop: unknown window fails cleanly", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: [] });
  const result = await run({
    driver,
    model,
    s2: passiveS2(),
    input: { goal: "Do something.", window: "Nope", execute: true },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.reason, "window_not_found");
});

test("loop: abstain stops without clicking", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({
    s1: (entry) => letterFor(entry.options, "abstain"),
  });
  const result = await run({
    driver,
    model,
    s2: passiveS2(),
    input: { goal: "Do something risky.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "model_abstain");
  assert.deepEqual(driver.clicks, []);
});

test("loop: System 2 verifies the result after the last allowed step", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6", "×", "7", "="] });
  const plans = [
    { done: false, stepTask: 'Click the "6" button.' },
    { done: false, stepTask: 'Click the "×" button.' },
    { done: false, stepTask: 'Click the "7" button.' },
    { done: false, stepTask: 'Click the "=" button.' },
    { done: true, stepTask: null, reason: "the display shows 42" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 5, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.message, "the display shows 42");
  assert.equal(result.steps, 4);
  assert.equal(result.turns, 5);
});

test("loop: System 2 can stop before any action", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: [] });
  const s2 = { enabled: true, async decide() { return { done: true, stepTask: null, reason: "already there" }; } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Check the display.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.steps, 0);
  assert.equal(model.s1Calls.length, 0);
});

test("loop: a rejected done claim resumes planning and succeeds once evidence appears", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6", "×", "7", "="] });
  let claimed = false;
  const s2 = {
    enabled: true,
    async decide({ view }) {
      if (!claimed) {
        claimed = true;
        return { done: true, stepTask: null, candidates: [], reason: "looks done" };
      }
      return showsText(view, "42")
        ? { done: true, stepTask: null, candidates: [], reason: "the display shows 42" }
        : { done: false, stepTask: null, candidates: null };
    },
    async confirmDone({ view }) {
      return showsText(view, "42")
        ? { complete: true, evidence: "42 is on screen", missing: null }
        : { complete: false, evidence: null, missing: "the display is not 42" };
    },
  };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 6, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.message, "the display shows 42");
  assert.deepEqual(driver.clicks, ["6", "×", "7", "="]);
});

test("loop: System 2 candidates bound what System 1 may choose", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6"] });
  const plans = [
    {
      done: false,
      stepTask: 'Click the "6" button.',
      candidates: [
        { id: "el-11", description: 'Click the "6" button.' },
        { id: "el-12", description: 'Click the "−" button.' },
      ],
    },
    { done: true, stepTask: null, reason: "done" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 2, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(driver.clicks, ["6"]);
  assert.deepEqual(
    decideCalls(model)[0].options.map((c) => c.id),
    ["el-11", "el-12", "reobserve", "abstain"],
  );
  assert.equal(decideCalls(model)[0].options[0].description, 'Click the "6" button (el-11)');
});

test("loop: a single S2 candidate skips System 1 decide", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6"] });
  const plans = [
    {
      done: false,
      stepTask: 'Click the "6" button.',
      candidates: [{ id: "el-11", description: 'Click the "6" button.' }],
    },
    { done: true, stepTask: null, candidates: [], reason: "done" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 2, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(driver.clicks, ["6"]);
  // 单候选没有选择可做：decide 不调模型，verify 照常
  assert.equal(decideCalls(model).length, 0);
  assert.equal(verifyCalls(model).length, 1);
});

test("loop: a single unresolvable candidate falls back to System 1", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6"] });
  const plans = [
    { done: false, stepTask: 'Click the "ghost" button.', candidates: [{ id: "el-999" }] },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Click a ghost.", window: WINDOW, max_steps: 1, execute: true },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "invalid_decision");
  // 错误来自 S1 的候选校验，说明解析失败后确实回退到了 S1
  assert.match(result.message, /no planner candidate is executable/);
});

test("loop: a confirmed target is dropped from a later candidate list", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6"] });
  const plans = [
    { done: false, stepTask: 'Click the "6" button.', candidates: [{ id: "el-11", description: 'Click the "6" button.' }] },
    {
      done: false,
      stepTask: 'Click the "−" button.',
      candidates: [
        { id: "el-11", description: 'Click the "6" button.' },
        { id: "el-12", description: 'Click the "−" button.' },
      ],
    },
    { done: true, stepTask: null, candidates: [], reason: "done" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Compute 6 - 7.", window: WINDOW, max_steps: 3, execute: true },
  });

  assert.equal(result.status, "succeeded");
  // el-11 已 confirmed，第二轮被剔除，只剩 el-12，于是也跳过 S1
  assert.deepEqual(driver.clicks, ["6", "−"]);
  assert.equal(decideCalls(model).length, 0);
});

test("loop: repeated failed pointer and scroll actions are blocked", () => {
  const blocked = blockedActions([
    { action: 'click "更多"', assert: "fail" },
    { action: 'click "更多"', assert: "unverified" },
    { action: "scroll down", assert: "fail" },
    { action: "scroll down", assert: "fail" },
    { action: "scroll up", assert: "fail" },
    { action: 'click "6"', assert: "fail" },
    { action: 'click "6"', assert: "confirmed" },
  ]);
  assert.deepEqual(blocked, [
    { action: 'click "更多"', attempts: 2, fails: 1 },
    { action: "scroll down", attempts: 2, fails: 2 },
  ]);
});

test("loop: a candidate that keeps failing stops the run with stalled", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ verify: (entry) => letterFor(entry.options, "fail") });
  const seen = [];
  const s2 = {
    enabled: true,
    async decide(args) {
      seen.push(structuredClone(args));
      return {
        done: false,
        stepTask: 'Click the "6" button.',
        candidates: [{ id: "el-11", description: 'Click the "6" button.' }],
      };
    },
  };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: 'Click the "6" button.', window: WINDOW, max_steps: 5, execute: true },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "stalled");
  assert.deepEqual(driver.clicks, ["6", "6"]);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[0].blocked, []);
  assert.deepEqual(seen[2].blocked, [{ action: 'click "6"', attempts: 2, fails: 2 }]);
});

test("loop: a blocked candidate is dropped while a usable one remains", async () => {
  const driver = createCalculatorDriver();
  let verdicts = 0;
  const model = createScriptedModel({
    verify: (entry) => letterFor(entry.options, verdicts++ < 2 ? "fail" : "confirmed"),
  });
  const plans = [
    { done: false, stepTask: 'Click the "6" button.', candidates: [{ id: "el-11", description: 'Click the "6" button.' }] },
    { done: false, stepTask: 'Click the "6" button.', candidates: [{ id: "el-11", description: 'Click the "6" button.' }] },
    {
      done: false,
      stepTask: "Click another key.",
      candidates: [
        { id: "el-11", description: 'Click the "6" button.' },
        { id: "el-12", description: 'Click the "−" button.' },
      ],
    },
    { done: true, stepTask: null, candidates: [], reason: "done" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Press keys.", window: WINDOW, max_steps: 4, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(driver.clicks, ["6", "6", "−"]);
  assert.equal(decideCalls(model).length, 0);
});

test("loop: each turn hands the planner the task, full history, and observation", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6", "×", "7", "="] });
  const seen = [];
  const s2 = {
    enabled: true,
    async decide(args) {
      seen.push(structuredClone(args));
      return { done: false, stepTask: `Step ${seen.length}.`, candidates: null };
    },
  };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 4, execute: true },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(result.steps, 4);
  assert.equal(seen.length, 4);
  assert.equal(seen[0].task, "Compute 6 x 7.");
  assert.deepEqual(seen[0].history, []);
  assert.equal("process" in seen[0], false);
  assert.ok(seen[0].view.elements.length > 0);
  assert.ok(seen[0].appshot.dataUrl.startsWith("data:image/png;base64,"));
  assert.ok(seen[0].screenshot.dataUrl.startsWith("data:image/png;base64,"));
  assert.equal(seen[1].history.length, 1);
  assert.deepEqual(seen[1].history[0], {
    turn: 1,
    step: "Step 1.",
    action: 'click "6"',
    assert: "confirmed",
  });
});

test("loop: history is the only progress record, no process is sent or emitted", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ labels: ["6", "×", "7"] });
  const seen = [];
  const events = [];
  const s2 = {
    enabled: true,
    async decide(args) {
      seen.push(structuredClone(args));
      return {
        done: false,
        stepTask: `Step ${seen.length}.`,
        candidates: null,
        process: { steps: [{ step: "type the expression", result: "", status: "doing" }], current: 1, done: false },
      };
    },
  };

  const result = await run({
    driver,
    model,
    s2,
    log: (type, data) => events.push({ type, data }),
    input: { goal: "Compute 6 x 7.", window: WINDOW, max_steps: 3, execute: true },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(seen.length, 3);
  for (const args of seen) assert.equal("process" in args, false);
  assert.deepEqual(seen.map((args) => args.history.length), [0, 1, 2]);
  const plans = events.filter((item) => item.type === "plan");
  assert.equal(plans.length, seen.length);
  for (const item of plans) assert.equal("process" in item.data, false);
});

test("loop: an empty planner candidate list stops without asking System 1", async () => {
  const driver = createCalculatorDriver();
  let calls = 0;
  const model = createScriptedModel({
    s1: () => {
      calls += 1;
      return "A";
    },
  });
  const s2 = {
    enabled: true,
    async decide() {
      return { done: false, stepTask: "Open Chrome.", candidates: null, candidatesEmpty: true, reason: "Chrome is not in this window" };
    },
  };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Open Chrome.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "no_candidate");
  assert.equal(calls, 0);
  assert.deepEqual(driver.clicks, []);
});

test("loop: a low-confidence round stops immediately", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({
    s1: (_entry, sample) => ["A", "B", "C"][sample],
  });
  const plans = [
    { done: false, stepTask: 'Click the "6" button.', candidates: null },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: 'Click the "6" button.', window: WINDOW, execute: true },
    config: { s1Samples: 3 },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "low_confidence");
  assert.equal(result.steps, 0);
  assert.deepEqual(driver.clicks, []);
});

test("loop: the running application list reaches the System 2 prompt", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ chatReplies: ['{"done":true,"stepTask":null,"reason":"ok"}'] });

  const result = await run({
    driver,
    model,
    input: { goal: "Check the display.", window: WINDOW, max_steps: 3, execute: true },
    config: { s2Available: true },
  });

  assert.equal(result.status, "succeeded");
  const text = model.chatCalls[0].messages[1].content[0].text;
  // Notes 在 list_windows 里没有窗口，被降级为 installed, not running
  assert.match(text, /Apps:\n- Calculator\* \(pid 4242\)\n- installed, not running: Notes/);
});

test("loop: both screenshots reach System 2 as image parts", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ chatReplies: ['{"done":true,"stepTask":null,"reason":"already done"}'] });

  const result = await run({
    driver,
    model,
    input: { goal: "Check the display.", window: WINDOW, execute: true },
    config: { s2Available: true },
  });

  assert.equal(result.status, "succeeded");
  const parts = model.chatCalls[0].messages[1].content;
  assert.ok(Array.isArray(parts));
  assert.equal(parts.length, 3);
  assert.deepEqual(parts[1], { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } });
  assert.deepEqual(parts[2], parts[1]);
});

test("loop: the System 2 prompt carries the new sections and control values", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({ chatReplies: ['{"done":true,"stepTask":null,"reason":"ok"}'] });

  const result = await run({
    driver,
    model,
    input: { goal: "Check the display.", window: WINDOW, max_steps: 3, execute: true },
    config: { s2Available: true },
  });

  assert.equal(result.status, "succeeded");
  const text = model.chatCalls[0].messages[1].content[0].text;
  assert.match(text, /^Task: Check the display\./);
  assert.doesNotMatch(text, /Process:/);
  assert.doesNotMatch(text, /Previous step:/);
  assert.match(text, /Window: Calculator — Calculator/);
  assert.match(text, /Accessibility:/);
  assert.doesNotMatch(text, /\[el-0\] "0" \(static text\)/);
  assert.match(text, /\[el-21\] "Password" \(text field\) password/);
  assert.match(text, /History:\n- none/);
  assert.match(text, /Images: 1\) frontmost application window, 2\) full desktop\./);
  assert.doesNotMatch(text, /hunter2/);
});

test("loop: a bring_to_front candidate reaches the driver and re-observes", async () => {
  const driver = createCalculatorDriver();
  const plans = [
    {
      done: false,
      stepTask: "Bring Notes to the front.",
      candidates: [
        {
          id: "app-1",
          action: "bring_to_front",
          app: { name: "Notes", pid: 9001, bundleId: null },
          description: "Bring Notes to the front.",
        },
      ],
    },
    { done: true, stepTask: null, candidates: [] },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const model = createScriptedModel({
    s1: (entry) => letterFor(entry.options, "app-1"),
  });

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Switch to Notes.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.steps, 1);
  assert.deepEqual(driver.actions, [{ name: "bring_to_front", args: { pid: 9001 } }]);
  assert.deepEqual(driver.clicks, []);
  // driver 回执即结论，不调 S1 看截图
  assert.equal(result.history[0].assert, "confirmed");
  assert.equal(model.s1Calls.length, 0);
  // 切换应用后 target 清空，下一轮重新解析前台窗口
  assert.equal(driver.calls.filter((c) => c.name === "list_apps").length >= 2, true);
});

test("loop: a partial bring_to_front receipt stays unverified without asking S1", async () => {
  const driver = createCalculatorDriver({
    bringToFrontResult: { effect: "partial", activated: false, code: "bring_to_front_not_frontmost" },
  });
  const plans = [
    {
      done: false,
      stepTask: "Bring Notes to the front.",
      candidates: [
        {
          id: "app-1",
          action: "bring_to_front",
          app: { name: "Notes", pid: 9001, bundleId: null },
          description: "Bring Notes to the front.",
        },
      ],
    },
    {
      done: false,
      stepTask: "Bring Notes to the front.",
      candidates: [
        {
          id: "app-1",
          action: "bring_to_front",
          app: { name: "Notes", pid: 9001, bundleId: null },
          description: "Bring Notes to the front.",
        },
      ],
    },
    { done: true, stepTask: null, candidates: [], reason: "Notes is frontmost" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const model = createScriptedModel({ labels: ["6"] });

  const result = await run({ driver, model, s2, input: { goal: "Switch to Notes.", window: WINDOW, execute: true } });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.history.map((entry) => entry.assert), ["unverified", "unverified"]);
  // 不产生假 fail，也不调 S1
  assert.equal(model.s1Calls.length, 0);
  assert.equal(driver.actions.filter((a) => a.name === "bring_to_front").length, 2);
});

test("loop: an app switch prints the driver-based verdict", async () => {
  const driver = createCalculatorDriver();
  const plans = [
    {
      done: false,
      stepTask: "Bring Notes to the front.",
      candidates: [
        {
          id: "app-1",
          action: "bring_to_front",
          app: { name: "Notes", pid: 9001, bundleId: null },
          description: "Bring Notes to the front.",
        },
      ],
    },
    { done: true, stepTask: null, candidates: [], reason: "Notes is frontmost" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const { text } = await runCapturing({
    driver,
    model: createScriptedModel({ labels: ["6"] }),
    s2,
    input: { goal: "Switch to Notes.", window: WINDOW, execute: true },
  });

  assert.match(text, /6 verify\s+confirmed · app switch \(driver\)/);
});

test("loop: launch_app without a window is unverified", async () => {
  const driver = createCalculatorDriver({ launchResult: { effect: "partial", windows: [] } });
  const plans = [
    {
      done: false,
      stepTask: "Launch Calculator.",
      candidates: [
        {
          id: "app-1",
          action: "launch_app",
          app: { name: "Calculator", bundleId: "com.apple.calculator" },
          description: "Launch Calculator.",
        },
      ],
    },
    { done: true, stepTask: null, candidates: [], reason: "calculator is open" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const model = createScriptedModel({ labels: ["6"] });

  const result = await run({ driver, model, s2, input: { goal: "打开计算器", window: WINDOW, execute: true } });

  assert.equal(result.history[0].assert, "unverified");
  assert.equal(model.s1Calls.length, 0);
  assert.ok(driver.actions.some((a) => a.name === "launch_app"));
});

test("loop: an icon-only candidate is clicked by token and recorded by its description", async () => {
  const driver = createCalculatorDriver({ iconButton: true });
  const plans = [
    {
      done: false,
      stepTask: "Click the send button.",
      candidates: [{ action: "click", id: "el-99", description: "blue send arrow at the bottom right" }],
    },
    { done: true, stepTask: null, candidates: [], reason: "the message left the composer" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const model = createScriptedModel({ verify: (entry) => letterFor(entry.options, "confirmed") });

  const result = await run({ driver, model, s2, input: { goal: "Send the message.", window: WINDOW, execute: true } });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(driver.clicks, ["(icon)"]);
  assert.equal(result.history[0].action, 'click "blue send arrow at the bottom right"');
});

test("loop: a scroll candidate is dispatched to the driver on the current window", async () => {
  const driver = createCalculatorDriver();
  const plans = [
    {
      done: false,
      stepTask: "Scroll down the list.",
      candidates: [
        {
          id: "scroll-1",
          action: "scroll",
          direction: "down",
          amount: 5,
          by: "line",
          elementId: "el-1",
          description: "Scroll down the list.",
        },
      ],
    },
    { done: true, stepTask: null, candidates: [] },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const model = createScriptedModel({
    s1: (entry) => letterFor(entry.options, "scroll-1"),
  });

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Scroll the list.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(driver.actions.length, 1);
  assert.equal(driver.actions[0].name, "scroll");
  assert.equal(driver.actions[0].args.direction, "down");
  assert.equal(driver.actions[0].args.amount, 5);
  assert.match(driver.actions[0].args.element_token, /^s\d+:1$/);
  assert.deepEqual(driver.actions[0].args.target, { kind: "window", pid: 4242, window_id: 7001 });
});

function scriptedS2(plan) {
  const plans = [plan, { done: true, stepTask: null, candidates: [] }];
  return { enabled: true, async decide() { return plans.shift(); } };
}

test("loop: a type candidate is dispatched as type_text with its element token", async () => {
  const driver = createCalculatorDriver();
  const plan = {
    done: false,
    stepTask: 'Type "hello" into the C field.',
    candidates: [{ id: "act-1", action: "type", elementId: "el-1", text: "hello", description: 'Type "hello" into the "C" field.' }],
  };
  const model = createScriptedModel({
    s1: (entry) => letterFor(entry.options, "act-1"),
  });

  const result = await run({
    driver,
    model,
    s2: scriptedS2(plan),
    input: { goal: "Type hello.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.steps, 1);
  assert.equal(driver.actions[0].name, "type_text");
  assert.equal(driver.actions[0].args.text, "hello");
  assert.equal(driver.actions[0].args.delivery_mode, "background");
  assert.match(driver.actions[0].args.element_token, /^s\d+:1$/);
  assert.deepEqual(driver.actions[0].args.target, { kind: "window", pid: 4242, window_id: 7001 });
});

test("loop: a set_value candidate is dispatched with pid and element token", async () => {
  const driver = createCalculatorDriver();
  const plan = {
    done: false,
    stepTask: 'Set the C field to "7".',
    candidates: [{ id: "act-1", action: "set_value", elementId: "el-1", text: "7", description: 'Set the "C" field to "7".' }],
  };
  const model = createScriptedModel({
    s1: (entry) => letterFor(entry.options, "act-1"),
  });

  const result = await run({
    driver,
    model,
    s2: scriptedS2(plan),
    input: { goal: "Set the field.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(driver.actions[0].name, "set_value");
  assert.equal(driver.actions[0].args.value, "7");
  assert.equal(driver.actions[0].args.pid, 4242);
  assert.equal(driver.actions[0].args.window_id, 7001);
});

test("loop: a key candidate becomes press_key without modifiers and hotkey with them", async () => {
  for (const [candidate, tool] of [
    [{ id: "act-1", action: "key", key: "escape", modifiers: [], description: "Press escape." }, "press_key"],
    [{ id: "act-1", action: "key", key: "l", modifiers: ["cmd"], description: "Press cmd+l." }, "hotkey"],
  ]) {
    const driver = createCalculatorDriver();
    const plan = { done: false, stepTask: candidate.description, candidates: [candidate] };
    const model = createScriptedModel({
      s1: (entry) => letterFor(entry.options, "act-1"),
    });

    const result = await run({
      driver,
      model,
      s2: scriptedS2(plan),
      input: { goal: "Press a key.", window: WINDOW, execute: true },
    });

    assert.equal(result.status, "succeeded", tool);
    assert.equal(driver.actions[0].name, tool);
    if (tool === "press_key") {
      assert.equal(driver.actions[0].args.key, "escape");
      assert.equal(driver.actions[0].args.modifiers, undefined);
    } else {
      assert.deepEqual(driver.actions[0].args.keys, ["cmd", "l"]);
    }
  }
});

test("loop: a double_click candidate reaches the driver", async () => {
  const driver = createCalculatorDriver();
  const plan = {
    done: false,
    stepTask: 'Double-click the "C" element.',
    candidates: [{ id: "act-1", action: "double_click", elementId: "el-1", description: 'Double-click the "C" element.' }],
  };
  const model = createScriptedModel({
    s1: (entry) => letterFor(entry.options, "act-1"),
  });

  const result = await run({
    driver,
    model,
    s2: scriptedS2(plan),
    input: { goal: "Double-click.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(driver.actions[0].name, "double_click");
  assert.match(driver.actions[0].args.element_token, /^s\d+:1$/);
});

test("loop: a drag candidate converts both elements to screenshot centres", async () => {
  const driver = createCalculatorDriver();
  const plan = {
    done: false,
    stepTask: 'Drag the "C" element to the "±" element.',
    candidates: [
      { id: "act-1", action: "drag", elementId: "el-1", toElementId: "el-2", description: 'Drag the "C" element to the "±" element.' },
    ],
  };
  const model = createScriptedModel({
    s1: (entry) => letterFor(entry.options, "act-1"),
  });

  const result = await run({
    driver,
    model,
    s2: scriptedS2(plan),
    input: { goal: "Drag it.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(driver.actions[0].name, "drag");
  assert.deepEqual(
    [driver.actions[0].args.from_x, driver.actions[0].args.from_y, driver.actions[0].args.to_x, driver.actions[0].args.to_y],
    [60, 125, 150, 125],
  );
});

test("loop: an invoke_menu candidate passes the menu path", async () => {
  const driver = createCalculatorDriver();
  const plan = {
    done: false,
    stepTask: "Choose the menu File > Save.",
    candidates: [{ id: "act-1", action: "invoke_menu", path: ["File", "Save"], description: "Choose the menu File > Save." }],
  };
  const model = createScriptedModel({
    s1: (entry) => letterFor(entry.options, "act-1"),
  });

  const result = await run({
    driver,
    model,
    s2: scriptedS2(plan),
    input: { goal: "Save the file.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(driver.actions[0].name, "invoke_menu");
  assert.deepEqual(driver.actions[0].args.path, ["File", "Save"]);
});
test("loop: switching application is a normal candidate", async () => {
  const driver = createCalculatorDriver();
  const plans = [
    {
      done: false,
      stepTask: "Bring Notes to the front.",
      candidates: [{ id: "app-1", action: "bring_to_front", app: { name: "Notes", pid: 9001 }, description: 'Bring "Notes" to the front.' }],
    },
    { done: true, stepTask: null, candidates: [], reason: "Notes is frontmost" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const model = createScriptedModel({ s1: (entry) => letterFor(entry.options, "app-1") });

  const result = await run({ driver, model, s2, input: { goal: "切到 Notes", execute: true } });

  assert.equal(result.status, "succeeded");
  const switchAction = driver.actions.find((action) => action.name === "bring_to_front");
  assert.ok(switchAction, "a running application is brought to the front");
  assert.deepEqual(switchAction.args, { pid: 9001 });
  assert.equal(result.history[0].assert, "confirmed");
  assert.equal(model.s1Calls.length, 0);
});

test("loop: launching an application is a normal candidate", async () => {
  const driver = createCalculatorDriver();
  const plans = [
    {
      done: false,
      stepTask: "Launch Calculator.",
      candidates: [{ id: "app-1", action: "launch_app", app: { name: "Calculator", bundleId: "com.apple.calculator" }, description: "Launch Calculator." }],
    },
    { done: true, stepTask: null, candidates: [], reason: "calculator is open" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const model = createScriptedModel({ s1: (entry) => letterFor(entry.options, "app-1") });

  const result = await run({ driver, model, s2, input: { goal: "打开计算器", execute: true } });

  assert.equal(result.status, "succeeded");
  const launch = driver.actions.find((action) => action.name === "launch_app");
  assert.ok(launch, "an installed app that is not running must be launched");
  assert.deepEqual(launch.args, { bundle_id: "com.apple.calculator" });
  assert.deepEqual(result.window, { pid: 4242, windowId: 7001, app: "Calculator", title: "Calculator" });
  assert.equal(result.history[0].assert, "confirmed");
  assert.equal(model.s1Calls.length, 0);
});

test("loop: without a window, the frontmost window is observed", async () => {
  const driver = createCalculatorDriver();
  let seen = null;
  const s2 = {
    enabled: true,
    async decide(args) {
      seen = args.view;
      return { done: true, stepTask: null, candidates: [], reason: "already there" };
    },
  };

  const result = await run({ driver, model: createScriptedModel({}), s2, input: { goal: "读一下当前窗口", execute: true } });

  assert.equal(result.status, "succeeded");
  assert.equal(seen.appName, "Calculator");
  assert.ok(!driver.actions.some((action) => action.name === "launch_app"));
  assert.equal(result.window.windowId, 7001);
});

test("loop: a host window is hidden from the planner", async () => {
  const driver = createCalculatorDriver({ appName: "Kimi Code" });
  const events = [];
  let seen = null;
  const s2 = {
    enabled: true,
    async decide(args) {
      seen = args.view;
      return { done: true, stepTask: null, candidates: [], reason: "done without looking" };
    },
  };

  const result = await run({
    driver,
    model: createScriptedModel({}),
    s2,
    input: { goal: "随便做点什么", execute: true },
    log: (type, data) => events.push({ type, data }),
  });

  assert.equal(seen.none, true);
  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "window_not_ready");
  assert.ok(events.some((entry) => entry.type === "observe.host"));
});

test("loop: no window at all still reaches the planner", async () => {
  const driver = createCalculatorDriver();
  const baseCall = driver.callTool.bind(driver);
  driver.callTool = async (name, args = {}) => {
    if (name === "list_apps") return { apps: [] };
    if (name === "list_windows") return { windows: [] };
    return baseCall(name, args);
  };
  const plans = [
    {
      done: false,
      stepTask: "Launch Calculator.",
      candidates: [{ id: "app-1", action: "launch_app", app: { name: "Calculator", bundleId: "com.apple.calculator" }, description: "Launch Calculator." }],
    },
    { done: true, stepTask: null, candidates: [], reason: "calculator is open" },
  ];
  const seen = [];
  const s2 = {
    enabled: true,
    async decide(args) {
      seen.push(args.view);
      return plans.shift();
    },
  };
  const model = createScriptedModel({ s1: (entry) => letterFor(entry.options, "app-1") });

  const result = await run({ driver, model, s2, input: { goal: "打开计算器", execute: true } });

  assert.equal(seen[0].none, true);
  assert.ok(driver.actions.some((action) => action.name === "launch_app"));
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.window, { pid: 4242, windowId: 7001, app: "Calculator", title: "Calculator" });
});

test("loop: act line ends with the S1 verdict, not the driver effect", async () => {
  const driver = createCalculatorDriver();
  // driver 回执是 confirmed；S1 verify 判 unverified，act 行尾必须跟 S1
  const model = createScriptedModel({
    labels: ["6"],
    verify: (entry) => letterFor(entry.options, "unverified"),
  });
  const plans = [
    { done: false, stepTask: 'Click the "6" button.' },
    { done: true, stepTask: null, candidates: [], reason: "the display shows 6" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const { result, text } = await runCapturing({
    driver,
    model,
    s2,
    input: { goal: 'Click the "6" button.', window: WINDOW, max_steps: 2, execute: true },
  });

  assert.equal(result.status, "succeeded");
  const block = text.slice(text.indexOf("▸ turn 1"), text.indexOf("▸ turn 2"));
  const act = block.split("\n").find((line) => /^\s+4 act\b/.test(line));
  assert.match(act, /click 6 · unverified$/);
  assert.doesNotMatch(act, /confirmed/);
  assert.ok(block.indexOf("4 act") < block.indexOf("5 observe"));
  assert.ok(block.indexOf("5 observe") < block.indexOf("6 verify"));
});
test("loop: a scroll with no visible effect is recorded as fail without asking System 1", async () => {
  const driver = createCalculatorDriver();
  const plans = [
    {
      done: false,
      stepTask: "Scroll down the list.",
      candidates: [
        {
          id: "scroll-1",
          action: "scroll",
          direction: "down",
          amount: 5,
          elementId: "el-1",
          description: "Scroll down the list.",
        },
      ],
    },
    { done: true, stepTask: null, candidates: [] },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const model = createScriptedModel({ s1: () => "A" });
  const events = [];
  const result = await run({
    driver,
    model,
    s2,
    log: (type, data) => events.push({ type, data }),
    input: { goal: "Scroll the list.", window: WINDOW, execute: true },
  });

  assert.equal(result.status, "succeeded");
  const verify = events.find((entry) => entry.type === "verify");
  assert.equal(verify.data.verdict, "fail");
  assert.equal(verify.data.reason, "scroll had no visible effect");
  assert.deepEqual(result.history.map((entry) => entry.assert), ["fail"]);
});
test("loop: a scroll that never moves the view stops the run with stalled", async () => {
  const driver = createCalculatorDriver();
  const s2 = {
    enabled: true,
    async decide() {
      return {
        done: false,
        stepTask: "Scroll down the list.",
        candidates: [
          {
            id: "scroll-1",
            action: "scroll",
            direction: "down",
            amount: 5,
            elementId: "el-1",
            description: "Scroll down the list.",
          },
        ],
      };
    },
  };
  const result = await run({
    driver,
    model: createScriptedModel({}),
    s2,
    input: { goal: "Scroll the list.", window: WINDOW, max_steps: 8, execute: true },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "stalled");
  assert.match(result.message, /scroll down \(2x, 2 failed\)/);
  assert.equal(driver.actions.filter((entry) => entry.name === "scroll").length, 2);
  assert.deepEqual(result.history.map((entry) => entry.assert), ["fail", "fail"]);
});

// ---- 结构化 verify：能读 AX 的结论不交给 S1 看截图 ----

test("loop: typing is confirmed from the accessibility value without asking System 1", async () => {
  const driver = createCalculatorDriver({ composer: true });
  const model = createScriptedModel({ labels: [] });
  const plans = [
    {
      done: false,
      stepTask: 'Type "hello" into the Message field.',
      candidates: [
        { id: "act-1", action: "type", elementId: "el-50", text: "hello", description: 'Type "hello" into the "Message" field.' },
      ],
    },
    { done: true, stepTask: null, candidates: [], reason: "typed" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Type hello into the message field.", window: WINDOW, max_steps: 3, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(driver.draft, "hello");
  assert.equal(verifyCalls(model).length, 0);
  assert.deepEqual(result.history.map((entry) => entry.assert), ["confirmed"]);
});

test("loop: a send that leaves the draft in the field is never confirmed", async () => {
  const driver = createCalculatorDriver({ composer: true, iconButton: true });
  const model = createScriptedModel({ labels: [] });
  const plans = [
    {
      done: false,
      stepTask: 'Type "gamma summary" into the Message field.',
      candidates: [
        {
          id: "act-1",
          action: "type",
          elementId: "el-50",
          text: "gamma summary",
          description: 'Type "gamma summary" into the "Message" field.',
        },
      ],
    },
    {
      done: false,
      stepTask: "Send the summary in the composer.",
      candidates: [{ id: "el-99", action: "click", description: "blue send arrow in the composer row" }],
    },
    { done: true, stepTask: null, candidates: [], reason: "sent" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Send the summary to myself.", window: WINDOW, max_steps: 4, execute: true },
  });

  // 打字那步 AX 直接确认；发送那步 S1 会照着“画面变了”给 confirmed，草稿没动把它压回 unverified
  assert.deepEqual(result.history.map((entry) => entry.assert), ["confirmed", "unverified"]);
  assert.equal(driver.draft, "gamma summary");
});

test("loop: a send that clears the composer stays confirmed", async () => {
  const driver = createCalculatorDriver({ composer: true });
  const model = createScriptedModel({ labels: [] });
  const plans = [
    {
      done: false,
      stepTask: 'Type "draft" into the Message field.',
      candidates: [
        { id: "act-1", action: "type", elementId: "el-50", text: "draft", description: 'Type "draft" into the "Message" field.' },
      ],
    },
    {
      done: false,
      stepTask: "Send the message in the composer.",
      candidates: [{ id: "act-2", action: "key", key: "return", modifiers: [], description: "Press return." }],
    },
    { done: true, stepTask: null, candidates: [], reason: "sent" },
  ];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Send the message.", window: WINDOW, max_steps: 4, execute: true },
  });

  assert.equal(driver.draft, "");
  assert.deepEqual(result.history.map((entry) => entry.assert), ["confirmed", "confirmed"]);
});

// ---- 完成声明必须有屏上证据 ----

test("loop: a done claim is checked against the observation before it counts", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({
    chatReplies: [JSON.stringify({ done: true, stepTask: null, candidates: [], reason: "the answer is on screen" })],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const events = [];

  const result = await run({
    driver,
    model,
    s2,
    log: (type) => events.push(type),
    input: { goal: "Check the display.", window: WINDOW, max_steps: 2, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(model.doneCheckCalls.length, 1);
  assert.equal(events.includes("plan.checked"), true);
});

test("loop: a done claim without evidence on screen is rejected and retried", async () => {
  const driver = createCalculatorDriver();
  const claims = [
    JSON.stringify({ done: true, stepTask: null, candidates: [], reason: "the message was sent" }),
    JSON.stringify({ done: true, stepTask: null, candidates: [], reason: "the message was sent" }),
    JSON.stringify({ done: true, stepTask: null, candidates: [], reason: "the message was sent" }),
  ];
  const model = createScriptedModel({
    chatReplies: claims,
    doneChecks: [
      { complete: false, missing: "nothing shows the message left the composer" },
      { complete: false, missing: "nothing shows the message left the composer" },
      { complete: false, missing: "nothing shows the message left the composer" },
    ],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Send the summary to myself.", window: WINDOW, max_steps: 4, execute: true },
  });

  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "plan_done_unverified");
  assert.match(result.message, /nothing shows the message left the composer/);
  assert.equal(driver.clicks.length, 0);
  // 第二次规划要带上被打回的原因，模型才有机会改
  const second = model.chatCalls[1];
  assert.match(promptOf(second.messages), /completion claim was rejected: nothing shows the message left the composer/);
});

test("loop: a done check that fails to run does not turn into a false failure", async () => {
  const driver = createCalculatorDriver();
  const model = createScriptedModel({
    chatReplies: [JSON.stringify({ done: true, stepTask: null, candidates: [], reason: "done" })],
  });
  const brokenModel = {
    async chat(call) {
      if (String(call.messages[0].content).includes("completion checker")) {
        const err = new Error("gateway timeout");
        err.code = "timeout";
        throw err;
      }
      return model.chat(call);
    },
    s1Calls: model.s1Calls,
    chatCalls: model.chatCalls,
    doneCheckCalls: model.doneCheckCalls,
  };
  const s2 = createS2({ model: brokenModel, config: testConfig({ s2Available: true }) });

  const result = await run({
    driver,
    model: brokenModel,
    s2,
    input: { goal: "Check the display.", window: WINDOW, max_steps: 2, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.message, "done");
});

test("loop: an unusable done check reply is treated as unchecked, not as proof", async () => {
  const driver = createCalculatorDriver();
  const claim = JSON.stringify({ done: true, stepTask: null, candidates: [], reason: "done" });
  const ungrounded = { complete: true, evidence: "the message summary was sent to 李晨", missing: "" };
  const model = createScriptedModel({
    chatReplies: [claim, claim, claim],
    doneChecks: [ungrounded, { ...ungrounded }, { ...ungrounded }],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Send the summary to 李晨.", window: WINDOW, max_steps: 5, execute: true },
  });

  // 引用的那行字不在这一次观察里：claim 不算成立
  assert.equal(result.status, "needs_input");
  assert.equal(result.reason, "plan_done_unverified");
  assert.match(result.message, /no such line in this observation/);
  assert.equal(driver.clicks.length, 0);
});

// ---- 焦点被同一 app 的另一个窗口抢走 ----

test("loop: a window that steals focus is followed instead of failing the run", async () => {
  const driver = createCalculatorDriver({ composer: true, focusErrorOnce: true, extraWindowId: 7002 });
  const model = createScriptedModel({ labels: [] });
  const type = {
    done: false,
    stepTask: 'Type "gamma" into the Message field.',
    candidates: [
      { id: "act-1", action: "type", elementId: "el-50", text: "gamma", description: 'Type "gamma" into the "Message" field.' },
    ],
  };
  const plans = [type, { ...type, candidates: [{ ...type.candidates[0], id: "act-2" }] }, { done: true, stepTask: null, candidates: [], reason: "typed" }];
  const s2 = { enabled: true, async decide() { return plans.shift(); } };
  const events = [];

  const result = await run({
    driver,
    model,
    s2,
    log: (type) => events.push(type),
    input: { goal: "Type gamma into the message field.", window: WINDOW, max_steps: 5, execute: true },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(events.includes("retarget"), true);
  assert.deepEqual(result.history.map((entry) => entry.assert), ["unverified", "confirmed"]);
  assert.match(result.history[0].action, /\(retarget\)$/);
  assert.equal(driver.draft, "gamma");
});

test("loop: retargeting gives up after four focus changes", async () => {
  const driver = createCalculatorDriver({ composer: true, extraWindowId: 7002 });
  const model = createScriptedModel({ labels: [] });
  // 每次都抛，模拟焦点一直在另一个窗口上拿不到 AX（换不到的那个窗口不存在）
  driver.callTool = (() => {
    const original = driver.callTool;
    let calls = 0;
    return async (name, args = {}) => {
      if (name === "type_text" && calls++ < 10) {
        throw Object.assign(new Error('type_text failed: exact target window did not become focused: window_id 7002 "" holds focus'), {
          code: "driver_error",
        });
      }
      return original(name, args);
    };
  })();
  const type = {
    done: false,
    stepTask: 'Type "gamma" into the Message field.',
    candidates: [
      { id: "act-1", action: "type", elementId: "el-50", text: "gamma", description: 'Type "gamma" into the "Message" field.' },
    ],
  };
  const s2 = { enabled: true, async decide() { return { ...type, candidates: [{ ...type.candidates[0] }] }; } };

  const result = await run({
    driver,
    model,
    s2,
    input: { goal: "Type gamma into the message field.", window: WINDOW, max_steps: 12, execute: true },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.reason, "driver_error");
  assert.equal(result.history.filter((entry) => /\(retarget\)$/.test(entry.action)).length, 4);
});
test("loop: a pre-aborted caller signal returns cancelled with the stable result shape", async () => {
  const controller = new AbortController();
  controller.abort();
  const events = [];
  const runtime = await createRuntime(testConfig(), {
    client: createCalculatorDriver(),
    model: createScriptedModel({ labels: [] }),
  });
  try {
    const result = await runCua(
      { goal: "Click the 6 button.", window: WINDOW, max_steps: 1, execute: true },
      runtime,
      { signal: controller.signal, onEvent: (type, fields) => events.push({ type, ...fields }) },
    );

    assert.equal(result.status, "cancelled");
    assert.equal(result.reason, "cancelled");
    for (const key of [
      "status",
      "reason",
      "message",
      "steps",
      "turns",
      "duration_ms",
      "summary",
      "last_state",
      "history",
      "window",
      "decision",
      "model_revision",
    ]) {
      assert.ok(key in result, `missing ${key}`);
    }
    assert.ok(events.some((entry) => entry.type === "run.start"));
  } finally {
    runtime.close();
  }
});