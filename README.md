# RAGMCP — Personal Context RAG (Single-User)

个人 RAG / 记忆服务，部署在 Vercel。把各 AI 平台的对话与笔记存进向量库，
再用统一 API + **MCP server** 让任意 AI 程序召回你的记忆。

- **单用户**：只有 owner（`ulysses@sayatelier.com`）能登录，没有多租户/邀请/管理面板。
- **自带 AI key**：服务端不存任何 AI 平台 key；聊天时由调用方按请求传入，存/搜/浏览记忆不需要 key。
- **内置向量模型**：Upstash Vector 用 `BAAI/bge-m3` 在服务端做 embedding，无需 embedding key。

生产地址：`https://vercel-rag-gateway.vercel.app` · 完整 API 细节见 [`docs/api-reference.md`](docs/api-reference.md) · 设计文档见 [`docs/design/memory-transfer-mcp.md`](docs/design/memory-transfer-mcp.md)

## 快速上手

```bash
export RAG="https://vercel-rag-gateway.vercel.app/api"
export RAG_API_TOKEN="<你的 RAG_API_TOKEN>"   # 见 Vercel 环境变量

# 存记忆（无需 AI key）
curl -X POST "$RAG/rag/ingest" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"要记住的内容","metadata":{"source":"chatgpt"}}'

# 搜记忆（无需 AI key）
curl -X POST "$RAG/rag/search" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"部署","topK":5}'

# 任务记忆召回（agent 用：多面查询+融合+token预算；可选 jev 参数启用分类收窄）
curl -X POST "$RAG/rag/recall" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"task":"部署到 Vercel 的注意事项","tokenBudget":2000}'

# 带记忆的问答（需要你所选平台自己的 key，服务端不存）
curl -X POST "$RAG/rag/chat" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"总结我的记忆","credentials":{"provider":"openai","apiKey":"<你的平台KEY>"}}'
```

> 端点、请求体、SSE 流式、时间区间、压缩/召回的完整参数都在 [`docs/api-reference.md`](docs/api-reference.md)。

## 接入 MCP（推荐给 AI 客户端）

把 `https://vercel-rag-gateway.vercel.app/mcp` 加到任意支持 MCP 的客户端即可。两种凭证：CLI 类用静态 Bearer（`RAG_API_TOKEN`），网页连接器用 OAuth。

| 客户端 | 接入方法 |
|--------|---------|
| claude.ai | Settings → Connectors → Add custom connector → 填 URL → OAuth 授权页用 owner Google 账号登录并点「批准」 |
| ChatGPT | Connectors（Developer Mode）→ Add → 填 URL → OAuth |
| Codex CLI | `codex mcp add ragmcp --url https://vercel-rag-gateway.vercel.app/mcp` 然后 `codex mcp login ragmcp`（OAuth，浏览器点批准）|
| Claude Code | `claude mcp add --transport http ragmcp https://vercel-rag-gateway.vercel.app/mcp --header "Authorization: Bearer $TOKEN"` |
| Hermes / Gemini CLI | mcp 配置加 `{"url":"https://vercel-rag-gateway.vercel.app/mcp","headers":{"Authorization":"Bearer $TOKEN"}}` |

接入后 agent 获得 8 个工具，首选 **`recall_memories`**（任务开始时调用：多面检索 + 融合去重 + token 预算内返回注入就绪文本，无相关记忆会明说）；另有 `search_memories` / `add_memory` / `list_memories` / `transfer_memories` / `get_transfer_schedule` / `set_transfer_schedule` / `get_pending_transfers`。

**MCP 一直要求鉴权**：无凭证一律 401。OAuth 客户端只需**首次**在浏览器授权一次（若浏览器已有 owner 会话，授权页不再要求登录 Google），之后靠 30 天滚动 refresh token **静默续期**，重连不再弹登录。已授权客户端可在网页「接入管理」查看与吊销。详见 API 参考 §9。

## 网页

用 owner Google 账号登录首页，四个标签页：

