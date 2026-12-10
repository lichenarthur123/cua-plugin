import test from "node:test";
import assert from "node:assert/strict";

import { buildS2Messages, createS2, parsePlan } from "../src/s2.js";
import { createScriptedModel, testConfig } from "./fakes.js";

function fixtureView(extra = {}) {
  const elements = [];
  for (let i = 0; i < 100; i++) {
    elements.push({
      id: `el-${i}`,
      index: i,
      token: `s1:${i}`,
      role: "push button",
      label: `B${i}`,
      enabled: true,
      clickable: true,
      frame: { x: 10, y: 10 + i, w: 20, h: 20 },
      screenshotFrame: { x: 10, y: 10 + i, w: 20, h: 20 },
    });
  }
  elements.push({
    id: "el-100",
    index: 100,
    token: null,
    role: "static text",
    label: "42",
    enabled: true,
    clickable: false,
    frame: null,
    screenshotFrame: null,
  });
  return {
    appName: "Calculator",
    windowTitle: "Calculator",
    windowBounds: { x: 0, y: 0, w: 400, h: 600 },
    elementsComplete: true,
    elements,
    ...extra,
  };
}

const SHOT = { mimeType: "image/png", dataUrl: "data:image/png;base64,abc" };

test("s2: prompt carries task, window, accessibility, apps, and full history", () => {
  const messages = buildS2Messages({
    task: "Compute 6 x 7.",
    view: fixtureView(),
    history: [{ turn: 1, step: 'Click the "6" button.', action: 'click "6"', assert: "confirmed" }],
  });

  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /one JSON object/);
  assert.match(messages[0].content, /Task:/);

  const user = messages[1].content;
  assert.equal(typeof user, "string");
  const order = ["Task: Compute 6 x 7.", "Window: Calculator — Calculator", "Accessibility:", "Apps:", "History:", "Based on the information above, decide whether Task is complete."];
  let at = -1;
  for (const marker of order) {
    const next = user.indexOf(marker);
    assert.ok(next > at, `${marker} should come after the previous section`);
    at = next;
  }
  assert.doesNotMatch(user, /Process:/);
  assert.doesNotMatch(messages[0].content, /Process:/);
  assert.doesNotMatch(user, /Previous step:/);
  assert.match(user, /- turn 1 \| step: Click the "6" button\. \| action: click "6" \| assert: confirmed/);
  assert.match(user, /\[el-3\] "B3" \(push button, clickable\)/);
  assert.equal((user.match(/^- \[el-/gm) || []).length, 100);
});

