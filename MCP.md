# cua-plugin MCP 服务

`src/mcp.js` 把整套 computer-use 能力包成一个 MCP stdio 服务：对客户端只暴露一个工具 `cua_run`，
System 2 / System 1 的分工完全不可见。

```text
dsh ──MCP stdio──▶ cua-plugin(src/mcp.js) ──MCP stdio──▶ cua-driver（真实动作）
                         ├─ System 2: POST ${GATEWAY}/holo/v1/chat/completions
                         └─ System 1: POST ${GATEWAY}/s1/v1 | /s1/mm/v1/chat/completions
```

本文只讲 MCP 层：传输、协议方法、工具契约、状态映射、并发与取消、进程生命周期。
编排流程、各模块内部设计与完整配置表见 [DESIGN.md](./DESIGN.md)。

## 1. 启动与传输

```bash
node src/mcp.js        # 不读 argv，直接跑 stdio 服务
```

客户端侧只需要一条 stdio 启动配置；`plugin.json` 只是占位清单。`args` 用 `src/mcp.js`
的**绝对路径**，因为客户端的工作目录不一定是仓库：

```json
{ "command": "/absolute/path/to/node", "args": ["/absolute/path/to/cua-plugin/src/mcp.js"], "transport": "stdio" }
```

网关地址和 key 先在安装时运行 `node scripts/setup.mjs` 写入 `~/.cua-plugin/config.json`；
没有配置时 `initialize` / `tools/list` 仍然可用，第一次 `tools/call` 返回 `config_invalid`。

启动时服务会在 **stderr** 写一份自检（stdout 只走 JSON-RPC）：

```text
cua-plugin: gateway config: file /Users/you/.cua-plugin/config.json; baseUrl file:/Users/you/.cua-plugin/config.json; apiKey env:GW_KEY; auth x-api-key
cua-plugin: API key comes from env:GW_KEY; DeepSeek Harness (dsh) strips subprocess environment variables matching /KEY|PASSWORD|SECRET|TOKEN/i, ...
cua-plugin: timeouts: task budget 600000 ms, no client timeout declared; ...
cua-plugin: tool name: cua_run (dsh shows it as mcp__<serverName>__cua_run, e.g. mcp__cua__cua_run)
```

只报来源（`file:<path>` / `env:<NAME>` / `default`）和路径，不打印 key 的值。
配置坏了时自检先报 `config_invalid`，第一次 `tools/call` 再返回同一个错误。

- 传输是**按行分隔的 JSON-RPC 2.0**：一行一个消息，空行忽略，不读 `Content-Length`。
- 一行解析失败回 `-32700`（`id: null`），不中断进程。
- 服务端写出的每条消息都是一行完整 JSON；`writeLine` 等 `drain`，并对 `error` / `close` 立即收尾，
  所以客户端断开不会把 serve 循环挂死。
- `serve(input = process.stdin, output = process.stdout)` 在 `createServer()` 返回的对象上，
  测试可以换成任意流对。

## 2. 协议方法

`handle(message)` 返回响应对象；通知（没有 `id`）返回 `undefined`。

| 方法 | 行为 |
| --- | --- |
| `initialize` | 协商 `protocolVersion`，声明 `capabilities.tools.listChanged=false`，返回 `serverInfo` 与 `instructions` |
| `tools/list` | 恒定返回 `{ tools: [cua_run] }`，没有动态工具 |
| `tools/call` | 接受 `cua_run`，也接受以 `__cua_run` 结尾的命名空间名（如 `mcp__cua__cua_run`）；同步执行，返回五字段结构化结果 |
| `ping` | 返回 `{}` |
| `notifications/initialized` 等通知 | 忽略，不发响应 |
| `notifications/cancelled` | 按下 `params.requestId`（或 `request_id`）中断对应的 `tools/call` |
| `notifications/progress` | 服务端只发不收 |

版本协商（`negotiateVersion`）：客户端给的版本在 `2025-06-18` / `2025-03-26` / `2024-11-05`
之内就原样回；否则回 `2024-11-05`。

