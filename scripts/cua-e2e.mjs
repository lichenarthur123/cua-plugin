import { writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { createRuntime, runCua } from "../src/index.js";

const MAC_DRIVER = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver";
const DRIVER = process.env.CUA_DRIVER_BIN || (existsSync(MAC_DRIVER) ? MAC_DRIVER : "cua-driver");

const CURSOR_MOTION = { glide_duration_ms: 350, dwell_after_click_ms: 200 };

const JUDGE_SYSTEM = [
  "You verify computer-use runs. You receive the original task, the agent loop's own result and log,",
  "and the final screenshot of the window the agent acted on.",
  "Judge the OUTCOME from the screenshot first; use the log only as supporting context.",
  "A run that reports success but whose screenshot does not show the requested result is a failure.",
  "A run that reports failure but whose screenshot clearly shows the result is a success.",
  'Reply with exactly one JSON object: {"success":true|false,"confidence":0.0-1.0,"reason":"one sentence","evidence":"what on screen proves it"}.',
].join(" ");

const USAGE = [
  "通用 CUA 测试：输入一条任务文本，通过 index.js 执行，再用最终截图 + loop 日志判定结果。",
  "",
  "用法：",
  '  node scripts/cua-e2e.mjs "打开商品中心并进入任意一个商品详情页"',
  '  node scripts/cua-e2e.mjs --dry "打开商品中心"     # 只决策不点击',
  '  node scripts/cua-e2e.mjs --window Chrome "点开第一个商品"',
  '  node scripts/cua-e2e.mjs --background "打开商品中心"   # 不前置窗口',
  "",
  "参数：",
  "  --window <spec>   把目标窗口写死（标题/应用名/pid）；省略时由 System 2 从 Apps 列表挑",
  '  --launch <app>    先启动这个应用，再把它的名字当窗口（省略时同样由 System 2 决定）',
  "  --dry             不点击，只观察 + S2 + S1",
  "  --background      后台投递，不抢焦点（默认 foreground：执行动作时短暂前置窗口）",
  "  --no-cursor       不显示 agent 光标（默认显示：光标飞到目标控件再点击）",
  "  --max-steps <n>   轮数上限 1..100，默认 100",
  "  --driver <path>   cua-driver 路径，默认 $CUA_DRIVER_BIN 或 /Applications/CuaDriver.app/...",
  "  --trace          打印 S1/S2 的原始请求与原始响应",
  "  --shot <path>     保存最终窗口截图到文件（png）",
  "  --help            打印本说明",
  "",
  "输出：stdout 一个 JSON（task / window / run / judge / verdict），退出码 0=判定成功，1=失败或无法判定。",
].join("\n");

function defaultOptions() {
  return {
    task: null,
    window: null,
    launch: null,
    dry: false,
    trace: false,
    maxSteps: 100,
    driver: DRIVER,
    shot: null,
    delivery: "foreground",
    cursor: true,
    help: false,
  };
}

function parseArgs(argv) {
  const options = defaultOptions();
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--window") options.window = argv[++i];
    else if (arg === "--launch") options.launch = argv[++i];
    else if (arg === "--dry") options.dry = true;
    else if (arg === "--max-steps") options.maxSteps = Number(argv[++i]);
    else if (arg === "--driver") options.driver = argv[++i];
    else if (arg === "--trace") options.trace = true;
    else if (arg === "--shot") options.shot = argv[++i];
    else if (arg === "--background") options.delivery = "background";
    else if (arg === "--no-cursor") options.cursor = false;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("-")) throw new Error(`unknown argument: ${arg}`);
    else rest.push(arg);
  }
  if (options.help) return options;
  if (rest.length !== 1) throw new Error("exactly one task text argument is required");
  options.task = rest[0].trim();
  if (!options.task) throw new Error("task text must not be empty");
  if (!Number.isInteger(options.maxSteps) || options.maxSteps < 1 || options.maxSteps > 100) {
    throw new Error("--max-steps must be an integer in 1..100");
  }
  return options;
}

