# 记忆传输与 MCP 集成设计（Memory Transfer & MCP Integration Design）

状态：待审核（Opus review requested）
分支：agent/qwen3-8/ulys-279（基于 829fffd）
关联 issue：ULYS-279

## 1. 目标与范围

用户需求（原话）：

> 各平台一键导入这个 mcp 之后，允许设置定期执行记忆传输和手动传输记忆，并且允许设置传输记忆的时间区间，相关设计要完善。

拆解为四个目标：

| # | 目标 | 交付物 |
|---|------|--------|
| G1 | 各 AI 平台"一键导入"RAGMCP | 标准 MCP Server（Streamable HTTP），平台侧只需填 URL + Bearer Token |
| G2 | 定期执行记忆传输 | 每来源（source）独立的调度配置 + 服务端调度器（Vercel Cron tick + Redis 调度状态） |
| G3 | 手动传输记忆 | MCP 工具 `transfer_memories`、REST `POST /api/rag/transfers`、Web UI 按钮，三入口同一执行器 |
| G4 | 设置传输的时间区间 | 三种时间区间策略（增量水位线 / 滚动窗口 / 显式区间），条目级 `ts` 过滤 + 幂等去重 + 可选区间替换 |

范围外（明确不做，理由见 §12）：

- 服务端保存各平台 AI API key 主动拉取聊天记录（与"key 不落盘"的既有架构原则冲突，且主流消费级平台无历史导出 API）；
- 多用户/团队共享（保持单用户架构）。

## 2. 术语

| 术语 | 含义 |
|------|------|
| Source（来源） | 记忆的产生平台：`chatgpt` / `claude` / `gemini` / `minimax` / `hermes` / `custom:<name>` |
| Transfer（传输） | 一次把某来源、某时间区间的记忆条目写入向量库的过程，产生一条 Run 记录 |
| Run（运行记录） | 一次传输的执行结果：状态、区间、统计（写入/去重跳过/chunk 数）、错误 |
| Watermark（水位线） | 某来源最近一次成功传输覆盖到的时间点（ISO8601 / epoch ms），增量模式的起点 |
| Schedule（调度） | 某来源的定期传输配置：频率 + 时间区间策略 + 启停 |
| Due Ledger（欠账账本） | 调度到期但属于 push 型来源、尚未有客户端来推送时，记录的"待传输债务" |
| MCP | Model Context Protocol，各平台接入外部工具的标准协议 |

## 3. 总体架构

```mermaid
flowchart LR
  subgraph Platforms["各 AI 平台（一键导入 MCP）"]
    C1["Claude<br/>(Custom Connector)"]
    C2["ChatGPT<br/>(Developer Mode Connector)"]
    C3["Hermes Agent / Gemini CLI<br/>(mcp config)"]
  end

  subgraph RAGMCP["RAGMCP (Next.js on Vercel)"]
    MCP["/mcp<br/>MCP Streamable HTTP<br/>Bearer RAG_API_TOKEN"]
    API["REST /api/rag/*<br/>Bearer 或 Owner Session"]
    SCHED["/api/internal/scheduler<br/>Vercel Cron tick<br/>Bearer CRON_SECRET"]
    EXEC["TransferExecutor<br/>(统一执行器)"]
    IMPORT["导出文件解析器<br/>ChatGPT/Claude/Gemini"]
  end

  subgraph Storage["存储"]
    VEC[("Upstash Vector<br/>bge-m3 内置向量")]
    REDIS[("Upstash Redis<br/>调度/水位线/去重/Run 日志")]
  end

  C1 & C2 & C3 -->|"tools/call<br/>transfer_memories 等"| MCP
  API --> EXEC
  MCP --> EXEC
  SCHED -->|"标记到期 / 执行 pull"| REDIS
  IMPORT --> EXEC
  EXEC -->|"条目级去重(SETNX)"| REDIS
  EXEC -->|"chunk + upsert(带 ts 元数据)"| VEC
```

核心原则：**三个入口（MCP 工具、REST、Web UI/文件导入）共用同一个 TransferExecutor**，时间区间、去重、水位线、Run 日志逻辑只实现一次。

## 4. G1 — MCP Server（一键导入）

### 4.1 传输与认证

