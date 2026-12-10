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
| [DESIGN.md](./DESIGN.md) | 整体架构、一次调用的流程、每个文件的责任与主要接口、跨文件契约、安全边界与限制 |
| [MCP.md](./MCP.md) | MCP stdio 服务：协议方法、`cua_run` 契约、状态与错误映射、并发/取消/进度、进程生命周期 |

## 快速开始

```bash
# 安装时配置网关地址和 key（只放环境变量，不写入仓库）
export GATEWAY_BASE_URL=http://...
export GW_KEY=...
node src/mcp.js

# 单元测试（210 个，零依赖，假 driver/假模型）
node --test

# 手动 e2e：唯一必需输入是任务文本，用哪个应用由 System 2 决定
node scripts/cua-e2e.mjs "打开计算器，计算 6 x 7"
node scripts/cua-e2e.mjs --dry "打开商品中心页面"      # 只观察 + 规划，不点击
node scripts/cua-e2e.mjs --trace "打开商品中心页面"    # 打印 S1/S2 原始请求与响应
node scripts/cua-e2e.mjs --help
```

客户端侧只需要一条 stdio 启动配置（`plugin.json` 只是占位清单）：

```json
{ "command": "node", "args": ["src/mcp.js"], "transport": "stdio" }
```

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
| `scripts/cua-e2e.mjs` | 手动 e2e 入口 |
| `test/` | 210 个单元测试，假 driver/假模型集中在 `fakes.js` |

## 调用约定

cua 只适合短程、确定性的单步操作，**任务拆解由主 agent 负责**。每次 `cua_run` 只发一个原子步骤
（一个窗口、一个动作、一个可观察结果），拿回 `status` / `conclusion` 后再决定下一步；
不要把「登录 → 搜索 → 加购 → 付款」这类完整流程或开放式目标一次交给它。单步建议
`max_steps` 取 1–5，并尽量显式传 `window` 和 `success_text`。

## 注意

- `execute` 默认 `false`：不显式传 `execute=true` 就只做 dry-run。
- 网关地址在安装时用 `GATEWAY_BASE_URL` 配置（未设置时回退到 `src/model.js` 的内置默认），key 只从 `GW_KEY` / `CUA_CLOUD_API_KEY` 读取；模型名写在 `src/model.js`。仓库里不保存密钥。
- 切前台需要 cua-driver ≥ 0.73.6；更早的版本在 macOS 26 上切前台必然失败。
- 完整配置项见 [DESIGN.md](./DESIGN.md) 第 6 节。