`initialize` 的 `instructions` 是给客户端模型的调用约定：**goal 边界由调用方划**。
`cua_run` 一次执行一个短程、可预期的 goal（通常 1–10 个动作，内部按 turn 跑），且不跨调用记忆：
能动手前列出完整动作、中间不用看新界面的，合成一个 goal；必须看新界面才能决定下一步的，在此处切开。
拿到 `status` / `conclusion` 后再发下一个 goal。其余约定：同步、一次一个任务、
默认 dry-run、要进度就带 `_meta.progressToken`、要取消就发 `notifications/cancelled`。

## 3. 错误码

| code | 场景 |
| --- | --- |
| `-32700` | 这一行不是 JSON |
| `-32600` | 消息不是对象（或数组）、`method` 不是字符串 |
| `-32601` | 方法不存在（用 `Object.hasOwn` 判自有属性，原型链上的 `toString` / `constructor` 不会漏进 handler） |
| `-32603` | handler 抛错，且方法不是 `tools/call` |

`tools/call` 是**协议错误内部化**的唯一入口：参数不合法、依赖创建失败、driver 拒绝等一律不升级成
JSON-RPC 错误，而是回一个 `isError` 的工具结果（见下一节）。理由是主 agent 需要把失败原因当成
观察结果来读，而不是当成传输层故障重试。

## 4. 工具契约：`cua_run`

### 工具名与客户端前缀

协议层注册名是 `cua_run`。客户端会自己加命名空间：DeepSeek Harness 用
`mcp__<serverName>__cua_run`，默认 `serverName: cua` 时就是 `mcp__cua__cua_run`；改
`serverName` 前缀跟着变。插件对 `tools/call` 的 `name` 只要求精确等于 `cua_run` 或以
`__cua_run` 结尾，所以客户端把带前缀的名字原样转发回来也能用。其他名字返回
`invalid_request`，消息里写明实际工具名和 dsh 的命名规则。

### 调用方职责：划 goal 边界，而不是按动作拆

`cua_run` 执行的是一个**短程 goal**，不是单个动作。插件内部的循环会自己把 goal 拆成 turn，
调用方只决定 goal 的边界。判定规则只有一句：

> 能在动手前列出完整动作清单、且中间不需要看新界面 → 一个 goal；必须看结果才能决定下一步 → 在这里切开。

1. **合成一个 goal**：表单填写、计算器、固定对话框、确定的快捷键序列。多调用只增加延迟和往返，
   不增加可靠性，能一次发完就一次发完。
2. **在决策边界切开**：搜索结果的挑选、目标未知的链接、必须先读页面再决定的下一步。
   goal 结束在边界上，读 `status` 后再发下一个 goal。
3. **不可逆动作单独成 goal**：提交、删除、付款，留给用户确认。
4. **预算按动作数给**：`max_steps` = 预期动作数 + 1（典型 3–10），不是 1。schema 默认值和
   运行时默认值都是 100，那是硬上限而不是建议预算。
5. **按结果分支**：`succeeded` 发下一个 goal；`needs_input` 询问用户或换做法；`failed` /
   `unsupported` 读 `reason` 后重新划边界，或由主 agent 接管。

调用之间插件不保留 history：每个 goal 都从当前屏幕重新观察，不能依赖上一次调用的内部状态。

### 时间预算与客户端超时

- 默认任务预算 `CUA_PLUGIN_TASK_TIMEOUT_MS=600000`（10 分钟）。
- 客户端通常另有单次 tool call 的硬超时；DeepSeek Harness 的 `toolCallTimeoutMs` 默认 60000。
- `CUA_PLUGIN_CLIENT_TIMEOUT_MS`（默认 `0` = 不启用）告诉插件“客户端大约多久后会掐断”。
  启用后实际任务预算 = `min(CUA_PLUGIN_TASK_TIMEOUT_MS, CUA_PLUGIN_CLIENT_TIMEOUT_MS - 余量)`，
  余量 = `min(5000, max(500, 10%))`。到点时插件主动返回
  `status: "needs_input"`、`reason: "client_timeout"`，`conclusion` 带已完成的 turn 数和
  “调大 toolCallTimeoutMs 或拆小 goal”的建议；`isError` 为 `false`，调用方可以重划 goal 再来。
