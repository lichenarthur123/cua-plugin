# cua-plugin 设计文档

## 1. 整体架构

cua-plugin 是 dsh 的 computer-use 插件：**dsh → 插件（System 2 + System 1）→ cua-driver**。
dsh 只看到一个工具 `cua_run`，规划与执行的分工封装在插件内部。网关地址和 key 由
`scripts/setup.mjs` 在安装时向用户索取，`src/config.js` 负责读取与优先级。

```text
dsh
 │  MCP stdio（逐行 JSON-RPC）
 ▼
mcp.js        协议、工具契约、单任务闸门、结果投影
 └─ index.js  默认配置 + 依赖组装 + 请求校验
     └─ loop.js  turn 编排与终止判定
         ├─ s2.js      规划：一条单步指令 + 候选（holo）
         ├─ s1.js      决策 / 校验：闭集里选一个（s1 / s1mm）
         ├─ window.js  读环境：应用列表、AX、截图
         ├─ action.js  写动作：12 个方法 ──MCP stdio──▶ cua-driver
         └─ model.js   云端 Chat Completions 传输
```

图中层级对应「谁创建谁」，和 import 方向一致：`index` 建好 `window` / `action` / `s1` / `s2`
交给 `loop`；`s1`、`s2` 都通过同一个 `model` 客户端说话。

两层模型：

- **System 2（`s2.js`，`holo3.1-35b-a3b`）是规划者**。每个 turn 拿到原始任务、当前 AX、
  前台窗口截图、桌面截图和**全量 history**，输出一条单步英文指令和候选控件列表。
- **System 1（`s1.js`，`cua-s1-4b-0.2`）是执行者**。`decide` 在 S2 给出的候选闭集里选一个；
  `verify` 看动作前后两张截图，判断动作是否生效。它不输出坐标，也不输出动作 token。

依赖图（import 关系，无环）：

```text
mcp → index → { loop, model, window, s1, s2, action }
mcp → loop
loop → window
s2   → { s1, window }
s1   → （无内部依赖）
```

`s2 → s1` 只为一个 `describeCandidate`（候选描述要统一措辞），没有反向依赖。

`model`、`action`、`window` 只依赖 node 内建模块和 driver/model 两条传输，不反向依赖上层。
测试用的假 driver / 假模型集中在 `test/fakes.js`，不进入 `src`。

## 2. 一次调用怎么走

`runCua` 先 `validateRunRequest`，再把请求交给 `runTask`。`max_steps` 是 **turn 数**上限，
一个 turn 固定七步：

```text
(1) observe  窗口截图 → AX 控件 → 桌面截图 → 应用列表
(2) plan     S2：stepTask + candidates（或 done）
(3) decide   S1：在候选闭集里选一个（只有 1 个候选时跳过 S1）
(4) act      action.js → cua-driver
(5) observe  再观察一次
(6) verify   S1 看前后两图；切前台/启动应用改用 driver 回执
(7) history  追加 {turn, step, action, assert}
```

几个固定的先后关系（顺序错了会静默失效）：

- 窗口截图必须在取 AX **之前**：截图会在 driver 里生成新 snapshot，先取 AX 会让 `element_token` 过期。
- 桌面截图和窗口截图是两张不同的图，别混用坐标空间：窗口截图用于窗口内 x/y 与元素定位，
  屏幕坐标用于 desktop 动作。
- `(4)(5)(6)` 三行进度在 verify 返回后按编号一次输出，`act` 行尾显示的是校验结论而不是 driver 的 `effect`。

终止条件：

| 结果 | 触发 |
| --- | --- |
| `succeeded` | S2 声明 `done=true`，且 `confirmDone` 在观察里找到逐字证据 |
| `dry_run` | `execute=false`，走到动作分发前停下 |
| `needs_input` | busy / 低置信 / abstain / 候选被剔空 / done 校验连续 3 次不过 / 窗口没就绪 / 客户端超时前主动收尾（`client_timeout`） |
| `failed` | driver/模型错误、窗口找不到、时间预算或 turn 预算耗尽 |
| `unsupported` | 没有可点候选等能力之外的请求 |
| `cancelled` | 外部 signal 中止 |