test("s2: only interactive elements are listed, with a truncation note", () => {
  const elements = Array.from({ length: 250 }, (_, i) => ({
    id: `el-${i}`,
    index: i,
    role: "push button",
    label: `B${i}`,
    token: `t${i}`,
    enabled: true,
    clickable: true,
  }));
  const user = buildS2Messages({ task: "g", view: fixtureView({ elements }) }).at(1).content;
  assert.equal((user.match(/^- \[el-/gm) || []).length, 200);
  assert.match(user, /\(showing 200 of 250 interactive elements; ids beyond this list are not available\)/);
});

test("s2: icon-only controls are listed without a label, window chrome is not", () => {
  const view = fixtureView({
    elements: [
      { id: "el-0", index: 0, role: "push button", label: "", token: "t0", enabled: true, clickable: true },
      { id: "el-1", index: 1, role: "push button", label: "   ", token: "t1", enabled: true, clickable: true, subrole: "AXCloseButton" },
      { id: "el-2", index: 2, role: "push button", label: "Save", token: "t2", enabled: true, clickable: true },
      { id: "el-3", index: 3, role: "aximage", label: "", token: "t3", enabled: true, clickable: false },
    ],
  });
  const user = buildS2Messages({ task: "g", view }).at(1).content;
  assert.match(user, /\[el-0\] \(no label\)/);
  assert.match(user, /\[el-2\] "Save"/);
  assert.doesNotMatch(user, /\[el-1\]/);
  assert.doesNotMatch(user, /\[el-3\]/);
});

test("s2: element positions are given in window-image pixels", () => {
  const view = fixtureView({
    imageBounds: { x: 100, y: 50, w: 500, h: 400 },
    imageWidth: 1000,
    elements: [
      {
        id: "el-0",
        index: 0,
        token: "t0",
        role: "push button",
        label: "Go",
        enabled: true,
        clickable: true,
        screenCenter: { x: 200, y: 150 },
        min: null,
        max: null,
      },
    ],
  });
  const user = buildS2Messages({ task: "g", view }).at(1).content;
  assert.match(user, /\[el-0\] "Go" \(push button, clickable\) at image 200,200/);
});

test("s2: an icon-only click needs the planner's visual description", () => {
  const view = fixtureView({
    elements: [
      { id: "el-0", index: 0, token: "t0", role: "push button", label: "", enabled: true, clickable: true },
    ],
  });
  const plan = (candidates) =>
    parsePlan(JSON.stringify({ stepTask: "Click the send button.", candidates, done: false, reason: "x" }), {
      task: "send",
      view,
      apps: [],
    });

  const ok = plan([{ id: "el-0", description: "blue send arrow at the bottom right" }]);
  assert.equal(ok.candidates.length, 1);
  assert.equal(ok.candidates[0].description, "blue send arrow at the bottom right");

  const missing = plan([{ id: "el-0" }]);
  assert.equal(missing.candidatesRejected, true);
});

test("s2: read-only text is listed without an id and cannot look clickable", () => {
  const view = fixtureView({
    elements: [
      {
        id: "el-0",
        index: 0,
        role: "static text",
        label: "399.00",
        value: "399.00",
        enabled: true,
        clickable: false,
        actions: ["AXShowMenu", "AXScrollToVisible"],
      },
      {
        id: "el-1",
        index: 1,
        role: "link",
        label: "查看详情",
        enabled: true,
        clickable: true,
        actions: ["AXPress", "AXShowMenu"],
      },
    ],
  });
  const user = buildS2Messages({ task: "g", view }).at(1).content;
  assert.match(user, /\[el-1\] "查看详情"/);
  assert.doesNotMatch(user, /\[el-0\]/);
  assert.match(user, /^- "399\.00" \(static text\)$/m);
});

test("s2: a text-clickable row is listed with an id and is a valid click target", () => {
  const view = fixtureView({
    elements: [
      {
        id: "el-0",
        index: 0,
        role: "static text",
        label: "gamma讨论",
        token: "t0",
        textClickable: true,
        clickable: false,
        enabled: true,
        actions: ["AXShowMenu"],
      },
      {
        id: "el-1",
        index: 1,
        role: "static text",
        label: "12月1日",
        token: null,
        clickable: false,
        enabled: true,
        actions: ["AXShowMenu"],
      },
    ],
  });
  const user = buildS2Messages({ task: "g", view }).at(1).content;
  assert.match(user, /\[el-0\] "gamma讨论" \(static text, text-clickable\)/);
  assert.match(user, /^- "12月1日" \(static text\)$/m);

  const plan = parsePlan(
    JSON.stringify({ done: false, stepTask: 'Click the "gamma讨论" chat row.', candidates: [{ id: "el-0" }] }),
    { task: "g", view },
  );
  assert.deepEqual(plan.candidates, [
    { id: "el-0", action: "click", description: 'Click the "gamma讨论" element.' },
  ]);
});

test("s2: blocked actions are listed in the prompt and disappear when empty", () => {
  const view = fixtureView();
  const blocked = buildS2Messages({
    task: "g",
    view,
    blocked: [{ action: 'click "更多"', attempts: 3, fails: 2 }],
  }).at(1).content;
  assert.match(blocked, /Blocked actions:\n- click "更多" \(3 attempts, 2 failed\)/);

  const clean = buildS2Messages({ task: "g", view }).at(1).content;
  assert.doesNotMatch(clean, /Blocked actions:/);
});

test("s2: the prompt lists running applications and marks the frontmost one", () => {
  const base = { task: "g", view: fixtureView() };

  const empty = buildS2Messages(base).at(1).content;
  assert.match(empty, /Apps:\n\(no application information available\)/);

  const user = buildS2Messages({
    ...base,
    apps: [
      { name: "Notes", pid: 9001, running: true, active: false },
      { name: "Calculator", pid: 4242, running: true, active: true },
      { name: "Safari", pid: 0, running: false },
    ],
  }).at(1).content;
  assert.match(user, /Apps:\n- Calculator\* \(pid 4242\)\n- Notes \(pid 9001\)\n- installed, not running: Safari\nHistory:/);
  assert.doesNotMatch(user, /- Safari\*/);
  assert.doesNotMatch(user, /- Calculator\* \(pid 4242\).*\[el-/s);
});

test("s2: the application list is capped and says so", () => {
  const running = Array.from({ length: 40 }, (_, i) => ({ name: `App${i}`, pid: 500 + i, running: true, active: i === 0 }));
  const installed = Array.from({ length: 160 }, (_, i) => ({ name: `Idle${i}`, running: false }));
  const user = buildS2Messages({ task: "g", view: fixtureView(), apps: [...running, ...installed] }).at(1).content;
  assert.equal((user.match(/^- App\d+/gm) || []).length, 30);
  assert.match(user, /- \(showing 30 of 40 running applications\)/);
  assert.match(user, /\+10 more/);
  assert.match(user, /- installed, not running: Idle0, Idle1, Idle2/);
});

test("s2: element lines carry values and control state", () => {
  const view = fixtureView({ elements: [
    { id: "el-0", index: 0, role: "text field", label: "Search", value: "coffee", selected: true, enabled: true, clickable: true, token: "t" },
    { id: "el-1", index: 1, role: "check box", label: "Sync", valueDescription: "on", enabled: false, clickable: true, token: "t2" },
  ] });
  const user = buildS2Messages({ task: "g", view }).at(1).content;
  assert.match(user, /\[el-0\] "Search" \(text field, clickable\) value="coffee" selected/);
  assert.match(user, /\[el-1\] "Sync" \(check box, clickable, disabled\) state="on"/);
});

test("s2: the first round has no history and no Process section", () => {
  const user = buildS2Messages({ task: "g", view: fixtureView() }).at(1).content;
  assert.doesNotMatch(user, /Process:/);
  assert.doesNotMatch(user, /Previous step:/);
  assert.match(user, /^Task: g\nWindow: Calculator — Calculator\nAccessibility:/);
  assert.match(user, /History:\n- none/);
});

test("s2: history renders every turn as step, action, assert", () => {
  const user = buildS2Messages({
    task: "g",
    view: fixtureView(),
    history: [{ turn: 2, step: 'Click the "6" button.', action: 'click "6"', assert: "confirmed" }],
  }).at(1).content;
  assert.match(user, /- turn 2 \| step: Click the "6" button\. \| action: click "6" \| assert: confirmed/);
});

test("s2: history is never truncated", () => {
  const history = Array.from({ length: 12 }, (_, i) => ({
    turn: i + 1,
    step: `Step ${i + 1}.`,
    action: `click "B${i + 1}"`,
    assert: "confirmed",
  }));
  const user = buildS2Messages({ task: "g", view: fixtureView(), history }).at(1).content;
  assert.match(user, /- turn 1 \|/);
  assert.match(user, /- turn 12 \|/);
  assert.equal((user.match(/^- turn \d+ \|/gm) || []).length, 12);
});

test("s2: both screenshots become image parts, application window first", () => {
  const messages = buildS2Messages({
    task: "g",
    view: fixtureView(),
    screenshot: { ...SHOT, dataUrl: "data:image/png;base64,desktop" },
    appshot: { ...SHOT, dataUrl: "data:image/png;base64,app" },
  });
  const parts = messages[1].content;
  assert.ok(Array.isArray(parts));
  assert.equal(parts[0].type, "text");
  assert.match(parts[0].text, /Images: 1\) frontmost application window, 2\) full desktop\./);
  assert.deepEqual(parts[1], { type: "image_url", image_url: { url: "data:image/png;base64,app" } });
  assert.deepEqual(parts[2], { type: "image_url", image_url: { url: "data:image/png;base64,desktop" } });
});

