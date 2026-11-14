# RAGMCP - Personal Context RAG (Single-User)

A personal RAG (Retrieval-Augmented Generation) service deployed on Vercel that bridges memories across AI providers. It ingests your documents, vectorizes them with Upstash Vector's **built-in embedding model** (`BAAI/bge-m3`), and exposes a universal context API + **MCP server** that any AI program can call.

**Single-user by design**: only the owner (`ulysses@sayatelier.com`) can sign in. There is no multi-tenancy, no user invitation, and no admin panel.

**Bring-your-own AI key**: the server stores **no AI provider keys**. Chat callers pass their own key per request; ingest, search, transfer and memory browsing need no AI key at all.

## 快速上手（TL;DR）

生产地址：`https://vercel-rag-gateway.vercel.app`

```bash
export RAG="https://vercel-rag-gateway.vercel.app/api"
export TOKEN="<你的 RAG_API_TOKEN>"

# 1. 存记忆（无需 AI key）
curl -X POST "$RAG/rag/ingest" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"要记住的内容","metadata":{"source":"chatgpt"}}'

# 2. 搜记忆（无需 AI key）
curl -X POST "$RAG/rag/search" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"query":"部署","topK":5}'

# 2b. 任务记忆召回（给 agent 用：多面查询+融合+token预算，返回注入就绪文本）
curl -X POST "$RAG/rag/recall" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"task":"部署到 Vercel 的注意事项","facets":["部署约定","用户偏好"],"tokenBudget":2000}'

# 3. 带记忆的问答（需要所选平台自己的 key，服务端不存）
curl -X POST "$RAG/rag/chat" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query":"总结我的记忆","credentials":{"provider":"openai","apiKey":"<你的平台KEY>"}}'
```

**AI 平台一键接入（MCP）**：把 `https://vercel-rag-gateway.vercel.app/mcp` 添加到任意支持 MCP 的客户端——

| 客户端 | 接入方法 |
|--------|---------|
| claude.ai | Settings → Connectors → Add custom connector → 填 URL → OAuth 授权页用 owner Google 账号登录并点「批准」 |
| ChatGPT | Connectors（Developer Mode）→ Add → 填 URL → OAuth |
| Codex CLI | `codex mcp add ragmcp --url https://vercel-rag-gateway.vercel.app/mcp` 然后 `codex mcp login ragmcp`（OAuth，浏览器点批准）|
| Claude Code | `claude mcp add --transport http ragmcp https://vercel-rag-gateway.vercel.app/mcp --header "Authorization: Bearer $TOKEN"` |
| Hermes / Gemini CLI | mcp 配置加 `{"url":"https://vercel-rag-gateway.vercel.app/mcp","headers":{"Authorization":"Bearer $TOKEN"}}` |

接入后 agent 获得 8 个工具：**`recall_memories`（任务开始时调它——多面检索 + 融合去重 + 预算内注入就绪文本，无相关记忆会明说）** / `search_memories`（单查询深挖）/ `add_memory` / `list_memories` / `transfer_memories`（批量写，幂等）/ `get_transfer_schedule` / `set_transfer_schedule`（定期同步配置）/ `get_pending_transfers`（哪些来源该同步了）。

**自动导入默认关闭**（个人库安全默认）：`RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs --source chatgpt --enable --daily 03:00` 打开某来源的定期导入，`--disable` 关闭，详见 §6。

**记忆压缩**（查既存→压缩→差分导入）：`RAG_API_TOKEN="$TOKEN" node scripts/compact-memories.mjs --source chatgpt`（分析→蒸馏→apply，`--prune` 需显式加）或 `POST /api/rag/compact`，详见 §8。

**网页**：打开首页用 owner Google 账号登录即可聊天；右上「⚙ Set key」为当前标签页设置平台 key。

详细文档见下文各节。

## Features