- 不启用时插件不知道客户端的时限；超时由客户端直接掐断，只能看到客户端自己的
  `MCP_TIMEOUT`，插件没有机会写回进度。
- 单次模型 / driver 调用的超时都被剩余预算截断（`loop.js` 的 `budget()` 用同一个 deadline）。

### 输入

| 参数 | 类型 | 约束 | 默认 |
| --- | --- | --- | --- |
| `goal` | string | 1–500 字，**一个短程 goal**（通常 1–10 个动作），必填 | — |
| `window` | string \| integer | 标题 / 应用名 / pid；标题最长 200 字 | 省略：由 System 2 从 Apps 里挑，没开就启动 |
| `max_steps` | integer | 1–100，**turn 数**预算；动作数 + 1，典型 3–10 | 100（上限，不是建议预算） |
| `execute` | boolean | `true` 才真的动作 | `false`（dry-run） |

`goal` 描述一个可预期的动作序列和终态，例如「在 Settings 窗口把 Name 填成 Ada、Email 填成
a@b.com，然后点 Create」，而不是「配置好我的账户」；也不要把一个表单拆成每个字段一次调用。
只有需要读新页面才能决定下一步时，才在那里切开。

`window` 是 `anyOf: [string, integer]`，客户端传数字 pid 不会被 schema 拒掉。
`execute` 没有环境变量默认值：进程里不存在能把省略的 `execute` 变成真执行的开关，
schema 说 dry-run，实际就是 dry-run。`execute=true` 需要 System 2：完成由 System 2 的
`done` + `confirmDone` 对照观察判定，没有 S2 时返回 `needs_input / s2_required`。
旧的 `success_text` 已移除，再传会得到 `invalid_request`。

工具标注：`readOnlyHint=false`、`destructiveHint=true`、`idempotentHint=false`、`openWorldHint=true`。
`title` 同时出现在顶层和 `annotations` 里：前者是 2025-06-18 的字段，后者兼容更早的版本。

### 输出

`outputSchema` 与 `structuredContent` 同形，`content[0].text` 是同一对象的 JSON 文本：

| 字段 | 含义 |
| --- | --- |
| `task` | 原始 `goal`，最多 500 字 |
| `status` | `succeeded` / `dry_run` / `needs_input` / `failed` / `unsupported` / `cancelled` |
| `reason` | 机器可读原因码，可能为 `null` |
| `process` | 每个 turn 一行 `<turn>. <action> -> <assert>` |
| `conclusion` | 一句话结论，最多 300 字，以状态开头 |

`process` 最多 100 行，每行 action 截到 160 字；超出部分追加一行 `... (N more turns omitted)`。
虽然在 MCP 内部一个 turn 只写一条 history、`max_steps` 又限 100，这条分支实际到不了，
但 `formatRunResult` 是导出函数、这条行为被测试与文档固定，所以保留。

`conclusion` 的形态：

```text
succeeded: <message> (<last_state>)
dry_run: would <action>
needs_input: <reason> — <message>
failed: <reason> — <message>
cancelled: cancelled — task cancelled by the client
```

客户端应读 `status` / `reason` 做分支，`conclusion` 只用于展示。完整结果（`steps` / `turns` /
`history` / `duration_ms` / `summary` / `last_state` / `window` / `decision` / `model_revision`）
仍在 `runCua` 的返回值里，供日志、测试与 `cua-e2e.mjs` 使用；MCP 层只做投影。

### `isError` 规则

| status | isError |
| --- | --- |
| `failed`、`unsupported`、`cancelled` | `true` |
| `succeeded`、`dry_run`、`needs_input` | `false` |

`needs_input` 是“等人/等上游决定”，不是工具坏了，所以不算错误。

错误码到 status 的映射由 `loop.js` 的 `statusOf` 决定，MCP 层只负责套用：

- `unsupported`：`unsupported`、`no_candidates`
- `needs_input`：`busy`、`stalled`、`low_confidence`、`ambiguous_choice`、`model_abstain`、
  `model_error`、`invalid_decision`、`window_ambiguous`、`window_not_ready`、
  `plan_done_unverified`、`s2_required`、`client_timeout`