- **对话**：选 provider，点右上「⚙ Set key」粘贴该平台 key（只存当前标签页，随请求发送）。
  「🧭 Jev」开关（**默认关**）启用 TypeSafe Jev 判定层：提问先做**分类收窄**（来源/摘要偏好/时近性；低置信不收窄、收窄落空自动回退重搜），召回结果再做**证据把关**；证据不足直接回答「记忆库中没有」而**不调用生成模型**。需填 TypeSafe key（api.typesafe.ai 申请，只存当前标签页）。每条回答下方显示 Jev 决策轨迹。启用时提问与候选记忆正文会发给 api.typesafe.ai（发送前自动脱敏）。详见 api-reference §11。
- **记忆库**：一览（分页 + 来源过滤）、语义查询；每条记忆可**编辑**（保存时自动脱敏、重新切分，身份不变）和**删除**。
- **自动导入**：每来源的自动导入开关（**默认全关**）、调度、同步区间、提示词采集开关、水位线统计。
- **接入管理**：MCP 端点、两种凭证说明、已授权 OAuth 客户端列表 + 一键吊销、采集 token 签发/吊销。

## 命令行脚本

```bash
# 自动导入开关（默认全关；打开某来源的每天定点导入）
RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs --source chatgpt --enable --daily 03:00
RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs --list        # 查看所有来源状态
RAG_API_TOKEN="$TOKEN" node scripts/transfer-schedule.mjs --source chatgpt --disable

# 记忆压缩（查既存 → 聚簇 → LLM 蒸馏摘要 → 差分入库；--prune 需显式加）
RAG_API_TOKEN="$TOKEN" AI_API_KEY="<平台key>" node scripts/compact-memories.mjs --source chatgpt --consolidate --provider openai
```

细节（时间区间三模式、压缩四阶段、安全语义）见 [`docs/api-reference.md`](docs/api-reference.md) §6–§8。

## 部署

1. 在 [Upstash Vector](https://console.upstash.com/vector) 建库，**Embedding Model 必须选 `BAAI/bge-m3`**（COSINE）——创建后不可改。在 [Upstash Redis](https://console.upstash.com/redis) 建库。
2. 在 [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials) 建 OAuth client（Web application），User Type 选 Internal；回调 URI：`https://vercel-rag-gateway.vercel.app/api/auth/callback/google`。
3. `cp .env.example .env.local`，填九个环境变量（见下表），在 Vercel 项目 Environment Variables 里配置后部署（`main` 分支自动上生产，或 `vercel deploy --prod`）。

| 类别 | 变量 |
|------|------|
| Vector DB | `UPSTASH_VECTOR_URL` + `UPSTASH_VECTOR_TOKEN` |
| Redis（会话）| `UPSTASH_REDIS_URL` + `UPSTASH_REDIS_TOKEN` |
| Google OAuth | `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` |
| NextAuth | `NEXTAUTH_SECRET`（`openssl rand -base64 32`）+ `NEXTAUTH_URL` |
| API token | `RAG_API_TOKEN`（`openssl rand -hex 32`）|

本地开发：`npm ci && npm run dev`，开 <http://localhost:3000> 用 owner 账号登录。

## 安全 & 隐私

- **仅 owner**：Google 登录限定 `ulysses@sayatelier.com`，其它账号在 OAuth 回调即被拒；`requireOwner` 每次调用再复核邮箱。三重校验，详见 API 参考「Authentication」。
- **fail-closed**：`/api/rag/*` 无有效凭证一律 401；`RAG_API_TOKEN` 未设/过短/仍是 `CHANGE_ME` 占位时 Bearer 认证被拒。Bearer token 走 SHA-256 + `timingSafeEqual` 常量时间比对。
- **服务端不存 AI key**：聊天 key 由调用方按请求传入，仅本次请求内存使用，不落盘、不写日志、不回显。
- **写入脱敏**：transfer/ingest 写入前自动把 sk-/ghp_/AKIA/JWT/PEM 等敏感串替换为 `[REDACTED:*]`。
- **用户编辑优先**：网页编辑过的记忆记入 edited 集合，后续自动导入不会把原文覆盖回你的编辑。

## License

MIT