- **Single-user access**: Google OAuth restricted to the owner account, plus a personal API token (`RAG_API_TOKEN`) for programmatic callers.
- **MCP server** (`/mcp`): Streamable HTTP with dual auth — static Bearer for CLI clients, self-hosted OAuth 2.1 (PKCE, explicit owner consent) for claude.ai / ChatGPT web connectors.
- **Built-in embeddings**: Upstash Vector embeds text server-side (`BAAI/bge-m3`, 1024-dim, multilingual) — no embedding API key required.
- **Memory compaction** (`/api/rag/compact` + `scripts/compact-memories.mjs`): four resumable phases (analyze → consolidate → apply → prune) distilling near-duplicate memories into per-topic summaries; prune is confirm-gated with a verified 30-day archive and tombstones that stop re-transfer.
- **Agent recall** (`recall_memories` / `/api/rag/recall`): multi-facet fan-out + RRF fusion + per-document aggregation + summary preference + recency boost + token-budgeted injection-ready output — no AI key required.
- **Memory transfers**: idempotent bulk writes with deterministic ids, time-range modes (incremental / rolling window / explicit), automatic secret redaction, per-source schedules with read-time due computation, and a server-side prompt-capture switch with scoped per-machine tokens.
- **Multi-provider chat**: OpenAI, Anthropic, Google, MiniMax, Nous/Hermes — each caller supplies its own key per request.
- **Flexible ingestion**: text, markdown, JSON, and conversation formats.
- **Streaming chat**: real-time SSE responses.
- **Source citations**: retrieve matched chunks with scores.
- **Vercel Ready**: deploy to Vercel with the environment variables below.

## Quick Start

### 1. Clone and Install

```bash
git clone https://github.com/UlyssesLeoLee/RAGMCP.git
cd RAGMCP
npm ci
```

### 2. Create the Upstash Vector index (important)

Create the database at <https://console.upstash.com/vector> and **select Embedding Model = `BAAI/bge-m3`** (metric: COSINE, the default). This choice is fixed at creation — if you pick a different model/dimension you must recreate the database.

### 3. Configure Environment

Copy `.env.example` to `.env.local` and fill in the values:

```bash
cp .env.example .env.local
```

Nine variables are required (see `.env.example` for details):

| Category | Variables |
|----------|-----------|
| **Vector DB** | `UPSTASH_VECTOR_URL` + `UPSTASH_VECTOR_TOKEN` |
| **Redis** (auth sessions) | `UPSTASH_REDIS_URL` + `UPSTASH_REDIS_TOKEN` |
| **Google OAuth** | `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` |
| **NextAuth** | `NEXTAUTH_SECRET` (`openssl rand -base64 32`) + `NEXTAUTH_URL` |
| **API token** | `RAG_API_TOKEN` (`openssl rand -hex 32`) |

No AI provider keys are configured server-side.

### 4. Run Locally

```bash
npm run dev
```

Open <http://localhost:3000> and sign in with the owner Google account.

## Authentication

All `/api/rag/*` endpoints (except `GET /api/rag/providers`, which is a static list) accept **exactly one** of:

1. **Owner web session** — sign in with Google as `ulysses@sayatelier.com`. Any other account is rejected at the OAuth callback.
2. **Bearer token** — `Authorization: Bearer <RAG_API_TOKEN>` for programmatic callers.

Anything else returns `401`. If `RAG_API_TOKEN` is unset, empty, shorter than 32 characters, or still a `CHANGE_ME…` placeholder, Bearer auth is rejected (fail-closed).

## API Endpoints

### Base URL

```
Local:    http://localhost:3000/api
Vercel:   https://vercel-rag-gateway.vercel.app/api
```

All examples below use the Bearer token:

```bash
export RAG="https://vercel-rag-gateway.vercel.app/api"
export TOKEN="<your RAG_API_TOKEN>"
```

### 1. Ingest Documents

Store documents in your personal vector database. Embeddings are generated by Upstash's built-in model — **no AI key needed**.

```
POST /api/rag/ingest
Authorization: Bearer <RAG_API_TOKEN>
Content-Type: application/json

{
  "content": "Your document content here",
  "metadata": { "source": "chatgpt", "tags": ["memory"] },
  "sourceType": "text|markdown|json|conversation",
  "documentId": "optional-custom-id"
}
```

> Tip: set `metadata.source` to the originating AI (`chatgpt`, `claude`, `gemini`, …) so you can filter retrieval per source later.