- 协议：MCP `2025-03-26` 起规范的 **Streamable HTTP** transport，SDK 用官方 `@modelcontextprotocol/sdk`（`StreamableHTTPServerTransport`，serverless 无状态模式：`sessionIdGenerator: undefined`）。
- 端点：`POST/GET/DELETE /mcp`（Next.js route handler，`src/app/mcp/route.ts`）。
- 认证：`Authorization: Bearer <RAG_API_TOKEN>`（与现有 REST 同一 token、同一 `requireOwner` 语义的 bearer 分支，constant-time 比较）。失败返回 401，不进入 MCP 层。
- 无服务器状态：每个请求独立处理，天然适配 Vercel Lambda。

### 4.2 各平台一键导入方式

| 平台 | 接入方式 | 一键程度 |
|------|----------|----------|
| Claude (claude.ai) | Settings → Connectors → Add custom connector：URL=`https://vercel-rag-gateway.vercel.app/mcp`，Header `Authorization: Bearer <token>` | ✅ 填一次即用 |
| ChatGPT | Developer Mode → Connectors → Add：同上 URL + Bearer | ✅ |
| Hermes Agent | `mcp` 配置加 `{"url": ".../mcp", "headers": {"Authorization": "***"}}` | ✅ |
| Gemini CLI / AI Studio | MCP settings 加 remote server（URL + header） | ✅ |
| MiniMax Agent | 平台如支持 remote MCP 则同上；否则走文件导入通道（§5.2） | ⚠️ 降级 |

README 提供每个平台的逐条粘贴配置；Web UI 首页提供"接入指引"卡片（token 只显示一次复制入口，不明文回显既有 token）。

### 4.3 MCP 工具清单

| 工具 | 用途 | 关键入参 | 返回 |
|------|------|----------|------|
| `search_memories` | 语义检索记忆库 | `query`, `topK?`, `source?`, `timeRange?` | 命中列表（content/score/metadata） |
| `add_memory` | 写入单条记忆 | `content`, `source?`, `ts?`, `metadata?` | `documentId` |
| `list_memories` | 分页浏览 | `limit?`, `cursor?`, `prefix?`, `timeRange?` | items + nextCursor + total |
| `transfer_memories` | **手动/代理触发传输（G3）** | 见 §6.1 | runId + 统计 |
| `get_transfer_schedule` | 查看各来源调度（G2） | `sourceId?` | 调度配置 + 水位线 + 最近 Run |
| `set_transfer_schedule` | 设置调度（G2/G4） | 见 §6.3 | 更新后的配置 |
| `get_pending_transfers` | 查询到期未推的欠账（§6.4） | — | `[{sourceId, dueSince, suggestedRange}]` |

工具输入用 zod 校验；错误响应不回显入参值（沿用 `safeIssues` 原则，防止把用户粘贴的内容/密钥带回日志）。

## 5. 记忆传输的三条通道

各消费级平台**没有官方 API 可以让第三方服务端拉取聊天历史**（ChatGPT/Claude/Gemini 只有用户自助导出），且本服务架构原则是"AI key 不落盘"。因此传输通道设计为：

### 5.1 通道 A：MCP push（代理推送，主通道）

平台接入 MCP 后，用户对 AI 说"把我们最近一周的对话存进记忆库"，代理读取自身上下文后调用 `transfer_memories`，携带条目数组（role/content/ts）。这是"各平台一键导入之后"最自然的传输方式：**平台自己最了解自己的对话**。

### 5.2 通道 B：导出文件导入（批量补录）

`POST /api/rag/transfers/import`（multipart）+ Web UI 拖拽上传，解析官方导出格式：

| 来源 | 格式 | 解析器 |
|------|------|--------|
| ChatGPT | 导出 zip 内 `conversations.json` | 遍历 `mapping` 消息树，取 `message.create_time` 为 ts |
| Claude | 导出 zip 内 `conversations.json` | `chat_messages[].created_at` |
| Gemini | Takeout HTML/JSON | 尽力解析，ts 缺失时用 `fallbackTs=导入时间` 并打标 `tsMissing=true` |

导入同样过 TransferExecutor，支持时间区间过滤（只导入区间内的消息）——这就是"允许设置传输记忆的时间区间"在批量场景的体现。

