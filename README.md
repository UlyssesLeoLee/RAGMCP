# RAGMCP - Personal Context RAG on Vercel

A universal RAG (Retrieval-Augmented Generation) service that bridges memories across multiple AI providers (OpenAI, Anthropic, Google) with support for multiple vector databases (Upstash Vector, Pinecone).

## Features

- **Multi-provider AI Support**: OpenAI, Anthropic, Google Gemini
- **Multi-vector Database**: Upstash Vector, Pinecone
- **Flexible Ingestion**: Text, Markdown, JSON, and conversation formats
- **Streaming Chat**: Real-time streaming responses
- **Source Citations**: View retrieved sources for each response
- **Vercel Ready**: Deploy to Vercel with zero configuration

## Architecture

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│   AI Clients    │────▶│   RAG Service    │────▶│  Vector Store   │
│ (OpenAI/Anthropi│     │  (Chunking,      │     │ (Upstash/       │
│  c/Google)      │     │   Embedding,     │     │  Pinecone)      │
└─────────────────┘     │   Retrieval)     │     └─────────────────┘
                        └──────────────────┘
```

## Quick Start

### 1. Clone and Install

```bash
cd ragmcp
npm install
```

### 2. Configure Environment

Copy `.env.example` to `.env.local` and fill in your API keys:

```bash
cp .env.example .env.local
```

Required variables (at minimum one vector DB and one AI provider):
- **Vector DB**: `UPSTASH_VECTOR_URL` + `UPSTASH_VECTOR_TOKEN` OR `PINECONE_API_KEY` + `PINECONE_INDEX_NAME`
- **AI Provider**: `OPENAI_API_KEY` OR `ANTHROPIC_API_KEY` OR `GOOGLE_GENERATIVE_AI_API_KEY`

### 3. Run Locally

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000)

## API Endpoints

### Ingest Documents
```
POST /api/rag/ingest
{
  "content": "Your document content here",
  "metadata": { "source": "example", "tags": ["tag1", "tag2"] },
  "sourceType": "text|markdown|json|conversation",
  "documentId": "optional-custom-id"
}
```

### Search
```
POST /api/rag/search
{
  "query": "search query",
  "topK": 5,
  "filter": { "source": "example" }
}
```

### Chat (Non-streaming)
```
POST /api/rag/chat
{
  "query": "Your question",
  "conversationHistory": [
    { "role": "user", "content": "Previous question" },
    { "role": "assistant", "content": "Previous answer" }
  ],
  "topK": 5,
  "systemPrompt": "Custom system prompt"
}
```

### Chat (Streaming)
```
POST /api/rag/chat
{
  "query": "Your question",
  "stream": true
}
```
Returns Server-Sent Events (SSE) stream.

### List Providers
```
GET /api/rag/providers
```

## Deployment to Vercel

1. Push to GitHub
2. Import project in Vercel
3. Add environment variables in Vercel dashboard
4. Deploy

### Vercel Environment Variables

Add all variables from `.env.example` in Vercel Project Settings → Environment Variables.

## Project Structure

```
src/
├── app/
│   ├── api/rag/
│   │   ├── ingest/route.ts      # Document ingestion
│   │   ├── search/route.ts      # Vector search
│   │   ├── chat/route.ts        # RAG chat (streaming + non-streaming)
│   │   └── providers/route.ts   # Available providers/models
│   ├── page.tsx                 # Main chat interface
│   └── layout.tsx
├── components/
│   └── ChatInterface.tsx        # React chat component
├── lib/
│   ├── config.ts                # Configuration
│   ├── vector/store.ts          # Vector store abstractions
│   ├── embeddings/provider.ts   # Embedding providers
│   ├── providers/ai.ts          # AI chat providers
│   ├── utils/chunking.ts        # Text chunking utilities
│   └── rag/service.ts           # Main RAG service
```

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
