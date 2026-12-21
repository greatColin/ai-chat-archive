# ai-chat-archive

本地 AI 对话归档 + Token 用量工具。零 npm 依赖、零构建，跑在 Node.js ≥ 22（实测 v24.20.0）。

扫描本机常见 AI agent 的会话文件 → 归一化成「一个会话一个 Markdown 文件」→ SQLite 做索引与用量 → 本地 Web 页面看用量与费用。

## 快速开始

```bash
# 归档目录默认 ~/ai-archive（可用 AI_ARCHIVE_HOME 覆盖）
node src/cli.js sync                  # 扫描并增量同步

node src/cli.js stats --by day,model  # 终端查看用量表
node src/cli.js serve                 # http://127.0.0.1:8790/
node src/cli.js rebuild-usage         # 仅重算 daily_model
node src/cli.js relations <sessionId> # 查父子会话
node src/cli.js sync --source dsh --rebuild

npm test                              # 运行全部测试（等价于 node --test）
```

环境变量：

- `AI_ARCHIVE_HOME`：归档数据目录，默认 `~/ai-archive`
- `AI_ARCHIVE_SOURCE_HOME`：扫描来源时的「用户主目录」，默认 `os.homedir()`（测试/fixture 用）
- 也遵守各来源自己的环境变量：`HERMES_HOME`、`DSH_HOME`、`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`COPILOT_HOME`、`GEMINI_CLI_HOME`、`TOKSCALE_CONFIG_DIR`、`GOOSE_PATH_ROOT`、`XDG_DATA_HOME`、`APPDATA`、`LOCALAPPDATA`、`KIRO_HOME`、`GROK_HOME`、`QWEN_HOME`、`FACTORY_HOME`、`OPENCODE_DATA_DIR`/`OPENCODE_DB`

## 数据目录

```
~/ai-archive/
├─ sessions/<source>/<YYYY-MM>/<native_id>.md   # 一会话一个 Markdown
├─ index.db                                      # SQLite 索引 + 用量
└─ pricing.json                                  # 价目表（首次 sync 自动生成种子）
```

- `sessions` / `messages` / `tool_calls` / `usage` / `daily_model` 表结构与 `实现计划-v1.md` §5 一致；另加 `meta`（最近一次同步摘要）和 `source_files`（文件级 size/mtime 与产出的会话 id，用于多会话/null sessionKey 文件跳过重复解析）。
- `pricing.json` 结构与公式沿用 dsh-token-usage：`{"currency":"USD","models":{"<model>":{"in","out","cacheRead","cacheWrite","multiplier"}}}`；种子取自其 `DEFAULT_PRICING` 的 8 个模型。
- 费用不入库，查询时用 `usage × pricing` 现算，改价即时生效。

## Markdown 规则

- frontmatter 只在创建时写：`id / source / native_id / model / cwd / created`。
- 源文件追加 → 新事件追加到 md 末尾，旧内容与 frontmatter 不动。
- 源历史被重写 → 整文件重建（先写临时文件再 rename）；月份变化时旧归档文件移除。
- 源文件消失 → `sessions.status='missing'`，归档与 md 保留。
- 解析失败 → 该文件对应会话 `status='error'` 并输出日志（不含正文），不中断其他文件；修复后重同步自动恢复。`sessionKey` 缺失（如 cursor usage、grok unified log）用 `nativeId~路径哈希` 作为稳定且不冲突的错误/文件标识；多会话文件中单个结果失败也会为该结果单独写 error 行。
- 写入顺序：新建/重写先写 md（tmp + rename）再提交 DB 事务；追加先 append md 再提交 DB 事务。任一写入失败会把该会话标记为 `status='error'` 并清掉文件级跳过状态，重试不会误判 `unchanged`，会按 error 状态整文件重写修复。
- 保存规则：消息正文和工具参数都执行同一套脱敏——data URI / base64 图片 → `<image omitted>`；单条 tool result > 256KB → 截断并附 `[truncated: original N chars]`；无法解码的二进制（Buffer/字节）用 `<binary N bytes>`（工具函数 `binaryPlaceholder`）；args 全文不截（仅脱敏/二进制占位）。
- 稳定性：cursor 无 `conversationId` 的会话 id 带文件名+路径哈希，避免同月 md 覆盖；`safeFileName` 在 native id 被截断或改写时追加稳定哈希，避免长 id 碰撞；文件级同步状态让 cursor/grok 等 `sessionKey=null` 也能在未变化时直接跳过解析。

## 来源（20 个 adapter）

第一档（有真实数据时优先验证）：

| id | 位置 |
|---|---|
| `hermes` | `~/.hermes/sessions/*.jsonl`（跳过 `session_meta`）+ `~/.hermes/state.db` 的 `session_model_usage`（只读） |
| `dsh` | `~/.dsh/sessions/<cwd编码>/<uuid>/session.v*.jsonl[.zstd]`，支持多帧 zstd；`inherited` 前缀只跳过 usage 不丢正文；同一步取最后结算 |
| `claude-code` | `~/.claude/projects/<cwd编码>/*.jsonl[.zst]`，sidechain 归主会话；按 `message.id` 对 usage 去重 |
| `pi` | `~/.pi/agent/sessions/**/*.jsonl` |

第二档：`codex`、`opencode`（legacy storage + SQLite `session_message`/`message`）、`gemini`、`copilot`（session-state events）、`cursor`（usage JSON/CSV 缓存）、`cline`（VS Code tasks + CLI messages）、`roocode`、`kilocode`、`kiro`（IDE session.json+messages.jsonl / CLI json+jsonl）、`amp`、`goose`（SQLite，只读）、`grok`（updates.jsonl / agent-host usage / unified log）、`kimi`（kimi-cli 与 kimi-code wire.jsonl）、`qwen`、`zed`（threads.db，zstd/json payload，只读）、`droid`。

所有 SQLite 源库都以 `readOnly` 打开，不写源库、不产生 `-wal`/`-shm`。

工具调用/结果抽取验证结论（均基于 `tests/helpers.js` 合成 fixture，非真实私人会话）：

- `qwen`：消息记录上的 `tool_calls` / `function_call` 与内容块 `tool_use` / `tool_result` / `functionCall` / `functionResponse` 都会被抽取，结果从 `content/output/result/response` 全文保存；fixture 含 `tool_calls` + `type=tool` 结果验证。
- `goose`：`messages.content_json` 数组里的 `toolRequest`（嵌套 `toolCall.value`）与 `toolResponse`（嵌套 `toolResult.value.content`）抽取为 tool_call / tool_result，结果全文保存（包含 role=user 携带 toolResponse 的情况）；fixture 验证。
- `zed`：`thread.messages` 的 content 支持 `text` / `tool_use` / `tool_call` / `tool_result` 以及外部标签 `{Text}` / `{ToolUse}` / `{ToolResult}` 形态，结果全文保存；fixture 验证。
- `kimi`：kimi wire 的 `message.tool_calls`、role=`tool` 消息、内容块 `tool_use` / `tool_result` 以及 `tool_call` / `tool_result` 类型记录都会抽取；legacy StatusUpdate 用量逻辑保持不变；fixture 验证。
- 四家格式都存在可用工具字段，不是因 fixture 缺失而漏抽；若上游后续新增未知字段仍可在对应 adapter 的通用块解析处补充。

## 父子会话查询

不建关系表、不加字段，查询期用 `tool_calls.args_text` 匹配子会话 user 消息文本（24 小时时间窗，工具名 `delegate_task / Task / subagent / subagent_fork / spawn_agent`，支持 60 字符前缀匹配）。CLI：`relations` / `parents` / `children`；HTTP：`GET /api/relations?session=<id>`。

## HTTP API

```
GET  /api/overview?from&to&sources&granularity=auto|hour|day
GET  /api/models?from&to&sources
GET  /api/model-trend?from&to&sources&model
GET  /api/breakdown?from&to&sources&group=day,model
GET  /api/pricing          POST /api/pricing
POST /api/sync             GET /api/sync/status
POST /api/rebuild
GET  /api/relations?session=<id>
GET  /api/sources
```

`from`/`to` 接受 `YYYY-MM-DD`（本地时区整天）或毫秒时间戳；`sources` 为逗号分隔的 adapter id。

## Web 页面

`public/index.html + app.js + style.css`，原生 JS + SVG，无外部资源。页面包含：页头（刷新 / 全量重建）、筛选卡（来源多选 / 今天·7天·30天·全部·自定义 / 粒度）、9 张统计卡、用量趋势堆叠柱、模型列表（点选高亮、占比条、未定价标签、倍率≠1 时显示原价小字）、模型趋势折线、模型×天可排序明细表、价格编辑弹窗、页脚同步信息。支持窄屏布局。

## 测试

```bash
npm test          # 或直接 node --test
```

`tests/` 使用临时 `AI_ARCHIVE_HOME` 与 `AI_ARCHIVE_SOURCE_HOME` + 合成 fixtures，不接触真实来源 / Obsidian / 真实归档：

- `adapters.test.js`：20 个 adapter 各自 fixture 解析出 ≥1 会话 + usage；20 个一起 sync 无 error 状态；关键口径（去重、缓存、截断、只读）逐项断言
- `sync.test.js`：首次/二次同步、追加、重写、月份迁移、缺失与恢复、解析错误隔离与恢复、残缺 JSONL 容忍、`--source`、`--rebuild`、源 SQLite 只读（哈希与 mtime 不变、无 sidecar）、脱敏/截断、父子匹配（含 60 字符前缀）
- `cli.test.js`：`sync` / `stats` / 改价后重算 / `rebuild-usage` / `relations` 端到端
- `api.test.js`：HTTP API 全端点、筛选、粒度、定价校验与保存、增量同步、重建、静态资源

## 已知限制 / 未覆盖

- `hermes` 本机没有 `~/.hermes`，只用合成 fixture 验证；`goose`、`zed`、`grok`、`kimi`、`qwen`、`kiro`、`amp`、`droid`、`opencode` SQLite 分支等本机无真实数据，验证覆盖来自合成 fixture（含上节四家的工具调用/结果全文抽取）。
- `cursor` 读取的是 tokscale 同款 dashboard usage 缓存（`~/.config/tokscale/cursor-cache/usage*.json|csv`）及 `~/.cursor/usage*.json|csv`；没有接 Cursor 编辑器内部 `state.vscdb`。
- `copilot` 覆盖 `~/.copilot/session-state/*/events.jsonl`，未解析 OTEL 导出与 VS Code workspaceStorage。
- `grok` 的 legacy unified log 只取 `shell.turn.inference_done` 汇总；`kiro` 未读取 SQLite 变体；`opencode` 的 SQLite 分支按 `session_message`/`message` 表尽力读取，正文以 `data` 里的文本字段为准。
- Hermes 的用量是会话级聚合（`session_model_usage`），整行落在 `last_seen` 当天；按调用拆天留待 v2。
- 真实 dsh 归档体积较大（本次真实数据 756 个会话约 517MB），主要来自各来源工具结果全文（单条上限 256KB）。