### 5.3 通道 C：服务端定时拉取（预留，默认关闭）

调度器框架为 pull 型来源预留 `connector` 接口（如未来某平台开放历史 API）。**本期不实现任何 pull connector**：没有可合规调用的端点，且存 key 违反架构原则。调度到期时 push 型来源走 Due Ledger（§6.4）。

## 6. G2/G3/G4 — 调度、手动传输与时间区间

### 6.1 `transfer_memories` 入参（三入口统一的 TransferRequest）

```jsonc
{
  "source": "chatgpt",                  // 必填，枚举或 custom:<name>
  "items": [                            // 通道 A：条目数组
    { "role": "user", "content": "...", "ts": "2026-11-10T08:00:00Z", "nativeId": "msg_123" }
  ],
  // 通道 B 用 "file" 字段（multipart）替代 items
  "timeRange": { "from": "2026-11-01T00:00:00Z", "to": "2026-11-13T00:00:00Z" },  // 可选，闭区间
  "rangeMode": "incremental",           // incremental | explicit | rollingWindow，默认 incremental
  "rollingDays": 7,                     // rangeMode=rollingWindow 时生效
  "onOverlap": "skip",                  // skip=幂等去重(默认) | replace=先删区间内旧向量再写
  "dryRun": false
}
```

时间区间解析顺序（G4 的完整语义）：

1. `rangeMode=explicit`：必须给 `timeRange.from/to`（缺一报 400），一次性回填某段历史；
2. `rangeMode=rollingWindow`：区间 = `[now - rollingDays, now]`；
3. `rangeMode=incremental`（默认）：区间 = `[watermark(source) ?? epoch, now]`，成功后水位线推进到 `to`；
4. 条目过滤：`ts` 在区间外的条目跳过并计入 `skippedOutOfRange`；无 `ts` 的条目按 `fallbackTs`（请求时间）处理且打 `tsMissing=true` 标记，**explicit 模式下无 ts 条目直接跳过**（无法证明属于区间）。

`onOverlap=replace` 依赖向量 metadata 中数值型 `ts`（epoch ms）：先 `deleteByFilter("source = '<s>' AND ts >= <from> AND ts <= <to>")` 再写入，用于"同一区间重导修复脏数据"。默认 `skip` 保证重复传输幂等。

### 6.2 幂等去重

条目级 idempotency key：

```
dedupKey = sha256(sourceId + "|" + (nativeId ?? (ts + "|" + role + "|" + content))).slice(0, 32)
```

执行时对每个条目 `SETNX ragmcp:dedup:<key> 1 EX 15552000`（180 天 TTL）；已存在则跳过并计入 `skippedDuplicates`。Run 日志记录三类计数：`ingested / skippedDuplicates / skippedOutOfRange`，用户可判断"是不是没传上"。

### 6.3 调度配置（`set_transfer_schedule` / `PUT /api/rag/transfers/schedule`）

```jsonc
{
  "sourceId": "chatgpt",
  "enabled": true,
  "schedule": { "type": "daily", "at": "03:00", "tz": "Asia/Shanghai" },
  // 或 { "type": "interval", "hours": 24 }   （最小 1h）
  // 或 { "type": "cron", "expr": "0 3 * * 1" }（标准 5 段 cron，UTC）
  "rangeMode": "incremental",     // 定期任务的时间区间策略（同 §6.1）
  "rollingDays": 7,               // rangeMode=rollingWindow 时用
  "onOverlap": "skip"
}
```

约束与校验：

- `at` 必须 `HH:mm`；`expr` 用轻量 cron 解析（自实现 next-run 计算，仅支持 5 段常用子集，拒绝秒级）；`interval.hours ∈ [1, 168]`；
- Vercel Hobby 计划 cron 最小粒度为天：**调度 tick 每小时设计，但文档注明 Hobby 实际每天触发一次**（`vercel.json` 配 `"0 * * * *"`，Hobby 自动降频为每日）——tick 内按 `nextRunAt <= now` 判断，粒度受 tick 频率限制，语义仍然正确（只是到期后最多延迟一个 tick）；
- 修改配置立即重算 `nextRunAt`；`enabled=false` 时 tick 跳过但保留水位线。

