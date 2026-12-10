import test from "node:test";
import assert from "node:assert/strict";

import { MAX_OPTIONS, createS1, parseLetter, tally } from "../src/s1.js";
import { testConfig } from "./fakes.js";

function syntheticView(count = 2, extra = []) {
  const elements = [
    {
      id: "el-0",
      index: 0,
      token: null,
      role: "static text",
      label: "0",
      enabled: true,
      clickable: false,
    },
  ];
  for (let i = 0; i < count; i++) {
    elements.push({
      id: `el-${i + 1}`,
      index: i + 1,
      token: `s:${i + 1}`,
      role: "push button",
      label: `B${i + 1}`,
      enabled: true,
      clickable: true,
    });
  }
  elements.push(...extra);
  return {
    appName: "Panel",
    windowTitle: "Panel",
    elementsComplete: true,
    elements,
  };
}

function textField(value = "hello") {
  return {
    id: "el-9",
    index: 9,
    token: "s:9",
    role: "text field",
    label: "Note",
    value,
    enabled: true,
    clickable: true,
  };
}

function fakeModel(handler) {
  const calls = [];
  const model = {
    async chat(input) {
      calls.push(input);
      const reply = await handler(input, calls.length);
      const content = typeof reply === "string" ? reply : reply && reply.content;
      return { content: content ?? null, model: "fake-s1", latencyMs: 2, attempts: 1 };
    },
  };
  return { model, calls };
}

function promptText(call) {
  const content = call.messages[0].content;
  if (typeof content === "string") return content;
  return content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function constant(letter) {
  return async () => letter;
}

function optionsOf(result) {
  return result.candidates.map((opt) => ({ letter: opt.letter, id: opt.id, description: opt.description }));
}

const SHOT = "data:image/png;base64,iVBORw0KGgo=";
const BEFORE = { dataUrl: "data:image/png;base64,iVBORw0KGgo=" };
const AFTER = { dataUrl: "data:image/png;base64,iVBORw0KGgoAAA==" };

test("s1: an icon-only candidate is rendered from the planner's description", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const icon = { id: "el-7", index: 7, token: "s:7", role: "push button", label: "", enabled: true, clickable: true };
  const result = await s1.decide({
    task: "Click the send button.",
    goal: "Send the summary.",
    view: syntheticView(1, [icon]),
    captureId: "c1",
    candidates: [{ action: "click", id: "el-7", description: "blue send arrow at the bottom right" }],
  });

  assert.equal(result.candidates[0].description, "Click the blue send arrow at the bottom right (el-7)");
  const text = promptText(calls[0]);
  assert.match(text, /A\. Click the blue send arrow at the bottom right \(el-7\)/);
  assert.match(text, /el-7 {2}push button {2}\(no label\)/);
});

test("s1: decide turns S2 candidates into consecutive letter options", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const result = await s1.decide({
    task: "Click B1.",
    goal: "Compute 6 x 7.",
    view: syntheticView(2, [textField()]),
    captureId: "c1",
    candidates: [
      { id: "el-1" },
      { id: "act-1", action: "type", elementId: "el-9", text: "hi" },
    ],
  });

  assert.deepEqual(
    optionsOf(result).map((o) => [o.letter, o.id]),
    [
      ["A", "el-1"],
      ["B", "act-1"],
      ["C", "reobserve"],
      ["D", "abstain"],
    ],
  );
  assert.equal(result.candidates[1].description, 'Type "hi" into the "Note" text field (act-1)');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, "s1");

  const text = promptText(calls[0]);
  assert.match(text, /Task: Compute 6 x 7\./);
  assert.match(text, /Current step: Click B1\./);
  assert.match(text, /Accessibility controls:/);
  assert.match(text, /el-9 {2}text field {2}"Note" {2}text="hello"/);
  assert.match(text, /A\. Click the "B1" button \(el-1\)/);
  assert.match(text, /C\. Re-observe/);
  assert.match(text, /D\. Give up/);
  assert.ok(text.endsWith("Answer:"));
});

test("s1: a scroll option names the pane its anchor sits in", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const result = await s1.decide({
    task: "Scroll the message list.",
    view: syntheticView(2),
    captureId: "c1",
    candidates: [
      { id: "scroll-1", action: "scroll", direction: "down", amount: 12, by: "line", elementId: "el-2" },
      { id: "scroll-2", action: "scroll", direction: "down", amount: 12, by: "line" },
    ],
  });

  assert.deepEqual(
    optionsOf(result).map((o) => o.description),
    [
      'Scroll down 12 lines in the "B2" area (scroll-1)',
      "Scroll down 12 lines (scroll-2)",
      "Re-observe: discard this screenshot and capture the screen again.",
      "Give up: do nothing.",
    ],
  );
  assert.equal(result.element.id, "el-2");
  assert.equal(result.action.elementId, "el-2");
  assert.match(promptText(calls[0]), /A\. Scroll down 12 lines in the "B2" area \(scroll-1\)/);
});

