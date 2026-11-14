#!/usr/bin/env node
/**
 * transfer-schedule.mjs — control per-source auto-transfer (design §6.3).
 *
 * Auto-import is OFF by default for every source (enabled=false, no
 * schedule, capturePrompts=false). This CLI is the "command to turn it on"
 * (user requirement 2026-11-14), wrapping PUT/GET/DELETE
 * /api/rag/transfers/schedule and GET /api/rag/transfers/pending.
 *
 * Usage:
 *   node scripts/transfer-schedule.mjs --list
 *   node scripts/transfer-schedule.mjs --source chatgpt --enable --daily 03:00 [--tz Asia/Shanghai]
 *   node scripts/transfer-schedule.mjs --source chatgpt --enable --every-hours 6
 *   node scripts/transfer-schedule.mjs --source chatgpt --disable
 *   node scripts/transfer-schedule.mjs --source chatgpt --capture on|off
 *   node scripts/transfer-schedule.mjs --source chatgpt --range-mode incremental|rollingWindow|explicit [--rolling-days 7]
 *   node scripts/transfer-schedule.mjs --pending
 *
 * Environment:
 *   RAG_BASE_URL   default https://vercel-rag-gateway.vercel.app
 *   RAG_API_TOKEN  owner API token (required)
 */

const args = process.argv.slice(2);
function arg(name, def = undefined) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return def;
  if (i + 1 < args.length && !args[i + 1].startsWith('--')) return args[i + 1];
  return 'true';
}
const hasFlag = name => args.includes(`--${name}`);

const BASE = (process.env.RAG_BASE_URL || 'https://vercel-rag-gateway.vercel.app').replace(/\/$/, '');
const TOKEN = process.env.RAG_API_TOKEN;
if (!TOKEN) {
  console.error('RAG_API_TOKEN env var is required');
  process.exit(1);
}

const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

async function get(path) {
  const res = await fetch(`${BASE}${path}`, { headers: auth });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data.data;
}

async function put(path, body) {
  const res = await fetch(`${BASE}${path}`, { method: 'PUT', headers: auth, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || JSON.stringify(data?.details) || `HTTP ${res.status}`);
  return data.data;
}

async function del(path) {
  const res = await fetch(`${BASE}${path}`, { method: 'DELETE', headers: auth });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data.data;
}

function fmtSchedule(s) {
  if (!s) return 'none';
  if (s.type === 'daily') return `daily ${s.at} (${s.tz || 'Asia/Shanghai'})`;
  return `every ${s.hours}h`;
}

async function showList() {
  const { schedules } = await get('/api/rag/transfers/schedule');
  if (schedules.length === 0) {
    console.log('No sources configured yet. Auto-import is OFF by default for every source.');
    return;
  }
  for (const s of schedules) {
    const due = s.due ? `DUE since ${new Date(s.due.dueSince).toISOString()}` : 'not due';
    console.log(
      `${s.sourceId.padEnd(20)} auto=${s.enabled ? 'ON ' : 'off'} schedule=${fmtSchedule(s.schedule).padEnd(28)} ` +
      `range=${(s.rangeMode + (s.rangeMode === 'rollingWindow' ? `(${s.rollingDays}d)` : '')).padEnd(20)} ` +
      `capture=${s.capturePrompts ? 'ON' : 'off'} ${due}`
    );
  }
}

async function main() {
  if (hasFlag('list')) return showList();

  if (hasFlag('pending')) {
    const { pending } = await get('/api/rag/transfers/pending');
    if (pending.length === 0) console.log('Nothing due (auto-import is off or schedules not reached).');
    for (const p of pending) {
      console.log(`${p.sourceId}: due since ${new Date(p.dueSince).toISOString()}, suggested range ${p.suggestedRange.from}..${p.suggestedRange.to}`);
    }
    return;
  }

  const source = arg('source');
  if (!source) {
    console.error('usage: --list | --pending | --source <id> [--enable|--disable] [--daily HH:MM|--every-hours N] [--capture on|off] [--range-mode M] [--rolling-days N] [--tz TZ]');
    process.exit(1);
  }

  // Validate local args BEFORE any network call (fail fast).
  const daily = arg('daily');
  const everyHours = arg('every-hours');
  if (daily && everyHours) throw new Error('--daily and --every-hours are mutually exclusive');
  if (daily && !/^([01]\d|2[0-3]):[0-5]\d$/.test(daily)) throw new Error('--daily must be HH:MM (24h)');
  if (everyHours && !(parseInt(everyHours, 10) >= 1 && parseInt(everyHours, 10) <= 168)) {
    throw new Error('--every-hours must be 1..168');
  }
  const capture = arg('capture');
  if (capture && capture !== 'on' && capture !== 'off') throw new Error('--capture must be on|off');
  const rangeMode = arg('range-mode');
  if (rangeMode && !['incremental', 'rollingWindow', 'explicit'].includes(rangeMode)) {
    throw new Error('--range-mode must be incremental|rollingWindow|explicit');
  }

  // Load current config (GET returns all; defaults apply for new sources).
  const { schedules } = await get('/api/rag/transfers/schedule');
  const cur = schedules.find(s => s.sourceId === source) || {
    sourceId: source, enabled: false, schedule: null,
    rangeMode: 'incremental', rollingDays: 7, capturePrompts: false,
  };

  const next = {
    sourceId: source,
    enabled: cur.enabled,
    schedule: cur.schedule,
    rangeMode: cur.rangeMode,
    rollingDays: cur.rollingDays ?? 7,
    capturePrompts: cur.capturePrompts,
  };

  if (hasFlag('disable')) {
    await del(`/api/rag/transfers/schedule?sourceId=${encodeURIComponent(source)}`);
    console.log(`auto-transfer DISABLED for "${source}"`);
    return showList();
  }

  if (hasFlag('enable')) next.enabled = true;

  if (daily) {
    next.schedule = { type: 'daily', at: daily, tz: arg('tz', 'Asia/Shanghai') };
    next.enabled = true;
  }
  if (everyHours) {
    next.schedule = { type: 'interval', hours: parseInt(everyHours, 10) };
    next.enabled = true;
  }
  if (capture === 'on') next.capturePrompts = true;
  else if (capture === 'off') next.capturePrompts = false;
  if (rangeMode) next.rangeMode = rangeMode;
  const rollingDays = arg('rolling-days');
  if (rollingDays) next.rollingDays = parseInt(rollingDays, 10);

  const result = await put('/api/rag/transfers/schedule', next);
  const s = result.schedule;
  console.log(
    `updated "${source}": auto=${s.enabled ? 'ON' : 'off'} schedule=${fmtSchedule(s.schedule)} ` +
    `range=${s.rangeMode}${s.rangeMode === 'rollingWindow' ? `(${s.rollingDays}d)` : ''} capture=${s.capturePrompts ? 'ON' : 'off'}`
  );
  if (result.due) console.log(`  due since ${new Date(result.due.dueSince).toISOString()}`);
}

main().catch(err => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