### 6.4 调度执行与 Due Ledger（push 型来源如何"定期"）

服务端无法替平台推送（§5.3），定期语义通过**到期账本 + 代理补偿**实现：

```mermaid
sequenceDiagram
  participant Cron as Vercel Cron (tick)
  participant R as Redis
  participant P as 任一平台的 Agent (MCP)

  Cron->>R: GET 所有 enabled schedules
  alt nextRunAt <= now
    Cron->>R: 记 Due: due:{sourceId} = {dueSince, suggestedRange:[watermark, now]}
    Cron->>R: nextRunAt = 下一次调度时间
  end
  P->>R: get_pending_transfers()
  R-->>P: [{sourceId:"chatgpt", dueSince:..., suggestedRange:...}]
  P->>R: transfer_memories(source, items, rangeMode=incremental)
  R-->>P: runId + 统计；成功后清除 Due、推进水位线
```

- 用户在任何已接入平台问"有什么该同步的？"或平台代理定期自检时，`get_pending_transfers` 给出欠账清单与建议区间；
- Web UI 首页对有欠账的来源显示红点徽标（"chatgpt 有 3 天未同步"）；
- 传输成功（任一通道、覆盖到 dueSince 之后）即清除 Due。

这让"定期执行"在无可拉取 API 的现实下仍有确定语义：**服务端负责记住"该传了"，客户端负责"来传"**，且间隔、区间都由用户配置。

### 6.5 Run 日志

每次传输（手动或到期补偿）写一条 Run：

```jsonc
{
  "runId": "run_<ulid>", "sourceId": "chatgpt", "channel": "mcp-push",
  "status": "success" | "partial" | "failed" | "dry-run",
  "rangeFrom": 1730419200000, "rangeTo": 1731484800000, "rangeMode": "incremental",
  "stats": { "ingested": 42, "skippedDuplicates": 7, "skippedOutOfRange": 3, "chunks": 51 },
  "watermarkBefore": "...", "watermarkAfter": "...",
  "error": null, "startedAt": "...", "finishedAt": "...", "trigger": "manual" | "schedule" | "import"
}
```

Redis List `ragmcp:runs:{sourceId}` LPUSH + LTRIM 保留最近 50 条；`GET /api/rag/transfers?sourceId=` 分页读取。部分失败（部分 chunk upsert 失败）记 `partial` 且**不推进水位线到失败点之后**（保守：整次失败不推进；partial 推进到成功条目的最大 ts）。

## 7. 数据模型

### 7.1 Redis key 规划（全部 `ragmcp:` 前缀）

| Key | 类型 | 内容 | TTL |
|-----|------|------|-----|
| `ragmcp:transfer:source:{sourceId}` | String(JSON) | 调度配置（§6.3）+ nextRunAt + watermark | 永久 |
| `ragmcp:transfer:due:{sourceId}` | String(JSON) | Due Ledger 条目（§6.4） | 清除式 |
| `ragmcp:transfer:runs:{sourceId}` | List(JSON) | 最近 50 条 Run | LTRIM |
| `ragmcp:transfer:lock` | String | 调度 tick 互斥锁（SET NX EX 300），防并发 tick | 300s |
| `ragmcp:dedup:{key}` | String("1") | 条目幂等标记 | 180 天 |

### 7.2 向量 metadata schema（在现有字段上增加）

```jsonc
{
  "source": "chatgpt",          // 既有
  "documentId": "...",          // 既有（一次 transfer 的一个会话/文件为一个 document）
  "chunkIndex": 0,              // 既有
  "ts": 1731484800000,          // 新增：条目原生时间（epoch ms，数值型 → 支持范围 filter）
  "tsMissing": false,           // 新增：ts 是否为 fallback
  "runId": "run_...",           // 新增：溯源到 Run
  "transferredAt": 1731484999000, // 新增：写入时间
  "nativeId": "msg_123",        // 新增（可选）：平台原生消息 id
  "role": "user"                // 新增：对话条目角色
}
```

`ts` 为数值型使 Upstash filter 支持 `ts >= A AND ts <= B`，让 `search_memories` / `list_memories` / `replace` 都能按时间区间操作——**时间区间因此贯穿传输、检索、删除三个环节**。

## 8. REST API 汇总（新增/扩展）

