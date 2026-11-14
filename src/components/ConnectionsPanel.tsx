'use client'

import { useCallback, useEffect, useState } from 'react'

interface OAuthClient {
  clientId: string
  clientName: string
  redirectUris: string[]
  cimd: boolean
  createdAt: number
  lastUsedAt: number | null
}

interface CaptureToken {
  tokenId: string
  label: string
  scope: string
  createdAt: number
}

const MCP_PATH = '/mcp'

function fmtTime(ms: number | null): string {
  if (!ms) return '从未'
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

/**
 * 接入管理 (design §4.5): who is connected to the MCP server, and the tools
 * to disconnect them.
 *
 * Explains the dual-credential model:
 *  - static Bearer (RAG_API_TOKEN) for CLI agents — rotate by changing the
 *    env var on Vercel;
 *  - OAuth 2.1 clients (claude.ai / ChatGPT / Codex / Hermes …) — authorized
 *    ONCE in the browser, then silently renewed with a 30-day rotating
 *    refresh token. That is why reconnecting does not ask for Google again.
 *    Revoke here to force a fresh authorization.
 */
export function ConnectionsPanel() {
  const [clients, setClients] = useState<OAuthClient[]>([])
  const [tokens, setTokens] = useState<CaptureToken[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [confirmRevoke, setConfirmRevoke] = useState<OAuthClient | null>(null)
  const [issuedToken, setIssuedToken] = useState<string | null>(null)
  const [issueForm, setIssueForm] = useState({ sourceId: '', label: '' })
  // useState initializer runs on the client at hydration; SSR renders the
  // fallback and the client value fills in on first paint (no effect needed).
  const [mcpUrl] = useState(() =>
    typeof window !== 'undefined' ? window.location.origin + MCP_PATH : ''
  )

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch('/api/rag/mcp-clients')
      const json = await res.json()
      if (!json.success) throw new Error(json.error || 'load failed')
      setClients(json.data.clients ?? [])
      setTokens(json.data.captureTokens ?? [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'load failed')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => { load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  const revokeClient = async (clientId: string) => {
    setBusy(clientId)
    setError(null)
    try {
      const res = await fetch('/api/rag/mcp-clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'revoke-client', clientId }),
      })
      const json = await res.json()
      if (!json.success) throw new Error(json.error || 'revoke failed')
      setConfirmRevoke(null)
      setNotice('已吊销：该客户端的所有 access/refresh token 立即失效，重连需重新授权。')
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'revoke failed')
    } finally {
      setBusy(null)
    }
  }

  const revokeToken = async (tokenId: string) => {
    setBusy(tokenId)
    setError(null)
    try {
      const res = await fetch('/api/rag/mcp-clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'revoke-capture-token', tokenId }),
      })
      const json = await res.json()
      if (!json.success) throw new Error(json.error || 'revoke failed')
      setNotice('采集 token 已吊销。')
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'revoke failed')
    } finally {
      setBusy(null)
    }
  }

  const issueToken = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy('issue')
    setError(null)
    try {
      const res = await fetch('/api/rag/mcp-clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'issue-capture-token',
          sourceId: issueForm.sourceId.trim().toLowerCase(),
          label: issueForm.label.trim(),
        }),
      })
      const json = await res.json()
      if (!json.success) throw new Error(json.error || JSON.stringify(json.details) || 'issue failed')
      setIssuedToken(json.data.token)
      setIssueForm({ sourceId: '', label: '' })
      await load()
    } catch (e2) {
      setError(e2 instanceof Error ? e2.message : 'issue failed')
    } finally {
      setBusy(null)
    }
  }

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setNotice('已复制到剪贴板')
    } catch {
      setNotice('复制失败，请手动选择复制')
    }
  }

  return (
    <div className="space-y-4">
      {/* MCP URL */}
      <div className="bg-white rounded-lg shadow-lg border border-gray-200 p-4">
        <h2 className="text-xl font-semibold text-gray-800 mb-2">MCP 端点</h2>
        <div className="flex gap-2 items-center">
          <code className="flex-1 text-sm bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 font-mono truncate">{mcpUrl || '…'}</code>
          <button onClick={() => copy(mcpUrl)} className="px-3 py-2 text-sm bg-gray-100 rounded-lg hover:bg-gray-200 shrink-0">复制</button>
        </div>
        <div className="mt-3 text-sm text-gray-600 space-y-1.5">
          <p><b>两种凭证（MCP 一直要求鉴权，未带凭证的请求会被 401 拒绝）：</b></p>
          <p>① <b>静态 Bearer</b>（CLI 类客户端，如 Claude Code / Hermes / Gemini CLI）：请求头带 <code className="text-xs bg-gray-50 px-1 rounded">Authorization: Bearer &lt;RAG_API_TOKEN&gt;</code>。token 即环境变量 <code className="text-xs bg-gray-50 px-1 rounded">RAG_API_TOKEN</code>，在 Vercel 项目 Environment Variables 里查看/轮换（改完重新部署生效）。</p>
          <p>② <b>OAuth 2.1</b>（claude.ai / ChatGPT / Codex 等连接器）：首次连接会弹浏览器授权页——若你浏览器里已登录本网站（owner 会话），授权页<b>不会再要求登录 Google</b>，直接点「批准」即可；之后客户端拿到 30 天滚动刷新的 refresh token，<b>后续重连全部静默续期、不再出现任何登录界面</b>。这就是「感觉没登录就通过了」的原因。</p>
          <p className="text-gray-500 text-xs">想让某个客户端重新走一遍授权？在下面列表里吊销它即可。</p>
        </div>
      </div>

      {/* OAuth clients */}
      <div className="bg-white rounded-lg shadow-lg border border-gray-200 overflow-hidden">
        <div className="p-4 border-b border-gray-200 flex items-center justify-between">
          <h2 className="text-xl font-semibold text-gray-800">已授权的 OAuth 客户端</h2>
          <button onClick={load} className="text-sm text-blue-600 hover:text-blue-800">刷新</button>
        </div>
        {error && <div className="px-4 py-2 bg-red-50 text-red-700 text-sm">{error}</div>}
        {notice && <div className="px-4 py-2 bg-green-50 text-green-700 text-sm">{notice}</div>}
        <div className="divide-y divide-gray-100">
          {loading && <div className="p-6 text-center text-gray-400 text-sm">加载中…</div>}
          {!loading && clients.length === 0 && (
            <div className="p-6 text-center text-gray-400 text-sm">暂无 OAuth 客户端。连接器首次授权后会出现在这里。</div>
          )}
          {!loading && clients.map(c => (
            <div key={c.clientId} className="p-4 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-gray-900">
                  {c.clientName} {c.cimd && <span className="text-xs text-gray-400">(CIMD)</span>}
                </p>
                <p className="text-xs text-gray-500 mt-0.5 truncate">回调: {c.redirectUris.join(', ')}</p>
                <p className="text-xs text-gray-400 mt-0.5">授权于 {fmtTime(c.createdAt)} · 最近使用 {fmtTime(c.lastUsedAt)}</p>
              </div>
              <button
                onClick={() => setConfirmRevoke(c)}
                disabled={busy === c.clientId}
                className="text-xs px-3 py-1.5 text-red-600 border border-red-200 rounded-lg hover:bg-red-50 disabled:opacity-50 shrink-0"
              >
                吊销
              </button>
            </div>
          ))}
        </div>
      </div>

      {/* Capture tokens */}
      <div className="bg-white rounded-lg shadow-lg border border-gray-200 overflow-hidden">
        <div className="p-4 border-b border-gray-200">
          <h2 className="text-xl font-semibold text-gray-800">提示词采集 token（scoped）</h2>
          <p className="text-xs text-gray-500 mt-1">给各机器的 hook 用：只能向指定来源写 prompt-capture，不能读记忆。</p>
        </div>
        {issuedToken && (
          <div className="px-4 py-3 bg-amber-50 border-b border-amber-100">
            <p className="text-xs text-amber-800 mb-1">新 token（只显示这一次，请立即复制保存）：</p>
            <div className="flex gap-2 items-center">
              <code className="flex-1 text-xs bg-white border border-amber-200 rounded px-2 py-1.5 font-mono break-all">{issuedToken}</code>
              <button onClick={() => copy(issuedToken)} className="px-3 py-1.5 text-xs bg-amber-200 rounded hover:bg-amber-300 shrink-0">复制</button>
            </div>
          </div>
        )}
        <div className="divide-y divide-gray-100">
          {tokens.length === 0 && <div className="p-4 text-center text-gray-400 text-sm">暂无采集 token。</div>}
          {tokens.map(t => (
            <div key={t.tokenId} className="p-4 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-gray-900">{t.label}</p>
                <p className="text-xs text-gray-500 mt-0.5">scope: {t.scope} · 签发于 {fmtTime(t.createdAt)}</p>
              </div>
              <button
                onClick={() => revokeToken(t.tokenId)}
                disabled={busy === t.tokenId}
                className="text-xs px-3 py-1.5 text-red-600 border border-red-200 rounded-lg hover:bg-red-50 disabled:opacity-50 shrink-0"
              >
                吊销
              </button>
            </div>
          ))}
        </div>
        <form onSubmit={issueToken} className="px-4 py-3 border-t border-gray-200 bg-gray-50 flex flex-wrap gap-2">
          <input
            type="text"
            value={issueForm.sourceId}
            onChange={e => setIssueForm(f => ({ ...f, sourceId: e.target.value }))}
            placeholder="来源，如 claude-code"
            className="w-40 px-3 py-2 text-sm border border-gray-300 rounded-lg"
            required
            pattern="[a-z][a-z0-9-]{0,63}"
            title="小写字母开头，可含数字和连字符"
          />
          <input
            type="text"
            value={issueForm.label}
            onChange={e => setIssueForm(f => ({ ...f, label: e.target.value }))}
            placeholder="标签，如 MacBook"
            className="flex-1 min-w-32 px-3 py-2 text-sm border border-gray-300 rounded-lg"
            required
          />
          <button
            type="submit"
            disabled={busy === 'issue' || !issueForm.sourceId.trim() || !issueForm.label.trim()}
            className="px-4 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50"
          >
            签发
          </button>
        </form>
      </div>

      {confirmRevoke && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-sm w-full p-6">
            <h3 className="text-lg font-semibold text-gray-900 mb-2">吊销「{confirmRevoke.clientName}」？</h3>
            <p className="text-sm text-gray-600 mb-4">
              该客户端的 access token 和 refresh token 将立即全部失效，它必须重新走一次浏览器授权才能再连接。
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setConfirmRevoke(null)} className="px-4 py-2 text-sm bg-gray-100 rounded-lg">取消</button>
              <button
                onClick={() => revokeClient(confirmRevoke.clientId)}
                disabled={busy === confirmRevoke.clientId}
                className="px-4 py-2 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
              >
                吊销
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