- `failed`：其余（`driver_error`、`driver_refused`、`api_unavailable`、`config_invalid`、
  `invalid_request`、`window_not_found`、`budget_exhausted`、`capture_expired` 等）

## 5. 并发、取消、进度

**单任务闸门**（`createRunGate`）：同一进程同一时间只跑一个任务。

- 第二个 `tools/call` 立即拿到 `status:"needs_input"`、`reason:"busy"`，消息里带正在跑的请求 id。
- 不排队：调用方可以马上换策略，而不是等一个不知道多久的前序任务。
- 闸门只在 `createServer()` 装配链路里挂载；直接 `createProtocol({run})` 的调用没有闸门。

**取消**：

- `notifications/cancelled` 不带 `id`，所以不会收到响应；它把 `inflight` 里对应 request id 的
  `AbortController` 置为 abort，signal 一路传到 driver 调用与云端请求。
- `serve` 结束、`close()`、输出流报错都会调 `protocol.cancelAll(reason)`。
- **有意偏离 MCP 约定**：被取消的 `tools/call` 仍然返回一条 `status:"cancelled"` 的结果，
  而不是保持沉默。还在 `await` 的客户端因此总能拿到确定结果；这条在测试里被固定。

**进度**：客户端在 `params._meta.progressToken` 给出 token 时才发 `notifications/progress`：

| 事件 | progress | message |
| --- | --- | --- |
| `run.start` | `0` | `task started` |
| `history`（每 turn 一条） | turn 序号 | `<action> -> <assert>` |

`total` 只在调用方显式传了 `max_steps` 时出现——它是上限不是已知总数，不该假装成总数。
进度发送包在 try/catch 里，写失败不影响任务。

## 6. 运行时装配与配置

```js
const server = createServer({ env, runtimeFactory });
// → { config, configError, protocol, serve, close, gate }
```

- `envOverrides(env)` 把环境变量读成覆盖项，只覆盖 `index.js` 的 `DEFAULTS`，不重复定义默认值。
- 取值范围非法时**不抛在启动阶段**：错误存进 `configError`，等第一次 `tools/call` 时抛出，
  客户端能看到具体的变量名和合法区间，而不是一个启动即死的进程。
- driver/model/runtime 是惰性创建的：第一次执行时才建，失败后清空缓存，下一次调用可以重试。
  控制面（`initialize` / `tools/list` / `ping`）不触碰 driver。
- 审计日志 `createLog(env)` 写 JSONL；任何写失败都被吞掉，审计不能影响任务。

MCP 层自己读的环境变量：

| 变量 | 作用 |
| --- | --- |
| `CUA_DRIVER_BIN` / `CUA_DRIVER_ARGS` | driver 启动命令与参数（参数按空白切分） |
| `CUA_PLUGIN_MIN_CONFIDENCE` / `CUA_PLUGIN_MIN_MARGIN` | S1 决策阈值 |
| `CUA_PLUGIN_MAX_STEPS` / `CUA_PLUGIN_MAX_ELEMENTS` | turn 上限 / AX 遍历上限 |
| `CUA_PLUGIN_DESKTOP_MAX_DIM` / `CUA_PLUGIN_VERIFY_IMAGE_DIM` | 截图尺寸 |
| `CUA_PLUGIN_S2_THINKING`（`1`/`true`/`yes`）/ `CUA_PLUGIN_S2_THINKING_BUDGET` | S2 思考开关与预算 |
| `CUA_PLUGIN_TASK_TIMEOUT_MS` / `CUA_PLUGIN_DECIDE_TIMEOUT_MS` / `CUA_PLUGIN_CHAT_TIMEOUT_MS` / `CUA_PLUGIN_DRIVER_TIMEOUT_MS` | 各级超时 |
| `CUA_PLUGIN_CLIENT_TIMEOUT_MS` | MCP 客户端单次 tool call 的硬超时；`0`/省略表示不设，启用后在到点前返回 `client_timeout` |
| `CUA_PLUGIN_EXCLUDE_APPS` | 逗号分隔的宿主应用；空字符串表示不排除 |
| `CUA_PLUGIN_LOG_PATH` | 审计日志路径，`off` 关闭 |
| `CUA_PLUGIN_CONFIG` | 配置文件路径（默认 `~/.cua-plugin/config.json`） |
| `CUA_PLUGIN_GATEWAY_AUTH` | 网关鉴权头：`x-api-key`（默认）或 `bearer` |