| 方法与路径 | 认证 | 用途 |
|------------|------|------|
| `POST /api/rag/transfers` | Owner | 手动传输（通道 A 的 REST 形态，body=TransferRequest） |
| `POST /api/rag/transfers/import` | Owner | 导出文件导入（multipart：file + source + timeRange + onOverlap） |
| `GET /api/rag/transfers` | Owner | Run 历史（?sourceId=&limit=&cursor=） |
| `GET /api/rag/transfers/schedule` | Owner | 全部来源调度 + 水位线 + Due 状态 |
| `PUT /api/rag/transfers/schedule` | Owner | 创建/更新某来源调度（幂等 upsert） |
| `DELETE /api/rag/transfers/schedule?sourceId=` | Owner | 停用并删除调度（保留水位线与 Run） |
| `GET /api/rag/transfers/pending` | Owner | Due Ledger（UI 红点数据源） |
| `GET /api/internal/scheduler` | `CRON_SECRET` | Vercel Cron tick（§6.4），Vercel 自动带 `Authorization: Bearer $CRON_SECRET` |
| `POST /mcp`（+GET/DELETE） | Bearer | MCP Streamable HTTP（§4） |

既有端点扩展：`POST /api/rag/memories` 与 `POST /api/rag/search` 的 `filter` 支持 `timeRange: {from,to}` 语法糖（转成 `ts >= ... AND ts <= ...`）。

`vercel.json` 增加：

```json
{ "crons": [{ "path": "/api/internal/scheduler", "schedule": "0 * * * *" }] }
```

新增环境变量：`CRON_SECRET`（`openssl rand -hex 32`；Vercel Cron 自动使用同名变量）。

## 9. 安全设计

1. **认证不降级**：MCP、transfers REST 走既有 `requireOwner`（Bearer/Session）；scheduler 走独立 `CRON_SECRET`（constant-time 比较，未配置时 tick 直接 401 拒绝——fail-closed）；
2. **key 不落盘原则不变**：传输通道不接收、不存储任何平台 AI key；`transfer_memories` 的 items 只含对话内容；
3. **注入防护**：source/sourceId 白名单正则 `^[a-z][a-z0-9:-]{0,63}$`；filter 拼接沿用 `buildFilterString` 的转义；cron 表达式子集解析（拒绝任意字符串进 shell/eval——纯自实现解析器）；
4. **内容防护**：单请求 items ≤ 500 条、单条 content ≤ 100KB、总 payload ≤ 5MB（Lambda body 限制内），超限 413/400；
5. **隐私**：Run 日志不记录条目内容（只记统计与区间）；错误日志沿用"不打印原始异常消息"的既有约定（防 key 泄漏）；dedup key 是哈希，不可逆推内容；
6. **DoS/费用**：tick 加 Redis 互斥锁防并发；transfer 手动入口按 token 桶限流（Redis INCR + EXPIRE，10 次/分钟）；Upstash 免费档 rate limit 触发时返回 429 + Retry-After，执行器对 upsert 做 3 次指数退避。

## 10. Web UI（记忆传输面板）

首页新增 Tab「记忆传输」（登录后可见）：

```
┌────────────────────────────────────────────────────────┐
│ 记忆传输                                    [接入指引]  │
├────────────────────────────────────────────────────────┤
│ ● chatgpt   已连接(MCP)  调度:每天 03:00  水位线:11-10 │
│   区间策略:[增量▾]  [立即传输] [配置] 🔴欠账3天         │
│ ● claude    已连接(MCP)  调度:每周一 03:00 …            │
│ ○ gemini    未配置       [导入导出文件] [配置调度]      │
├────────────────────────────────────────────────────────┤
│ 传输历史（最近 50 条 Run）                              │
│ run_xxx chatgpt success 11-13 03:00 +42/去重7/区间外3   │
└────────────────────────────────────────────────────────┘
```