失败**不中止**任务：`fail` 只写进 history，由下一 turn 的 S2 读 history 后换做法。
真正会停下来的只有预算、取消、以及 need input 类结论。

## 3. 各文件责任与主要接口

### 3.1 `src/mcp.js` — MCP stdio 服务

对外唯一的入口。负责协议方法、工具 schema、结果投影、单任务闸门、环境变量覆盖、审计日志与进程生命周期。
详细契约（协议方法、错误码、取消语义、进度、测试）见 [MCP.md](./MCP.md)。

| 导出 | 作用 |
| --- | --- |
| `cuaRunTool` | `cua_run` 的工具定义（inputSchema / outputSchema / annotations） |
| `formatRunResult(result, task)` | 把完整 run 结果投影成 `{task, status, reason, process, conclusion}` |
| `createRunGate(run, {label})` | 单任务闸门，第二个并发请求抛 `busy` |
| `createProtocol({run, serverInfo, notify})` | 协议层，返回 `{handle, handlers, cancelAll}` |
| `createServer({env, runtimeFactory})` | 装配，返回 `{config, configError, protocol, serve, close, gate}` |
| `main()` | stdio 模式入口，装信号处理 |

### 3.2 `src/index.js` — 组装与请求校验

只做三件事：给默认值、把依赖拼成一个 runtime、校验请求。它不认识 turn，也不碰模型。

```js
createRuntime(overrides = {}, deps = {})
// → { config, client, model, window, action, s1, s2, log, close() }
// deps 可注入 client/window/action/model/s1/s2/log，测试靠它替换真依赖
// client 只在需要时创建并 initialize()；window/action/s1/s2 用注入值或默认实现

validateRunRequest(input, config)
// goal 1–500 字；window 可省略（string ≤200 或 number→string）；
// max_steps 整数 1–100；execute 布尔；success_text 已移除，带上即 invalid_request
// → { goal, window, maxSteps, execute }，非法抛 code:"invalid_request"

runCua(input, runtime, options = {})
// = runTask(validateRunRequest(input, runtime.config), runtime, options)
```

`DEFAULTS`（`index.js:8`）是全项目的默认值来源，MCP 层只覆盖、不重复定义：

```text
driverBin=cua-driver  driverArgs=[mcp]  executeDefault=false
minConfidence=0.6  minMargin=0.2  maxSteps=100  maxElements=10000
desktopMaxDimension=1280  verifyImageDimension=640
taskTimeoutMs=600000  decideTimeoutMs=30000  chatTimeoutMs=30000  driverTimeoutMs=20000
s2Available=true  s2Thinking=true  s2ThinkingBudget=128
excludeApps=[Kimi Code, Cua Driver]
```

`s1Revision` 也声明在 `DEFAULTS` 里，但当前没有任何代码读取它（也没有对应的环境变量），属于遗留项。

### 3.3 `src/loop.js` — turn 编排

整个任务的状态机。它维护 history、决定什么时候停、什么时候重试、什么时候把结论交给 S1 之外的来源。

```js
runTask(request, env, options = {})
// request: validateRunRequest 的输出
// env:     createRuntime 的输出（需要 config/window/action/s1/s2/log；可选 stderr）
// options: { signal, onEvent }
// → { status, reason, message, steps, turns, duration_ms, summary, last_state,
//     history, window, decision, model_revision }

statusOf(code)        // 错误码 → status（unsupported / needs_input / failed）
blockedActions(history) // 同一动作（click/double-click/right-click/drag/scroll）
                        // ≥2 次且至少 1 次 fail → 进 Blocked actions；一次 confirmed 会清零重计
```

`runTask` 的行为要点：

- 开始先发 `run.start`，其中 `goal_hash` 是 goal 的 sha256 前 16 位（日志里不落原文）。
- 每 turn 检查 `signal.aborted` 与 `deadline`：`deadline = taskBudget(config)`，即
  `taskTimeoutMs`，或声明了 `clientTimeoutMs` 时更小的 `clientTimeoutMs - 余量`，
  再跑 `runTurn`。