注：`CUA_PLUGIN_LOG_PATH`、`CUA_PLUGIN_EXCLUDE_APPS`、`CUA_PLUGIN_S2_THINKING`、
`CUA_PLUGIN_CONFIG`、`CUA_PLUGIN_GATEWAY_AUTH` 不经过数值校验，
其余走 `KNOBS` 表并检查区间。默认值一览见 DESIGN.md 的配置表。

网关地址和 key 由 `src/config.js` 读取：安装时 `scripts/setup.mjs` 向用户索取并写入
`~/.cua-plugin/config.json`；`GATEWAY_BASE_URL` / `GW_KEY` / `CUA_CLOUD_API_KEY` 可覆盖，
仓库里没有内置地址，也不保存密钥。

配置读取有意宽容：

- 默认路径 `~/.cua-plugin/config.json`，可用 `CUA_PLUGIN_CONFIG` 改，`~` 会展开；允许 UTF-8 BOM。
- 标准形状是 `{ "gateway": { "baseUrl", "apiKey", "auth", "targets" } }`；没有 `gateway`
  包装时把同样的键写在顶层也可以。
- 字段别名：`baseUrl` / `base_url` / `baseURL` / `url`，`apiKey` / `api_key` / `key`，
  `auth` / `authMode` / `auth_mode`。`gateway` 声明了却不是对象时报 `config_invalid`。
- 优先级：显式 deps > 运行时 config > 环境变量 > 配置文件。`loadGatewaySettings()` 的
  返回值带 `sources`（`env:GATEWAY_BASE_URL`、`file:<path>`、`default` 等），启动自检和
  错误信息都用它说明“实际是谁生效”。
- 缺少地址时的错误会列出检查过的文件、`GATEWAY_BASE_URL` 状态和 `setup.mjs` 命令；
  有地址但没 key 且网关回 401/403 时，错误会补一句 “no API key reached the plugin”，
  并说明 dsh 清洗 `/KEY|PASSWORD|SECRET|TOKEN/i` 的行为。

## 7. 进程生命周期

```text
SIGINT / SIGTERM / stdin close / stdout error
        └─▶ shutdown()：只执行一次 → server.close() → process.exit(0)
```

- `stdin` 关闭等于客户端走了，属于正常退出。
- `stdout` 的 `error` 监听有两层：`main()` 里负责让进程一定退出，`serve()` 里负责停止读取并
  取消在途任务。
- `close()` 幂等：取消在途任务、等 runtime 建好后调它的 `close()`；runtime 从未建起来时直接返回。
- `serve()` 正常结束时会先 `cancelAll("shutdown")`、等所有在途响应写完，再 `close()`。
- 未捕获的启动错误打到 stderr 并以 1 退出；正常关闭走 0。

## 8. 测试

| 文件 | 覆盖 |
| --- | --- |
| `test/mcp.test.js` | 协议方法、版本协商、工具 schema、状态/错误映射、进度、取消、闸门、`formatRunResult` 截断、继承属性方法名、runtime 启动失败、命名空间工具名、启动自检、`CUA_PLUGIN_CLIENT_TIMEOUT_MS` 校验 |
| `test/mcp-stdio.test.js` | 真起一个子进程，按行喂 JSON：握手与真实调用、取消、dry-run 全链路、输出流报错不挂死 |
| `test/config.test.js` | 配置文件形状/别名/BOM、优先级与 `sources`、缺失地址与 401 的可操作错误 |
| `test/loop.test.js` | turn 编排、终止判定、`client_timeout` 与 `budget_exhausted` 的区分 |

跑法：

```bash
node --test
```

测试不碰真 driver、不碰真模型：`createProtocol({ run })` 直接注入假的 run，
`createServer({ runtimeFactory })` 用假 runtime 覆盖装配链路。