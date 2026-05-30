/**
 * Inline Diesel schema extraction.
 *
 * Pure parser used by the `diesel` phase. Diesel's `table! { ... }` macro
 * defines tables/columns but GitNexus does not expand macros — the tree-sitter
 * Rust parser only sees a `macro_invocation` node with an opaque `token_tree`
 * body. To recover schema topology we have to descend into the macro body
 * ourselves with focused regex/lexer logic.
 *
 * This module is intentionally I/O-free and graph-free so it can be unit-tested
 * against fixture strings; the surrounding phase (`diesel.ts`) does the
 * filesystem walking and graph mutation.
 *
 * Inputs handled:
 *   - Rust `table! { name (pk) { col -> SqlType, ... } }` blocks
 *   - Rust `joinable!(child -> parent (fk_col));` declarations
 *   - SQL `REFERENCES` clauses (column-level inline FK + table-level
 *     `FOREIGN KEY (...) REFERENCES tbl(...)`) inside `CREATE TABLE` blocks
 *   - Rust source for Diesel DSL usage patterns:
 *       `<table>::table`, `<table>::dsl`,
 *       `insert_into(<table>::table)`, `update(<table>...)`, `delete(<table>...)`
 *
 * @module
 */

// ── Public types ───────────────────────────────────────────────────────────

/** A column inside a `table!` definition. */
export interface DieselColumn {
  /** Snake-case column name as it appears in the macro body. */
  readonly name: string;
  /** Raw SQL type as it appears after `->`, e.g. `Integer`, `Nullable<Text>`. */
  readonly sqlType: string;
  /** True when the column is part of the table's primary key tuple. */
  readonly isPrimaryKey: boolean;
}

/** A `table!` macro invocation parsed out of a Rust source file. */
export interface DieselTable {
  /** Table name (the identifier before the primary-key tuple). */
  readonly name: string;
  /** Optional schema prefix when authored as `schema.name`. */
  readonly schema?: string;
  /** Ordered primary-key column names. Empty if no `(pk)` tuple was given. */
  readonly primaryKey: readonly string[];
  /** Columns in declaration order. */
  readonly columns: readonly DieselColumn[];
  /** 1-indexed line number where the `table!` macro starts. */
  readonly lineNumber: number;
}

/** A `joinable!` declaration: `joinable!(child -> parent (fkCol));` */
export interface DieselJoinable {
  readonly child: string;
  readonly parent: string;
  /** The column on `child` that references `parent`'s primary key. */
  readonly fkColumn: string;
  readonly lineNumber: number;
}

/** A foreign-key edge recovered from SQL DDL. */
export interface SqlForeignKey {
  readonly fromTable: string;
  readonly fromColumn: string;
  readonly toTable: string;
  /** Referenced column on the target (often the PK). */
  readonly toColumn?: string;
  readonly lineNumber: number;
}

/** Where in a Rust source file Diesel DSL references a table. */
export interface DieselDslUsage {
  /** Bare table name (last `::` segment if path-qualified). */
  readonly table: string;
  /** Semantic kind based on the surrounding call. */
  readonly kind: 'QUERIES' | 'WRITES' | 'REFERENCES_TABLE';
  /** Sub-pattern that matched, for the edge `reason` field. */
  readonly pattern:
    | 'insert_into'
    | 'update'
    | 'delete'
    | 'table_path'
    | 'dsl_path';
  readonly lineNumber: number;
}

// ── table! parser ──────────────────────────────────────────────────────────

/**
 * Match the start of a `table!` macro invocation. Diesel allows whitespace and
 * an optional outer doc-comment but the keyword + `!` is always present.
 * The capture is only used to find the position; we then scan the body
 * brace-balanced because the macro body itself contains nested braces.
 */