test("s1: a screenshot switches decide to the multimodal endpoint with text-image-text order", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const result = await s1.decide({
    task: "Click B1.",
    view: syntheticView(2),
    captureId: "c2",
    screenshot: { dataUrl: SHOT },
  });

  assert.equal(calls[0].target, "s1mm");
  assert.equal(result.stats.images, 1);
  const parts = calls[0].messages[0].content;
  assert.deepEqual(parts.map((p) => p.type), ["text", "image_url", "text"]);
  assert.match(parts[0].text, /Task: Click B1\./);
  assert.match(parts[0].text, /Screenshot of the frontmost window:$/);
  assert.equal(parts[1].image_url.url, SHOT);
  assert.match(parts[2].text, /^Options:/);
});

test("s1: without a screenshot the plain text endpoint gets a single string", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  await s1.decide({ task: "Click B1.", view: syntheticView(2), captureId: "c3" });

  assert.equal(calls[0].target, "s1");
  assert.equal(typeof calls[0].messages[0].content, "string");
  assert.equal(calls[0].maxTokens, 1);
  assert.equal(calls[0].temperature, 0);
});

test("s1: the chosen id resolves the element token and the original spec", async () => {
  const { model } = fakeModel(constant("B"));
  const s1 = createS1({ model, config: testConfig() });
  const result = await s1.decide({
    task: "Click B2.",
    view: syntheticView(2),
    captureId: "c1",
    candidates: [{ id: "el-1" }, { id: "el-2" }],
  });

  assert.equal(result.decision.kind, "selected");
  assert.equal(result.decision.selectedId, "el-2");
  assert.equal(result.element.token, "s:2");
  assert.equal(result.element.label, "B2");
  assert.equal(result.action.action, "click");
});

test("s1: a text-clickable row can be a planner candidate", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const view = syntheticView(1, [
    {
      id: "el-31",
      index: 31,
      token: "s:31",
      role: "static text",
      label: "gamma讨论",
      enabled: true,
      clickable: false,
      textClickable: true,
    },
  ]);
  const result = await s1.decide({
    task: 'Click the "gamma讨论" chat row.',
    view,
    captureId: "c1",
    candidates: [{ id: "el-31" }],
  });

  assert.equal(result.decision.selectedId, "el-31");
  assert.equal(result.element.textClickable, true);
  assert.equal(result.action.action, "click");
  assert.match(promptText(calls[0]), /el-31 {2}static text {2}"gamma讨论" {2}enabled {2}text-clickable/);
});

test("s1: planner candidates that cannot be executed are dropped, an empty plan is invalid", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const result = await s1.decide({
    task: "Click something.",
    view: syntheticView(2),
    captureId: "c1",
    candidates: [
      { id: "el-99" },
      { id: "el-1" },
      { id: "act-2", action: "type", elementId: "el-404", text: "hi" },
      { id: "act-3", action: "key" },
    ],
  });

  assert.deepEqual(result.candidates.map((o) => o.id), ["el-1", "reobserve", "abstain"]);
  assert.equal(calls.length, 1);

  await assert.rejects(
    s1.decide({ task: "x", view: syntheticView(2), captureId: "c2", candidates: [{ id: "el-99" }] }),
    (err) => err.code === "invalid_decision",
  );
});

test("s1: a window without clickable controls raises no_candidates", async () => {
  const { model } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  await assert.rejects(
    s1.decide({ task: "x", view: syntheticView(0), captureId: "c1" }),
    (err) => err.code === "no_candidates",
  );
});

test("s1: more than 24 candidates are trimmed and the reserved options take the last two letters", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const candidates = Array.from({ length: 30 }, (_, i) => ({ id: `el-${i + 1}` }));
  const result = await s1.decide({ task: "pick", view: syntheticView(30), captureId: "c1", candidates });

  assert.equal(result.candidates.length, MAX_OPTIONS + 2);
  assert.equal(result.candidates.at(-2).id, "reobserve");
  assert.equal(result.candidates.at(-2).letter, "Y");
  assert.equal(result.candidates.at(-1).id, "abstain");
  assert.equal(result.candidates.at(-1).letter, "Z");
  assert.match(promptText(calls[0]), /Y\. Re-observe/);
});