test("s2: a single screenshot still produces one image part", () => {
  const parts = buildS2Messages({ task: "g", view: fixtureView(), screenshot: SHOT }).at(1).content;
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[1], { type: "image_url", image_url: { url: SHOT.dataUrl } });
});

test("s2: parsePlan accepts plain JSON and fenced JSON", () => {
  const plain = parsePlan('{"done":false,"stepTask":"Click the \\"7\\" button.","reason":"next digit"}', {
    task: "g",
    view: fixtureView(),
  });
  assert.deepEqual(plain, {
    done: false,
    stepTask: 'Click the "7" button.',
    candidates: null,
    reason: "next digit",
  });

  const fenced = parsePlan('Sure.\n```json\n{"done":false,"stepTask":"Click the \\"×\\" button."}\n```', {
    task: "g",
    view: fixtureView(),
  });
  assert.equal(fenced.stepTask, 'Click the "×" button.');
});

test("s2: candidates become S1-ready objects, filtered by actionability", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Click 7.",
      candidates: [
        { id: "el-7", description: 'Click the "B7" button.' },
        { id: "el-8" },
        { id: "el-9" },
        { id: "el-100" },
        "el-500",
        "nope",
        { id: "el-7", description: "duplicate" },
      ],
    }),
    { task: "g", view: fixtureView() },
  );
  assert.deepEqual(plan.candidates, [
    { id: "el-7", action: "click", description: 'Click the "B7" button.' },
    { id: "el-8", action: "click", description: 'Click the "B8" button.' },
    { id: "el-9", action: "click", description: 'Click the "B9" button.' },
  ]);

  const none = parsePlan('{"done":false,"stepTask":"Click 7.","candidates":[{"id":"el-100"}]}', { task: "g", view: fixtureView() });
  assert.equal(none.candidates, null);

  const mismatched = parsePlan(
    JSON.stringify({ done: false, stepTask: "Click 7.", candidates: [{ id: "el-7", description: 'Click the "B8" button.' }] }),
    { task: "g", view: fixtureView() },
  );
  assert.deepEqual(mismatched.candidates, [{ id: "el-7", action: "click", description: 'Click the "B7" button.' }]);

  const many = Array.from({ length: 40 }, (_, i) => ({ id: `el-${i}`, description: `Click B${i}.` }));
  const capped = parsePlan(JSON.stringify({ done: false, stepTask: "g", candidates: many }), { task: "g", view: fixtureView() });
  assert.equal(capped.candidates.length, 26);
});

test("s2: malformed replies are rejected", () => {
  const replies = [
    "not json",
    '{"stepTask":"Click."}',
    '{"done":"yes","stepTask":"Click."}',
    '{"done":false,"stepTask":"   "}',
    JSON.stringify({ done: false, stepTask: "x".repeat(501) }),
  ];
  for (const reply of replies) {
    assert.throws(
      () => parsePlan(reply, { task: "g", view: fixtureView() }),
      (err) => err.code === "invalid_decision",
      reply,
    );
  }
});

test("s2: done=true clears the step and is decided only by the top-level field", () => {
  const plan = parsePlan(
    '{"done":true,"stepTask":"ignored","candidates":["el-7"],"reason":"display shows 42"}',
    { task: "g", view: fixtureView() },
  );
  assert.equal(plan.done, true);
  assert.equal(plan.stepTask, null);
  assert.equal(plan.candidates, null);
  assert.equal(plan.reason, "display shows 42");
  assert.equal("process" in plan, false);

  const legacy = parsePlan(
    '{"done":false,"stepTask":"Click 7.","process":{"done":true,"steps":[{"step":"compute","status":"done"}]}}',
    { task: "g", view: fixtureView() },
  );
  assert.equal(legacy.done, false);
  assert.equal("process" in legacy, false);
});

test("s2: disabled System 2 uses the task as a single step", async () => {
  const model = createScriptedModel();
  const s2 = createS2({ model, config: testConfig({ s2Available: false }) });
  const plan = await s2.decide({ task: "Compute 6 x 7.", view: fixtureView() });
  assert.equal(s2.enabled, false);
  assert.equal(plan.done, false);
  assert.equal(plan.stepTask, "Compute 6 x 7.");
  assert.equal(plan.candidates, null);
  assert.equal("process" in plan, false);
  assert.equal(model.chatCalls.length, 0);
});

test("s2: requests without a task or with a malformed view are rejected", async () => {
  const s2 = createS2({ model: createScriptedModel(), config: testConfig({ s2Available: true }) });
  await assert.rejects(() => s2.decide({ task: "", view: fixtureView() }), (err) => err.code === "invalid_request");
  await assert.rejects(() => s2.decide({ task: "g", view: { elements: "nope" } }), (err) => err.code === "invalid_request");
});

test("s2: done=false with no stepTask and empty candidates means the step is blocked", () => {
  const plan = parsePlan(
    JSON.stringify({ done: false, stepTask: null, candidates: [], reason: "Chrome is not in this window" }),
    { task: "Open Chrome.", view: fixtureView() },
  );
  assert.equal(plan.candidatesEmpty, true);
  assert.equal(plan.stepTask, null);
  assert.equal(plan.reason, "Chrome is not in this window");
});

test("s2: a missing stepTask with real candidates is still invalid", () => {
  assert.throws(
    () => parsePlan(JSON.stringify({ done: false, candidates: [{ id: "el-7" }] }), { task: "g", view: fixtureView() }),
    /no stepTask/,
  );
});