```bash
curl -X POST "$RAG/rag/ingest" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "content": "RAGMCP is my personal context service...",
    "metadata": { "source": "docs" },
    "sourceType": "markdown"
  }'
```

**Response:**
```json
{ "success": true, "data": { "documentId": "uuid", "chunksCount": 5 } }
```

### 2. Vector Search

Search your personal knowledge base. **No AI key needed.**

```
POST /api/rag/search
Authorization: Bearer <RAG_API_TOKEN>
Content-Type: application/json

{ "query": "search query", "topK": 5, "filter": { "source": "chatgpt" } }
```

`filter` is a simple key/value object converted to Upstash's SQL-like filter syntax (`source = 'chatgpt'`). Values are escaped; array values become `OR` groups.

```bash
curl -X POST "$RAG/rag/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query": "What did I say about RAG?", "topK": 3}'
```

**Response:**
```json
{
  "success": true,
  "data": [
    { "id": "doc-chunk-0", "content": "...", "metadata": { "source": "chatgpt", "documentId": "uuid" }, "score": 0.92 }
  ]
}
```

### 3. RAG Chat

Chat grounded in your personal context. **Requires caller-supplied AI credentials** — the server has no keys.

```
POST /api/rag/chat
Authorization: Bearer <RAG_API_TOKEN>
Content-Type: application/json

{
  "query": "Your question",
  "conversationHistory": [ { "role": "user", "content": "..." } ],
  "topK": 5,
  "systemPrompt": "optional",
  "stream": false,
  "credentials": { "provider": "openai", "apiKey": "<YOUR_API_KEY>" }
}
```

- `credentials.provider`: `openai` | `anthropic` | `google`
- The key is used in-memory for this request only: never stored, logged, or echoed back (validation errors redact submitted values).

```bash
curl -X POST "$RAG/rag/chat" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query": "Summarize my notes about RAG", "credentials": {"provider": "openai", "apiKey": "<YOUR_API_KEY>"}}'
```

**Response:**
```json
{ "success": true, "data": { "content": "AI response based on your documents..." } }
```

### 4. RAG Chat (Streaming, SSE)

Same request with `"stream": true`. Returns a `text/event-stream`:

```
data: {"content":"First token"}

data: {"content":" more"}

data: [DONE]
```

```javascript
const response = await fetch('https://vercel-rag-gateway.vercel.app/api/rag/chat', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${RAG_API_TOKEN}`,
  },
  body: JSON.stringify({
    query: 'Hello',
    stream: true,
    credentials: { provider: 'anthropic', apiKey: '<YOUR_API_KEY>' },
  }),
});

const reader = response.body.getReader();
const decoder = new TextDecoder();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  for (const line of decoder.decode(value).split('\n\n')) {
    if (!line.startsWith('data: ')) continue;
    const data = line.slice(6);
    if (data === '[DONE]') break;
    console.log(JSON.parse(data).content);
  }
}
```

### 5. Memory Library (browse + search your stored memories)

Both modes are owner-authenticated and need **no AI key** (Upstash embeds the query with the index's built-in model).

**Browse (paginated, id order):**
```
GET /api/rag/memories?limit=20&cursor=<nextCursor>&prefix=<idPrefix>
Authorization: Bearer <RAG_API_TOKEN>
```

```bash
curl -H "Authorization: Bearer $TOKEN" "$RAG/rag/memories?limit=20"
```

**Response:**
```json
{
  "success": true,
  "data": {
    "items": [ { "id": "uuid-chunk-0", "content": "...", "metadata": { "source": "chatgpt", "documentId": "uuid", "chunkIndex": 0 } } ],
    "nextCursor": "",
    "total": 2,
    "pendingEmbeddings": 0
  }
}
```

`nextCursor` is empty when you've reached the last page. `prefix` filters by id prefix (e.g. a `documentId`).

**Semantic search over the library:**
```
POST /api/rag/memories
Authorization: Bearer <RAG_API_TOKEN>
Content-Type: application/json

