/**
 * Shared code-origin resolution for extractor phases.
 *
 * Extractor phases that emit code-to-X edges need a SOURCE node for each edge.
 * There are two cases, and conflating them is the bug class this module exists
 * to prevent:
 *
 *   - OPERATIONS (a DB query, a DSL call, a flag reference used in logic) live
 *     INSIDE a function body. Use {@link findEnclosingSymbol} to attach the edge
 *     to the enclosing Function/Method.
 *   - DECLARATIONS / REGISTRATIONS (a `register_telemetry_event!` at module
 *     scope, a macro that declares items at the top level) have NO enclosing
 *     function. Attaching them to an enclosing symbol silently drops the edge.
 *     Use {@link resolveCodeOrigin}, which falls back to the File node so the
 *     edge is never lost.
 *
 * `File -> CodeElement` is an allowed CodeRelation pair (see lbug/schema.ts), and
 * the enclosing-or-File idiom mirrors call-processor.ts
 * (`enclosing || generateId('File', file.path)`).
 */

import type { GraphNode } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../graph/types.js';
import { generateId } from '../../../lib/utils.js';

/** Index of Function/Method nodes per file path, for enclosing-symbol lookup. */
export type SymbolIndex = Map<string, GraphNode[]>;

/**
 * Build a `filePath -> Function/Method nodes` index from the graph, sorted by
 * startLine so {@link findEnclosingSymbol} can binary-search.
 */
export function buildSymbolIndex(graph: KnowledgeGraph): SymbolIndex {
  const index: SymbolIndex = new Map();
  graph.forEachNode((n) => {
    if (n.label !== 'Function' && n.label !== 'Method') return;
    const fp = n.properties.filePath;
    if (typeof fp !== 'string' || fp.length === 0) return;
    if (typeof n.properties.startLine !== 'number') return;
    const list = index.get(fp) ?? [];
    list.push(n);
    index.set(fp, list);
  });
  for (const list of index.values()) {
    list.sort((a, b) => (a.properties.startLine as number) - (b.properties.startLine as number));
  }
  return index;
}

/**
 * Find the most tightly-enclosing Function/Method node for a 1-indexed line.
 * Returns null when the line is not inside any function (e.g. module scope).
 * Use this for OPERATIONS, where a missing enclosing symbol legitimately means
 * "skip". For DECLARATIONS prefer {@link resolveCodeOrigin}.
 */
export function findEnclosingSymbol(symbols: GraphNode[], line: number): GraphNode | null {
  let lo = 0;
  let hi = symbols.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((symbols[mid].properties.startLine as number) <= line) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo - 1; i >= 0; i--) {
    const sym = symbols[i];
    const start = sym.properties.startLine as number;
    const end = sym.properties.endLine as number | undefined;
    if (typeof end !== 'number') continue;
    if (start <= line && line <= end) return sym;
  }
  return null;
}

/**
 * Resolve the SOURCE node id for a code-origin edge at (filePath, line).
 *
 * Returns the enclosing Function/Method id when the line is inside one;
 * otherwise falls back to the File node id (`generateId('File', filePath)`).
 * NEVER returns null, so declaration / module-level edges are never silently
 * dropped. Use this for declarations and registrations.
 */
export function resolveCodeOrigin(
  symbolIndex: SymbolIndex,
  filePath: string,
  line: number,
): string {
  const symbols = symbolIndex.get(filePath);
  if (symbols && symbols.length > 0) {
    const enclosing = findEnclosingSymbol(symbols, line);
    if (enclosing) return enclosing.id;
  }
  return generateId('File', filePath);
}