test("s2: a missing top-level done is rejected, process.done no longer counts", () => {
  const reply = JSON.stringify({
    stepTask: "Click 7.",
    candidates: [{ id: "el-7" }],
    process: { steps: [{ step: "type", status: "doing" }], current: 1, done: false },
  });
  assert.throws(
    () => parsePlan(reply, { task: "Compute 6 x 7.", view: fixtureView() }),
    (err) => err.code === "invalid_decision",
  );
});

test("s2: an explicitly empty candidate list is flagged for the loop", () => {
  const plan = parsePlan(JSON.stringify({ done: false, stepTask: "Open Chrome.", candidates: [], reason: "not in this window" }), {
    task: "Open Chrome.",
    view: fixtureView(),
  });
  assert.equal(plan.candidates, null);
  assert.equal(plan.candidatesEmpty, true);
  assert.equal(plan.candidatesRejected, undefined);
});

test("s2: thinking can be turned off", async () => {
  const model = createScriptedModel({
    chatReplies: [JSON.stringify({ done: true, stepTask: null, candidates: [], reason: "done" })],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true, s2Thinking: false }) });
  await s2.decide({ task: "Compute 6 x 7.", view: fixtureView() });
  assert.equal(model.chatCalls[0].options.maxTokens, 600);
  assert.equal(model.chatCalls[0].options.target, "holo");
  assert.equal(model.chatCalls[0].options.thinking, false);
  assert.equal(model.chatCalls[0].options.thinkingBudget, 0);
});

test("s2: an app candidate keeps the window id so the switch is unambiguous", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Bring Google Chrome to the front.",
      candidates: [{ action: "bring_to_front", app: "Google Chrome", description: "Bring Google Chrome to the front." }],
      reason: "not frontmost",
    }),
    {
      task: "Open the shop.",
      view: { elements: [] },
      apps: [{ name: "Google Chrome", pid: 4185, windowId: 951, running: true, active: false }],
    },
  );
  assert.deepEqual(plan.candidates[0].app, { name: "Google Chrome", pid: 4185, bundleId: undefined, windowId: 951 });
});

test("s2: a reply citing unknown ids is retried with the allowed ids", async () => {
  const model = createScriptedModel({
    chatReplies: [
      JSON.stringify({ done: false, stepTask: "Open Chrome.", candidates: [{ id: "el-124" }], reason: "launch" }),
      JSON.stringify({ done: false, stepTask: 'Click the "7" button.', candidates: [{ id: "el-7" }], reason: "typing" }),
    ],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const plan = await s2.decide({ task: "Compute 6 x 7.", view: fixtureView() });
  assert.equal(model.chatCalls.length, 2);
  const retry = model.chatCalls[1].messages;
  assert.equal(retry.at(-2).role, "assistant");
  assert.match(retry.at(-1).content, /rejected/);
  assert.match(retry.at(-1).content, /el-7/);
  assert.deepEqual(plan.candidates, [{ id: "el-7", action: "click", description: 'Click the "B7" button.' }]);
  assert.equal(plan.error, undefined);
});

test("s2: two replies with only unknown ids stop with an empty candidate list", async () => {
  const both = JSON.stringify({ done: false, stepTask: "Open Chrome.", candidates: [{ id: "el-124" }] });
  const model = createScriptedModel({ chatReplies: [both, both] });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const plan = await s2.decide({ task: "Compute 6 x 7.", view: fixtureView() });
  assert.equal(model.chatCalls.length, 2);
  assert.equal(plan.candidates, null);
  assert.equal(plan.candidatesEmpty, true);
  assert.equal(plan.degraded, undefined);
  assert.match(plan.reason, /not in Accessibility/);
});

test("s2: two unparseable replies fall back to the task", async () => {
  const model = createScriptedModel({ chatReplies: ["nope", "still nope"] });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const plan = await s2.decide({ task: "Compute 6 x 7.", view: fixtureView() });
  assert.equal(plan.done, false);
  assert.equal(plan.stepTask, "Compute 6 x 7.");
  assert.equal(plan.candidates, null);
  assert.equal("process" in plan, false);
  assert.equal(plan.error, true);
  assert.equal(plan.degraded, true);
  assert.equal(model.chatCalls.length, 2);
});

test("s2: an enabled planner returns the step and candidates without process", async () => {
  const model = createScriptedModel({
    chatReplies: [
      JSON.stringify({
        done: false,
        stepTask: 'Click the "7" button.',
        candidates: [
          { id: "el-7", action: "click", description: 'Click the "B7" button.' },
          { id: "el-8", action: "click", description: 'Click the "B8" button.' },
        ],
        reason: "typing",
      }),
    ],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const plan = await s2.decide({
    task: "Compute 6 x 7.",
    view: fixtureView(),
    history: [],
    screenshot: SHOT,
    appshot: SHOT,
  });
  assert.equal(plan.done, false);
  assert.equal(plan.stepTask, 'Click the "7" button.');
  assert.deepEqual(plan.candidates, [
    { id: "el-7", action: "click", description: 'Click the "B7" button.' },
    { id: "el-8", action: "click", description: 'Click the "B8" button.' },
  ]);
  assert.equal("process" in plan, false);
  assert.equal(plan.reason, "typing");
  assert.equal(plan.model, "fake-s2");
  assert.equal(model.chatCalls.length, 1);
  assert.equal(model.chatCalls[0].options.maxTokens, 1200);
  assert.equal(model.chatCalls[0].options.target, "holo");
  assert.equal(model.chatCalls[0].options.thinking, true);
  assert.equal(model.chatCalls[0].options.thinkingBudget, 128);
});
const APPS_FIXTURE = [
  { name: "Calculator", pid: 4242, bundleId: "com.apple.calculator", running: true, active: true },
  { name: "Notes", pid: 9001, bundleId: null, running: true, active: false },
  { name: "Safari", pid: null, bundleId: "com.apple.Safari", running: false, active: false },
];

test("s2: application and scroll candidates are validated against Apps", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Bring Notes to the front.",
      candidates: [
        { action: "bring_to_front", app: "Notes", description: "Bring Notes to the front." },
        { action: "bring_to_front", app: "Safari" },
        { action: "bring_to_front", app: "Chrome" },
        { action: "launch_app", app: "Safari" },
        { action: "scroll", direction: "down", amount: 99 },
        { action: "scroll", direction: "sideways" },
      ],
    }),
    { task: "g", view: fixtureView(), apps: APPS_FIXTURE },
  );

  assert.deepEqual(
    plan.candidates.map((c) => [c.id, c.action]),
    [
      ["app-1", "bring_to_front"],
      ["app-2", "launch_app"],
      ["scroll-3", "scroll"],
    ],
  );
  assert.equal(plan.candidates[0].app.pid, 9001);
  assert.equal(plan.candidates[1].app.bundleId, "com.apple.Safari");
  assert.equal(plan.candidates[1].description, "Launch Safari.");
  assert.equal(plan.candidates[2].amount, 50);
  assert.equal(plan.candidates[2].description, "Scroll down.");
});