{ "query": "我对部署的偏好", "topK": 5, "filter": { "source": "chatgpt" } }
```

```bash
curl -X POST "$RAG/rag/memories" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"我对部署的偏好","topK":5}'
```

**Delete memories** (owner token only; never exposed via MCP):

```bash
# Delete one document (all its chunks)
curl -X DELETE "$RAG/rag/memories?documentId=<documentId>" -H "Authorization: Bearer $TOKEN"

# Delete an entire source (e.g. wipe a test import)
curl -X DELETE "$RAG/rag/memories?source=chatgpt" -H "Authorization: Bearer $TOKEN"
```

Exactly one of `documentId` / `source` per request; the response returns the remaining `vectorCount`.

### 6. Memory Transfers & Schedules (P1)

Bulk-write memories with idempotency, time ranges, schedules, and prompt capture. All under `/api/rag/transfers*`.

```bash
# 批量传输（幂等：同内容重发只计 skippedDuplicates）
curl -X POST "$RAG/rag/transfers" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"source":"chatgpt","rangeMode":"incremental","items":[
        {"role":"user","content":"记忆内容","ts":1731484800000,"nativeId":"msg_1"}]}'

# 时间区间三种模式：incremental（默认，水位线→now，不过滤推送条目）
#                  rollingWindow（最近 N 天）+ "rollingDays":7
#                  explicit（精确回填）+ "timeRange":{"from":…,"to":…}

# 每来源调度（每天 03:00 上海时区；或 interval 每 N 小时）+ 提示词采集开关
curl -X PUT "$RAG/rag/transfers/schedule" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sourceId":"chatgpt","enabled":true,
       "schedule":{"type":"daily","at":"03:00","tz":"Asia/Shanghai"},
       "capturePrompts":false}'

# 哪些来源到期该同步了（读取时计算，无需后台任务）
curl "$RAG/rag/transfers/pending" -H "Authorization: Bearer $TOKEN"

# 传输历史（Run 日志，每来源最近 50 条）
curl "$RAG/rag/transfers?sourceId=chatgpt" -H "Authorization: Bearer $TOKEN"
```

要点：`source` 命名规则 `^[a-z][a-z0-9-]{0,63}$`；单条 ≤100KB、单批 ≤500 条；写入前自动脱敏密钥（sk-/ghp_/AKIA/JWT/PEM 等 → `[REDACTED:*]`）；`capturePrompts` 开关由服务端裁决（关闭时上报返回 `202 ignored`），配合 UI 签发的 **scoped capture token**（只能写单来源的采集通道）给各机器的 hook 使用。

**自动导入默认关闭**（个人库设计）：每个来源初始 `enabled=false`、无调度、`capturePrompts=false`——不打开开关就不会有任何自动/定期导入。用命令打开：

```bash
# 查看所有来源的自动导入状态
RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs --list

# 打开某来源的自动导入（每天 03:00 上海时区）
RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs \
  --source chatgpt --enable --daily 03:00

# 或按小时间隔；也可单独控制提示词采集开关
RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs --source chatgpt --enable --every-hours 6
RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs --source chatgpt --capture on

# 关闭自动导入
RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs --source chatgpt --disable

# 查看哪些来源到期该同步
RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs --pending
```

Agent（MCP）也可以用 `set_transfer_schedule` 工具开关自动导入；`get_pending_transfers` 告诉它哪些来源该手动推一次（推不推送由 agent/用户决定——服务端没有后台任务，到期只是"读取时算出来该同步了"）。

### 7. Agent Memory Recall (`/api/rag/recall`)

Task-level memory lookup for agents — no AI key needed. Fans out `task` + up to 5 `facets` as parallel semantic queries, filters by `minScore` (default 0.5), aggregates per document, fuses rankings (RRF), prefers compaction summaries, boosts recency (30-day half-life, capped +10%), and trims to a `tokenBudget` (default 1500, max 8000, CJK-weighted estimate). Returns an injection-ready text block (untrusted-data banner, header-forging chars escaped) plus structured `results`. When nothing passes `minScore`, returns `empty: true` instead of noise.

```bash
curl -X POST "$RAG/rag/recall" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "task": "部署到 Vercel 的注意事项",
    "facets": ["部署约定", "用户偏好"],
    "tokenBudget": 2000,
    "minScore": 0.5,
    "source": "chatgpt",
    "timeRange": { "from": "2026-10-01", "to": "2026-11-14" }
  }'
