/**
 * Union-find with a global cluster-size cap (design v4.1 §14.2 C7 / D4).
 *
 * Pure and serializable: the parent table and sizes live inside the
 * compaction report so clustering survives batch boundaries — neighbor
 * queries span the WHOLE source, so batch k can merge into batch-1 clusters.
 * Merges that would push a cluster over `maxSize` are refused (the pair is
 * recorded but not linked), preventing A≈B≈C≈… drift from chaining
 * unrelated documents together.
 */

export interface UnionFindState {
  parent: Record<string, string>;
  size: Record<string, number>;
}

export function createUnionFind(): UnionFindState {
  return { parent: {}, size: {} };
}

export function ufAdd(uf: UnionFindState, id: string): void {
  if (!(id in uf.parent)) {
    uf.parent[id] = id;
    uf.size[id] = 1;
  }
}

export function ufFind(uf: UnionFindState, id: string): string {
  ufAdd(uf, id);
  let root = id;
  while (uf.parent[root] !== root) root = uf.parent[root];
  // path compression
  let cur = id;
  while (uf.parent[cur] !== root) {
    const next = uf.parent[cur];
    uf.parent[cur] = root;
    cur = next;
  }
  return root;
}

/**
 * Union two docs. Returns true when merged (or already same cluster).
 * Returns false when the merge was REFUSED because the combined cluster
 * would exceed maxSize — the pair stays unlinked.
 */
export function ufUnion(uf: UnionFindState, a: string, b: string, maxSize: number): boolean {
  const ra = ufFind(uf, a);
  const rb = ufFind(uf, b);
  if (ra === rb) return true;
  if (uf.size[ra] + uf.size[rb] > maxSize) return false;
  // union by size
  if (uf.size[ra] < uf.size[rb]) {
    uf.parent[ra] = rb;
    uf.size[rb] += uf.size[ra];
  } else {
    uf.parent[rb] = ra;
    uf.size[ra] += uf.size[rb];
  }
  return true;
}

/** Groups with ≥2 members, each sorted by docId for determinism. */
export function ufClusters(uf: UnionFindState): string[][] {
  const groups = new Map<string, string[]>();
  for (const id of Object.keys(uf.parent)) {
    const root = ufFind(uf, id);
    const arr = groups.get(root);
    if (arr) arr.push(id);
    else groups.set(root, [id]);
  }
  const out: string[][] = [];
  for (const members of groups.values()) {
    if (members.length >= 2) out.push(members.sort());
  }
  out.sort((x, y) => (x[0] < y[0] ? -1 : 1));
  return out;
}
