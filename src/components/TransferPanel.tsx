'use client'

import { useCallback, useEffect, useState } from 'react'

interface Schedule {
  type: 'daily' | 'interval'
  at?: string
  hours?: number
  tz?: string
}

interface SourceSchedule {
  sourceId: string
  enabled: boolean
  schedule: Schedule | null
  rangeMode: 'incremental' | 'explicit' | 'rollingWindow'
  rollingDays: number
  capturePrompts: boolean
  watermark: number | null
  lastSuccessRunAt: number | null
  lastCaptureAt: number | null
  captureCount: number
  due: { dueSince: number; suggestedRange: { from: number; to: number } } | null
}

/**
 * Auto-import control panel (user requirement 2026-11-14: the on/off switch
 * must also exist in the UI). Auto-import is OFF by default for every source;
 * this panel wraps PUT/GET /api/rag/transfers/schedule.
 */
export function TransferPanel() {
  const [schedules, setSchedules] = useState<SourceSchedule[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [newSource, setNewSource] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch('/api/rag/transfers/schedule')
      const json = await res.json()
      if (!json.success) throw new Error(json.error || 'load failed')
      setSchedules(json.data.schedules ?? [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'load failed')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    // Defer the initial fetch off the effect body (react-hooks/set-state-in-effect).
    const t = setTimeout(() => { load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  const put = async (sourceId: string, patch: Partial<SourceSchedule>) => {
    setBusy(sourceId)
    setError(null)
    try {
      const cur = schedules.find(s => s.sourceId === sourceId)
      const body = {
        sourceId,
        enabled: patch.enabled ?? cur?.enabled ?? false,
        schedule: 'schedule' in patch ? patch.schedule : cur?.schedule ?? null,
        rangeMode: patch.rangeMode ?? cur?.rangeMode ?? 'incremental',
        rollingDays: patch.rollingDays ?? cur?.rollingDays ?? 7,
        capturePrompts: patch.capturePrompts ?? cur?.capturePrompts ?? false,
      }
      const res = await fetch('/api/rag/transfers/schedule', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = await res.json()
      if (!json.success) throw new Error(json.error || JSON.stringify(json.details) || 'update failed')
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'update failed')
    } finally {
      setBusy(null)
    }
  }

  const addSource = (e: React.FormEvent) => {
    e.preventDefault()
    const id = newSource.trim().toLowerCase()
    if (!id) return
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) {
      setError('来源名必须是 ^[a-z][a-z0-9-]{0,63}$（小写字母开头，不含冒号）')
      return
    }
    setNewSource('')
    // PUT with defaults = registered but auto-import OFF (default-off policy)
    put(id, { enabled: false, schedule: null, capturePrompts: false })
  }

  const fmtSchedule = (s: Schedule | null): string => {
    if (!s) return '未设置'
    if (s.type === 'daily') return `每天 ${s.at}（${s.tz || 'Asia/Shanghai'}）`
    return `每 ${s.hours} 小时`
  }

  return (
    <div className="bg-white rounded-lg shadow-lg border border-gray-200 overflow-hidden">
      <div className="p-4 border-b border-gray-200 flex items-center justify-between gap-2">
        <h2 className="text-xl font-semibold text-gray-800">自动导入开关</h2>
        <span className="text-xs text-gray-500">默认全部关闭；打开后到期来源由 agent/CLI 推送</span>
      </div>

      {error && <div className="px-4 py-2 bg-red-50 text-red-700 text-sm">{error}</div>}

      <div className="divide-y divide-gray-100">
        {loading && <div className="p-6 text-center text-gray-400 text-sm">加载中…</div>}
        {!loading && schedules.length === 0 && (
          <div className="p-6 text-center text-gray-400 text-sm">
            还没有配置过来源。添加来源后自动导入保持关闭，直到你显式打开。
          </div>
        )}
        {!loading && schedules.map(s => (
          <div key={s.sourceId} className="p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-gray-900 truncate">
                  {s.sourceId}
                  {s.due && <span className="ml-2 text-xs text-amber-600">• 到期待同步</span>}
                </p>
                <p className="text-xs text-gray-500 mt-0.5">
                  调度: {fmtSchedule(s.schedule)} · 区间: {s.rangeMode}
                  {s.rangeMode === 'rollingWindow' ? `(${s.rollingDays}天)` : ''} · 采集: {s.capturePrompts ? '开' : '关'}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {/* master auto-import toggle */}
                <label className="flex items-center gap-1.5 cursor-pointer select-none" title="自动导入总开关">
                  <span className="text-xs text-gray-500">自动导入</span>
                  <button
                    role="switch"
                    aria-checked={s.enabled}
                    aria-label={`自动导入开关 ${s.sourceId}`}
                    disabled={busy === s.sourceId}
                    onClick={() => put(s.sourceId, { enabled: !s.enabled })}
                    className={`relative w-10 h-5 rounded-full transition-colors disabled:opacity-50 ${s.enabled ? 'bg-blue-600' : 'bg-gray-300'}`}
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${s.enabled ? 'translate-x-5' : ''}`}
                    />
                  </button>
                </label>
                <button
                  onClick={() => setExpanded(expanded === s.sourceId ? null : s.sourceId)}
                  className="text-xs px-2 py-1 text-blue-600 hover:bg-blue-50 rounded"
                >
                  {expanded === s.sourceId ? '收起' : '配置'}
                </button>
              </div>
            </div>

            {expanded === s.sourceId && (
              <div className="mt-3 pt-3 border-t border-gray-100 grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs text-gray-600 mb-1">调度类型</label>
                  <select
                    value={s.schedule?.type ?? 'none'}
                    disabled={busy === s.sourceId}
                    onChange={e => {
                      const t = e.target.value
                      if (t === 'none') put(s.sourceId, { schedule: null })
                      else if (t === 'daily') put(s.sourceId, { schedule: { type: 'daily', at: '03:00', tz: 'Asia/Shanghai' }, enabled: true })
                      else put(s.sourceId, { schedule: { type: 'interval', hours: 6 }, enabled: true })
                    }}
                    className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5 bg-white"
                  >
                    <option value="none">不调度</option>
                    <option value="daily">每天定点</option>
                    <option value="interval">按小时间隔</option>
                  </select>
                </div>
                {s.schedule?.type === 'daily' && (
                  <div>
                    <label className="block text-xs text-gray-600 mb-1">每天时间（HH:mm，上海时区）</label>
                    <input
                      type="time"
                      defaultValue={s.schedule.at}
                      disabled={busy === s.sourceId}
                      onBlur={e => {
                        if (e.target.value && e.target.value !== s.schedule?.at) {
                          put(s.sourceId, { schedule: { type: 'daily', at: e.target.value, tz: s.schedule?.tz || 'Asia/Shanghai' } })
                        }
                      }}
                      className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5"
                    />
                  </div>
                )}
                {s.schedule?.type === 'interval' && (
                  <div>
                    <label className="block text-xs text-gray-600 mb-1">间隔小时数（1–168）</label>
                    <input
                      type="number"
                      min={1}
                      max={168}
                      defaultValue={s.schedule.hours}
                      disabled={busy === s.sourceId}
                      onBlur={e => {
                        const h = parseInt(e.target.value, 10)
                        if (h >= 1 && h <= 168 && h !== s.schedule?.hours) {
                          put(s.sourceId, { schedule: { type: 'interval', hours: h } })
                        }
                      }}
                      className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5"
                    />
                  </div>
                )}
                <div>
                  <label className="block text-xs text-gray-600 mb-1">同步区间模式</label>
                  <select
                    value={s.rangeMode}
                    disabled={busy === s.sourceId}
                    onChange={e => put(s.sourceId, { rangeMode: e.target.value as SourceSchedule['rangeMode'] })}
                    className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5 bg-white"
                  >
                    <option value="incremental">增量（水位线起）</option>
                    <option value="rollingWindow">滚动窗口</option>
                    <option value="explicit">精确区间</option>
                  </select>
                </div>
                {s.rangeMode === 'rollingWindow' && (
                  <div>
                    <label className="block text-xs text-gray-600 mb-1">窗口天数</label>
                    <input
                      type="number"
                      min={1}
                      max={3650}
                      defaultValue={s.rollingDays}
                      disabled={busy === s.sourceId}
                      onBlur={e => {
                        const d = parseInt(e.target.value, 10)
                        if (d >= 1 && d <= 3650 && d !== s.rollingDays) put(s.sourceId, { rollingDays: d })
                      }}
                      className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5"
                    />
                  </div>
                )}
                <div className="sm:col-span-2 flex items-center justify-between">
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <span className="text-xs text-gray-600">提示词采集（把该来源的用户提示词也存为记忆）</span>
                    <button
                      role="switch"
                      aria-checked={s.capturePrompts}
                      aria-label={`提示词采集开关 ${s.sourceId}`}
                      disabled={busy === s.sourceId}
                      onClick={() => put(s.sourceId, { capturePrompts: !s.capturePrompts })}
                      className={`relative w-10 h-5 rounded-full transition-colors disabled:opacity-50 ${s.capturePrompts ? 'bg-blue-600' : 'bg-gray-300'}`}
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${s.capturePrompts ? 'translate-x-5' : ''}`}
                      />
                    </button>
                  </label>
                  <p className="text-[11px] text-gray-400">
                    水位线: {s.watermark ? new Date(s.watermark).toLocaleString() : '—'} · 已采集 {s.captureCount} 条
                  </p>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      <form onSubmit={addSource} className="px-4 py-3 border-t border-gray-200 bg-gray-50 flex gap-2">
        <input
          type="text"
          value={newSource}
          onChange={e => setNewSource(e.target.value)}
          placeholder="添加来源，如 chatgpt / claude / codex / minimax / hermes"
          className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <button type="submit" className="px-4 py-2 text-sm bg-gray-200 rounded-lg hover:bg-gray-300">
          添加（默认关）
        </button>
      </form>
    </div>
  )
}