const TABLE_MACRO_RE = /\btable!\s*[{(\[]/g;

/**
 * Parse every `table!` block in a Rust source file.
 *
 * Returns one {@link DieselTable} per macro invocation. Unparseable macro
 * bodies are skipped silently — Diesel users sometimes embed nonstandard
 * patterns and we never want one bad block to swallow the rest of a file.
 */
export function parseTableMacros(content: string): DieselTable[] {
  if (!content.includes('table!')) return [];

  const lineOffsets = buildLineOffsets(content);
  const tables: DieselTable[] = [];

  TABLE_MACRO_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TABLE_MACRO_RE.exec(content)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const openChar = content[openIdx];
    const closeChar = openChar === '{' ? '}' : openChar === '(' ? ')' : ']';
    const bodyEnd = findMatchingDelimiter(content, openIdx, openChar, closeChar);
    if (bodyEnd === -1) continue;

    const body = content.slice(openIdx + 1, bodyEnd);
    const table = parseTableBody(body, lineNumberAtOffset(lineOffsets, m.index) + 1);
    if (table) tables.push(table);

    // Skip past this macro to avoid re-matching `table!` inside it (unlikely but cheap).
    TABLE_MACRO_RE.lastIndex = bodyEnd + 1;
  }
  return tables;
}

/**
 * Parse the inside of a single `table! { ... }` body.
 *
 * The body has two forms:
 *   1.   `name (pk1, pk2) { col -> Type, ... }`
 *   2.   `use ...; ... name (pk) { ... }`  (with optional `use` imports before)
 *
 * We strip block/line comments and leading `use ...;` statements, then look
 * for `IDENT [ . IDENT ] [ (pk_list) ] { columns }`. Column lines are
 * `name -> SqlType` with the SQL type allowed to span balanced `<...>`.
 */
function parseTableBody(body: string, startLine: number): DieselTable | null {
  // Strip comments so they don't trip up the header / column regexes.
  const cleaned = stripRustComments(body);

  // Drop leading `use ...;` lines that Diesel sometimes generates.
  const usePruned = cleaned.replace(/\buse\s+[^;]+;/g, '');

  // Header: optional schema prefix, name, optional (pk list), then `{`.
  const headerRe = /([A-Za-z_][\w]*)(?:\s*\.\s*([A-Za-z_][\w]*))?\s*(?:\(([^)]*)\))?\s*\{/;
  const headerMatch = headerRe.exec(usePruned);
  if (!headerMatch) return null;

  // When a `schema.name` form is used, group 1 is the schema and group 2 the name.
  // Otherwise group 1 is the name and group 2 is undefined.
  let schema: string | undefined;
  let name: string;
  if (headerMatch[2]) {
    schema = headerMatch[1];
    name = headerMatch[2];
  } else {
    name = headerMatch[1];
  }

  const pkTuple = headerMatch[3]
    ? headerMatch[3]
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : [];

  // Locate the column block (the `{` that ended the header capture).
  const headerEnd = headerMatch.index + headerMatch[0].length - 1;
  const colsEnd = findMatchingDelimiter(usePruned, headerEnd, '{', '}');
  if (colsEnd === -1) return null;
  const colsBody = usePruned.slice(headerEnd + 1, colsEnd);

  const columns = parseColumnList(colsBody, new Set(pkTuple));
  return {
    name,
    schema,
    primaryKey: pkTuple,
    columns,
    lineNumber: startLine,
  };
}

/**
 * Parse a `col -> SqlType,` list. The SQL type may contain `<>` generics
 * (e.g. `Nullable<Text>`, `Array<Nullable<Text>>`), so we cannot just split
 * on commas — we walk character-by-character respecting `<>` depth.
 */
function parseColumnList(body: string, pkSet: ReadonlySet<string>): DieselColumn[] {
  const columns: DieselColumn[] = [];
  let i = 0;
  const len = body.length;
  while (i < len) {
    // Skip whitespace and stray commas.
    while (i < len && (body[i] === ' ' || body[i] === '\t' || body[i] === '\n' || body[i] === '\r' || body[i] === ','))
      i++;
    if (i >= len) break;

    // Skip attribute/derive lines like `#[sql_name = "x"]` (rare in `table!` bodies but valid).
    if (body[i] === '#') {
      while (i < len && body[i] !== '\n') i++;
      continue;
    }

    // Column name.
    const nameStart = i;
    while (i < len && (isIdentChar(body[i]) || body[i] === '$')) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const colName = body.slice(nameStart, i);

    // Expect `->`.
    while (i < len && (body[i] === ' ' || body[i] === '\t')) i++;
    if (body[i] !== '-' || body[i + 1] !== '>') {
      // Not a column line — advance to next comma/newline.
      while (i < len && body[i] !== ',' && body[i] !== '\n') i++;
      continue;
    }
    i += 2;
    while (i < len && (body[i] === ' ' || body[i] === '\t')) i++;

    // SQL type: scan until top-level comma or newline, tracking `<>` depth.
    const typeStart = i;
    let depth = 0;
    while (i < len) {
      const c = body[i];
      if (c === '<') depth++;
      else if (c === '>') depth = Math.max(0, depth - 1);
      else if (depth === 0 && (c === ',' || c === '\n')) break;
      i++;
    }
    const sqlType = body.slice(typeStart, i).trim();
    if (colName && sqlType) {
      columns.push({ name: colName, sqlType, isPrimaryKey: pkSet.has(colName) });
    }
  }
  return columns;
}

// ── joinable! parser ───────────────────────────────────────────────────────

/**
 * `joinable!(child -> parent (fk_col));`
 *
 * The macro is always single-line in practice; we still allow optional
 * whitespace and trailing semicolons.
 */
const JOINABLE_RE =
  /\bjoinable!\s*\(\s*([A-Za-z_][\w]*)\s*->\s*([A-Za-z_][\w]*)\s*\(\s*([A-Za-z_][\w]*)\s*\)\s*\)/g;

export function parseJoinableMacros(content: string): DieselJoinable[] {
  if (!content.includes('joinable!')) return [];
  const lineOffsets = buildLineOffsets(content);
  const out: DieselJoinable[] = [];
  JOINABLE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JOINABLE_RE.exec(content)) !== null) {
    out.push({
      child: m[1],
      parent: m[2],
      fkColumn: m[3],
      lineNumber: lineNumberAtOffset(lineOffsets, m.index) + 1,
    });
  }
  return out;
}

