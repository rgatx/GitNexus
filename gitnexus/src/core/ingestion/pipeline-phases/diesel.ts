/**
 * Phase: diesel
 *
 * Extracts a Diesel/Rust DB schema layer (tables, columns, foreign keys) into
 * the knowledge graph and links code that talks to the schema.
 *
 * GitNexus does not expand macros, so `crates/*\/src/schema.rs` files
 * contribute only a `File` node by default — the `table! { ... }` macro body
 * is opaque to tree-sitter. This phase parses those macro bodies directly via
 * {@link ./diesel-extraction!} and synthesises:
 *
 *   - one `CodeElement` per table (description: `"db table: <name>"`)
 *   - one `CodeElement` per column (description: `"db column: <table>.<col>"`)
 *   - `HAS_COLUMN` edges from table → column
 *   - `REFERENCES_TABLE` edges from child table → parent table, taking the
 *     UNION of `joinable!` (in Rust schema files) and `FOREIGN KEY` clauses
 *     (in SQL migration files). Edges from DDL only are flagged with a
 *     `ddlOnly: true` property on the relationship's `reason` field.
 *   - Code-to-schema edges for Diesel DSL usages (`<table>::table`,
 *     `<table>::dsl::*`, `insert_into(<table>::table)`, `update(...)`,
 *     `delete(...)`): a `REFERENCES_TABLE`, `QUERIES`, or `WRITES` edge from
 *     the enclosing `Function`/`Method` to the table `CodeElement`.
 *
 * Mirrors the precedent set by {@link ./orm!}: resolve-or-create a generic
 * `CodeElement` node and emit typed `CodeRelation` edges. No new node tables
 * are introduced.
 *
 * @deps    parse  (so Function/Method nodes exist before we link to them)
 * @reads   structure.scannedFiles, structure.allPathSet
 * @writes  graph (CodeElement nodes + HAS_COLUMN / REFERENCES_TABLE /
 *          QUERIES / WRITES edges)
 */

import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import type { StructureOutput } from './structure.js';
import { readFileContents } from '../filesystem-walker.js';
import { generateId } from '../../../lib/utils.js';
import { isDev } from '../utils/env.js';
import { logger } from '../../logger.js';
import type { GraphNode } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../graph/types.js';
import {
  parseTableMacros,
  parseJoinableMacros,
  parseSqlReferences,
  extractDieselDslUsages,
  type DieselTable,
  type DieselJoinable,
  type SqlForeignKey,
  type DieselDslUsage,
} from './diesel-extraction.js';

// ── Public output ──────────────────────────────────────────────────────────

export interface DieselOutput {
  /** Distinct tables added as `CodeElement` nodes. */
  readonly tableCount: number;
  /** Distinct column `CodeElement` nodes added. */
  readonly columnCount: number;
  /** Table→column `HAS_COLUMN` edges added. */
  readonly hasColumnEdges: number;
  /** Table→table `REFERENCES_TABLE` edges added (union of joinable! + DDL). */
  readonly referencesTableEdges: number;
  /** Code→table edges (QUERIES + WRITES + REFERENCES_TABLE from DSL usage). */
  readonly codeUsageEdges: number;
  /** FK edges that appear only in DDL and have no matching `joinable!`. */
  readonly ddlOnlyFkEdges: number;
}

// ── Internal helpers ──────────────────────────────────────────────────────

/** Per-file artifact produced by the extractors. */
interface SchemaFileResult {
  readonly filePath: string;
  readonly tables: readonly DieselTable[];
  readonly joinables: readonly DieselJoinable[];
}

/** Index entry — one `CodeElement` table node by bare table name. */
interface TableNode {
  readonly id: string;
  readonly name: string;
  readonly schemaFilePath: string;
}

/** Index of Function/Method nodes per file path, for enclosing-symbol lookup. */
type SymbolIndex = Map<string, GraphNode[]>;

// ── Phase definition ──────────────────────────────────────────────────────