test("s2: an omitted scroll amount defaults to a large jump", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Scroll down.",
      candidates: [
        { action: "scroll", direction: "down" },
        { action: "scroll", direction: "down", by: "page" },
      ],
    }),
    { task: "g", view: fixtureView(), apps: APPS_FIXTURE },
  );

  assert.deepEqual(
    plan.candidates.map((c) => [c.by, c.amount]),
    [
      ["line", 10],
      ["page", 1],
    ],
  );
});

test("s2: long text lists are sampled across the window instead of cut at the first 60", () => {
  const view = fixtureView();
  view.elements = [];
  for (let i = 0; i < 240; i += 1) {
    view.elements.push({
      id: `el-${i}`,
      index: i,
      token: null,
      role: "static text",
      label: `T${i}`,
      enabled: true,
      clickable: false,
      screenCenter: { x: i < 180 ? 400 : 1200, y: 100 + i },
    });
  }

  const text = buildS2Messages({ task: "g", view })[1].content;

  assert.match(text, /"T0" \(static text\) at 400,100/);
  assert.match(text, /"T239" \(static text\) at 1200,339/);
  assert.match(text, /sampled across the window/);
  assert.equal((text.match(/^- "/gm) || []).length, 60);
});

test("s2: a scroll candidate carries an anchor inside the pane it scrolls", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Scroll down the message list.",
      candidates: [
        { action: "scroll", direction: "down", amount: 12, id: "el-7" },
        { action: "scroll", direction: "down", amount: 12, id: "el-999" },
      ],
    }),
    { task: "g", view: fixtureView(), apps: APPS_FIXTURE },
  );

  assert.deepEqual(plan.candidates[0], {
    id: "scroll-1",
    action: "scroll",
    direction: "down",
    amount: 12,
    by: "line",
    elementId: "el-7",
    description: 'Scroll down inside the "B7" area.',
  });
  // 锚点不存在时仍保留候选，只是退回无锚点滚动
  assert.equal(plan.candidates[1].elementId, undefined);
  assert.equal(plan.candidates[1].description, "Scroll down.");
});

test("s2: a scroll anchor without a token is dropped instead of sent stale", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Scroll down the list.",
      candidates: [{ action: "scroll", direction: "down", id: "el-100" }],
    }),
    { task: "g", view: fixtureView(), apps: APPS_FIXTURE },
  );

  assert.equal(plan.candidates[0].elementId, undefined);
});

test("s2: an application candidate naming an unknown app is rejected", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Open Chrome.",
      candidates: [{ action: "bring_to_front", app: "Google Chrome" }],
    }),
    { task: "g", view: fixtureView(), apps: APPS_FIXTURE },
  );
  assert.equal(plan.candidates, null);
  assert.equal(plan.candidatesRejected, true);
});

const INPUT_VIEW = fixtureView({
  elements: [
    { id: "el-0", index: 0, token: "t0", role: "text field", label: "Search", enabled: true, clickable: true, center: { x: 10, y: 10 } },
    { id: "el-1", index: 1, token: "t1", role: "push button", label: "Go", enabled: true, clickable: true, center: { x: 30, y: 30 } },
    { id: "el-2", index: 2, token: "t2", role: "push button", label: "Trash", enabled: true, clickable: true, center: { x: 50, y: 50 } },
    { id: "el-3", index: 3, token: null, role: "static text", label: "42", enabled: true, clickable: false, center: { x: 70, y: 70 } },
  ],
});

function planOf(candidates) {
  return parsePlan(JSON.stringify({ done: false, stepTask: "do it", candidates }), { task: "g", view: INPUT_VIEW });
}

test("s2: type and set_value target input fields and keep the text", () => {
  const plan = planOf([
    { action: "type", id: "el-0", text: "  hello   world  " },
    { action: "set_value", id: "el-0", text: "42" },
    { action: "type", id: "el-1", text: "button is not an input" },
    { action: "type", id: "el-0", text: "   " },
    { action: "type", id: "el-3", text: "static text is not an input" },
    { action: "set_value", id: "el-9", text: "missing element" },
  ]);

  assert.deepEqual(
    plan.candidates.map((c) => [c.action, c.elementId, c.text]),
    [
      ["type", "el-0", "hello world"],
      ["set_value", "el-0", "42"],
    ],
  );
  assert.equal(plan.candidates[0].id, "act-1");
  assert.equal(plan.candidates[0].description, 'Type "hello world" into the "Search" field.');
  assert.equal(plan.candidates[1].description, 'Set the "Search" field to "42".');
});

test("s2: input text is capped at 300 characters", () => {
  const plan = planOf([{ action: "type", id: "el-0", text: "x".repeat(500) }]);
  assert.equal(plan.candidates[0].text.length, 300);
});

