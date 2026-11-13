export interface ChunkOptions {
  chunkSize?: number;
  chunkOverlap?: number;
}

/**
 * A chunk for embedding plus its position in the ORIGINAL string.
 *
 * `origStart`/`origEnd` delimit a **non-overlapping partition** of the source
 * text: concatenating `origSlice` of every chunk in `chunkIndex` order
 * reproduces the original byte-for-byte (design v3.1 §5.4 M2). The embedded
 * `text` may still overlap neighbouring chunks (that overlap is what makes
 * retrieval work) and is trimmed, so it is NOT reversible — hence the slices.
 */
export interface ChunkWithOffset {
  text: string;
  origStart: number;
  origEnd: number;
  /** original.slice(origStart, origEnd) */
  origSlice: string;
}

/** Legacy string-only API kept for existing callers. */
export function chunkText(text: string, options: ChunkOptions = {}): string[] {
  return chunkTextWithOffsets(text, options).map(c => c.text).filter(t => t.length > 0);
}

/** Legacy string-only API kept for existing callers. */
export function chunkMarkdown(text: string, options: ChunkOptions = {}): string[] {
  return chunkMarkdownWithOffsets(text, options).map(c => c.text).filter(t => t.length > 0);
}

/**
 * Partition `text` into chunk spans. Slice i covers [start_i, start_{i+1});
 * the last slice always ends at text.length, so the slices tile the original
 * exactly. Whitespace-only slices are merged into a neighbour so the
 * partition stays gapless while no empty-text chunk is emitted (except when
 * the whole input is whitespace).
 */
export function chunkTextWithOffsets(text: string, options: ChunkOptions = {}): ChunkWithOffset[] {
  const { chunkSize = 1000, chunkOverlap = 200 } = options;

  if (text.length === 0) return [];
  if (text.length <= chunkSize) {
    return [{ text: text.trim(), origStart: 0, origEnd: text.length, origSlice: text }];
  }

  // 1) Raw spans with sentence-boundary snapping + overlap (legacy behaviour).
  const rawSpans: Array<{ start: number; end: number }> = [];
  let start = 0;
  let guard = 0;
  while (start < text.length && guard < 100000) {
    guard += 1;
    let end = start + chunkSize;
    if (end < text.length) {
      const lastPeriod = text.lastIndexOf('.', end);
      const lastNewline = text.lastIndexOf('\n', end);
      const breakPoint = Math.max(lastPeriod, lastNewline);
      if (breakPoint > start + chunkSize * 0.5) {
        end = breakPoint + 1;
      }
    } else {
      end = text.length;
    }
    if (end <= start) end = Math.min(text.length, start + chunkSize);
    rawSpans.push({ start, end });
    if (end >= text.length) break;
    const next = end - chunkOverlap;
    start = next > start ? next : end; // never loop forever
  }

  // 2) Convert to a gapless partition: slice i = [start_i, start_{i+1}),
  //    last slice ends at text.length.
  const spans: Array<{ origStart: number; origEnd: number }> = rawSpans.map((s, i) => ({
    origStart: s.start,
    origEnd: i + 1 < rawSpans.length ? rawSpans[i + 1].start : text.length,
  }));

  // 3) Merge whitespace-only slices into neighbours (keep tiling complete).
  const kept: ChunkWithOffset[] = [];
  let pendingStart: number | null = null;

  for (const span of spans) {
    if (span.origEnd <= span.origStart) continue;
    const slice = text.slice(span.origStart, span.origEnd);
    if (slice.trim().length === 0) {
      if (pendingStart === null) pendingStart = span.origStart;
      continue; // carried into the next non-empty chunk (or trailing absorb)
    }
    const origStart = pendingStart ?? span.origStart;
    pendingStart = null;
    kept.push({
      text: text.slice(origStart, span.origEnd).trim(),
      origStart,
      origEnd: span.origEnd,
      origSlice: text.slice(origStart, span.origEnd),
    });
  }

  // Trailing whitespace-only tail: absorb into the last kept chunk.
  if (kept.length > 0) {
    const last = kept[kept.length - 1];
    if (last.origEnd < text.length) {
      last.origEnd = text.length;
      last.origSlice = text.slice(last.origStart, text.length);
    }
  }

  // Fallback: everything was whitespace — one chunk covering the whole text.
  if (kept.length === 0) {
    kept.push({ text: text.trim(), origStart: 0, origEnd: text.length, origSlice: text });
  }

  return kept;
}

/** Markdown variant: split on ATX headers first, then chunk each section.
 *  Offsets stay relative to the original document. */
export function chunkMarkdownWithOffsets(text: string, options: ChunkOptions = {}): ChunkWithOffset[] {
  if (text.length === 0) return [];

  // Header boundaries tile the document exactly (mirrors the legacy
  // split(/(?=^#{1,6}\s)/m) behaviour, but keeps offsets).
  const starts: number[] = [0];
  for (const m of text.matchAll(/^#{1,6}\s/gm)) {
    if (m.index !== undefined && m.index > 0) starts.push(m.index);
  }
  const uniq = Array.from(new Set(starts)).sort((a, b) => a - b);

  const sections: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < uniq.length; i += 1) {
    const s = uniq[i];
    const e = i + 1 < uniq.length ? uniq[i + 1] : text.length;
    if (e > s) sections.push({ start: s, end: e });
  }

  const out: ChunkWithOffset[] = [];
  for (const sec of sections) {
    const secText = text.slice(sec.start, sec.end);
    if (secText.trim().length === 0) {
      // whitespace-only section: absorb into previous chunk (or seed one)
      if (out.length > 0) {
        const last = out[out.length - 1];
        last.origEnd = sec.end;
        last.origSlice = text.slice(last.origStart, sec.end);
      } else {
        out.push({ text: '', origStart: sec.start, origEnd: sec.end, origSlice: secText });
      }
      continue;
    }
    if (secText.length <= (options.chunkSize ?? 1000)) {
      out.push({
        text: secText.trim(),
        origStart: sec.start,
        origEnd: sec.end,
        origSlice: secText,
      });
      continue;
    }
    for (const c of chunkTextWithOffsets(secText, options)) {
      out.push({
        text: c.text,
        origStart: sec.start + c.origStart,
        origEnd: sec.start + c.origEnd,
        origSlice: c.origSlice,
      });
    }
  }

  // A leading whitespace-only placeholder (no previous chunk to absorb into)
  // gets merged into the first real chunk.
  if (out.length > 1 && out[0].text.length === 0) {
    const removed = out.shift()!;
    out[0] = {
      ...out[0],
      origStart: removed.origStart,
      origSlice: text.slice(removed.origStart, out[0].origEnd),
    };
  }
  return out;
}

/** Convenience: choose the right chunker for a sourceType. */
export function chunkWithOffsets(
  text: string,
  sourceType: 'text' | 'markdown' | 'json' | 'conversation',
  options: ChunkOptions = {}
): ChunkWithOffset[] {
  return sourceType === 'markdown'
    ? chunkMarkdownWithOffsets(text, options)
    : chunkTextWithOffsets(text, options);
}

/** Reassemble the original text from ordered slices (used by export, M2). */
export function reassembleOriginal(slices: Array<{ chunkIndex: number; origSlice: string }>): string {
  return [...slices]
    .sort((a, b) => a.chunkIndex - b.chunkIndex)
    .map(s => s.origSlice ?? '')
    .join('');
}