export const dieselPhase: PipelinePhase<DieselOutput> = {
  name: 'diesel',
  // `parse` is required so that Function/Method nodes (with startLine/endLine)
  // are populated before we walk Rust files looking for enclosing symbols.
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<DieselOutput> {
    // `parse` transitively depends on `structure` and re-exports its outputs,
    // but `structure` itself isn't a declared dep of this phase. We read the
    // structure-provided fields off the parse output instead.
    type ParseWithStructure = StructureOutput & {
      readonly allPaths: readonly string[];
      readonly allPathSet: ReadonlySet<string>;
    };
    const parseOut = getPhaseOutput<ParseWithStructure>(deps, 'parse');
    const allPaths = parseOut.allPaths;

    // Quick exit: nothing to do for repos without any Rust files at all.
    const rustPaths = allPaths.filter((p) => p.endsWith('.rs'));
    if (rustPaths.length === 0) {
      return emptyOutput();
    }

    // Read every Rust file once. We need full file content for both
    // `table!`/`joinable!` detection and DSL-usage detection, and `parse` does
    // not expose raw content to other phases.
    const rustContents = await readFileContents(ctx.repoPath, rustPaths);

    // Step 1: parse schema-bearing Rust files.
    const schemaFiles: SchemaFileResult[] = [];
    for (const [filePath, content] of rustContents) {
      // Cheap pre-filter — schema.rs files are the dominant case but a project
      // is free to put `table!` blocks anywhere.
      if (!content.includes('table!') && !content.includes('joinable!')) continue;
      const tables = parseTableMacros(content);
      const joinables = parseJoinableMacros(content);
      if (tables.length === 0 && joinables.length === 0) continue;
      schemaFiles.push({ filePath, tables, joinables });
    }

    // Step 2: parse SQL migrations for FOREIGN KEY clauses.
    const sqlPaths = allPaths.filter((p) => p.endsWith('.sql'));
    let sqlFks: SqlForeignKey[] = [];
    if (sqlPaths.length > 0) {
      const sqlContents = await readFileContents(ctx.repoPath, sqlPaths);
      for (const [, content] of sqlContents) {
        const fks = parseSqlReferences(content);
        if (fks.length > 0) sqlFks = sqlFks.concat(fks);
      }
    }

    // Nothing schema-related anywhere? Skip the rest.
    if (schemaFiles.length === 0 && sqlFks.length === 0) {
      return emptyOutput();
    }

    // Step 3: create table/column CodeElement nodes and HAS_COLUMN edges.
    const tableIndex = new Map<string, TableNode[]>();
    let tableCount = 0;
    let columnCount = 0;
    let hasColumnEdges = 0;
    for (const sf of schemaFiles) {
      for (const t of sf.tables) {
        const tableId = generateId('CodeElement', `diesel:${sf.filePath}:${t.name}`);
        if (!ctx.graph.getNode(tableId)) {
          ctx.graph.addNode({
            id: tableId,
            label: 'CodeElement',
            properties: {
              name: t.name,
              filePath: sf.filePath,
              startLine: t.lineNumber,
              description: `db table: ${t.name}`,
              dieselTable: true,
              schemaName: t.schema,
              primaryKey: t.primaryKey.length > 0 ? [...t.primaryKey] : undefined,
            },
          });
          tableCount++;
        }
        const indexEntry = tableIndex.get(t.name) ?? [];
        if (!indexEntry.some((n) => n.id === tableId)) {
          indexEntry.push({ id: tableId, name: t.name, schemaFilePath: sf.filePath });
        }
        tableIndex.set(t.name, indexEntry);

        for (const col of t.columns) {
          const colId = generateId(
            'CodeElement',
            `diesel:${sf.filePath}:${t.name}.${col.name}`,
          );
          if (!ctx.graph.getNode(colId)) {
            ctx.graph.addNode({
              id: colId,
              label: 'CodeElement',
              properties: {
                name: col.name,
                filePath: sf.filePath,
                startLine: t.lineNumber,
                description: `db column: ${t.name}.${col.name}`,
                dieselColumn: true,
                sqlType: col.sqlType,
                isPrimaryKey: col.isPrimaryKey,
                tableName: t.name,
              },
            });
            columnCount++;
          }
          ctx.graph.addRelationship({
            id: generateId('HAS_COLUMN', `${tableId}->${colId}`),
            sourceId: tableId,
            targetId: colId,
            type: 'HAS_COLUMN',
            confidence: 1.0,
            reason: 'diesel-table-column',
          });
          hasColumnEdges++;
        }
      }
    }

    // Step 4: REFERENCES_TABLE edges — union of joinable! (Rust) + DDL FKs.
    // Track which `(from, to)` pairs are already covered by joinable! so we
    // can flag DDL-only FKs on the relationship reason.
    const joinablePairs = new Set<string>();
    let referencesTableEdges = 0;
    let ddlOnlyFkEdges = 0;
    const seenEdgePairs = new Set<string>();

    const addRefEdge = (
      fromId: string,
      toId: string,
      reason: string,
      ddlOnly: boolean,
    ): void => {
      const key = `${fromId}->${toId}:${reason}`;
      if (seenEdgePairs.has(key)) return;
      seenEdgePairs.add(key);
      ctx.graph.addRelationship({
        id: generateId('REFERENCES_TABLE', key),
        sourceId: fromId,
        targetId: toId,
        type: 'REFERENCES_TABLE',
        confidence: ddlOnly ? 0.85 : 0.95,
        reason: ddlOnly ? `${reason} (ddl-only)` : reason,
      });
      referencesTableEdges++;
      if (ddlOnly) ddlOnlyFkEdges++;
    };

    for (const sf of schemaFiles) {
      for (const j of sf.joinables) {
        const childNodes = tableIndex.get(j.child) ?? [];
        const parentNodes = tableIndex.get(j.parent) ?? [];
        for (const child of childNodes) {
          for (const parent of parentNodes) {
            joinablePairs.add(`${child.name}->${parent.name}`);
            addRefEdge(child.id, parent.id, `diesel-joinable:${j.fkColumn}`, false);
          }
        }
      }
    }

    for (const fk of sqlFks) {
      const childNodes = tableIndex.get(fk.fromTable) ?? [];
      const parentNodes = tableIndex.get(fk.toTable) ?? [];
      const pair = `${fk.fromTable}->${fk.toTable}`;
      const ddlOnly = !joinablePairs.has(pair);
      // If the table isn't modelled in any schema.rs we have nothing to link
      // to; skip silently rather than fabricate floating nodes.
      for (const child of childNodes) {
        for (const parent of parentNodes) {
          addRefEdge(child.id, parent.id, `sql-fk:${fk.fromColumn}`, ddlOnly);
        }
      }
    }

    // Step 5: code-to-schema edges from Diesel DSL usage.
    // Build a per-file index of Function/Method nodes for enclosing-symbol lookup.
    const symbolIndex = buildSymbolIndex(ctx.graph);

    let codeUsageEdges = 0;
    const seenCodeEdges = new Set<string>();
    for (const [filePath, content] of rustContents) {
      // Skip schema files themselves — DSL "usages" inside `table!` are
      // schema definitions, not calls.
      if (schemaFiles.some((sf) => sf.filePath === filePath)) continue;
      const usages = extractDieselDslUsages(content);
      if (usages.length === 0) continue;
      const symbols = symbolIndex.get(filePath);
      if (!symbols || symbols.length === 0) continue;
      for (const u of usages) {
        const enclosing = findEnclosingSymbol(symbols, u.lineNumber);
        if (!enclosing) continue;
        const tableNodes = tableIndex.get(u.table);
        if (!tableNodes || tableNodes.length === 0) continue;
        for (const t of tableNodes) {
          const key = `${enclosing.id}->${t.id}:${u.kind}:${u.pattern}`;
          if (seenCodeEdges.has(key)) continue;
          seenCodeEdges.add(key);
          ctx.graph.addRelationship({
            id: generateId(u.kind, key),
            sourceId: enclosing.id,
            targetId: t.id,
            type: u.kind,
            confidence: 0.85,
            reason: `diesel-dsl:${u.pattern}`,
          });
          codeUsageEdges++;
        }
      }
    }

    if (isDev) {
      logger.info(
        `Diesel schema: ${tableCount} tables, ${columnCount} columns, ${hasColumnEdges} HAS_COLUMN, ${referencesTableEdges} REFERENCES_TABLE (${ddlOnlyFkEdges} ddl-only), ${codeUsageEdges} code-usage edges`,
      );
    }

    return {
      tableCount,
      columnCount,
      hasColumnEdges,
      referencesTableEdges,
      codeUsageEdges,
      ddlOnlyFkEdges,
    };
  },
};