test("s2: double_click and right_click need the same element rules as click", () => {
  const plan = planOf([
    { action: "double_click", id: "el-2" },
    { action: "right_click", id: "el-1" },
    { action: "double_click", id: "el-3" },
    { action: "right_click", id: "el-9" },
  ]);
  assert.deepEqual(
    plan.candidates.map((c) => [c.action, c.elementId]),
    [
      ["double_click", "el-2"],
      ["right_click", "el-1"],
    ],
  );
  assert.equal(plan.candidates[0].description, 'Double-click the "Trash" element.');
  assert.equal(plan.candidates[1].description, 'Right-click the "Go" element.');
});

test("s2: key candidates normalize modifiers and reject unknown keys", () => {
  const plan = planOf([
    { action: "key", keys: ["cmd", "l"] },
    { action: "key", keys: ["Ctrl", "enter"] },
    { action: "key", keys: ["escape"] },
    { action: "key", keys: ["hyper", "x"] },
    { action: "key", keys: ["a", "b"] },
    { action: "key", keys: [] },
  ]);
  assert.deepEqual(
    plan.candidates.map((c) => [c.key, c.modifiers]),
    [
      ["l", ["cmd"]],
      ["return", ["ctrl"]],
      ["escape", []],
    ],
  );
  assert.equal(plan.candidates[0].description, "Press cmd+l.");
  assert.equal(plan.candidates[1].description, "Press ctrl+return.");
});

test("s2: drag needs two distinct elements with a centre point", () => {
  const plan = planOf([
    { action: "drag", from: "el-1", to: "el-2" },
    { action: "drag", from: "el-1", to: "el-1" },
    { action: "drag", from: "el-3", to: "el-2" },
  ]);
  assert.deepEqual(
    plan.candidates.map((c) => [c.action, c.elementId, c.toElementId]),
    [
      ["drag", "el-1", "el-2"],
      ["drag", "el-3", "el-2"],
    ],
  );
  assert.equal(plan.candidates[0].description, 'Drag the "Go" element to the "Trash" element.');
});

test("s2: invoke_menu accepts a menu path of one to four titles", () => {
  const plan = planOf([
    { action: "invoke_menu", path: ["File", "Save"] },
    { action: "invoke_menu", path: ["File", "Export", "PDF", "Small"] },
    { action: "invoke_menu", path: [] },
    { action: "invoke_menu", path: ["a", "b", "c", "d", "e"] },
  ]);
  assert.deepEqual(
    plan.candidates.map((c) => c.path),
    [
      ["File", "Save"],
      ["File", "Export", "PDF", "Small"],
    ],
  );
  assert.equal(plan.candidates[0].description, "Choose the menu File > Save.");
});

test("s2: the system prompt documents every action the executor supports", () => {
  const prompt = buildS2Messages({ task: "g", view: INPUT_VIEW }).at(0).content;
  for (const action of ['"click"', '"double_click"', '"right_click"', '"type"', '"set_value"', '"key"', '"scroll"', '"drag"', '"invoke_menu"', '"bring_to_front"', '"launch_app"']) {
    assert.ok(prompt.includes(action), `prompt should mention ${action}`);
  }
  assert.match(prompt, /Text passed to "type" or "set_value" must be copied from Task/);
  assert.match(prompt, /Scroll in large jumps/);
  assert.match(prompt, /default 10/);
});
const NO_WINDOW = { appName: null, windowTitle: null, elements: [], none: true };
const ALL_APPS = [
  { name: "Kimi Code", pid: 837, running: true, active: true },
  { name: "Calculator", running: false, bundleId: "com.apple.calculator" },
];

test("s2: without a window the prompt offers Apps only", () => {
  const messages = buildS2Messages({
    task: "Compute 6 x 7 in Calculator.",
    view: NO_WINDOW,
    apps: ALL_APPS,
    excludeApps: ["Kimi Code"],
  });
  const text = messages[1].content;
  assert.match(text, /Window: \(no target window\)/);
  assert.match(text, /Accessibility:\n\(no target window\)/);
  assert.match(text, /Kimi Code\* \(pid 837\) \(agent host, do not interact\)/);
  assert.match(text, /installed, not running: Calculator/);
  assert.match(text, /candidates must be bring_to_front or launch_app/);
});

test("s2: without a window an application candidate is accepted", async () => {
  const reply = JSON.stringify({
    done: false,
    stepTask: "Launch Calculator.",
    candidates: [{ action: "launch_app", app: "Calculator", description: "Launch Calculator." }],
    reason: "Calculator is not running",
  });
  const model = createScriptedModel({ chatReplies: [reply] });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });

  const plan = await s2.decide({ task: "Compute 6 x 7 in Calculator.", apps: ALL_APPS });

  assert.equal(plan.done, false);
  assert.equal(plan.stepTask, "Launch Calculator.");
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.candidates[0].action, "launch_app");
  assert.equal(plan.candidates[0].app.name, "Calculator");
  assert.equal(plan.candidatesEmpty, undefined);
  assert.equal(typeof s2.locate, "undefined");
  assert.match(model.chatCalls[0].messages[1].content, /Window: \(no target window\)/);
});

test("s2: without a window an element candidate is rejected", async () => {
  const reply = JSON.stringify({ done: false, stepTask: "Click the 7 button.", candidates: [{ id: "el-7" }], reason: "guess" });
  const model = createScriptedModel({ chatReplies: [reply, reply] });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });

  const plan = await s2.decide({ task: "Compute 6 x 7.", apps: ALL_APPS });

  assert.equal(plan.candidates, null);
  assert.equal(plan.candidatesEmpty, true);
  assert.equal(model.chatCalls.length, 2);
  assert.match(model.chatCalls[1].messages.at(-1).content, /rejected/);
  assert.match(model.chatCalls[1].messages.at(-1).content, /no clickable element/);
});