- 「立即传输」弹窗：选来源 → 选区间模式（增量/最近 N 天/自定义 from-to 日期选择器）→ onOverlap → 执行 → 显示 Run 统计；对 push 型来源，UI 按钮的实际动作是生成一段**可粘贴到对应平台的话术+工具调用说明**（服务端无法替平台取数），并同时把该来源标记为"手动请求中"；
- 「导入导出文件」：拖拽 zip/json，选来源与时间区间，服务端解析预览（前 5 条 + 计数）→ 确认导入；
- 「配置」：调度类型（每天 HH:mm / 每 N 小时 / cron）、区间策略、启停；
- 红点欠账徽标来自 `GET /api/rag/transfers/pending`。

## 11. 实施计划（分四期，每期可独立验收）

| 期 | 内容 | 验收 |
|----|------|------|
| P1 | MCP Server（/mcp，7 个工具中先做 search/add/list/transfer_memories）+ TransferExecutor + 去重 + ts metadata + 时间区间过滤 | 用 Hermes Agent 实连 /mcp 完成一次带区间的传输；重复传输幂等 |
| P2 | 调度配置 CRUD + scheduler tick + Due Ledger + get/set_pending + Run 历史 API | 设置每日调度 → 手动触发 tick → 欠账出现 → transfer 后清除；Run 历史可查 |
| P3 | 导出文件解析器（ChatGPT/Claude/Gemini）+ import 端点 + Web UI 传输面板 | 真实导出文件导入，区间过滤生效，UI 全流程可用 |
| P4（可选） | MCP 工具补全（schedule 三件套）+ 限流/退避硬化 + README/接入指引文档 | 各平台按 README 一键接入成功截图/记录 |

依赖新增：`@modelcontextprotocol/sdk`（P1）。cron 解析自实现（约 100 行，5 段子集），不引入 node-cron（避免时区/依赖复杂度）。

## 12. 关键取舍与开放问题（供审核）

1. **为什么不做服务端定时拉取**：ChatGPT/Claude/Gemini 消费级账号无历史 API；用逆向接口或存储会话 cookie 违反安全底线且必然腐坏。Due Ledger + 代理补偿是诚实且可长期维护的"定期"语义。若审核认为需要"更自动"的方案，备选是 P4 之后为**有官方 API 的平台**（如 OpenAI platform conversations）增加 opt-in pull connector（key 仅存 Redis、加密、可随时吊销）——本期不做。
2. **Hobby 计划 cron 每日一次**：`interval.hours < 24` 的配置在 Hobby 上实际按天触发。设计上接受（tick 语义正确，仅精度受限），文档明示；升 Pro 自动获得小时级。
3. **dedup TTL 180 天**：超过 180 天后重传同一条目会产生重复向量。取舍：TTL 过长浪费 Redis；180 天 + Run 统计可见性足够个人场景。审核如认为应永久去重，可改为向量库侧 `nativeId` filter 查重（每次传输多 N 次查询，成本高），默认不选。
4. **`onOverlap=replace` 的删除窗口**按 `source+ts` 过滤，若历史数据没有 `ts`（本次改造前入库的），不会被误删也不会被替换——文档注明"replace 仅对本次改造后带 ts 的数据有效"。
5. **时区**：调度 `daily.at` 支持 tz（默认 Asia/Shanghai，用户主时区）；cron 表达式一律 UTC 并注明。Run/水位线一律存 UTC epoch ms，展示层转本地。
6. **MCP 无状态模式**下不支持 server→client 主动通知（notifications），因此"到期提醒"只能靠 `get_pending_transfers` 拉取 + UI 红点，无法推送给平台代理。这是 serverless 部署的固有约束，如需推送需常驻进程（超出本架构）。

## 13. 验收标准（DoD）

- [ ] Claude 或 ChatGPT 通过 URL+Bearer 成功连接 /mcp 并调用 `search_memories`；
- [ ] `transfer_memories` 带 `timeRange` 传输：区间外条目 0 写入、区间内全部写入、重复传输 skippedDuplicates 全量命中；
- [ ] 设置每日调度后 tick 产生 Due；任一平台 `get_pending_transfers` 可见；传输成功后 Due 清除、水位线推进；
- [ ] ChatGPT 官方导出 zip 经 import 端点入库，`ts` 正确、可按区间检索（`search_memories` + timeRange）；
- [ ] 未认证访问 /mcp、/api/rag/transfers* 全部 401；scheduler 无 CRON_SECRET 时 401；
- [ ] tsc/lint/build 全绿，生产部署后以上端点实测通过。