- 到 deadline 时按预算来源收尾：`clientTimeoutMs` 生效返回
  `needs_input / client_timeout`（附 turn 数与“调大客户端超时或拆小 goal”的建议）；
  否则返回 `failed / budget_exhausted`。单次模型 / driver 调用超时也走同一个 deadline。
- `execute=true` 且没有 S2 时直接 `needs_input / s2_required`：没有 S2 就没有办法确认完成。
- 未捕获异常按 `statusOf(code)` 转成结果，不把异常抛给 MCP 层。
- 取消返回 `status:"cancelled"`、`reason:"cancelled"`。

事件（同时喂给 `env.log` 和 `options.onEvent`，MCP 的进度通知就是从 `history` 事件来的）：

```text
run.start  run.error  observe  observe.host  observe.empty  screenshot.error
apps.error  front.error  retarget
plan  plan.filtered  plan.blocked  plan.stalled  plan.unverified  plan.checked  plan.check_error
decide  history  click.stale
```

每个事件带 `turn` 和相对开始时间 `ts`（毫秒）。

### 3.4 `src/window.js` — 读环境

把 driver 的原始观测整理成 S2 和 S1 都能直接用的形状：应用列表、可交互控件、静态文本、两张截图。
它只读，不做动作。

```js
createWindowSource({ client, config })
// → { listApps(), listControls(target?), screenshot({scope, target, maxImageDimension}) }
```

| 方法 | 返回 |
| --- | --- |
| `listApps()` | `[{ pid, name, bundleId, running, active, windowId? }]`，含已安装未运行的应用 |
| `listControls(target?)` | `{ app, window, controls, texts }`；`target` 省略=前台，字符串=标题/pid，`{pid, windowId}`=直接读 |
| `screenshot({scope})` | `{ mimeType, dataUrl, filePath, width, height, captureId, bounds }`；`scope:"window"` 才有 `bounds` |

元素形状（`controls` 与 `texts` 同形）：

```js
{
  element_index: 11,
  id: "el-11",
  token: "s1a2b3c4d:11" | null,
  role: "text field",
  label: "Search" | "",              // 图标按钮没有 label
  subrole: null | "AXCloseButton",
  description: 'text field "Search"',
  state: { enabled, selected, value, valueDescription, min, max, password },
  frame: {x,y,w,h},                  // 屏幕坐标
  screenshotFrame: {x,y,w,h},        // 窗口截图像素
  center: {x,y},                     // screenshotFrame 中心（窗口 click 空间）
  screenCenter: {x,y},               // frame 中心（屏幕空间）
}
```

辅助导出：

| 导出 | 作用 |
| --- | --- |
| `normalizeObservation(raw)` | driver 原始结构 → 上面的 view 形状 |
| `lastStateOf(view)` | 从 AX 里取一句“当前状态”，用于 `last_state` 与结论 |

| `isActionable(el)` / `isTextClickable(el)` | 控件分类：角色白名单或带 AXPress 类 action；文本行是否可点 |
| `normalizeRole(role)` | `AXButton` → `button` 之类的小写通用角色 |
| `shrinkImage(shot, maxDimension)` | macOS 用 `sips` 缩到长边上限并转 JPEG；非 macOS 或图已够小则原样返回 |
| 常量 | `MAX_LABEL=80`、`MAX_VALUE=120`、`CAPTURE_TTL_MS=45000`、`MAX_APPS=200`、`CLICKABLE_ROLES`、`SCROLL_SURFACE_ROLES` |

两条容易踩的规则：`get_window_state` 显式传 `include_screenshot:false`（否则每轮多一张图）；
driver 里无 token 的文本叶子（计算器显示值）会被折进 `texts`，否则完成校验看不到它。

### 3.5 `src/action.js` — 写动作

driver 的 stdio JSON-RPC 客户端 + 十二个动作方法。参数直接对齐 driver 的工具参数，不做业务判断。

```js
createDriverClient({ command, args, env, cwd, timeoutMs })
// → { initialize(), request(method, params, {timeout}), notify(method, params),
//     callTool(name, args, options), callToolWithMedia(name, args, options),
//     stderrTail(), close() }
// 进程起不来/退出/调用超时都是 err.code = "driver_error"，message 里带 stderr 尾部

createAction({ client, deliveryMode })
// → { deliveryMode, click, doubleClick, rightClick, typeText, setValue, pressKey, hotkey,
//     scroll, drag, invokeMenu, bringToFront, launchApp }
// deliveryMode 非法时抛 config_invalid
```

