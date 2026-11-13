#!/usr/bin/env node
/**
 * compact-memories.mjs — memory compaction CLI (design v4.1 §14.3).
 *
 * Loops the four resumable phases against POST /api/rag/compact until each
 * phase is drained (C4). Default stops after apply; --prune is explicit and
 * downloads the archive bundle to a local file BEFORE any deletion (C5).
 *
 * Usage:
 *   node scripts/compact-memories.mjs --source chatgpt            # analyze only (dry run)
 *   node scripts/compact-memories.mjs --source chatgpt \
 *        --consolidate --provider openai                          # + LLM distill + apply
 *   node scripts/compact-memories.mjs --source chatgpt \
 *        --consolidate --provider openai --apply --prune          # full cycle
 *   node scripts/compact-memories.mjs --report-id cr_xxx --prune  # resume a report
 *
 * Environment:
 *   RAG_BASE_URL   default https://vercel-rag-gateway.vercel.app
 *   RAG_API_TOKEN  owner API token (required)
 *   AI_API_KEY     provider key for --consolidate (never written to disk)
 *   AI_MODEL       optional model override
 */
import { writeFileSync } from 'node:fs';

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
const SOURCE = arg('source');
const REPORT_ID = arg('report-id');
const MAX_ITEMS = parseInt(arg('max-items', '50'), 10);
const MAX_CLUSTERS = parseInt(arg('max-clusters', '10'), 10);
const THRESHOLD = parseFloat(arg('threshold', '0.92'));
const DO_CONSOLIDATE = hasFlag('consolidate');
const DO_APPLY = hasFlag('apply') || DO_CONSOLIDATE; // consolidate implies apply intent
const DO_PRUNE = hasFlag('prune');
const PROVIDER = arg('provider', 'openai');

if (!SOURCE && !REPORT_ID) {
  console.error('--source <id> (or --report-id <id> to resume) is required');
  process.exit(1);
}

async function call(body) {
  const res = await fetch(`${BASE}/api/rag/compact`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.detail = data;
    throw err;
  }
  return data.data;
}

function summarize(d) {
  const r = d.report;
  return `phase=${d.phase} done=${d.progress.done} remaining=${d.progress.remaining} clusters=${r.clusters?.length ?? 0} skipped=${r.skippedClusters ?? 0}`;
}

async function drain(label, fn) {
  for (;;) {
    const d = await fn();
    console.log(`[${label}] ${summarize(d)}`);
    if (d.progress.remaining <= 0) return d;
  }
}

let reportId = REPORT_ID;

try {
  // ① analyze (no AI key)
  if (!reportId) {
    let first = true;
    const d = await drain('analyze', () =>
      call({
        phase: 'analyze',
        sourceId: SOURCE,
        reportId: first ? undefined : reportId,
        maxItems: MAX_ITEMS,
        similarityThreshold: THRESHOLD,
      }).then(res => {
        first = false;
        reportId = res.reportId;
        return res;
      })
    );
    if (!d.report.clusters || d.report.clusters.length === 0) {
      console.log('No near-duplicate clusters found — nothing to compact.');
      process.exit(0);
    }
    if (!DO_CONSOLIDATE) {
      console.log(`\nAnalyze complete. Report ${reportId} has ${d.report.clusters.length} cluster(s).`);
      console.log('Dry run stops here. Re-run with --consolidate --provider <p> to distill summaries.');
      process.exit(0);
    }
  }

  if (!reportId) throw new Error('no reportId');

  // ② consolidate (caller LLM key from env — never persisted)
  if (DO_CONSOLIDATE) {
    const apiKey = process.env.AI_API_KEY;
    if (!apiKey) throw new Error('AI_API_KEY env var is required for --consolidate');
    await drain('consolidate', () =>
      call({
        phase: 'consolidate',
        reportId,
        maxClusters: MAX_CLUSTERS,
        credentials: { provider: PROVIDER, apiKey, model: process.env.AI_MODEL },
      })
    );
  }

  // ③ apply
  if (DO_APPLY) {
    await drain('apply', () => call({ phase: 'apply', reportId, maxClusters: MAX_CLUSTERS }));
  }

  // ④ prune (explicit; archive downloaded first — C5)
  if (DO_PRUNE) {
    const ack = await call({ phase: 'prune', reportId }).catch(e => {
      if (e.status === 400 && e.detail) return e.detail;
      throw e;
    });
    if (ack && ack.wouldDeleteDocuments != null) {
      console.log(`Prune preview: ${ack.wouldDeleteDocuments} document(s) would be deleted.`);
    }
    // Download archive BEFORE confirming deletion.
    const archiveRes = await fetch(
      `${BASE}/api/rag/compact/archive?reportId=${encodeURIComponent(reportId)}`,
      { headers: { Authorization: `Bearer ${TOKEN}` } }
    );
    if (archiveRes.ok) {
      const file = `compact-archive-${reportId}.jsonl`;
      writeFileSync(file, await archiveRes.text());
      console.log(`Archive saved to ${file}`);
    } else {
      console.log('No archive yet (will be created during prune).');
    }
    await drain('prune', () => call({ phase: 'prune', reportId, confirm: true, maxItems: MAX_ITEMS }));
    // Re-download the final archive after prune completed.
    const finalRes = await fetch(
      `${BASE}/api/rag/compact/archive?reportId=${encodeURIComponent(reportId)}`,
      { headers: { Authorization: `Bearer ${TOKEN}` } }
    );
    if (finalRes.ok) {
      const file = `compact-archive-${reportId}.jsonl`;
      writeFileSync(file, await finalRes.text());
      console.log(`Final archive saved to ${file} (rollback: POST /api/rag/transfers with these items + restore:true)`);
    }
  }

  console.log('\nDone. Report:', reportId);
} catch (err) {
  console.error('ERROR:', err.message);
  process.exit(1);
}
