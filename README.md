# RAGMCP - Personal Context RAG on Vercel

A universal RAG (Retrieval-Augmented Generation) service that bridges memories across multiple AI providers (OpenAI, Anthropic, Google) with support for multiple vector databases (Upstash Vector, Pinecone).

## Live Demo

**Vercel Deployment**: [https://ragmcp.vercel.app](https://ragmcp.vercel.app) (replace with your actual Vercel URL after deployment)

## Features

- **Multi-provider AI Support**: OpenAI, Anthropic, Google Gemini
- **Multi-vector Database**: Upstash Vector, Pinecone
- **Flexible Ingestion**: Text, Markdown, JSON, and conversation formats
- **Streaming Chat**: Real-time streaming responses (SSE)
- **Source Citations**: View retrieved sources for each response
- **User Isolation**: Each user has their own vector namespace (`user:{email}:...`)
- **Admin Authorization**: Invite-only access managed by admin (`lidian727@gmail.com`)
- **Vercel Ready**: Deploy to Vercel with zero configuration

## Quick Start

### 1. Clone and Install

```bash
git clone https://github.com/UlyssesLeoLee/RAGMCP.git
cd RAGMCP
npm install
```

### 2. Configure Environment

Copy `.env.example` to `.env.local` and fill in your API keys:

```bash
cp .env.example .env.local
```

**Required variables** (at minimum one vector DB + one AI provider + auth):

| Category | Variables |
|----------|-----------|
| **Vector DB** (choose one) | `UPSTASH_VECTOR_URL` + `UPSTASH_VECTOR_TOKEN` **OR** `PINECONE_API_KEY` + `PINECONE_INDEX_NAME` + `PINECONE_ENVIRONMENT` |
| **Redis** (for auth sessions) | `UPSTASH_REDIS_URL` + `UPSTASH_REDIS_TOKEN` |
| **AI Provider** (at least one) | `OPENAI_API_KEY` **OR** `ANTHROPIC_API_KEY` **OR** `GOOGLE_GENERATIVE_AI_API_KEY` |
| **Google OAuth** | `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` |
| **NextAuth** | `NEXTAUTH_SECRET` (generate: `openssl rand -base64 32`) + `NEXTAUTH_URL` |

### 3. Run Locally

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000)

### 4. First Login & User Management

1. Sign in with Google at `http://localhost:3000`
2. **Admin** (`lidian727@gmail.com`) gets automatic access
3. Admin visits `/admin/users` to invite other users by email
4. Invited users can then sign in with their Google accounts

## API Endpoints

All RAG endpoints require authentication (Google OAuth session). Each user accesses only their own data.

### Base URL

```
Local:    http://localhost:3000/api
Vercel:   https://your-project.vercel.app/api
```

### 1. Ingest Documents

Store documents in your personal vector database.

```
POST /api/rag/ingest
Content-Type: application/json

{
  "content": "Your document content here",
  "metadata": { "source": "example", "tags": ["tag1", "tag2"] },
  "sourceType": "text|markdown|json|conversation",
  "documentId": "optional-custom-id"
}
```

**Response:**
```json
{
  "success": true,
  "data": {
    "documentId": "uuid",
    "chunksCount": 5
  }
}
```

**cURL Example:**
```bash
curl -X POST http://localhost:3000/api/rag/ingest   -H "Content-Type: application/json"   -d '{
    "content": "RAGMCP is a personal context RAG service...",
    "metadata": { "source": "docs", "category": "overview" },
    "sourceType": "markdown"
  }'
```

### 2. Vector Search

Search your personal knowledge base.

```
POST /api/rag/search
Content-Type: application/json

{
  "query": "search query",
  "topK": 5,
  "filter": { "source": "example" }
}
```

**Response:**
```json
{
  "success": true,
  "data": [
    {
      "id": "user:email:doc-chunk-0",
      "content": "Relevant content...",
      "metadata": { "documentId": "uuid", "sourceType": "text", ... },
      "score": 0.92
    }
  ]
}
```

**cURL Example:**
```bash
curl -X POST http://localhost:3000/api/rag/search   -H "Content-Type: application/json"   -d '{"query": "What is RAGMCP?", "topK": 3}'
```