| 方法 | driver 工具 | 关键参数 |
| --- | --- | --- |
| `click(target, element)` | `click` | `target` + `element_token` + `delivery_mode` |
| `doubleClick` / `rightClick` | `double_click` / `right_click` | `pid` + `window_id` + `element_token` |
| `typeText(target, element, text)` | `type_text` | `target` + token + `text`（追加） |
| `setValue(target, element, value)` | `set_value` | `pid` + `window_id` + token + `value`（覆盖） |
| `pressKey` / `hotkey` | `press_key` / `hotkey` | 无修饰键走前者，有修饰键走后者 |
| `scroll(target, {direction, amount, by, element})` | `scroll` | 给 `element` 走定向滚轮，否则键盘滚动 |
| `drag(target, from, to)` | `drag` | 四个坐标（窗口截图像素） |
| `invokeMenu(target, path)` | `invoke_menu` | 1–4 段菜单标题 |
| `bringToFront(app)` | `bring_to_front` | `pid`；无可用窗口时自动回退 `launch_app` |
| `launchApp(app)` | `launch_app` | `bundle_id` 优先，否则 `name` |

辅助导出：`toDriverError(code, message)`、`unwrapToolResult(response)`、`extractImages(response)`。
`deliveryMode` 缺省 `background`（不抢焦点），`foreground` 会短暂前置窗口，仅供肉眼调试。

### 3.6 `src/s1.js` — System 1（决策 / 校验）

只输出一个字母。prompt 里把候选项编号成 A、B、C…，`max_tokens=1`；默认单次贪心采样，
`confidence` 恒为 1，设 `s1Samples>1` 才并行采样投票。

```js
createS1({ model, config })
// → { decide(input), verify(input) }

decide({ task, goal?, view, candidates?, screenshot?, captureId, timeoutMs, signal })
// → { decision: { kind: selected|reobserve|abstain, selectedId, letter, confidence,
//                 margin, votes, model, captureId, latencyMs, attempts },
//     element, action, candidates, stats }
// 无图走 s1（文本），有图走 s1mm；候选最多 24 个，字母 A、B、C… 顺排，
// 之后追加 Re-observe / Give up 两个固定选项，占用接下来的两个字母

verify({ task, action, before, after, timeoutMs, signal })
// → { verdict: confirmed|unverified|fail, selectedId, letter, confidence, margin,
//     votes, reason, model, captureId, latencyMs, attempts, stats }
// 恒走 s1mm，两图顺序：动作前、动作后
// 低于 config.verifyMinConfidence(0.5) 或 verifyMinMargin(0.15) 一律降为 unverified
```

辅助导出：`describeCandidate(el)`（给 prompt 用的一行描述）、`parseLetter(content, count)`、
`tally(letters, options)`（票数 → 字母 + confidence + margin）、常量 `MAX_OPTIONS=24`、
`REOBSERVE`、`ABSTAIN`。

设计要点：S1 看不到 history，也拿不到控件 `value`；它只在 S2 给的闭集里选，
非 click 候选是一个动作对象（`app-1`、`scroll-2`、`act-3`），S1 仍然只是选其中一个。

### 3.7 `src/s2.js` — System 2（规划）

prompt 工程与实际决策都在这里。它输出**一条**单步指令和候选短名单，不输出坐标，也不做动作。

```js
createS2({ model, config })
// → { enabled, decide(args), confirmDone(args) }

decide({ task, view, history, apps, signal, timeoutMs })
// → { done, stepTask, candidates: [...] | null, reason, candidatesEmpty?, degraded?, error?,
//     model, latencyMs }
// 解析失败重试一次；仍失败退化为「task 当单步指令」并标记 degraded

confirmDone({ task, view, history, reason, timeoutMs, signal })
// → { complete: true|false|null, evidence, missing, model, latencyMs }
// 另起一次 chat，要求模型逐字引用观察里的一行作为证据
```

辅助导出：

