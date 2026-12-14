// ---- 模型传输层：不理解业务，只把 messages 发给云端原始生成接口 ----
//
// 导出两个东西：
//   GATEWAY                      { baseUrl, targets }，只读配置；baseUrl/key 来自配置文件或环境变量
//   createModelClient(config, deps) -> { chat }
//
// chat 只有一种能力：向 holo / s1 / s1mm 其中一个 endpoint POST 一次（失败按 5xx 重试）。
//
//   chat({ target, messages, maxTokens, temperature, topP,
//          thinking, thinkingBudget, timeoutMs, maxRetries, signal })
//   chat(messages, options)      // 等价写法，target 默认 holo
//
//   target        "holo" | "s1" | "s1mm"，默认 holo。s1 纯文本（带图会 400），s1mm 最多 2 图
//   messages      OpenAI 格式；text 与 image_url（data URL 或裸 base64）都由调用方组织
//   maxTokens     原样透传，不做本地截断；s1/s1mm 服务端限制 1..1024
//   thinking      holo 专用，转成 chat_template_kwargs.enable_thinking；
//                 thinkingBudget 转成 thinking_token_budget，其他 target 忽略
//   maxRetries    额外重试次数（不含首次），默认 2；408/429/500/502/503/504 才重试
//
//   返回 { content, reasoning, finishReason, usage, model, requestId,
//          serverMs, latencyMs, attempts, json }
//   content 可能为 null（模型返回空），不抛错；协议解析、选项构造、置信度都在调用方
//
// 出错统一抛 Error，err.code 为：
//   invalid_request   400/413/422、messages 为空
//   config_invalid    401/403/404、未知 target
//   invalid_response  回包不是 JSON
//   api_unavailable   超时、网络失败、重试耗尽
//
// 示例：
//   const model = createModelClient({ traceModel: true });
//   const { content } = await model.chat({
//     target: "s1mm",
//     maxTokens: 1,
//     messages: [{ role: "user", content: [
//       { type: "text", text: "A. 点击搜索  B. 输入文字\n答案：" },
//       { type: "image_url", image_url: { url: dataUrl } },
//     ] }],
//   });

import { gatewayKeyHint, gatewaySetupHint, loadGatewaySettings } from "./config.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- 云端网关 ----
// 地址和 key 由安装器写入 ~/.cua-plugin/config.json，环境变量可覆盖；没有内置兜底地址。

// 三个 endpoint 都只做 OpenAI Chat Completions 透传；messages 由调用方组织。
// path/model 可在配置文件 gateway.targets.<name> 里覆盖；也可以直接给 target 一个完整 url。
const TARGET_DEFAULTS = {
  holo: {
    path: "/holo/v1/chat/completions",
    model: "holo3.1-35b-a3b",
    timeoutMs: 300000,
    maxTokens: 512,
  },
  s1: {
    path: "/s1/v1/chat/completions",
    model: "cua-s1-4b-0.2",
    timeoutMs: 60000,
    maxTokens: 256,
  },
  s1mm: {
    path: "/s1/mm/v1/chat/completions",
    model: "cua-s1-4b-0.2",
    timeoutMs: 60000,
    maxTokens: 256,
  },
};

function targetUrl(baseUrl, spec) {
  if (typeof spec.url === "string" && spec.url.trim()) return spec.url.trim();
  if (!baseUrl) return "";
  const suffix = typeof spec.path === "string" ? spec.path.trim() : "";
  if (!suffix) return baseUrl;
  return `${baseUrl}${suffix.startsWith("/") ? suffix : `/${suffix}`}`;
}

function buildTargets(baseUrl, overrides = {}) {
  const targets = {};
  for (const [name, defaults] of Object.entries(TARGET_DEFAULTS)) {
    const raw = overrides && overrides[name] && typeof overrides[name] === "object" ? overrides[name] : {};
    const spec = { ...defaults, ...raw };
    targets[name] = {
      url: targetUrl(baseUrl, spec),
      model: typeof spec.model === "string" && spec.model.trim() ? spec.model.trim() : defaults.model,
      timeoutMs: Number.isFinite(spec.timeoutMs) ? spec.timeoutMs : defaults.timeoutMs,
      maxTokens: Number.isInteger(spec.maxTokens) ? spec.maxTokens : defaults.maxTokens,
    };
  }
  return targets;
}

function authHeaders(apiKey, auth) {
  if (!apiKey) return {};
  if (auth === "bearer") return { Authorization: `Bearer ${apiKey}` };
  return { "X-Api-Key": apiKey };
}

const DEFAULT_ATTEMPTS = 3;
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function statusError(status, body, hint = "") {
  const detail = String(body || "").slice(0, 300);
  const suffix = hint ? `; ${hint}` : "";
  if (status === 400 || status === 413 || status === 422) return fail("invalid_request", `HTTP ${status}: ${detail}`);
  if (status === 401 || status === 403) return fail("config_invalid", `HTTP ${status}: check the API key${suffix}`);
  if (status === 404) return fail("config_invalid", `HTTP 404: check the gateway URL and model path`);
  return fail("api_unavailable", `HTTP ${status}: ${detail}`);
}

function headerNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function postJson(fetchImpl, url, body, headers, timeoutMs, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return {
      status: res.status,
      ok: res.ok,
      text,
      json,
      requestId: res.headers.get("x-request-id") || res.headers.get("x-dashscope-request-id"),
      serverMs: headerNumber(res.headers.get("x-s1-latency-ms")),
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

function timeoutError(err) {
  if (err && (err.name === "AbortError" || err.name === "TimeoutError")) return fail("api_unavailable", "model request timed out");
  return fail("api_unavailable", `model request failed: ${err && err.message ? err.message : String(err)}`);
}

function messageText(message) {
  if (!message) return null;
  const content = message.content;
  if (typeof content === "string" && content.trim()) return content;
  if (Array.isArray(content)) {
    const text = content
      .filter((part) => part && (part.type === "text" || part.type === "output_text") && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return null;
}

const IMAGE_DATA = /^data:image\/[a-z0-9.+-]+;base64,/i;
const BASE64_BLOB = /^[A-Za-z0-9+/=\s]{2048,}$/;

// 日志里不出现图片：data URL 和裸 base64 都折成占位符
function redactImages(value) {
  return JSON.parse(
    JSON.stringify(value, (key, item) => {
      if (typeof item !== "string") return item;
      if (IMAGE_DATA.test(item)) {
        const mime = item.slice(5, item.indexOf(";"));
        const bytes = Math.round((item.length - item.indexOf(",") - 1) * 0.75);
        return `<${mime} image, ${Math.round(bytes / 1024)} KB>`;
      }
      if (BASE64_BLOB.test(item)) return `<base64 blob, ${Math.round((item.length * 0.75) / 1024)} KB>`;
      return item;
    }),
  );
}

export const GATEWAY = {
  get baseUrl() {
    return loadGatewaySettings().baseUrl;
  },
  get targets() {
    const gateway = loadGatewaySettings();
    return buildTargets(gateway.baseUrl, gateway.targets);
  },
};

export function createModelClient(config = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const wait = deps.sleep || sleep;
  const gateway = deps.gateway || loadGatewaySettings({ config, deps });
  const targets = buildTargets(gateway.baseUrl, gateway.targets);
  const apiKey = gateway.apiKey;
  const headers = authHeaders(apiKey, gateway.auth);
  const keyHint = gatewayKeyHint(gateway);
  const traceOn = config.traceModel === true || process.env.CUA_TRACE_MODEL === "1";
  const traceOut = deps.trace || ((text) => process.stderr.write(text));
  const trace = (text) => {
    if (traceOn) traceOut(`\n${text}\n`);
  };

  // 两种调用都接受：chat({ target, messages, ... }) 或旧的 chat(messages, options)
  const chat = async (input, legacyOptions = {}) => {
    const options = Array.isArray(input) ? { ...legacyOptions, messages: input } : input || {};
    const targetName = options.target || "holo";
    const target = targets[targetName];
    if (!target) throw fail("config_invalid", `unknown model target: ${targetName}`);
    if (!target.url) {
      throw fail("config_invalid", gatewaySetupHint(gateway));
    }
    const messages = options.messages;
    if (!Array.isArray(messages) || !messages.length) throw fail("invalid_request", "messages must be a non-empty array");

    const maxTokens = Number.isInteger(options.maxTokens) ? options.maxTokens : target.maxTokens;

    const payload = {
      model: target.model,
      messages,
      max_tokens: maxTokens,
      temperature: options.temperature === undefined ? 0 : options.temperature,
    };
    if (options.topP !== undefined) payload.top_p = options.topP;
    if (targetName === "holo") {
      if (options.thinking === false || options.enableThinking === false) payload.chat_template_kwargs = { enable_thinking: false };
      if (options.thinking === true || options.enableThinking === true) {
        payload.chat_template_kwargs = { enable_thinking: true };
        if (Number.isFinite(options.thinkingBudget) && options.thinkingBudget > 0) {
          payload.thinking_token_budget = Math.round(options.thinkingBudget);
        }
      }
    }

    const timeoutMs = Math.max(1000, options.timeoutMs || config.chatTimeoutMs || target.timeoutMs);
    const maxAttempts =
      options.maxRetries === undefined ? DEFAULT_ATTEMPTS : Math.max(1, Number(options.maxRetries) + 1);
    const started = Date.now();
    let last = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await wait(Math.min(5000, 1000 * 2 ** (attempt - 1)));
      trace(`[${targetName} →] attempt ${attempt + 1} POST ${target.url}\n${JSON.stringify(redactImages(payload))}`);
      let result;
      try {
        result = await postJson(fetchImpl, target.url, payload, headers, timeoutMs, options.signal);
      } catch (err) {
        last = timeoutError(err);
        continue;
      }
      trace(`[${targetName} ←] attempt ${attempt + 1} HTTP ${result.status} ${Date.now() - started}ms\n${result.text || "<empty body>"}`);
      if (!result.ok) {
        if (RETRYABLE.has(result.status) && attempt < maxAttempts - 1) {
          last = statusError(result.status, result.text, keyHint);
          continue;
        }
        throw statusError(result.status, result.text, keyHint);
      }
      if (!result.json) {
        last = fail("invalid_response", "gateway response is not JSON");
        continue;
      }
      const json = result.json;
      const choice = Array.isArray(json.choices) ? json.choices[0] : null;
      const message = choice && choice.message;
      const reasoning =
        (message && (message.reasoning || message.reasoning_content)) || null;
      return {
        content: messageText(message),
        reasoning: typeof reasoning === "string" && reasoning ? reasoning : null,
        finishReason: (choice && choice.finish_reason) || null,
        usage: json.usage || null,
        model: typeof json.model === "string" ? json.model : target.model,
        requestId: result.requestId,
        serverMs: result.serverMs,
        latencyMs: Date.now() - started,
        attempts: attempt + 1,
        json,
      };
    }
    throw last || fail("api_unavailable", "model request failed after retries");
  };

  return { chat };
}