test("s2: an empty reply is retried without an empty assistant message", async () => {
  const model = createScriptedModel({
    chatReplies: [
      "",
      JSON.stringify({
        done: false,
        stepTask: "Launch Calculator.",
        candidates: [{ action: "launch_app", app: "Calculator" }],
        reason: "Calculator is not running",
      }),
    ],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });

  const plan = await s2.decide({ task: "Compute 6 x 7 in Calculator.", apps: ALL_APPS });

  assert.equal(plan.degraded, undefined);
  assert.equal(model.chatCalls.length, 2);
  const retry = model.chatCalls[1].messages;
  assert.equal(retry.length, 3);
  assert.ok(!retry.some((message) => message.role === "assistant"));
  assert.match(retry.at(-1).content, /empty/);
});

test("s2: host applications are flagged and not offered for launch", () => {
  const messages = buildS2Messages({
    task: "Open the shop.",
    view: fixtureView(),
    apps: [
      { name: "Kimi Code", pid: 837, running: true, active: true },
      { name: "Cua Driver", pid: 900, running: true, active: false },
      { name: "Calculator", running: false },
    ],
    excludeApps: ["Kimi Code", "Cua Driver"],
  });
  const text = messages[1].content;
  assert.match(text, /Kimi Code\* \(pid 837\) \(agent host, do not interact\)/);
  assert.match(text, /Cua Driver \(pid 900\) \(agent host, do not interact\)/);
  assert.match(text, /installed, not running: Calculator$/m);
});
function chatView() {
  return {
    appName: "飞书",
    windowTitle: "飞书",
    elementsComplete: true,
    elements: [
      {
        id: "el-1",
        index: 1,
        token: "s1:1",
        role: "static text",
        label: "Alice",
        enabled: true,
        clickable: false,
        textClickable: true,
        screenCenter: { x: 1080, y: 300 },
        frame: { x: 1040, y: 292, w: 80, h: 16 },
      },
      {
        id: "el-2",
        index: 2,
        token: "s1:2",
        role: "text field",
        label: "发送给 gamma讨论",
        value: "draft",
        enabled: true,
        clickable: true,
        screenCenter: { x: 1114, y: 755 },
        frame: { x: 900, y: 740, w: 428, h: 30 },
      },
      {
        id: "el-10",
        index: 10,
        token: "s1:10",
        role: "axwebarea",
        label: "messenger",
        enabled: true,
        clickable: false,
        scrollSurface: true,
        screenCenter: { x: 673, y: 492 },
        frame: { x: 529, y: 127, w: 288, h: 730 },
      },
      {
        id: "el-11",
        index: 11,
        token: "s1:11",
        role: "axwebarea",
        label: "messenger-chat",
        enabled: true,
        clickable: false,
        scrollSurface: true,
        screenCenter: { x: 1114, y: 492 },
        frame: { x: 823, y: 127, w: 582, h: 730 },
      },
    ],
  };
}

test("s2: scroll surfaces are listed with an id and a scroll-surface flag", () => {
  const text = buildS2Messages({ task: "read the chat", view: chatView() })[1].content;
  assert.match(text, /- \[el-10\] "messenger" \(axwebarea, scroll-surface\).* at 673,492/);
  assert.match(text, /- \[el-11\] "messenger-chat" \(axwebarea, scroll-surface\).* at 1114,492/);
});

test("s2: a scroll anchor maps to the nearest scroll surface", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Scroll up in the message area.",
      candidates: [{ action: "scroll", direction: "up", amount: 15, id: "el-2" }],
    }),
    { task: "read the chat", view: chatView(), apps: [] },
  );
  assert.equal(plan.candidates[0].elementId, "el-11");
});

test("s2: a scroll surface named directly is used as the anchor", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Scroll down the conversation list.",
      candidates: [{ action: "scroll", direction: "down", amount: 10, id: "el-10" }],
    }),
    { task: "read the chat", view: chatView(), apps: [] },
  );
  assert.equal(plan.candidates[0].elementId, "el-10");
});

test("s2: a scroll without an id falls back to the largest scroll surface", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Scroll up in the message area.",
      candidates: [{ action: "scroll", direction: "up", amount: 15 }],
    }),
    { task: "read the chat", view: chatView(), apps: [] },
  );
  assert.equal(plan.candidates[0].elementId, "el-11");
});

test("s2: a scroll surface is not accepted as a click candidate", () => {
  const plan = parsePlan(
    JSON.stringify({
      done: false,
      stepTask: "Click the chat area.",
      candidates: [{ id: "el-11" }],
    }),
    { task: "read the chat", view: chatView(), apps: [] },
  );
  assert.equal(plan.candidates, null);
});

test("s2: a text field is a target for typing, never a click candidate", () => {
  const view = fixtureView({
    elements: [
      { id: "el-0", index: 0, role: "text field", label: "发送给 gamma讨论", value: "草稿", token: "t0", enabled: true, clickable: true },
      { id: "el-1", index: 1, role: "push button", label: "发送", token: "t1", enabled: true, clickable: true },
    ],
  });

  const fieldOnly = parsePlan(
    JSON.stringify({ done: false, stepTask: "Send the message.", candidates: [{ id: "el-0" }] }),
    { task: "Send the message.", view },
  );
  assert.equal(fieldOnly.candidates, null);

  const withButton = parsePlan(
    JSON.stringify({ done: false, stepTask: "Send the message.", candidates: [{ id: "el-0" }, { id: "el-1" }] }),
    { task: "Send the message.", view },
  );
  assert.deepEqual(
    withButton.candidates.map((candidate) => candidate.id),
    ["el-1"],
  );
});

const FOCUS_APPS = [
  { pid: 4242, name: "Calculator", running: true, active: false, bundle_id: "com.apple.calculator" },
  { pid: 9001, name: "Notes", running: true, active: true },
];

test("s2: prompt names the frontmost app when it is not the window's app", () => {
  const view = fixtureView({ pid: 4242, windowId: 7001 });
  const messages = buildS2Messages({ task: "Compute 6 x 7.", view, apps: FOCUS_APPS });
  assert.match(messages[1].content, /Frontmost: Notes \(pid 9001\)/);

  const same = buildS2Messages({ task: "Compute 6 x 7.", view, apps: [{ pid: 4242, name: "Calculator", running: true, active: true }] });
  assert.doesNotMatch(same[1].content, /Frontmost:/);
});