| 导出 | 作用 |
| --- | --- |
| `buildS2Messages({...})` | 组 system + user 消息，含截图（前台窗口在前，桌面在后） |
| `parsePlan(text, {task, view, apps})` | 解析并校验 JSON：候选 id 必须在 AX 里、动作参数合法、应用名逐字匹配 |
| `describeHistory(history)` | history → prompt 里的行 |

规划侧的确定性兜底（都在 `s2.js`，loop 不参与）：

- 前台应用与目标窗口不一致时，`focusGuard` 把下一步强制改成 `bring_to_front`。
- 模型引用了不存在的 id → 把错误 id 和允许 id 回灌重答一次，仍无效则候选置空。
- `stepTask` 里出现发送/提交语义时，action.js 执行后如果草稿还在输入框，`confirmed` 会被压回 `unverified`。

### 3.8 `src/model.js` — 云端传输层

不理解业务，只把 messages POST 到一个原始生成 endpoint。

```js
createModelClient(config = {}, deps = {})
// → { chat(input, legacyOptions?) }

chat({ target, messages, maxTokens, temperature, topP,
       thinking, thinkingBudget, timeoutMs, maxRetries, signal })
// → { content, reasoning, finishReason, usage, model, requestId, serverMs, latencyMs, attempts, json }
// content 可能为 null，不抛错；协议解析都在调用方

export const GATEWAY = { baseUrl, targets }   // baseUrl 来自配置文件或环境变量
```

三个 target：`holo`（S2）、`s1`（S1 纯文本）、`s1mm`（S1 带图，最多 2 张）。
地址和 key 由 `scripts/setup.mjs` 在安装时向用户索取，写入 `~/.cua-plugin/config.json`（0600）；
`GATEWAY_BASE_URL` / `GW_KEY` / `CUA_PLUGIN_GATEWAY_AUTH` 可覆盖，末尾斜杠会被去掉。
**没有内置网关兜底**：两者都没有时，第一次请求返回 `config_invalid` 并提示运行 `setup.mjs`。
`gateway.targets.<name>` 可覆盖每个 endpoint 的 `path` / `url` 与 `model`；`gateway.auth`
支持 `x-api-key`（默认）和 `bearer`。配置文件也接受平铺在顶层的同名字段，以及
`base_url` / `baseURL` / `url`、`api_key` / `key`、`authMode` 这些别名；
`loadGatewaySettings()` 返回 `sources`，标明地址、key、鉴权分别来自
`env:<NAME>`、`file:<path>` 还是 `default`，启动自检与错误文案直接引用它。
`thinking` / `thinkingBudget` 只对 `holo` 生效。错误码：`invalid_request`（400/413/422）、
`config_invalid`（401/403/404、未知 target、未配置地址）、`invalid_response`（回包不是 JSON）、
`api_unavailable`（超时/网络/重试耗尽；仅 408/429/5xx 重试）。

### 3.9 `scripts/cua-e2e.mjs`

手动 e2e：唯一必需输入是任务文本，走 `index.js` 的完整链路，用最终截图 + loop 日志判定。
`--window` / `--launch` 只是覆盖 S2 的选择；`--dry` 只观察不点击；`--background` 退回后台投递。
`--trace`（或 `CUA_TRACE_MODEL=1`）打印 S1/S2 的原始请求与响应，图片折成占位符。

## 4. 跨文件契约

**run 结果**（`runTask` 返回，MCP 只投影前五项）：

| 字段 | 说明 |
| --- | --- |
| `status` / `reason` / `message` | 终态与原因码 |
| `steps` / `turns` | 执行过的动作数 / 走过的 turn 数 |
| `duration_ms` | 总耗时 |
| `history` | `[{turn, step, action, assert}]`，S2 的进度来源 |
| `window` | `{pid, windowId, app, title}` 或 `null` |
| `summary` / `last_state` | 人读摘要 / 最后一屏的关键状态 |
| `decision` / `model_revision` | 最后一次 S1 决策 / 模型版本（有则记录） |

**history 行**：`step` 是 S2 给的指令，`action` 是 S1 选中的实际动作（`click "6"`、
`type "42" into "Display"`），`assert` 是 `confirmed` / `unverified` / `fail`。
它是 S2 唯一的进度来源，不做截断。

