'use client'

import { useState, useRef, useEffect } from 'react'

interface Message {
  role: 'user' | 'assistant'
  content: string
  /** Jev decision audit for this answer (design v5 §17, P7d). */
  jevAudit?: string
}

/** Audit returned by /api/rag/chat when the Jev layer was requested. */
interface ChatJevAudit {
  j1?: { status: string; reason?: string; decisions: string[]; retriedWithoutNarrowing?: boolean }
  j2?: {
    status: string
    reason?: string
    answerable?: number
    sufficient?: boolean
    kept?: number
    dropped?: number
    gray?: number
    shortCircuited?: boolean
  }
}

type ProviderName = 'openai' | 'anthropic' | 'google' | 'minimax' | 'nous'

// Display labels for the provider dropdown.
const PROVIDER_LABELS: Record<ProviderName, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  minimax: 'MiniMax',
  nous: 'Nous / Hermes',
}
const PROVIDER_ORDER: ProviderName[] = ['openai', 'anthropic', 'google', 'minimax', 'nous']

const PROVIDER_STORAGE_KEY = 'ragmcp.provider'
const STORAGE_SECRET_NAME = 'ragmcp.credential'
const JEV_KEY_STORAGE_NAME = 'ragmcp.jev.credential'
const JEV_ON_STORAGE_KEY = 'ragmcp.jev.on'

function formatJevAudit(a: ChatJevAudit): string {
  const parts: string[] = []
  if (a.j1) {
    if (a.j1.status === 'skipped') parts.push(`J1 分类：跳过（${a.j1.reason ?? '不可用'}）`)
    else parts.push('J1 分类：' + (a.j1.decisions.length > 0 ? a.j1.decisions.join('；') : '无需收窄'))
    if (a.j1.retriedWithoutNarrowing) parts.push('J1 收窄后结果为空 → 已自动去掉条件重搜（防分类误伤）')
  }
  if (a.j2) {
    if (a.j2.status === 'skipped') parts.push(`J2 把关：跳过（${a.j2.reason ?? '不可用'}）`)
    else {
      parts.push(`J2 把关：可答性 ${(a.j2.answerable ?? 0).toFixed(2)}${a.j2.sufficient ? '（足够）' : '（不足 → 已跳过生成模型）'}；保留 ${a.j2.kept ?? 0} / 剔除 ${a.j2.dropped ?? 0} / 灰区 ${a.j2.gray ?? 0}`)
    }
  }
  return parts.length > 0 ? parts.join('\n') : ''
}

// sessionStorage is only available in the browser; guard for SSR/prerender.
function readStored(key: string): string | null {
  if (typeof window === 'undefined') return null
  return window.sessionStorage.getItem(key)
}