test("s1: three samples vote, confidence is the winner share", async () => {
  const replies = ["A", "A", "B"];
  const { model, calls } = fakeModel(async (_input, n) => replies[n - 1]);
  const s1 = createS1({ model, config: testConfig({ s1Samples: 3 }) });
  const result = await s1.decide({ task: "pick", view: syntheticView(2), captureId: "c1" });

  assert.equal(calls.length, 3);
  assert.equal(result.decision.letter, "A");
  assert.equal(result.decision.selectedId, "el-1");
  assert.ok(Math.abs(result.decision.confidence - 2 / 3) < 1e-9);
  assert.ok(Math.abs(result.decision.margin - 1 / 3) < 1e-9);
  assert.deepEqual(result.decision.votes, { A: 2, B: 1 });
  assert.equal(calls[1].temperature, 0.7);
});

test("s1: a three-way tie keeps the first sampled letter with confidence 1/3 and no margin", async () => {
  const replies = ["C", "A", "B"];
  const { model } = fakeModel(async (_input, n) => replies[n - 1]);
  const s1 = createS1({ model, config: testConfig({ s1Samples: 3 }) });
  const result = await s1.decide({ task: "pick", view: syntheticView(2), captureId: "c1" });

  assert.equal(result.decision.letter, "C");
  assert.ok(Math.abs(result.decision.confidence - 1 / 3) < 1e-9);
  assert.equal(result.decision.margin, 0);
});

test("s1: an unparsable sample is retried with four tokens", async () => {
  const replies = ["", "B", "B", "B"];
  const { model, calls } = fakeModel(async (_input, n) => replies[n - 1]);
  const s1 = createS1({ model, config: testConfig({ s1Samples: 3 }) });
  const result = await s1.decide({ task: "pick", view: syntheticView(2), captureId: "c1" });

  assert.equal(calls.length, 4);
  assert.equal(calls[0].maxTokens, 1);
  assert.equal(calls.filter((call) => call.maxTokens === 4).length, 1);
  assert.equal(result.decision.letter, "B");
  assert.equal(result.decision.confidence, 1);
});

test("s1: replies without a usable letter fail the decision", async () => {
  const { model } = fakeModel(constant("抱歉，我无法判断"));
  const s1 = createS1({ model, config: testConfig() });
  await assert.rejects(
    s1.decide({ task: "pick", view: syntheticView(2), captureId: "c1" }),
    (err) => err.code === "model_error",
  );
});

test("s1: reserved letters return reobserve and abstain", async () => {
  const reobserve = createS1({ model: fakeModel(constant("C")).model, config: testConfig() });
  const first = await reobserve.decide({ task: "pick", view: syntheticView(2), captureId: "c1" });
  assert.equal(first.decision.kind, "reobserve");
  assert.equal(first.decision.selectedId, "reobserve");
  assert.equal(first.element, null);
  assert.equal(first.action, null);

  const abstain = createS1({ model: fakeModel(constant("D")).model, config: testConfig() });
  const second = await abstain.decide({ task: "pick", view: syntheticView(2), captureId: "c2" });
  assert.equal(second.decision.kind, "abstain");
  assert.equal(second.decision.selectedId, "abstain");
});

test("s1: sampling defaults to one deterministic call", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const result = await s1.decide({ task: "pick", view: syntheticView(2), captureId: "c1" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].temperature, 0);
  assert.equal(result.decision.confidence, 1);
});

test("s1: task, view, capture id, and screenshots are validated", async () => {
  const s1 = createS1({ model: fakeModel(constant("A")).model, config: testConfig() });
  const ok = { task: "pick", view: syntheticView(2), captureId: "c1" };

  await assert.rejects(s1.decide({ ...ok, task: "  " }), (err) => err.code === "invalid_request");
  await assert.rejects(s1.decide({ ...ok, task: "x".repeat(4001) }), (err) => err.code === "invalid_request");
  await assert.rejects(s1.decide({ ...ok, view: null }), (err) => err.code === "invalid_request");
  await assert.rejects(s1.decide({ ...ok, captureId: "" }), (err) => err.code === "invalid_request");
  await assert.rejects(
    s1.decide({ ...ok, screenshot: { dataUrl: "/tmp/a.png" } }),
    (err) => err.code === "invalid_request",
  );
  await assert.rejects(
    s1.decide({ ...ok, screenshot: { dataUrl: "file:///tmp/a.png" } }),
    (err) => err.code === "invalid_request",
  );
});

test("s1: bare base64 screenshots are accepted", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  await s1.decide({ task: "pick", view: syntheticView(2), captureId: "c1", screenshot: "iVBORw0KGgo=" });

  assert.equal(calls[0].target, "s1mm");
  assert.equal(calls[0].messages[0].content[1].image_url.url, "iVBORw0KGgo=");
});

