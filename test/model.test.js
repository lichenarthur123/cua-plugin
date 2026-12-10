import assert from "node:assert/strict";
import test from "node:test";
import { createModelClient } from "../src/model.js";

const GATEWAY_URL = "https://gateway.example.test";

function makeModel(config = {}, deps = {}) {
  return createModelClient(config, { baseUrl: GATEWAY_URL, configFile: null, ...deps });
}

function completion(content = '{"stepTask":"x"}', extra = {}) {
  return {
    model: "holo3.1-35b-a3b",
    choices: [{ message: { role: "assistant", content, ...extra }, finish_reason: "stop" }],
    usage: { completion_tokens: 10 },
  };
}

function fakeFetch(bodies, urls = [], reply = () => completion()) {
  return async (url, init) => {
    urls.push(url);
    bodies.push(JSON.parse(init.body));
    return {
      status: 200,
      ok: true,
      headers: { get: () => null },
      text: async () => JSON.stringify(reply()),
    };
  };
}

test("model: chat sends thinking_token_budget only with thinking on", async () => {
  const bodies = [];
  const model = makeModel({}, { fetchImpl: fakeFetch(bodies) });

  await model.chat([{ role: "user", content: "hi" }], { thinking: true, thinkingBudget: 128 });
  assert.equal(bodies[0].thinking_token_budget, 128);
  assert.deepEqual(bodies[0].chat_template_kwargs, { enable_thinking: true });

  await model.chat([{ role: "user", content: "hi" }], { thinking: false, thinkingBudget: 128 });
  assert.equal("thinking_token_budget" in bodies[1], false);
  assert.deepEqual(bodies[1].chat_template_kwargs, { enable_thinking: false });

  await model.chat([{ role: "user", content: "hi" }], { thinking: true, thinkingBudget: 0 });
  assert.equal("thinking_token_budget" in bodies[2], false);
});

test("model: target picks endpoint, model id, and keeps cua payload free of holo-only fields", async () => {
  const bodies = [];
  const urls = [];
  const model = makeModel({}, { fetchImpl: fakeFetch(bodies, urls) });

  await model.chat({ target: "s1mm", messages: [{ role: "user", content: "pick" }], thinking: true, maxTokens: 5000 });
  assert.equal(urls[0], "https://gateway.example.test/s1/mm/v1/chat/completions");
  assert.equal(bodies[0].model, "cua-s1-4b-0.2");
  assert.equal(bodies[0].max_tokens, 5000);
  assert.equal("chat_template_kwargs" in bodies[0], false);
  assert.equal("thinking_token_budget" in bodies[0], false);

  await model.chat({ target: "holo", messages: [{ role: "user", content: "pick" }] });
  assert.equal(urls[1], "https://gateway.example.test/holo/v1/chat/completions");
  assert.equal(bodies[1].model, "holo3.1-35b-a3b");
});

test("model: GATEWAY_BASE_URL overrides the gateway and drops trailing slashes", async () => {
  const previous = process.env.GATEWAY_BASE_URL;
  process.env.GATEWAY_BASE_URL = "https://env-gateway.example.test/";
  try {
    const urls = [];
    // 不传 baseUrl，让环境变量生效；configFile:null 隔离本机 ~/.cua-plugin/config.json
    const model = createModelClient({}, { fetchImpl: fakeFetch([], urls), configFile: null });
    await model.chat({ target: "s1", messages: [{ role: "user", content: "pick" }] });
    assert.equal(urls[0], "https://env-gateway.example.test/s1/v1/chat/completions");
  } finally {
    if (previous === undefined) delete process.env.GATEWAY_BASE_URL;
    else process.env.GATEWAY_BASE_URL = previous;
  }
});

test("model: an empty content reply is returned, not thrown", async () => {
  const model = makeModel({}, { fetchImpl: fakeFetch([], [], () => ({ model: "x", choices: [{ message: { role: "assistant", content: null }, finish_reason: "length" }] })) });
  const reply = await model.chat({ target: "s1", messages: [{ role: "user", content: "pick" }] });
  assert.equal(reply.content, null);
  assert.equal(reply.finishReason, "length");
});

test("model: retries 503 and does not retry 404", async () => {
  const bodies = [];
  let calls = 0;
  const flaky = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    calls += 1;
    if (calls === 1) return { status: 503, ok: false, headers: { get: () => null }, text: async () => "loading" };
    return { status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify(completion()) };
  };
  const model = makeModel({}, { fetchImpl: flaky, sleep: async () => {} });
  const reply = await model.chat({ target: "holo", messages: [{ role: "user", content: "hi" }] });
  assert.equal(reply.attempts, 2);
  assert.equal(bodies.length, 2);

  const notFound = async () => ({
    status: 404,
    ok: false,
    headers: { get: () => null },
    text: async () => "not found",
  });
  const broken = makeModel({}, { fetchImpl: notFound, sleep: async () => {} });
  await assert.rejects(
    broken.chat({ target: "s1", messages: [{ role: "user", content: "hi" }] }),
    (err) => err.code === "config_invalid",
  );
});

test("model: images pass through and the trace never contains base64", async () => {
  const bodies = [];
  const traces = [];
  const png = "iVBORw0KGgo" + "A".repeat(4096);
  const model = makeModel(
    { traceModel: true },
    { fetchImpl: fakeFetch(bodies), trace: (text) => traces.push(text) },
  );
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "第一张是操作前，第二张是操作后。" },
        { type: "image_url", image_url: { url: "data:image/png;base64," + png } },
        { type: "image_url", image_url: { url: png } },
      ],
    },
  ];

  await model.chat({ target: "s1mm", messages });
  assert.equal(bodies[0].messages[0].content[1].image_url.url, "data:image/png;base64," + png);
  assert.ok(traces.some((text) => text.includes("<image/png image")));
  assert.ok(traces.some((text) => text.includes("<base64 blob")));
  assert.equal(traces.some((text) => text.includes("A".repeat(64))), false);
});

test("model: unknown target is rejected", async () => {
  const model = makeModel({}, { fetchImpl: fakeFetch([]) });
  await assert.rejects(
    model.chat({ target: "nope", messages: [{ role: "user", content: "hi" }] }),
    (err) => err.code === "config_invalid",
  );
});