export function ChatInterface() {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [provider, setProvider] = useState<ProviderName>(() => {
    const stored = readStored(PROVIDER_STORAGE_KEY)
    // Tolerate a stale stored value (e.g. the legacy 'hermes' name).
    if (stored === 'hermes') return 'nous'
    if (stored && PROVIDER_ORDER.includes(stored as ProviderName)) return stored as ProviderName
    return 'openai'
  })
  const [apiKey, setApiKey] = useState(() => readStored(STORAGE_SECRET_NAME) ?? '')
  const [showKeyInput, setShowKeyInput] = useState(false)
  // Jev decision layer (design v5 §17): opt-in, tab-local key, default OFF.
  const [jevKey, setJevKey] = useState(() => readStored(JEV_KEY_STORAGE_NAME) ?? '')
  const [jevOn, setJevOn] = useState(() => readStored(JEV_ON_STORAGE_KEY) === '1')
  const [showJevPanel, setShowJevPanel] = useState(false)
  const messagesEndRef = useRef<HTMLDivElement>(null)

  const handleProviderChange = (value: ProviderName) => {
    setProvider(value)
    sessionStorage.setItem(PROVIDER_STORAGE_KEY, value)
  }

  const handleApiKeyChange = (value: string) => {
    setApiKey(value)
    sessionStorage.setItem(STORAGE_SECRET_NAME, value)
  }

  const handleJevKeyChange = (value: string) => {
    setJevKey(value)
    sessionStorage.setItem(JEV_KEY_STORAGE_NAME, value)
  }

  const handleJevToggle = (on: boolean) => {
    setJevOn(on)
    sessionStorage.setItem(JEV_ON_STORAGE_KEY, on ? '1' : '0')
  }

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }

  useEffect(() => {
    scrollToBottom()
  }, [messages])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!input.trim() || isLoading) return

    if (!apiKey.trim()) {
      setShowKeyInput(true)
      setMessages(prev => [...prev, {
        role: 'assistant',
        content: 'Please set your AI provider API key first (⚙ button above). The key is kept in this browser tab only.',
      }])
      return
    }

    const userMessage = input
    setInput('')
    setIsLoading(true)

    setMessages(prev => [...prev, { role: 'user', content: userMessage }])

    try {
      const response = await fetch('/api/rag/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: userMessage,
          conversationHistory: messages.map(m => ({ role: m.role, content: m.content })),
          stream: false,
          credentials: { provider, apiKey },
          ...(jevOn && jevKey.trim() ? { jev: { apiKey: jevKey.trim() } } : {}),
        }),
      })

      const data = await response.json()

      if (data.success) {
        const audit = data.data?.jev ? formatJevAudit(data.data.jev) : ''
        setMessages(prev => [...prev, { role: 'assistant', content: data.data.content, jevAudit: audit || undefined }])
      } else {
        const hint = typeof data.hint === 'string' ? `\n\n提示: ${data.hint}` : ''
        setMessages(prev => [...prev, { role: 'assistant', content: `Error: ${data.error}${hint}` }])
      }
    } catch {
      setMessages(prev => [...prev, { role: 'assistant', content: 'Failed to get response. Please try again.' }])
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="flex flex-col h-[600px] bg-white rounded-lg shadow-lg border border-gray-200 overflow-hidden">
      {/* Header */}
      <div className="p-4 border-b border-gray-200 flex items-center justify-between gap-2">
        <h2 className="text-xl font-semibold text-gray-800">RAG Chat</h2>
        <div className="flex items-center gap-2">
          <select
            value={provider}
            onChange={e => handleProviderChange(e.target.value as ProviderName)}
            className="text-sm border border-gray-300 rounded-lg px-2 py-1 bg-white"
            aria-label="AI provider"
          >
            {PROVIDER_ORDER.map(name => (
              <option key={name} value={name}>
                {PROVIDER_LABELS[name]}
              </option>
            ))}
          </select>
          <button
            onClick={() => setShowJevPanel(!showJevPanel)}
            className={`text-sm px-2 py-1 rounded ${jevOn && jevKey ? 'text-purple-700 bg-purple-50 hover:bg-purple-100' : 'text-gray-500 hover:text-gray-700'}`}
            title="Jev 判定层（分类查找 + 证据把关）"
          >
            {jevOn && jevKey ? '🧭 Jev 开' : '🧭 Jev'}
          </button>
          <button
            onClick={() => setShowKeyInput(!showKeyInput)}
            className="text-sm text-blue-600 hover:text-blue-800 px-2 py-1"
            title="Set API key"
          >
            {apiKey ? '🔑 Key set' : '⚙ Set key'}
          </button>
        </div>
      </div>

      {/* API key input (browser-tab-local only) */}
      {showKeyInput && (
        <div className="px-4 py-3 border-b border-gray-200 bg-gray-50">
          <label className="block text-sm text-gray-600 mb-1">
            {provider} API key — stored only in this browser tab (sessionStorage), sent with each chat request:
          </label>
          <input
            type="password"
            value={apiKey}
            onChange={e => handleApiKeyChange(e.target.value)}
            placeholder="sk-..."
            className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            autoComplete="off"
          />
        </div>
      )}

      {/* Jev panel (design v5 §17, P7d): opt-in classification + evidence gating */}
      {showJevPanel && (
        <div className="px-4 py-3 border-b border-gray-200 bg-purple-50/50">
          <div className="flex items-center justify-between mb-1">
            <label className="text-sm text-gray-700 font-medium">Jev 判定层（TypeSafe AI）</label>
            <label className="flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer">
              <input
                type="checkbox"
                checked={jevOn}
                onChange={e => handleJevToggle(e.target.checked)}
                className="accent-purple-600"
              />
              启用
            </label>
          </div>
          <p className="text-xs text-gray-500 mb-2">
            启用后：提问先由 Jev 做<b>分类收窄</b>（来源/摘要偏好/时近性，选错会自动回退），召回结果再由 Jev <b>把关证据</b>；证据不足时直接回答「记忆库中没有」而不调用生成模型。默认关闭；关闭时行为与原来完全一致。
          </p>
          <p className="text-xs text-amber-700 mb-2">
            ⚠️ 启用 Jev 会把<b>提问和候选记忆正文</b>发送给第三方 api.typesafe.ai（发送前自动脱敏密钥）。key 只存当前标签页、随请求发送、服务端不保存。
          </p>
          <input
            type="password"
            value={jevKey}
            onChange={e => handleJevKeyChange(e.target.value)}
            placeholder="TypeSafe API key（api.typesafe.ai 申请）"
            className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-purple-500 bg-white"
            autoComplete="off"
          />
        </div>
      )}

      {/* Messages */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {messages.map((message, index) => (
          <div
            key={index}
            className={`flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}
          >
            <div
              className={`max-w-[70%] px-4 py-2 rounded-2xl ${
                message.role === 'user'
                  ? 'bg-blue-600 text-white rounded-br-none'
                  : 'bg-gray-100 text-gray-800 rounded-bl-none'
              }`}
            >
              <p className="whitespace-pre-wrap">{message.content}</p>
              {message.jevAudit && (
                <p className="whitespace-pre-wrap mt-2 pt-2 border-t border-gray-200 text-xs text-purple-700/80 font-mono leading-relaxed">
                  🧭 {message.jevAudit}
                </p>
              )}
            </div>
          </div>
        ))}
        {isLoading && (
          <div className="flex justify-start">
            <div className="bg-gray-100 text-gray-800 px-4 py-2 rounded-2xl rounded-bl-none animate-pulse">
              Thinking…
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Input */}
      <form onSubmit={handleSubmit} className="p-4 border-t border-gray-200">
        <div className="flex gap-2">
          <input
            type="text"
            value={input}
            onChange={e => setInput(e.target.value)}
            placeholder="Ask a question..."
            className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            disabled={isLoading}
          />
          <button
            type="submit"
            disabled={isLoading || !input.trim()}
            className="px-6 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            Send
          </button>
        </div>
      </form>
    </div>
  )
}