test("s1: parseLetter tolerates think residue, full width, and plain prose", () => {
  const think = "<" + "think" + ">" + "A";
  assert.equal(parseLetter("A", 3), "A");
  assert.equal(parseLetter("A\n\n\nA\n", 3), "A");
  assert.equal(parseLetter(think, 3), "A");
  assert.equal(parseLetter("Ａ", 3), "A");
  assert.equal(parseLetter("The answer is B", 3), "B");
  assert.equal(parseLetter("AB", 3), null);
  assert.equal(parseLetter("Q", 3), null);
  assert.equal(parseLetter("", 3), null);
  assert.equal(parseLetter(null, 3), null);
});

test("s1: tally counts only letters that exist in this option sheet", () => {
  const options = [
    { letter: "A", id: "a" },
    { letter: "B", id: "b" },
    { letter: "C", id: "c" },
  ];
  const result = tally(["B", "B", "Z"], options);
  assert.equal(result.letter, "B");
  assert.ok(Math.abs(result.confidence - 2 / 3) < 1e-9);
  assert.ok(Math.abs(result.margin - 2 / 3) < 1e-9);
  assert.throws(() => tally(["Z", null], options), (err) => err.code === "model_error");
});

test("s1: verify sends before -> step/action -> after -> three options", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const result = await s1.verify({
    task: "Compute 6 x 7.",
    action: { verb: "click", label: "6", elementId: "el-5" },
    before: BEFORE,
    after: AFTER,
    captureId: "v1",
  });

  assert.equal(calls[0].target, "s1mm");
  const parts = calls[0].messages[0].content;
  assert.deepEqual(parts.map((p) => p.type), ["text", "image_url", "text", "image_url", "text"]);
  assert.match(parts[0].text, /Screenshot before the action:$/);
  assert.equal(parts[1].image_url.url, BEFORE.dataUrl);
  assert.match(parts[2].text, /Step goal: Compute 6 x 7\./);
  assert.match(parts[2].text, /Action: click "6" \(el-5\)/);
  assert.match(parts[2].text, /Screenshot after the action:$/);
  assert.equal(parts[3].image_url.url, AFTER.dataUrl);
  assert.match(parts[4].text, /A\. confirmed/);
  assert.match(parts[4].text, /B\. unverified/);
  assert.match(parts[4].text, /C\. fail/);
  assert.ok(parts[4].text.endsWith("Answer:"));

  assert.equal(result.verdict, "confirmed");
  assert.equal(result.selectedId, "confirmed");
  assert.equal(result.confidence, 1);
});

test("s1: verify maps letters to verdicts", async () => {
  const failS1 = createS1({ model: fakeModel(constant("C")).model, config: testConfig() });
  const result = await failS1.verify({
    task: "Click 6.",
    action: { verb: "click", label: "6" },
    before: BEFORE,
    after: AFTER,
    captureId: "v2",
  });
  assert.equal(result.verdict, "fail");
});

test("s1: verify downgrades a weak verdict to unverified", async () => {
  const replies = ["A", "B", "C"];
  const { model } = fakeModel(async (_input, n) => replies[n - 1]);
  const s1 = createS1({ model, config: testConfig({ s1Samples: 3 }) });
  const result = await s1.verify({
    task: "Click 6.",
    action: { verb: "click", label: "6" },
    before: BEFORE,
    after: AFTER,
    captureId: "v3",
  });

  assert.equal(result.selectedId, "confirmed");
  assert.equal(result.verdict, "unverified");
  assert.match(result.reason, /low confidence/);
});

test("s1: verify rejects missing frames and never asks the text endpoint", async () => {
  const { model, calls } = fakeModel(constant("A"));
  const s1 = createS1({ model, config: testConfig() });
  const ok = { task: "x", action: { verb: "click" }, captureId: "v1" };

  await assert.rejects(s1.verify({ ...ok, after: AFTER }), (err) => err.code === "invalid_request");
  await assert.rejects(s1.verify({ ...ok, before: BEFORE }), (err) => err.code === "invalid_request");
  await assert.rejects(s1.verify({ ...ok, before: BEFORE, after: "/tmp/a.png" }), (err) => err.code === "invalid_request");
  await assert.rejects(s1.verify({ ...ok, task: "", before: BEFORE, after: AFTER }), (err) => err.code === "invalid_request");
  assert.equal(calls.length, 0);
});

test("s1: verify fails when no sample produces a letter", async () => {
  const { model } = fakeModel(constant("不知道"));
  const s1 = createS1({ model, config: testConfig() });
  await assert.rejects(
    s1.verify({
      task: "x",
      action: { verb: "click" },
      before: BEFORE,
      after: AFTER,
      captureId: "v1",
    }),
    (err) => err.code === "model_error",
  );
});