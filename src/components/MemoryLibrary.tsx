'use client'

import { useCallback, useEffect, useState } from 'react'

interface MemoryItem {
  id: string
  content: string
  metadata: Record<string, unknown>
}

interface DocDetail {
  vectorId: string
  documentId: string | null
  source: string | null
  kind: string | null
  role: string | null
  tsFrom: number | null
  tsTo: number | null
  chunkCount: number
  content: string
}

interface SearchHit {
  id: string
  content: string
  score: number
  metadata: Record<string, unknown>
}

const PAGE_SIZE = 20

function fmtDate(ts: unknown): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '—'
  return new Date(ts).toISOString().slice(0, 10)
}

function sourceOf(m: Record<string, unknown>): string {
  return typeof m?.source === 'string' ? m.source : '—'
}

export function MemoryLibrary() {
  const [tab, setTab] = useState<'browse' | 'search'>('browse')

  // browse state — pageCursors[i] is the cursor that fetches page i
  // (page 0 = ''), so back/forward is just push/pop on this array.
  const [items, setItems] = useState<MemoryItem[]>([])
  const [nextCursor, setNextCursor] = useState('')
  const [pageCursors, setPageCursors] = useState<string[]>([''])
  const [total, setTotal] = useState<number | null>(null)
  const [prefix, setPrefix] = useState('')

  // search state
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // edit modal
  const [editing, setEditing] = useState<DocDetail | null>(null)
  const [editText, setEditText] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  const loadPage = useCallback(async (cur: string, pfx: string) => {
    setLoading(true)
    setError(null)
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) })
      if (cur) params.set('cursor', cur)
      if (pfx) params.set('prefix', pfx)
      const res = await fetch(`/api/rag/memories?${params}`)
      const json = await res.json()
      if (!json.success) throw new Error(json.error || 'load failed')
      setItems(json.data.items ?? [])
      setNextCursor(json.data.nextCursor ?? '')
      setTotal(json.data.total ?? null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'load failed')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    // Defer the initial fetch off the effect body (avoids synchronous setState
    // in effect; react-hooks/set-state-in-effect).
    const t = setTimeout(() => { loadPage('', '') }, 0)
    return () => clearTimeout(t)
  }, [loadPage])

  const resetToFirstPage = (pfx: string) => {
    setPageCursors([''])
    loadPage('', pfx)
  }
  const nextPage = () => {
    if (!nextCursor) return
    setPageCursors(s => [...s, nextCursor])
    loadPage(nextCursor, prefix)
  }
  const prevPage = () => {
    if (pageCursors.length <= 1) return
    const stack = pageCursors.slice(0, -1)
    setPageCursors(stack)
    loadPage(stack[stack.length - 1], prefix)
  }

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!query.trim()) return
    setLoading(true)
    setError(null)
    try {
      const res = await fetch('/api/rag/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: query.trim(), topK: 20 }),
      })
      const json = await res.json()
      if (!json.success) throw new Error(json.error || 'search failed')
      setHits(json.data ?? [])
    } catch (e2) {
      setError(e2 instanceof Error ? e2.message : 'search failed')
    } finally {
      setLoading(false)
    }
  }

  const openEdit = async (vectorId: string) => {
    setError(null)
    try {
      const res = await fetch(`/api/rag/memories/document?vectorId=${encodeURIComponent(vectorId)}`)
      const json = await res.json()
      if (!json.success) throw new Error(json.error || 'load failed')
      setEditing(json.data as DocDetail)
      setEditText(json.data.content ?? '')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'load failed')
    }
  }

  const saveEdit = async () => {
    if (!editing) return
    setSaving(true)
    setError(null)
    try {
      const res = await fetch('/api/rag/memories/document', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vectorId: editing.vectorId, content: editText }),
      })
      const json = await res.json()
      if (!json.success) throw new Error(json.error || 'save failed')
      setEditing(null)
      // refresh current view
      if (tab === 'browse') loadPage(pageCursors[pageCursors.length - 1], prefix)
      else void runSearch({ preventDefault: () => {} } as React.FormEvent)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'save failed')
    } finally {
      setSaving(false)
    }
  }

  const deleteDoc = async (vectorId: string) => {
    setError(null)
    try {
      // derive documentId from the vector id for the delete endpoint
      const res0 = await fetch(`/api/rag/memories/document?vectorId=${encodeURIComponent(vectorId)}`)
      const j0 = await res0.json()
      const docId = j0?.data?.documentId
      if (!docId) throw new Error('cannot resolve documentId')
      const res = await fetch(`/api/rag/memories?documentId=${encodeURIComponent(docId)}`, { method: 'DELETE' })
      const json = await res.json()
      if (!json.success) throw new Error(json.error || 'delete failed')
      setConfirmDelete(null)
      setItems(prev => prev.filter(it => !(it.metadata?.documentId === docId)))
      setHits(prev => prev.filter(h => !(h.metadata?.documentId === docId)))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'delete failed')
    }
  }

  const rows: Array<{ id: string; content: string; metadata: Record<string, unknown>; score?: number }> =
    tab === 'browse' ? items : hits

  return (
    <div className="bg-white rounded-lg shadow-lg border border-gray-200 overflow-hidden">
      <div className="p-4 border-b border-gray-200 flex items-center justify-between gap-2 flex-wrap">
        <h2 className="text-xl font-semibold text-gray-800">记忆库</h2>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setTab('browse')}
            className={`text-sm px-3 py-1 rounded-lg ${tab === 'browse' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700'}`}
          >
            一览
          </button>
          <button
            onClick={() => setTab('search')}
            className={`text-sm px-3 py-1 rounded-lg ${tab === 'search' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700'}`}
          >
            查询
          </button>
          {total != null && <span className="text-xs text-gray-500 ml-2">{total} 条向量</span>}
        </div>
      </div>

      {tab === 'browse' && (
        <div className="px-4 py-3 border-b border-gray-200 bg-gray-50 flex gap-2 items-center">
          <input
            type="text"
            value={prefix}
            onChange={e => setPrefix(e.target.value)}
            placeholder="按来源前缀过滤，如 chatgpt:"
            className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <button onClick={() => resetToFirstPage(prefix)} className="px-4 py-2 text-sm bg-gray-200 rounded-lg hover:bg-gray-300">
            过滤
          </button>
          <button
            onClick={() => { setPrefix(''); resetToFirstPage('') }}
            className="px-4 py-2 text-sm bg-gray-200 rounded-lg hover:bg-gray-300"
          >
            重置
          </button>
        </div>
      )}

      {tab === 'search' && (
        <form onSubmit={runSearch} className="px-4 py-3 border-b border-gray-200 bg-gray-50 flex gap-2">
          <input
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="语义搜索记忆内容…"
            className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <button type="submit" className="px-4 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700">
            搜索
          </button>
        </form>
      )}

      {error && <div className="px-4 py-2 bg-red-50 text-red-700 text-sm">{error}</div>}

      <div className="max-h-[480px] overflow-y-auto divide-y divide-gray-100">
        {loading && <div className="p-6 text-center text-gray-400 text-sm">加载中…</div>}
        {!loading && rows.length === 0 && (
          <div className="p-6 text-center text-gray-400 text-sm">
            {tab === 'browse' ? '暂无记忆' : '没有匹配的记忆'}
          </div>
        )}
        {!loading && rows.map(row => (
          <div key={row.id} className="p-4 hover:bg-gray-50">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm text-gray-800 whitespace-pre-wrap break-words line-clamp-3">{row.content}</p>
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-500">
                  <span>来源: {sourceOf(row.metadata)}</span>
                  <span>日期: {fmtDate(row.metadata?.tsFrom)}</span>
                  {row.metadata?.kind === 'summary' && <span className="text-purple-600">摘要</span>}
                  {typeof row.score === 'number' && <span>相关度: {row.score.toFixed(3)}</span>}
                  <span className="font-mono text-[10px] text-gray-400">{row.id}</span>
                </div>
              </div>
              <div className="flex gap-1 shrink-0">
                <button
                  onClick={() => openEdit(row.id)}
                  className="text-xs px-2 py-1 text-blue-600 hover:bg-blue-50 rounded"
                >
                  编辑
                </button>
                <button
                  onClick={() => setConfirmDelete(row.id)}
                  className="text-xs px-2 py-1 text-red-600 hover:bg-red-50 rounded"
                >
                  删除
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>

      {tab === 'browse' && (
        <div className="px-4 py-3 border-t border-gray-200 flex items-center justify-between text-sm">
          <button
            onClick={prevPage}
            disabled={pageCursors.length <= 1 || loading}
            className="px-3 py-1 bg-gray-100 rounded disabled:opacity-40"
          >
            上一页
          </button>
          <button
            onClick={nextPage}
            disabled={!nextCursor || loading}
            className="px-3 py-1 bg-gray-100 rounded disabled:opacity-40"
          >
            下一页
          </button>
        </div>
      )}

      {confirmDelete && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-sm w-full p-6">
            <h3 className="text-lg font-semibold text-gray-900 mb-2">删除这条记忆？</h3>
            <p className="text-sm text-gray-600 mb-4 break-all font-mono">{confirmDelete}</p>
            <p className="text-sm text-gray-500 mb-4">该文档的所有分块都会被删除，且无法通过界面恢复。删除后会记录墓碑，自动导入不会把它重新导回；如需彻底回滚请使用压缩归档或转存 restore。</p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setConfirmDelete(null)} className="px-4 py-2 text-sm bg-gray-100 rounded-lg">
                取消
              </button>
              <button
                onClick={() => deleteDoc(confirmDelete)}
                className="px-4 py-2 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      )}

      {editing && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-2xl w-full p-6 max-h-[90vh] overflow-y-auto">
            <h3 className="text-lg font-semibold text-gray-900 mb-1">编辑记忆内容</h3>
            <div className="text-xs text-gray-500 mb-3 flex flex-wrap gap-x-3">
              <span>来源: {editing.source ?? '—'}</span>
              <span>分块: {editing.chunkCount}</span>
              {editing.kind === 'summary' && <span className="text-purple-600">压缩摘要</span>}
            </div>
            <textarea
              value={editText}
              onChange={e => setEditText(e.target.value)}
              rows={14}
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
            />
            <p className="text-xs text-gray-400 mt-1 mb-4">
              保存后会重新切分并重建向量（原文完整保留）；内容中的密钥会被自动脱敏。
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setEditing(null)} className="px-4 py-2 text-sm bg-gray-100 rounded-lg">
                取消
              </button>
              <button
                onClick={saveEdit}
                disabled={saving || !editText.trim()}
                className="px-4 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50"
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