// ── Helpers ────────────────────────────────────────────────────────────────

function emptyOutput(): DieselOutput {
  return {
    tableCount: 0,
    columnCount: 0,
    hasColumnEdges: 0,
    referencesTableEdges: 0,
    codeUsageEdges: 0,
    ddlOnlyFkEdges: 0,
  };
}

/**
 * Build a `filePath → Function/Method nodes` index from the graph.
 *
 * Symbols in each bucket are sorted by `startLine` so the enclosing-symbol
 * lookup can do an O(log n) binary search per usage. We index `Function` and
 * `Method` only — those are the units the spec wants edges to originate from.
 */
function buildSymbolIndex(graph: KnowledgeGraph): SymbolIndex {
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
    list.sort(
      (a, b) => (a.properties.startLine as number) - (b.properties.startLine as number),
    );
  }
  return index;
}

/**
 * Find the most tightly-enclosing Function/Method node for a given 1-indexed
 * line number in the file.
 *
 * Symbols are sorted by `startLine`, so we walk backwards from the latest
 * symbol that starts at or before `line` and pick the first one whose
 * `endLine` reaches `line`. The smallest such range wins because inner
 * methods always have later `startLine`s than their outer scopes.
 */
function findEnclosingSymbol(symbols: GraphNode[], line: number): GraphNode | null {
  // Binary search for the upper bound of startLine <= line.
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
    // Without an endLine we cannot prove containment; skip — better no edge
    // than a wrong one.
    if (typeof end !== 'number') continue;
    if (start <= line && line <= end) return sym;
  }
  return null;
}