test("s2: a plan made while another app is frontmost becomes bring_to_front", async () => {
  const view = fixtureView({ pid: 4242, windowId: 7001 });
  const model = createScriptedModel({
    chatReplies: [JSON.stringify({ done: false, stepTask: 'Click the "7" button.', candidates: [{ id: "el-7" }] })],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const plan = await s2.decide({ task: "Compute 6 x 7.", view, apps: FOCUS_APPS });

  assert.equal(plan.focusRestored, true);
  assert.equal(plan.stepTask, "Bring Calculator back to the front.");
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.candidates[0].action, "bring_to_front");
  assert.equal(plan.candidates[0].app.pid, 4242);
  assert.equal(plan.candidates[0].app.windowId, 7001);
});

test("s2: an explicit app switch is left alone", async () => {
  const view = fixtureView({ pid: 4242, windowId: 7001 });
  const model = createScriptedModel({
    chatReplies: [JSON.stringify({ done: false, stepTask: "Bring Notes to the front.", candidates: [{ action: "bring_to_front", app: "Notes" }] })],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const plan = await s2.decide({ task: "Check the note in Notes.", view, apps: FOCUS_APPS });

  assert.equal(plan.focusRestored, undefined);
  assert.equal(plan.candidates[0].app.name, "Notes");
});

test("s2: no focus correction when the window's app is already frontmost", async () => {
  const view = fixtureView({ pid: 4242, windowId: 7001 });
  const model = createScriptedModel({
    chatReplies: [JSON.stringify({ done: false, stepTask: 'Click the "7" button.', candidates: [{ id: "el-7" }] })],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const plan = await s2.decide({
    task: "Compute 6 x 7.",
    view,
    apps: [{ pid: 4242, name: "Calculator", running: true, active: true }],
  });

  assert.equal(plan.focusRestored, undefined);
  assert.equal(plan.candidates[0].action, "click");
});

test("s2: focus correction gives up after three failed attempts", async () => {
  const view = fixtureView({ pid: 4242, windowId: 7001 });
  const history = Array.from({ length: 3 }, (_, i) => ({
    turn: i + 1,
    step: "Bring Calculator back to the front.",
    action: "bring_to_front Calculator",
    assert: "confirmed",
  }));
  const model = createScriptedModel({
    chatReplies: [JSON.stringify({ done: false, stepTask: 'Click the "7" button.', candidates: [{ id: "el-7" }] })],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const plan = await s2.decide({ task: "Compute 6 x 7.", view, apps: FOCUS_APPS, history });

  assert.equal(plan.focusRestored, undefined);
  assert.equal(plan.candidates[0].action, "click");
});

test("s2: done is deferred until the window's app is frontmost again", async () => {
  const view = fixtureView({ pid: 4242, windowId: 7001 });
  const model = createScriptedModel({
    chatReplies: [JSON.stringify({ done: true, stepTask: null, candidates: [], reason: "the display shows 42" })],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });
  const plan = await s2.decide({ task: "Compute 6 x 7.", view, apps: FOCUS_APPS });

  assert.equal(plan.done, false);
  assert.equal(plan.focusRestored, true);
  assert.equal(plan.candidates[0].action, "bring_to_front");
  assert.match(plan.reason, /reported done while Notes is frontmost/);
});

// ---- 完成校验：证据必须逐字来自这一次观察 ----

test("s2: confirmDone accepts an evidence line copied from the observation", async () => {
  const model = createScriptedModel({
    doneChecks: [{ complete: true, evidence: '"42" (static text)', missing: "" }],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });

  const check = await s2.confirmDone({ task: "Compute 6 x 7.", view: fixtureView(), reason: "the display shows 42" });

  assert.equal(check.complete, true);
  assert.equal(check.missing, null);
  assert.equal(model.doneCheckCalls.length, 1);
  assert.match(model.doneCheckCalls[0].messages[1].content, /^Task: Compute 6 x 7\./);
});

test("s2: confirmDone rejects evidence that is not on screen", async () => {
  const model = createScriptedModel({
    doneChecks: [{ complete: true, evidence: "the summary was sent to 李晨", missing: "" }],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });

  const check = await s2.confirmDone({ task: "Send the summary to 李晨.", view: fixtureView(), reason: "sent" });

  assert.equal(check.complete, false);
  assert.match(check.missing, /no such line in this observation/);
});

test("s2: confirmDone rejects a text field as proof of a sent message", () => {
  const view = fixtureView({
    elements: [
      {
        id: "el-7",
        index: 7,
        token: "s1:7",
        role: "text field",
        label: "summary ...",
        value: "summary ...",
        enabled: true,
        clickable: true,
      },
    ],
  });
  const model = createScriptedModel({
    doneChecks: [{ complete: true, evidence: '[el-7] "summary ..." (text field, clickable)', missing: "" }],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });

  return s2.confirmDone({ task: "Send the summary.", view, reason: "sent" }).then((check) => {
    assert.equal(check.complete, false);
    assert.match(check.missing, /the work is still a draft/);
  });
});

test("s2: confirmDone passes an incomplete verdict through with its missing part", async () => {
  const model = createScriptedModel({
    doneChecks: [{ complete: false, evidence: "", missing: "the message never left the composer" }],
  });
  const s2 = createS2({ model, config: testConfig({ s2Available: true }) });

  const check = await s2.confirmDone({ task: "Send the summary.", view: fixtureView(), reason: "sent" });

  assert.equal(check.complete, false);
  assert.equal(check.missing, "the message never left the composer");
});

test("s2: icon examples never carry ids that look like this window's", () => {
  const system = buildS2Messages({ task: "t", view: fixtureView() })[0].content;
  assert.match(system, /never copy an id or a description out of an example/);
  assert.equal(/el-257/.test(system), false);
  assert.equal(/blue send arrow at the bottom right of the composer/.test(system), false);
});
