# cua-plugin

dsh 的 computer-use 插件：**dsh → 插件（System 2 + System 1）→ cua-driver**。
客户端只看到一个工具 `cua_run`，规划与执行的分工封装在插件内部。

```text
dsh ──MCP stdio──▶ cua-plugin ──MCP stdio──▶ cua-driver（真实动作）
                        ├─ System 2: POST ${GATEWAY}/holo/v1/chat/completions
                        └─ System 1: POST ${GATEWAY}/s1/v1 | /s1/mm/v1/chat/completions
```

## 文档

| 文件 | 内容 |
| --- | --- |
| [INSTALL.md](./INSTALL.md) | 给 agent 的安装顺序：依赖、授权、配置、自检、MCP 注册、冒烟测试 |
| [DESIGN.md](./DESIGN.md) | 整体架构、一次调用的流程、每个文件的责任与主要接口、跨文件契约、安全边界与限制 |
| [MCP.md](./MCP.md) | MCP stdio 服务：协议方法、`cua_run` 契约、状态与错误映射、并发/取消/进度、进程生命周期 |

## 快速开始

```bash
# 安装时交互输入网关地址和 API key（写入 ~/.cua-plugin/config.json，0600）
node scripts/setup.mjs

# 自检：配置、cua-driver 版本、macOS 权限、网关连通性
node scripts/doctor.mjs

# 启动 MCP stdio 服务
node src/mcp.js

# 单元测试（227 个，零依赖，假 driver/假模型）
node --test

# 手动 e2e：唯一必需输入是任务文本，用哪个应用由 System 2 决定
node scripts/cua-e2e.mjs "打开计算器，计算 6 x 7"
node scripts/cua-e2e.mjs --dry "打开商品中心页面"      # 只观察 + 规划，不点击
node scripts/cua-e2e.mjs --trace "打开商品中心页面"    # 打印 S1/S2 原始请求与响应
node scripts/cua-e2e.mjs --help
```

完整安装步骤（含 cua-driver 安装与授权）见 [INSTALL.md](./INSTALL.md)。

客户端侧只需要一条 stdio 启动配置。`args` 必须是 `src/mcp.js` 的**绝对路径**，客户端的工作目录不一定是仓库（`plugin.json` 只是占位清单）：

```json
{ "command": "/absolute/path/to/node", "args": ["/absolute/path/to/cua-plugin/src/mcp.js"], "transport": "stdio" }
```

`node scripts/setup.mjs` 结束时会打印填好绝对路径的这一行。
DeepSeek Harness (dsh) 的完整 YAML 条目、`toolCallTimeoutMs` 和 `GW_KEY` 环境清洗的注意项见 [INSTALL.md](./INSTALL.md) 第 5.1 节。

## 目录

| 路径 | 职责 |
| --- | --- |
| `src/mcp.js` | MCP stdio 服务；唯一工具 `cua_run`；单任务闸门；环境变量与审计日志 |
| `src/index.js` | 默认配置、依赖组装、请求校验 |
| `src/loop.js` | turn 编排：observe → plan → decide → act → observe → verify → history |
| `src/s2.js` | System 2：prompt 组装、回复解析、单步指令与候选 |
| `src/s1.js` | System 1：闭集决策与前后截图校验 |
| `src/window.js` | 读环境：应用列表、AX 控件、窗口/桌面截图 |
| `src/action.js` | driver 客户端与十二个动作方法 |
| `src/model.js` | 云端 Chat Completions 传输层（holo / s1 / s1mm） |
| `src/config.js` | 读取 `~/.cua-plugin/config.json`；网关地址/key 的优先级与校验 |
| `scripts/setup.mjs` | 安装配置：交互或 `--url/--key-stdin` 写入配置文件 |
| `scripts/doctor.mjs` | 自检：配置、驱动版本、macOS 权限、网关连通性 |
| `scripts/cua-e2e.mjs` | 手动 e2e 入口 |
| `test/` | 227 个单元测试，假 driver/假模型集中在 `fakes.js` |

## 调用约定

每次 `cua_run` 执行一个短程 goal（通常 1–10 个动作），**goal 边界由主 agent 划**：
能动手前列出完整动作、中间不用看新界面的，合成一个 goal（表单、计算器、固定对话框）；
必须看新页面才能决定下一步的，在边界处切开。多调用只增加延迟，不增加可靠性。
不要把「登录 → 搜索 → 加购 → 付款」这类跨页面、需要判断的流程或开放式目标一次交给它。
`max_steps` 按动作数 + 1 给（典型 3–10；schema 和运行时默认值都是 100，那是上限不是预算），
并尽量显式传 `window`。完成由 System 2 对照观察判定，`execute=true` 需要 System 2 可用。

## 注意

- `execute` 默认 `false`：不显式传 `execute=true` 就只做 dry-run。
- 网关地址和 key 在安装时由 `scripts/setup.mjs` 向用户索取，写入 `~/.cua-plugin/config.json`（0600）；环境变量 `GATEWAY_BASE_URL` / `GW_KEY` 可覆盖，仓库内不保存任何密钥。
- 没有内置网关兜底：未配置时第一次 `cua_run` 会返回 `config_invalid`，错误里列出检查过的文件、环境变量状态和 `setup.mjs` 命令；启动时 stderr 会打印实际生效的配置来源。
- 接入 dsh：`toolCallTimeoutMs`（默认 60 秒）必须大于 `CUA_PLUGIN_CLIENT_TIMEOUT_MS`，后者再大于任务预算；dsh 会清洗 `GW_KEY`，工具名是 `mcp__cua__cua_run`。完整条目见 [INSTALL.md](./INSTALL.md) 第 5.1 节。
- 切前台需要 cua-driver ≥ 0.73.6；更早的版本在 macOS 26 上切前台必然失败。
- 完整配置项见 [DESIGN.md](./DESIGN.md) 第 6 节。