### 3. RAG Chat (Non-streaming)

Chat with AI using your personal context.

```
POST /api/rag/chat
Content-Type: application/json

{
  "query": "Your question",
  "conversationHistory": [
    { "role": "user", "content": "Previous question" },
    { "role": "assistant", "content": "Previous answer" }
  ],
  "topK": 5,
  "systemPrompt": "Custom system prompt (optional)"
}
```

**Response:**
```json
{
  "success": true,
  "data": {
    "content": "AI response based on your documents..."
  }
}
```

**cURL Example:**
```bash
curl -X POST http://localhost:3000/api/rag/chat   -H "Content-Type: application/json"   -d '{"query": "Summarize my documents about RAG"}'
```

### 4. RAG Chat (Streaming)

Real-time streaming response via Server-Sent Events (SSE).

```
POST /api/rag/chat
Content-Type: application/json

{
  "query": "Your question",
  "stream": true
}
```

**Response (SSE stream):**
```
data: {"content": "First token"}

data: {"content": "Second token"}

data: {"content": "Third token"}

data: [DONE]
```

**JavaScript Client Example:**
```javascript
const response = await fetch('/api/rag/chat', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ query: 'Hello', stream: true })
});

const reader = response.body.getReader();
const decoder = new TextDecoder();

while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  
  const chunk = decoder.decode(value);
  const lines = chunk.split('\n\n');
  
  for (const line of lines) {
    if (line.startsWith('data: ')) {
      const data = line.slice(6);
      if (data === '[DONE]') return;
      const parsed = JSON.parse(data);
      console.log(parsed.content); // Stream tokens
    }
  }
}
```

### 5. List Providers & Models

Get available AI providers and models.

```
GET /api/rag/providers
```

**Response:**
```json
{
  "providers": {
    "vector": ["upstash", "pinecone"],
    "ai": ["openai", "anthropic", "google"],
    "embedding": ["openai", "google"]
  },
  "models": {
    "openai": {
      "chat": ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "gpt-3.5-turbo"],
      "embedding": ["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002"]
    },
    "anthropic": {
      "chat": ["claude-3-5-sonnet-20241022", "claude-3-5-haiku-20241022", "claude-3-opus-20240229"]
    },
    "google": {
      "chat": ["gemini-1.5-pro", "gemini-1.5-flash", "gemini-1.0-pro"],
      "embedding": ["embedding-001"]
    }
  }
}
```

### 6. Admin: User Management (Admin Only)

Requires admin session (`lidian727@gmail.com`).

**List authorized users:**
```
GET /api/admin/users
```

**Add authorized user:**
```
POST /api/admin/users
Content-Type: application/json

{ "email": "user@example.com" }
```

**Remove authorized user:**
```
DELETE /api/admin/users/user%40example.com
```

**Admin UI:** Visit `/admin/users` in browser for visual management.

## Configuration

### Environment Variables Reference

```env
# Vector Database (choose one)
# Upstash Vector
UPSTASH_VECTOR_URL=https://xxx.upstash.io
UPSTASH_VECTOR_TOKEN=xxx

# OR Pinecone
PINECONE_API_KEY=xxx
PINECONE_INDEX_NAME=ragmcp
PINECONE_ENVIRONMENT=us-east-1

# Redis for Auth Sessions (required)
UPSTASH_REDIS_URL=https://xxx.upstash.io
UPSTASH_REDIS_TOKEN=xxx

# AI Providers (at least one)
OPENAI_API_KEY=sk-xxx
ANTHROPIC_API_KEY=sk-ant-xxx
GOOGLE_GENERATIVE_AI_API_KEY=xxx

# Google OAuth (required)
GOOGLE_CLIENT_ID=xxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=xxx

# NextAuth (required)
NEXTAUTH_SECRET=xxx  # Generate: openssl rand -base64 32
NEXTAUTH_URL=https://your-project.vercel.app
```

### Google Cloud Console Setup