```

Same pipeline is exposed as the MCP tool `recall_memories` and reused by the web chat UI for context assembly.

### 8. Memory Compaction (`/api/rag/compact`)

Distill N near-duplicate memories into 1 summary per topic (design §14). Four resumable phases — every call processes at most `maxItems`/`maxClusters` units and returns `{cursor, remaining}`; loop until `remaining=0`:

```bash
# ① analyze — dry run, no AI key: near-duplicate clustering report
curl -X POST "$RAG/rag/compact" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"phase":"analyze","sourceId":"chatgpt","maxItems":50}'
# -> {reportId, phase:"analyzed", clusters:[{clusterId,docIds,sampleText,avgScore}], ...}

# ② consolidate — distill summaries with YOUR LLM key (never stored)
curl -X POST "$RAG/rag/compact" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"phase":"consolidate","reportId":"cr_...","maxClusters":10,
       "credentials":{"provider":"openai","apiKey":"<你的平台KEY>"}}'

# ③ apply — write summaries (idempotent), originals stay but are mapped
curl -X POST "$RAG/rag/compact" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"phase":"apply","reportId":"cr_..."}'

# ④ prune — OPTIONAL, deletes originals; archives them 30d first (rollback-able)
curl -X POST "$RAG/rag/compact" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"phase":"prune","reportId":"cr_...","confirm":true}'

# Download the prune archive (JSONL); re-import via /api/rag/transfers with restore:true to roll back
curl "$RAG/rag/compact/archive?reportId=cr_..." -H "Authorization: Bearer $TOKEN" -o archive.jsonl

# Compaction run history
curl "$RAG/rag/compact?sourceId=chatgpt" -H "Authorization: Bearer $TOKEN"
```

**Agent 驱动的"查既存 → 压缩 → 只进差分"工作流**（压缩即差分导入：摘要是新 document，原件不动；重复执行幂等）：
1. `recall_memories(task=…)` / `list_memories(prefix="<source>:")` — 查既存内容；
2. REST 四步（analyze → consolidate → apply）— 近重复聚簇、LLM 蒸馏、摘要入库并映射原件；
3. 可选 `prune`（confirm + 归档）删除已被摘要覆盖的原件；
4. 之后 agent 的 `recall_memories` 自动优先返回摘要（被压缩原件在摘要在场时不再注入）。

CLI 一把梭（内部循环各 phase 直至完成）：

```bash
RAG_API_TOKEN=<你的 RAG_API_TOKEN> AI_API_KEY=<平台key> node scripts/compact-memories.mjs \
  --source chatgpt                          # 只分析（dry-run）
  # --consolidate --provider openai         # + 蒸馏 + apply（默认止于 apply）
  # --prune                                 # + 显式删除原件（先下载归档到本地）
