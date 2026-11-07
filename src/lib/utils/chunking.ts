export interface ChunkOptions {
  chunkSize?: number;
  chunkOverlap?: number;
}

export function chunkText(text: string, options: ChunkOptions = {}): string[] {
  const { chunkSize = 1000, chunkOverlap = 200 } = options;
  
  if (text.length <= chunkSize) {
    return [text];
  }

  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = start + chunkSize;
    
    // Try to break at a sentence boundary
    if (end < text.length) {
      const lastPeriod = text.lastIndexOf('.', end);
      const lastNewline = text.lastIndexOf('\n', end);
      const breakPoint = Math.max(lastPeriod, lastNewline);
      
      if (breakPoint > start + chunkSize * 0.5) {
        end = breakPoint + 1;
      }
    }

    chunks.push(text.slice(start, end).trim());
    start = end - chunkOverlap;
  }

  return chunks.filter(chunk => chunk.length > 0);
}

export function chunkMarkdown(text: string, options: ChunkOptions = {}): string[] {
  // Split by headers first
  const sections = text.split(/(?=^#{1,6}\s)/m);
  const chunks: string[] = [];

  for (const section of sections) {
    if (section.length <= (options.chunkSize || 1000)) {
      chunks.push(section.trim());
    } else {
      // Recursively chunk large sections
      chunks.push(...chunkText(section, options));
    }
  }

  return chunks.filter(chunk => chunk.length > 0);
}