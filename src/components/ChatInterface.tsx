'use client'

import { useState, useRef, useEffect } from 'react'

interface Message {
  role: 'user' | 'assistant'
  content: string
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
  const messagesEndRef = useRef<HTMLDivElement>(null)

  const handleProviderChange = (value: ProviderName) => {
    setProvider(value)
    sessionStorage.setItem(PROVIDER_STORAGE_KEY, value)
  }

  const handleApiKeyChange = (value: string) => {
    setApiKey(value)
    sessionStorage.setItem(STORAGE_SECRET_NAME, value)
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
        }),
      })

      const data = await response.json()

      if (data.success) {
        setMessages(prev => [...prev, { role: 'assistant', content: data.data.content }])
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