**错误码 → status**：`statusOf` 决定一切。`unsupported` / `no_candidates` → `unsupported`；
`busy`、`stalled`、`low_confidence`、`ambiguous_choice`、`model_abstain`、`model_error`、
`invalid_decision`、`window_ambiguous`、`window_not_ready`、`plan_done_unverified`、
`s2_required`、`client_timeout` → `needs_input`；其余 → `failed`。

## 5. 关键设计决策

- **S1 只在闭集里选**。S2 给候选，S1 选一个；候选最多 24 个，之后紧跟
  `Re-observe` / `Give up` 两项。这样 4B 模型不需要生成动作或坐标，只需要认选项。
- **单候选不调 S1**。S2 只给 1 个可执行候选时 loop 直接执行，省一次调用；解析失败才回退。
- **成功必须被观察到**。`done=true` 要过 `confirmDone`：模型必须逐字引用观察里的一行，
  loop 再核对这行在屏上、且不是输入框。调用方不再自带 `success_text`，避免屏幕上的巧合文本
  被当成完成（尤其是动作开始前就已经存在的文本）。
- **切前台/启动应用不问 S1**。这两个动作改变的是桌面层级，目标窗口画面往往不变，
  交 S1 会得到假 `fail`，所以用 driver 回执（`activated=true`）判定。
- **stale token 不抛错**。`stale_element_token` / `capture_expired` 记进 history，
  下一 turn 重新观察后重试，避免一次缓存失效毁掉整个任务。
- **失败只记录，不中止**。换做法是 S2 的职责；loop 只负责把失败写进 history 并在
  `Blocked actions` 里阻止同一个动作无限重试。
- **goal 边界由调用方划**。插件执行的是短程、可预期的 goal（内部按 turn 跑），不跨调用记忆；
  能动手前列出完整动作、中间不用看新界面的合成一个 goal，必须看新界面才能决定下一步的在此处切开；
  调用方用 `status` / `conclusion` 决定下一个 goal。MCP 的 `instructions` 和工具描述都写明这一点，
  避免把跨页面流程当成一个 `goal`，也避免把一个表单拆成每字段一次调用。
- **默认 dry-run**。`execute` 必须显式 `true`；进程里没有能把省略的 `execute` 变成真执行的开关。

## 6. 配置