```

安全语义：prune 前墓碑集合阻止定期传输把已删原件写回（回滚导入带 `restore:true` 绕过）；归档分页存储并读回校验后才删除；迭代压缩时旧摘要参与聚类、链式映射自动收敛（A→X→Y 改写为 A→Y），每个话题任意时刻只有一条有效摘要；`recall_memories` 自动优先返回摘要。压缩端点仅 REST/CLI（owner 认证），不经 MCP 暴露。

### 9. MCP Server (`/mcp`)

Streamable HTTP，两种凭证：**静态 Bearer**（CLI 客户端，`RAG_API_TOKEN`）或 **OAuth 2.1**（claude.ai / ChatGPT 网页连接器，授权页仅 owner 可批准，PKCE S256，refresh 轮换）。

> **为什么 OAuth 客户端"没让登录就通过了"？** MCP 端点始终要求凭证（无凭证一律 401）。OAuth 客户端只需**首次**在浏览器授权一次；若浏览器已有本站 owner 会话，授权页不再要求 Google 登录，点「批准」即完成。之后客户端持有 30 天滚动 refresh token，重连**静默续期**，不会再出现任何登录界面。已授权客户端可在 Web UI「接入管理」查看与吊销（吊销后必须重新授权）。CLI 类客户端则直接用 `RAG_API_TOKEN` 作 Bearer——它就是 token，只是由客户端配置代填，不需要你每次输入。工具：`recall_memories`（任务级召回，首选）、`search_memories`、`add_memory`、`list_memories`、`transfer_memories`、`get_transfer_schedule`、`set_transfer_schedule`、`get_pending_transfers`。`replace`（先删后写）不经 MCP 暴露，仅 REST/UI。

### 10. List Providers & Models

Static listing; no authentication required.

```
GET /api/rag/providers
```

Returns the supported providers (`openai`, `anthropic`, `google`, `minimax`, `nous`), each provider's default and available chat models, the provider aliases (`hermes` → `nous`), and usage notes.

## Importing memories from each AI platform

Ingest takes plain text (or markdown/JSON/conversation) and requires **no AI key**. Set `metadata.source` to the originating platform so you can filter per platform later. Replace `$TOKEN` with your `RAG_API_TOKEN`.

**ChatGPT / OpenAI** (`source: chatgpt`):
```bash
curl -X POST "$RAG/rag/ingest" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"<paste exported conversation text>","metadata":{"source":"chatgpt"},"sourceType":"conversation"}'
```

**Claude / Anthropic** (`source: claude`):
```bash
curl -X POST "$RAG/rag/ingest" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"<paste exported conversation text>","metadata":{"source":"claude"},"sourceType":"conversation"}'
```

**Gemini / Google** (`source: gemini`):
```bash
curl -X POST "$RAG/rag/ingest" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"<paste exported conversation text>","metadata":{"source":"gemini"},"sourceType":"conversation"}'
```

**MiniMax** (`source: minimax`):
```bash
curl -X POST "$RAG/rag/ingest" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"<paste exported conversation text>","metadata":{"source":"minimax"},"sourceType":"conversation"}'
```

**Hermes / Nous Research** (`source: hermes`):
```bash
curl -X POST "$RAG/rag/ingest" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"<paste exported conversation text>","metadata":{"source":"hermes"},"sourceType":"conversation"}'
```

**Markdown notes / any document** (`source: docs`):
```bash
curl -X POST "$RAG/rag/ingest" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"# My notes\n\n...","metadata":{"source":"docs","title":"notes"},"sourceType":"markdown"}'
```

Then retrieve across all platforms with one call, optionally narrowed by `filter.source`:
```bash
curl -X POST "$RAG/rag/search" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"我之前说过什么关于部署的话","topK":5}'
```

## Chatting through each platform's model

Chat needs **your** key for the provider you pick (the server stores none). Pass `credentials` with an optional `model` override:

```bash
# OpenAI
curl -X POST "$RAG/rag/chat" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"总结我的记忆","credentials":{"provider":"openai","apiKey":"<YOUR_API_KEY>"}}'

# MiniMax
curl -X POST "$RAG/rag/chat" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"总结我的记忆","credentials":{"provider":"minimax","apiKey":"<YOUR_API_KEY>","model":"MiniMax-M3"}}'

# Hermes / Nous Portal (any gateway model id, vendor/model form)
curl -X POST "$RAG/rag/chat" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"总结我的记忆","credentials":{"provider":"hermes","apiKey":"<YOUR_API_KEY>","model":"z-ai/glm-5.3"}}'
```

`provider` accepts `openai` | `anthropic` | `google` | `minimax` | `nous`, plus the aliases `hermes` and `nous-portal` (both → Nous Portal). Unknown providers get a `400` listing the supported names.

> **About "Hermes"**: `hermes` routes to the Nous Research Portal gateway (`https://inference-api.nousresearch.com/v1`), which is the OpenAI-compatible endpoint Hermes Agent itself uses. The Hermes-branded model ids (`Hermes-4-70B`, `Hermes-4-405B`) are **retired** on that gateway, so pass a current catalog id via `credentials.model` (default `z-ai/glm-5.3`). Full catalog: `GET https://inference-api.nousresearch.com/v1/models`.

## Web UI