// ── SQL FOREIGN KEY parser ────────────────────────────────────────────────

/**
 * Parse SQL DDL for foreign-key relationships.
 *
 * Recognises two SQL forms inside a `CREATE TABLE name (...)` block:
 *   1.  `col TYPE ... REFERENCES other(col)`        (inline column FK)
 *   2.  `FOREIGN KEY (col [, ...]) REFERENCES other(col [, ...])`
 *
 * Returns one entry per `(fromColumn, toTable)` pair. Only the first column
 * of a composite FK is reported with `toColumn` populated; downstream code
 * does not currently consume composite keys, and a single column is enough
 * to seed a `REFERENCES_TABLE` edge.
 */
const CREATE_TABLE_RE =
  /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_][\w]*)["`]?\s*\(/gi;

export function parseSqlReferences(content: string): SqlForeignKey[] {
  if (!/\bREFERENCES\b/i.test(content)) return [];

  // Mask string literals (with `''` escape), quoted idents, and SQL comments
  // BEFORE doing any structural parsing. Masking is length-preserving and
  // keeps `\n` characters intact, so all offsets and line numbers below are
  // identical to those of the original `content`.
  const masked = maskSqlStringsAndComments(content);
  const lineOffsets = buildLineOffsets(masked);
  const out: SqlForeignKey[] = [];

  CREATE_TABLE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CREATE_TABLE_RE.exec(masked)) !== null) {
    const fromTable = m[1];
    const openIdx = m.index + m[0].length - 1;
    // Now that strings/comments are masked, a depth counter is safe: there
    // are no remaining `(`/`)` characters inside `'...'`/`"..."`/comments.
    // See regression test `keeps parsing FKs after a column with an
    // unbalanced paren in a SQL string literal`.
    const closeIdx = findMatchingDelimiter(masked, openIdx, '(', ')');
    if (closeIdx === -1) continue;
    const body = masked.slice(openIdx + 1, closeIdx);
    extractFksFromCreateBody(fromTable, body, openIdx + 1, lineOffsets, out);
    CREATE_TABLE_RE.lastIndex = closeIdx + 1;
  }

  // Standalone `ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY (...) REFERENCES tbl(...)`.
  const alterRe =
    /\bALTER\s+TABLE\s+["`]?([A-Za-z_][\w]*)["`]?[\s\S]*?\bFOREIGN\s+KEY\s*\(\s*["`]?([A-Za-z_][\w]*)["`]?[^)]*\)\s*REFERENCES\s+["`]?([A-Za-z_][\w]*)["`]?\s*(?:\(\s*["`]?([A-Za-z_][\w]*)["`]?[^)]*\))?/gi;
  let am: RegExpExecArray | null;
  while ((am = alterRe.exec(masked)) !== null) {
    out.push({
      fromTable: am[1],
      fromColumn: am[2],
      toTable: am[3],
      toColumn: am[4],
      lineNumber: lineNumberAtOffset(lineOffsets, am.index) + 1,
    });
  }

  return out;
}

function extractFksFromCreateBody(
  fromTable: string,
  body: string,
  bodyStartOffset: number,
  lineOffsets: number[],
  out: SqlForeignKey[],
): void {
  // Inline column FK: `col TYPE ... REFERENCES other(col)`.
  // We walk top-level commas in `body` to isolate column definitions before
  // running the regex; this avoids `,` inside nested parens (e.g. CHECK(...))
  // confusing the parse.
  const items = splitTopLevelCommas(body);
  let offset = 0;
  for (const raw of items) {
    const item = raw.trim();
    const itemAbsStart = bodyStartOffset + body.indexOf(raw, offset);
    offset = body.indexOf(raw, offset) + raw.length;

    const inlineMatch =
      /^\s*["`]?([A-Za-z_][\w]*)["`]?\s+[^,]*?\bREFERENCES\s+["`]?([A-Za-z_][\w]*)["`]?\s*(?:\(\s*["`]?([A-Za-z_][\w]*)["`]?\s*\))?/i.exec(
        item,
      );
    if (inlineMatch && !/^FOREIGN\s+KEY/i.test(item)) {
      out.push({
        fromTable,
        fromColumn: inlineMatch[1],
        toTable: inlineMatch[2],
        toColumn: inlineMatch[3],
        lineNumber: lineNumberAtOffset(lineOffsets, itemAbsStart) + 1,
      });
      continue;
    }

    const fkMatch =
      /^\s*FOREIGN\s+KEY\s*\(\s*["`]?([A-Za-z_][\w]*)["`]?[^)]*\)\s*REFERENCES\s+["`]?([A-Za-z_][\w]*)["`]?\s*(?:\(\s*["`]?([A-Za-z_][\w]*)["`]?[^)]*\))?/i.exec(
        item,
      );
    if (fkMatch) {
      out.push({
        fromTable,
        fromColumn: fkMatch[1],
        toTable: fkMatch[2],
        toColumn: fkMatch[3],
        lineNumber: lineNumberAtOffset(lineOffsets, itemAbsStart) + 1,
      });
    }
  }
}

// ── Diesel DSL usage scanner ──────────────────────────────────────────────

/**
 * Pre-filter: most Rust files have no Diesel DSL. Checking these substrings
 * first short-circuits the regex sweep on irrelevant files.
 */
const DSL_HINT_SUBSTRINGS = ['::table', '::dsl', 'insert_into(', 'diesel::update(', 'diesel::delete('];

/** `diesel::insert_into(<path>::table)` or `insert_into(<path>::table)`. */
const INSERT_RE = /\b(?:diesel::)?insert_into\s*\(\s*(?:diesel::)?((?:[A-Za-z_][\w]*::)*[A-Za-z_][\w]*)::table\b/g;
/** `diesel::update(<path>::table)` or `update(<path>::table)`. The bare
 *  `update(` form is too generic to match alone — we require either the
 *  `diesel::` qualifier OR a `::table` argument suffix. */
const UPDATE_RE = /\b(?:diesel::update|update)\s*\(\s*(?:diesel::)?((?:[A-Za-z_][\w]*::)*[A-Za-z_][\w]*)::table\b/g;
/** `diesel::delete(<path>::table)` or `delete(<path>::table)`, same caveat. */
const DELETE_RE = /\b(?:diesel::delete|delete)\s*\(\s*(?:diesel::)?((?:[A-Za-z_][\w]*::)*[A-Za-z_][\w]*)::table\b/g;
/** Any `<path>::table` outside of the patterns above. */
const TABLE_PATH_RE = /\b((?:[A-Za-z_][\w]*::)*[A-Za-z_][\w]*)::table\b/g;
/** Any `<path>::dsl` (typically `use schema::users::dsl::*;`). */
const DSL_PATH_RE = /\b((?:[A-Za-z_][\w]*::)*[A-Za-z_][\w]*)::dsl\b/g;

/**
 * Extract Diesel DSL usages from a Rust source file.
 *
 * For each usage we report the bare (last `::` segment) table name so callers
 * can name-resolve against parsed `table!` blocks regardless of the import
 * path used at the call site.
 *
 * Pre-processing: string literals (`"..."`, `r"..."`, `r#"..."#`, `'c'`) and
 * comments (`//`, `/_*_..._*_/`) are masked with spaces (length-preserving) before
 * the regex sweeps so that things like `let s = "users::table";` and
 * `// uses users::table` don't synthesize false edges. Line numbers are
 * preserved because masking keeps `\n` intact.
 *
 * Known v1 unsupported DSL patterns (deliberately not modelled — emitted as
 * generic `REFERENCES_TABLE (table_path)` edges if they happen to mention
 * `<table>::table` literally, otherwise silently ignored):
 *
 *   - JOIN targets in `.inner_join(other_table::table)` / `.left_join(...)` —
 *     these will show up via the generic `table_path` sweep (kind
 *     `REFERENCES_TABLE`), but the JOIN semantics are not tagged.
 *   - `diesel::sql_query("SELECT ... FROM users")` — raw SQL strings are
 *     masked out by string-literal stripping; raw-SQL FROM/JOIN inference is
 *     a future extension.
 *   - `select(<table>::dsl::col)` and `.filter(<table>::dsl::col.eq(...))` are
 *     captured as `QUERIES` via the `dsl_path` sweep.
 *
 * Known v1 schema-modelling caveats (see {@link parseTableMacros}):
 *
 *   - The column node uses the Rust field name as authored in `table!`. A
 *     `#[sql_name = "..."]` annotation on the column is discarded — the SQL
 *     column name is not recovered.
 */
export function extractDieselDslUsages(content: string): DieselDslUsage[] {
  if (!DSL_HINT_SUBSTRINGS.some((s) => content.includes(s))) return [];

  // Mask Rust string/char literals and comments so they cannot synthesize
  // bogus edges. Length-preserving so all offsets (and therefore line
  // numbers) refer to the original source.
  const masked = maskRustStringsAndComments(content);

  const lineOffsets = buildLineOffsets(masked);
  const out: DieselDslUsage[] = [];

  // Spans of `::table` consumed by the higher-specificity write patterns,
  // keyed by the END offset of `::table` (i.e. `m.index + m[0].length`).
  // The generic `table_path` sweep matches at the start of the path ident,
  // which is a DIFFERENT offset than the write sweeps' `m.index` — so
  // de-duplicating by start offset (the original v1 strategy) failed to
  // suppress double emission. End offsets coincide because both patterns
  // anchor on `::table\b`. See regression test `does not double-emit ...`.
  const consumedTableEnds = new Set<number>();

  const sweep = (
    re: RegExp,
    kind: DieselDslUsage['kind'],
    pattern: DieselDslUsage['pattern'],
  ): void => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked)) !== null) {
      const endIdx = m.index + m[0].length;

      // The generic `table_path` sweep must not re-emit for `::table` spans
      // already claimed by a more specific (insert/update/delete) sweep.
      if (pattern === 'table_path' && consumedTableEnds.has(endIdx)) continue;

      // Insert/update/delete sweeps stake a claim on this `::table` span.
      if (pattern === 'insert_into' || pattern === 'update' || pattern === 'delete') {
        consumedTableEnds.add(endIdx);
      }

      const path = m[1];
      const bare = path.includes('::') ? path.slice(path.lastIndexOf('::') + 2) : path;
      // Skip the literal `table` segment when someone writes `table::table`
      // (which has no semantic value here).
      if (bare === 'table') continue;
      out.push({
        table: bare,
        kind,
        pattern,
        lineNumber: lineNumberAtOffset(lineOffsets, m.index) + 1,
      });
    }
  };

  sweep(INSERT_RE, 'WRITES', 'insert_into');
  sweep(UPDATE_RE, 'WRITES', 'update');
  sweep(DELETE_RE, 'WRITES', 'delete');
  sweep(TABLE_PATH_RE, 'REFERENCES_TABLE', 'table_path');
  sweep(DSL_PATH_RE, 'QUERIES', 'dsl_path');

  return out;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function isIdentChar(c: string): boolean {
  return (
    (c >= 'a' && c <= 'z') ||
    (c >= 'A' && c <= 'Z') ||
    (c >= '0' && c <= '9') ||
    c === '_'
  );
}

/**
 * Find the index of the delimiter that closes the one at `openIdx`.
 *
 * Naive depth counter — Diesel macro bodies do not contain string/char
 * literals that include the macro's delimiter, so a simple stack is safe.
 * Returns `-1` if no match is found.
 */
function findMatchingDelimiter(
  s: string,
  openIdx: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 1;
  for (let i = openIdx + 1; i < s.length; i++) {
    const c = s[i];
    if (c === openChar) depth++;
    else if (c === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Strip Rust `//` line comments and `/_*_*_/` block comments (slashes intentionally
 *  decorated so this JSDoc itself does not contain a literal block-comment close).
 *  Does not handle nested blocks. */
function stripRustComments(s: string): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const n = s[i + 1];
    if (c === '/' && n === '/') {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < s.length - 1 && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Split a SQL CREATE-TABLE body on top-level commas (ignoring nested parens). */
function splitTopLevelCommas(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/**
 * Replace Rust string/char literals and comments with spaces, preserving
 * length and newline positions so caller offsets and line numbers still
 * resolve against the original source.
 *
 * Handles:
 *   - `"..."` with `\"` escape
 *   - raw strings `r"..."`, `r#"..."#`, `r##"..."##`, etc.
 *   - byte strings `b"..."`, `b'c'`, byte raw `br#"..."#`
 *   - char literals `'c'`, `'\n'`, `'\u{1F600}'`
 *   - `//` line comments
 *   - `/_*_..._*_/` block comments (Rust nests them; we count depth)
 *
 * Anything inside these spans is replaced with ` ` (spaces) except `\n`
 * which is preserved verbatim so line numbering still works.
 */
function maskRustStringsAndComments(s: string): string {
  const out: string[] = new Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s[i];

  const blank = (start: number, end: number): void => {
    for (let k = start; k < end && k < s.length; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
  };

  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const n = s[i + 1];

    // Line comment.
    if (c === '/' && n === '/') {
      let j = i + 2;
      while (j < s.length && s[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    // Block comment (Rust nests them).
    if (c === '/' && n === '*') {
      let j = i + 2;
      let depth = 1;
      while (j < s.length - 1 && depth > 0) {
        if (s[j] === '/' && s[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (s[j] === '*' && s[j + 1] === '/') {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      blank(i, j);
      i = j;
      continue;
    }
    // Char literal: must start at `'` with a preceding non-identifier char
    // so we don't misread lifetime annotations like `'a` in `&'a str`.
    if (c === "'") {
      const prev = i > 0 ? s[i - 1] : '';
      const isLifetimeContext = isIdentChar(prev) || prev === '&';
      // A char is `'X'` or `'\X'` or `'\u{...}'`; lifetimes are `'name`
      // (no closing quote on the same token). We detect a char literal by
      // peeking ahead for a balanced closing quote within a short window.
      const closeIdx = findRustCharClose(s, i);
      if (!isLifetimeContext && closeIdx !== -1) {
        blank(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
      // Otherwise treat as a lifetime / unrelated apostrophe; leave intact.
      i++;
      continue;
    }
    // Raw string: r"..."  r#"..."#  br##"..."##  rb"..."  (rb is non-standard but harmless).
    if ((c === 'r' || (c === 'b' && n === 'r') || (c === 'r' && n === 'b')) && !isIdentChar(i > 0 ? s[i - 1] : '')) {
      // Find prefix end: rb / br / r followed by 0+ `#` then `"`.
      let p = i;
      if (s[p] === 'b') p++;
      if (s[p] === 'r') p++;
      else { i++; continue; }
      if (s[p] === 'b') p++; // `rb"..."` form
      let hashes = 0;
      while (p < s.length && s[p] === '#') { hashes++; p++; }
      if (s[p] !== '"') { i++; continue; }
      // Body starts at p+1; closes at `"` followed by `hashes` `#`s.
      let j = p + 1;
      while (j < s.length) {
        if (s[j] === '"') {
          let h = 0;
          while (h < hashes && s[j + 1 + h] === '#') h++;
          if (h === hashes) { j = j + 1 + hashes; break; }
        }
        j++;
      }
      blank(i, j);
      i = j;
      continue;
    }
    // Byte string b"..." (non-raw).
    if (c === 'b' && n === '"' && !isIdentChar(i > 0 ? s[i - 1] : '')) {
      let j = i + 2;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) j += 2;
        else j++;
      }
      blank(i, j + 1);
      i = j + 1;
      continue;
    }
    // Plain string "...".
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) j += 2;
        else j++;
      }
      blank(i, j + 1);
      i = j + 1;
      continue;
    }
    i++;
  }
  return out.join('');
}

/**
 * Find the closing `'` of a Rust char literal starting at `i` (which points
 * to the opening `'`). Returns the index of the closing quote, or `-1` if it
 * doesn't look like a char literal (likely a lifetime annotation instead).
 *
 * A Rust char body is at most a handful of characters; we cap the search at
 * 8 characters past the open quote to avoid runaway over lifetimes.
 */
function findRustCharClose(s: string, i: number): number {
  const max = Math.min(s.length, i + 12);
  let j = i + 1;
  if (j >= max) return -1;
  if (s[j] === '\\') {
    // Escape: `\n`, `\xNN`, `\u{...}`, etc. Walk until the matching `'`.
    j++;
    if (j < max && s[j] === 'u' && s[j + 1] === '{') {
      j += 2;
      while (j < max && s[j] !== '}') j++;
      j++;
    } else {
      // Single-character (or `xNN`) escape — let the next loop find `'`.
      while (j < max && s[j] !== "'") j++;
    }
  } else {
    j++;
  }
  if (j < max && s[j] === "'") return j;
  return -1;
}

/**
 * Replace SQL string literals, quoted idents, and comments with spaces,
 * preserving length and newline positions.
 *
 * Handles:
 *   - `'...'` with `''` escape (SQL standard)
 *   - `"..."` quoted idents (Postgres / standard SQL)
 *   - `` `...` `` quoted idents (MySQL)
 *   - `--` line comments
 *   - `/_*_..._*_/` block comments
 */
function maskSqlStringsAndComments(s: string): string {
  const out: string[] = new Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s[i];

  const blank = (start: number, end: number): void => {
    for (let k = start; k < end && k < s.length; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
  };

  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const n = s[i + 1];

    // Line comment.
    if (c === '-' && n === '-') {
      let j = i + 2;
      while (j < s.length && s[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    // Block comment (not nested in standard SQL).
    if (c === '/' && n === '*') {
      let j = i + 2;
      while (j < s.length - 1 && !(s[j] === '*' && s[j + 1] === '/')) j++;
      j += 2;
      blank(i, j);
      i = j;
      continue;
    }
    // Single-quoted string (SQL standard: `''` is an escaped quote).
    if (c === "'") {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "'") {
          if (s[j + 1] === "'") {
            j += 2; // Escaped quote: keep scanning.
            continue;
          }
          break;
        }
        j++;
      }
      blank(i, j + 1);
      i = j + 1;
      continue;
    }
    // Double-quoted identifier (Postgres). Permits `""` escape.
    if (c === '"') {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '"') {
          if (s[j + 1] === '"') {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      blank(i, j + 1);
      i = j + 1;
      continue;
    }
    // Backtick identifier (MySQL).
    if (c === '`') {
      let j = i + 1;
      while (j < s.length && s[j] !== '`') j++;
      blank(i, j + 1);
      i = j + 1;
      continue;
    }
    i++;
  }
  return out.join('');
}

function buildLineOffsets(content: string): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') offsets.push(i);
  }
  return offsets;
}

/** Return 0-based line number at character offset (binary search). */
function lineNumberAtOffset(lineOffsets: number[], offset: number): number {
  let lo = 0;
  let hi = lineOffsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lineOffsets[mid] < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