默认值在 `src/index.js` 的 `DEFAULTS`；MCP 服务通过环境变量覆盖（校验区间见 `MCP.md` 第 6 节）。
网关地址/key 是安装时写入 `src/config.js` 管理的配置文件，不经过 `DEFAULTS`。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `GATEWAY_BASE_URL` | 无（setup 写入配置文件） | 网关地址；覆盖 `~/.cua-plugin/config.json` 里的值，末尾斜杠自动去掉 |
| `GW_KEY` / `CUA_CLOUD_API_KEY` | 无（必填） | 网关 key（S1、S2 共用），前者优先；仓库不保存密钥。dsh 会清洗这两个名字，接入 dsh 时用配置文件或 dsh `env:` 块 |
| `CUA_PLUGIN_CONFIG` | `~/.cua-plugin/config.json` | 配置文件路径 |
| `CUA_PLUGIN_GATEWAY_AUTH` | `x-api-key` | 鉴权头：`x-api-key` 或 `bearer` |
| `CUA_DRIVER_BIN` / `CUA_DRIVER_ARGS` | `cua-driver` / `mcp` | driver 启动命令 |
| `CUA_PLUGIN_MIN_CONFIDENCE` | `0.6` | 低于则 `needs_input` |
| `CUA_PLUGIN_MIN_MARGIN` | `0.2` | top1−top2 低于则 `needs_input` |
| `CUA_PLUGIN_MAX_STEPS` | `100` | 单次调用最多 turn 数（硬上限；调用方建议按 3–10 给预算） |
| `CUA_PLUGIN_MAX_ELEMENTS` | `10000` | 单次 AX 遍历上限（按访问节点计，给小了会静默截断） |
| `CUA_PLUGIN_TASK_TIMEOUT_MS` | `600000` | 整个任务的时间预算 |
| `CUA_PLUGIN_CLIENT_TIMEOUT_MS` | `0`（不启用） | MCP 客户端单次 tool call 的硬超时；启用后实际预算取 `min(task, client - 余量)`，到点返回 `client_timeout` |
| `CUA_PLUGIN_DECIDE_TIMEOUT_MS` | `30000` | 单次 S1 决策超时 |
| `CUA_PLUGIN_CHAT_TIMEOUT_MS` | `30000` | 单次 S2 调用超时 |
| `CUA_PLUGIN_DRIVER_TIMEOUT_MS` | `20000` | 单次 driver 调用超时 |
| `CUA_PLUGIN_S2_THINKING` | `true` | S2 思考模式；关掉后 `max_tokens` 回到 600 |
| `CUA_PLUGIN_S2_THINKING_BUDGET` | `128` | 顶层 `thinking_token_budget`，`0` 不限 |
| `CUA_PLUGIN_DELIVERY` | `background` | 写操作投递方式；`foreground` 短暂前置窗口便于调试 |
| `CUA_PLUGIN_EXCLUDE_APPS` | `Kimi Code,Cua Driver` | 前台是这些应用时不把 AX/截图交给 S2 |
| `CUA_PLUGIN_DESKTOP_MAX_DIM` | `1280` | 桌面截图降采样最大宽度；`0` 回传整屏 PNG |
| `CUA_PLUGIN_VERIFY_IMAGE_DIM` | `640` | verify 两张图的缩图长边；`0` 不缩 |
| `CUA_PLUGIN_LOG_PATH` | `~/.cua-plugin/events.jsonl` | 审计日志；`off` 关闭 |
| `CUA_TRACE_MODEL` | — | `1` 时打印 S1/S2 原始请求与响应 |
| `FORCE_COLOR` / `NO_COLOR` | — | 控制进度行颜色；stderr 非 TTY 时默认无色 |

`execute` 没有环境变量默认值。网关地址和 key 在安装时由 `scripts/setup.mjs` 向用户索取并写入
`~/.cua-plugin/config.json`（0600），环境变量可覆盖；模型名默认写在 `src/model.js`，
可在配置文件的 `gateway.targets` 里覆盖；**仓库内不保存地址或密钥**。

## 7. 安全边界

- 发往 S2 的只有：task、完整 history、AX 元素的 id/role/label（≤80 字）/`value`（≤120 字）/
  `value_description`/selected/disabled、应用名与 pid、两张截图。
  **`is_password=true` 的控件 value 一律置空**，只保留 `password` 标记。
- 发往 S1 的只有候选的 id/kind/bounds/文本/confidence、单步指令；
  **不发**控件 value、decide 阶段的截图、pid、元素 token。verify 额外传动作前后两张截图。
- 坐标与截图会发到用户在安装时填写的网关；仓库没有默认地址。若填写 `http://`，这些内容就是明文传输。
- 默认 `execute=false`；提交、删除、付款一类动作应由 dsh 或用户显式授权。
- 同一窗口同一时间只跑一个任务，避免焦点竞争。

## 8. 限制

- 动作覆盖：点击/双击/右键一个 AX 元素、打字或覆盖输入框、按键与快捷键、窗口内滚动、
  元素到元素拖拽、菜单路径、切前台、启动已安装应用。没有接入 `browser_*`（CDP 范式）、
  剪贴板读写、多窗口并行。
- 点击/打字/拖拽依赖 `element_token`；没有 token 的元素不会进入候选（S2 能看到，S1 选不了）。
- `drag` 只支持元素到元素；driver 的 `drag` 只吃坐标。
- 每轮固定两张截图（窗口 + 桌面），默认单次 S2 请求体约 560 KB；桌面图不降采样时约 2.7 MB。
- 切前台需要 cua-driver ≥ 0.73.6：0.28.0 在 macOS 26 上切前台必然失败。
- S2 思考长度靠顶层 `thinking_token_budget` 截断；给到 64 会开始丢质量（`stepTask=null` 或空候选）。
- `max_steps` 是 turn 数，不是点击数；`reobserve`、stale、`done` 被拒的 turn 都算一个 turn。