1. Go to [Google Cloud Console](https://console.cloud.google.com)
2. Create OAuth 2.0 Client ID
3. Authorized redirect URI: `https://your-project.vercel.app/api/auth/callback/google`
4. Copy Client ID and Secret to environment variables

### Upstash Setup

1. **Vector**: Create database at [Upstash Vector](https://console.upstash.com/vector)
2. **Redis**: Create database at [Upstash Redis](https://console.upstash.com/redis)
3. Copy URL and Token to environment variables

## Project Structure

```
src/
├── app/
│   ├── api/
│   │   ├── auth/[...nextauth]/route.ts  # NextAuth handler
│   │   ├── admin/users/route.ts          # Admin user management
│   │   ├── admin/users/[email]/route.ts  # Admin user delete
│   │   └── rag/
│   │       ├── ingest/route.ts           # Document ingestion
│   │       ├── search/route.ts           # Vector search
│   │       ├── chat/route.ts             # RAG chat (SSE + regular)
│   │       └── providers/route.ts        # Provider/model listing
│   ├── admin/users/page.tsx              # Admin UI
│   ├── auth/signin/page.tsx              # Sign-in page
│   ├── auth/error/page.tsx               # Auth error page
│   ├── page.tsx                          # Main chat interface
│   └── layout.tsx                        # Root layout with SessionProvider
├── components/
│   └── ChatInterface.tsx                 # React chat component
├── lib/
│   ├── auth.ts                           # NextAuth config + user auth
│   ├── config.ts                         # App configuration
│   ├── vector/store.ts                   # Vector store abstractions
│   ├── embeddings/provider.ts            # Embedding providers
│   ├── providers/ai.ts                   # AI chat providers
│   ├── utils/chunking.ts                 # Text chunking
│   └── rag/service.ts                    # Main RAG service
```

## Deployment to Vercel

### 1. Push to GitHub

```bash
git add .
git commit -m "Initial commit"
git push origin main
```

### 2. Import in Vercel

1. Go to [Vercel Dashboard](https://vercel.com/dashboard)
2. Click "Add New..." → "Project"
3. Import your GitHub repository
4. Framework preset: **Next.js** (auto-detected)

### 3. Configure Environment Variables

In Vercel Project Settings → Environment Variables, add all variables from `.env.example`:

| Variable | Description |
|----------|-------------|
| `UPSTASH_VECTOR_URL` | Upstash Vector database URL |
| `UPSTASH_VECTOR_TOKEN` | Upstash Vector token |
| `UPSTASH_REDIS_URL` | Upstash Redis database URL |
| `UPSTASH_REDIS_TOKEN` | Upstash Redis token |
| `OPENAI_API_KEY` | OpenAI API key (optional if using others) |
| `ANTHROPIC_API_KEY` | Anthropic API key (optional if using others) |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Google AI API key (optional if using others) |
| `GOOGLE_CLIENT_ID` | Google OAuth Client ID |
| `GOOGLE_CLIENT_SECRET` | Google OAuth Client Secret |
| `NEXTAUTH_SECRET` | Random secret (run `openssl rand -base64 32`) |
| `NEXTAUTH_URL` | Your Vercel deployment URL (e.g., `https://ragmcp.vercel.app`) |

### 4. Deploy

Click "Deploy" - Vercel will build and deploy automatically.

### 5. Post-Deployment

1. Update Google OAuth redirect URI to your Vercel URL
2. Visit your deployment URL and sign in
3. Admin (`lidian727@gmail.com`) can invite users at `/admin/users`

## Security & Privacy

- **User Isolation**: Each user's vectors are stored under `user:{email}:...` namespace
- **No Cross-Access**: Users cannot access other users' documents
- **Admin Control**: Only admin can invite/remove users
- **OAuth Only**: No password storage, Google handles authentication
- **Session Storage**: Encrypted sessions in Upstash Redis

## Customization

### Adding a New Vector Provider

1. Implement `VectorStore` interface in `src/lib/vector/store.ts`
2. Add provider to `createVectorStore()` function
3. Add config in `src/lib/config.ts`

### Adding a New AI Provider

1. Implement `AIProviderInterface` in `src/lib/providers/ai.ts`
2. Add provider to `createAIProvider()` function
3. Add config in `src/lib/config.ts`

### Adding a New Embedding Provider

1. Implement `EmbeddingProvider` interface in `src/lib/embeddings/provider.ts`
2. Add provider to `createEmbeddingProvider()` function
3. Add config in `src/lib/config.ts`

## License

MIT