用 owner Google 账号登录首页，四个标签页：

- **对话**：provider 下拉（OpenAI / Anthropic / Google / MiniMax / Nous(Hermes)）；先点 **⚙ Set key** 粘贴该平台的 key（只存当前标签页 sessionStorage，随每次请求发送）。存/搜/浏览记忆都不需要 key。
- **记忆库**：一览（分页 + 来源前缀过滤 + 总数）、语义查询（top20 + 相关度）；每条记忆可**编辑**（弹窗展示重组后的原文，保存时自动脱敏、重新切分重建向量，documentId/source/ts 等身份保持不变）和**删除**（确认弹窗，按文档删全部分块）。
- **自动导入**：每来源的自动导入总开关（**默认全关**）、调度配置（每天定点 / 小时间隔）、同步区间模式与滚动天数、提示词采集开关、水位线与采集统计、到期标记；可添加新来源（添加后自动导入保持关闭）。
- **接入管理**：MCP 端点复制、两种凭证说明（静态 Bearer / OAuth）、**已授权 OAuth 客户端列表**（名称、回调、授权时间、最近使用）与一键吊销（吊销后该客户端必须重新走浏览器授权）、提示词采集 token 的签发/吊销。

编辑接口 `GET/PUT /api/rag/memories/document`（owner REST/UI 专用，不经 MCP）：PUT 以任一 chunk 的 vectorId 定位整个文档，`{vectorId, content}` 即可改写内容。

## Environment Variables Reference

```env
# Upstash Vector (index created with BAAI/bge-m3 built-in embeddings)
UPSTASH_VECTOR_URL=https://xxx.upstash.io
UPSTASH_VECTOR_TOKEN=***

# Upstash Redis (auth sessions)
UPSTASH_REDIS_URL=https://xxx.upstash.io
UPSTASH_REDIS_TOKEN=***

# Google OAuth (owner-only sign-in)
GOOGLE_CLIENT_ID=xxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=***

# NextAuth
NEXTAUTH_SECRET=***   # openssl rand -base64 32
NEXTAUTH_URL=https://vercel-rag-gateway.vercel.app

# Personal API token for programmatic callers
RAG_API_TOKEN=***        # openssl rand -hex 32
```

### Google Cloud Console Setup

1. Go to [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials)
2. Configure the OAuth consent screen — **User Type: Internal** (owner is a `@sayatelier.com` Workspace account; Internal restricts sign-in to that organization, so no test users are needed)
3. Create an **OAuth client ID** of type **Web application**
4. Authorized redirect URI: `https://vercel-rag-gateway.vercel.app/api/auth/callback/google`

### Upstash Setup