function extractJson(text) {
  const body = String(text || "").trim();
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const source = fence ? fence[1] : body;
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(source.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function judge({ task, run, logText, shot, model }) {
  const lines = [
    `Task: ${task}`,
    `Loop result: status=${run.status}${run.reason ? ` reason=${run.reason}` : ""} steps=${run.steps} turns=${run.turns} duration_ms=${run.duration_ms}`,
    run.summary ? `Actions: ${run.summary}` : null,
    run.last_state ? `Last observed state: ${run.last_state}` : null,
    "Loop log (last lines):",
    logText.split("\n").filter(Boolean).slice(-60).join("\n"),
    shot && shot.dataUrl ? "The attached image is the final screenshot of the target window." : "No final screenshot is available; judge from the log alone and lower your confidence.",
    'Reply with exactly one JSON object: {"success":true|false,"confidence":0.0-1.0,"reason":"one sentence","evidence":"what on screen proves it"}.',
  ].filter(Boolean);

  const content = [{ type: "text", text: lines.join("\n") }];
  if (shot && shot.dataUrl) content.push({ type: "image_url", image_url: { url: shot.dataUrl } });

  const reply = await model.chat([
    { role: "system", content: JUDGE_SYSTEM },
    { role: "user", content },
  ], { maxTokens: 400, timeoutMs: 120000 });

  const parsed = extractJson(reply.content);
  if (!parsed || typeof parsed.success !== "boolean") {
    return {
      success: false,
      confidence: 0,
      reason: "judge reply was not valid JSON",
      evidence: null,
      model: reply.model,
      raw: String(reply.content || "").slice(0, 800),
    };
  }
  return {
    success: parsed.success === true,
    confidence: Number.isFinite(Number(parsed.confidence)) ? Number(parsed.confidence) : null,
    reason: typeof parsed.reason === "string" ? parsed.reason : null,
    evidence: typeof parsed.evidence === "string" ? parsed.evidence : null,
    model: reply.model,
  };
}

export async function runCuaE2E(options = {}) {
  const opts = { ...defaultOptions(), ...options };
  if (!opts.task) throw new Error("task text is required");
  if (opts.trace) process.env.CUA_TRACE_MODEL = "1";
  const runtime = await createRuntime({
    driverBin: opts.driver,
    driverArgs: ["mcp"],
    maxSteps: opts.maxSteps,
    taskTimeoutMs: 900000,
    decideTimeoutMs: 60000,
    chatTimeoutMs: 120000,
    delivery: opts.delivery,
  });
  const client = runtime.client;

  let cursorOn = false;
  if (opts.cursor) {
    try {
      await client.callTool("set_agent_cursor_enabled", { enabled: true });
      await client.callTool("set_agent_cursor_motion", CURSOR_MOTION);
      cursorOn = true;
      process.stderr.write("▸ agent cursor on\n");
    } catch (err) {
      process.stderr.write(`▸ agent cursor unavailable: ${err && err.message ? err.message : err}\n`);
    }
  }

  const logChunks = [];
  const events = [];
  runtime.stderr = {
    isTTY: false,
    write(chunk) {
      const text = String(chunk);
      logChunks.push(text);
      process.stderr.write(text);
    },
  };
  runtime.log = (type, fields = {}) => events.push({ type, ...fields });
  runtime.stderr.write(`▸ delivery ${runtime.action.deliveryMode}\n`);
  const logText = () => logChunks.join("");

  try {
    // 目标应用由插件决定：window 省略时 System 2 会从 Apps 列表里挑（没在跑就启动）。
    // --window 只是把窗口写死；--launch 只是先启动一个应用再把它的名字当窗口用。
    if (opts.launch) {
      runtime.stderr.write(`▸ launch ${opts.launch}\n`);
      try {
        await runtime.action.launchApp({ name: opts.launch });
        await new Promise((resolve) => setTimeout(resolve, 800));
      } catch (err) {
        runtime.stderr.write(`▸ launch failed: ${err && err.message ? err.message : err}\n`);
      }
    }
    const windowSpec = opts.window || opts.launch || undefined;
    const run = await runCua(
      {
        goal: opts.task,
        ...(windowSpec ? { window: windowSpec } : {}),
        max_steps: opts.maxSteps,
        execute: !opts.dry,
      },
      runtime,
    );

    let shot = null;
    try {
      shot = await runtime.window.screenshot({ scope: "window", target: run.window || undefined });
      if (opts.shot && shot && shot.dataUrl) {
        writeFileSync(opts.shot, Buffer.from(shot.dataUrl.split(",")[1], "base64"));
      }
    } catch (err) {
      runtime.stderr.write(`▸ screenshot ${err && err.message ? err.message : err}\n`);
    }

    const verdict = await judge({ task: opts.task, run, logText: logText(), shot, model: runtime.model });
    return {
      task: opts.task,
      window: run.window,
      run,
      judge: verdict,
      verdict: verdict.success ? "pass" : "fail",
      loop_status: run.status,
      events,
    };
  } finally {
    if (cursorOn) {
      try {
        await client.callTool("set_agent_cursor_enabled", { enabled: false });
      } catch {
        // driver may already be gone
      }
    }
    runtime.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`cua-e2e: ${err.message}\n\n${USAGE}\n`);
    process.exit(1);
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  try {
    const report = await runCuaE2E(opts);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.judge.success ? 0 : 1);
  } catch (err) {
    process.stderr.write(`cua-e2e: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  }
}