1. **Vector**: create a database at [Upstash Vector](https://console.upstash.com/vector) — **Embedding Model: `BAAI/bge-m3`**, metric COSINE. Copy `UPSTASH_VECTOR_API_REST_URL` / `UPSTASH_VECTOR_API_REST_TOKEN` from the REST API section.
2. **Redis**: create a database at [Upstash Redis](https://console.upstash.com/redis). Copy `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`.

## Project Structure

```
src/
├── app/
│   ├── api/
│   │   ├── auth/[...nextauth]/route.ts  # NextAuth handler
│   │   └── rag/
│   │       ├── ingest/route.ts           # Document ingestion (owner auth)
│   │       ├── search/route.ts           # Vector search (owner auth)
│   │       ├── chat/route.ts             # RAG chat + SSE (owner auth + caller AI key)
│   │       ├── memories/route.ts         # Memory library: GET browse / POST search / DELETE
│   │       ├── memories/document/route.ts # GET/PUT single memory doc (edit in place)
│   │       ├── recall/route.ts           # Agent recall (fan-out + RRF + budget)
│   │       ├── providers/route.ts        # Static provider/model listing
│   │       ├── transfers/route.ts        # Bulk transfer (owner + scoped capture token)
│   │       ├── transfers/schedule/       # Per-source schedule CRUD
│   │       ├── transfers/pending/        # Read-time due computation
│   │       ├── compact/route.ts           # Memory compaction (4 phases)
│   │       ├── compact/archive/           # Prune archive download
│   │       ├── recall/route.ts            # (see below)
│   │       ├── transfers/capture/        # Prompt-capture switch
│   │       └── mcp-clients/route.ts      # OAuth clients + scoped token mgmt
│   ├── mcp/route.ts                      # MCP Streamable HTTP server (7 tools)
│   ├── oauth/                            # Self-built OAuth 2.1 AS
│   │   ├── authorize/ token/ register/ revoke/
│   ├── .well-known/                      # OAuth AS + protected-resource metadata
│   ├── auth/signin/ auth/error/          # Sign-in + error pages
│   ├── page.tsx                          # Tabbed UI: chat / memories / auto-import
│   └── layout.tsx                        # Root layout with SessionProvider
├── components/
│   ├── ChatInterface.tsx                 # Chat UI with per-tab AI key input
│   ├── MemoryLibrary.tsx                 # Browse/search/edit/delete memories UI
│   ├── TransferPanel.tsx                 # Auto-import toggle + schedule config UI
│   └── ConnectionsPanel.tsx              # 接入管理: OAuth clients + revoke + capture tokens
└── lib/
    ├── auth.ts                           # NextAuth config (owner-only, PKCE cookie 1h)
    ├── api-auth.ts                       # requireOwner gate (Bearer + session)
    ├── config.ts                         # App config + provider aliases
    ├── redis.ts                          # Lazy shared Upstash Redis client
    ├── vector/store.ts                   # Upstash store (built-in embeddings) + scan/dedup helpers
    ├── providers/ai.ts                   # AI chat providers (caller-supplied keys)
    ├── oauth/                            # Token store, PKCE, scoped tokens, MCP verifier
    ├── transfer/                         # Executor, identity/dedup, schemas, rate-limit, source-state
    ├── compact/                          # Compaction engine, Redis state (map/rev/tombstone/archive), clustering
    ├── utils/chunking.ts                 # Offset-aware chunking (lossless origSlice)
    ├── rag/service.ts                    # Per-request RAG service (chat context via recall)
    └── rag/recall.ts                     # Recall pipeline (pure core + fan-out)
scripts/
├── migrate-vector-ids.mjs                # One-time legacy vector-id migration
├── compact-memories.mjs                  # Compaction CLI (loops all phases)
└── transfer-schedule.mjs                 # Auto-import switch CLI (default OFF)
```

> **Roadmap** (design v4.1, `docs/design/memory-transfer-mcp.md`): G8 Agent 记忆召回与 G7 记忆压缩均已实现上线；P2–P4（平台连接器、导出/同步、UI 面板）见设计文档分期。

## Deployment to Vercel

1. Push to GitHub (`main` is the production branch of the `vercel-rag-gateway` project).
2. Configure the nine environment variables in the Vercel dashboard (Project Settings → Environment Variables).
3. Deploy (`vercel deploy --prod` or via the dashboard).
4. Add the OAuth redirect URI in Google Cloud Console and sign in with the owner account.

## Security & Privacy

- **Owner-only**: Google sign-in is restricted to `ulysses@sayatelier.com`; all other accounts are rejected.
- **Fail-closed API auth**: unauthenticated requests to `/api/rag/*` always get `401` (no anonymous fallback); placeholder/short `RAG_API_TOKEN` values are rejected.
- **Constant-time token compare**: Bearer tokens are SHA-256 hashed and compared with `crypto.timingSafeEqual`.
- **No server-side AI keys**: chat keys come per-request from the caller, are used in memory only, and are never logged (server logs record error names only) or echoed (validation errors are redacted).
- **OAuth only**: no password storage; sessions live in Upstash Redis.

## Customization

### Adding a New AI Chat Provider

1. Implement `AIProviderInterface` in `src/lib/providers/ai.ts` (constructor takes the caller-supplied API key).
2. Add the provider to `createAIProvider()` and the `AIProvider` type in `src/lib/config.ts`.

### Changing the Embedding Model

Embeddings are handled by the Upstash Vector index. Change the model by recreating the index (the model/dimension is fixed at creation) — no code change needed since ingest/search always send raw text.

## License

MIT
