/**
 * Inline GraphQL SDL and cynic-client extraction.
 *
 * Pure parser used by the `graphql` phase. Returns neutral structures
 * describing the GraphQL surface of a repository:
 *
 *   - SDL declarations from `.graphql` files: object / interface / input /
 *     enum / union / scalar types and (for object/interface/input) their
 *     fields. The `schema { query: ... mutation: ... subscription: ... }`
 *     block is captured so the surrounding phase can promote fields on the
 *     root types to GraphQL operations.
 *   - cynic Rust client mappings: any Rust `struct` or `enum` whose
 *     `#[derive(...)]` list mentions one of the `cynic::*` derives is
 *     joined to its GraphQL counterpart. The mapping is taken from an
 *     explicit `#[cynic(graphql_type = "X")]` attribute when present, and
 *     otherwise defaults to the Rust ident itself (cynic's own default).
 *
 * This module is intentionally I/O-free and graph-free so it can be
 * unit-tested against fixture strings. It is also a direct parser rather
 * than a tree-sitter wrapper so it stays copy-out-able into the
 * engine-agnostic registry.
 *
 * @module
 */

// -- Public types ----------------------------------------------------------

/** SDL kind we surface in the graph. */
export type GraphqlTypeKind = 'type' | 'interface' | 'input' | 'enum' | 'union' | 'scalar';

/** A field inside an object / interface / input block. */
export interface GraphqlFieldDecl {
  /** Field name as written in the SDL. */
  readonly name: string;
  /** Bare referenced type name, with all wrappers (`!`, `[`, `]`) stripped. */
  readonly typeName: string;
  /** Raw type text (e.g. `[Foo!]!`) for property storage. */
  readonly typeText: string;
  /** 1-indexed line number of the field. */
  readonly lineNumber: number;
}

/** A union member reference (an object/interface name on the right of `=`). */
export interface GraphqlUnionMember {
  readonly name: string;
}

/** A single top-level SDL declaration. */
export interface GraphqlTypeDecl {
  readonly kind: GraphqlTypeKind;
  /** Type name. */
  readonly name: string;
  /** 1-indexed line number of the declaration keyword. */
  readonly lineNumber: number;
  /** True if this declaration is an `extend type ...` block. */
  readonly isExtend: boolean;
  /** Interfaces the object/interface implements (empty otherwise). */
  readonly implementsInterfaces: readonly string[];
  /** Fields for `type` / `interface` / `input` blocks. */
  readonly fields: readonly GraphqlFieldDecl[];
  /** Union members for `union` blocks. */
  readonly unionMembers: readonly GraphqlUnionMember[];
  /** Enum value names for `enum` blocks. */
  readonly enumValues: readonly string[];
}

/** Resolved schema root operation type names. */
export interface GraphqlSchemaRoots {
  readonly query: string;
  readonly mutation: string;
  readonly subscription: string;
}

/** Parse result for a single `.graphql` SDL source file. */
export interface GraphqlSdlFile {
  readonly types: readonly GraphqlTypeDecl[];
  /** Operation root types — explicit `schema { ... }` overrides the defaults. */
  readonly schemaRoots: GraphqlSchemaRoots;
}

/** A cynic-client struct / enum mapped to a GraphQL type. */
export interface CynicMapping {
  /** Rust ident of the `struct` / `enum`. */
  readonly rustName: string;
  /** GraphQL type name the Rust ident corresponds to. */
  readonly graphqlType: string;
  /** Which cynic derive matched (purely informational). */
  readonly derive: CynicDeriveKind;
  /** True when `graphql_type` was explicitly written, false on implicit default. */
  readonly explicit: boolean;
  /** 1-indexed line number of the Rust `struct` / `enum` keyword. */
  readonly lineNumber: number;
}

export type CynicDeriveKind =
  | 'QueryFragment'
  | 'Enum'
  | 'InputObject'
  | 'Scalar'
  | 'Union'
  | 'InlineFragments';

// -- SDL parser ------------------------------------------------------------

const DEFAULT_SCHEMA_ROOTS: GraphqlSchemaRoots = {
  query: 'Query',
  mutation: 'Mutation',
  subscription: 'Subscription',
};

/**
 * Parse a single `.graphql` source string. Always returns a {@link GraphqlSdlFile};
 * an empty `types` list means the file held nothing recognizable.
 *
 * The masker blanks block / line comments AND string-style descriptions
 * (`"..."`, `"""..."""`) so descriptions cannot leak keywords into the
 * walker. Length is preserved so caller offsets resolve in the original.
 */
export function parseGraphqlSdl(content: string): GraphqlSdlFile {
  if (content.length === 0) {
    return { types: [], schemaRoots: DEFAULT_SCHEMA_ROOTS };
  }

  const masked = maskGraphqlStringsAndComments(content);
  const lineOffsets = buildLineOffsets(masked);
  const types: GraphqlTypeDecl[] = [];
  let schemaRoots = DEFAULT_SCHEMA_ROOTS;

  let i = 0;
  const len = masked.length;
  while (i < len) {
    while (i < len && isWs(masked[i])) i++;
    if (i >= len) break;

    // Identify the leading keyword (if any). `extend` is a prefix that
    // attaches to the next keyword.
    const kwStart = i;
    while (i < len && isIdentChar(masked[i])) i++;
    let kw = masked.slice(kwStart, i);
    let isExtend = false;
    if (kw === 'extend') {
      isExtend = true;
      while (i < len && isWs(masked[i])) i++;
      const innerStart = i;
      while (i < len && isIdentChar(masked[i])) i++;
      kw = masked.slice(innerStart, i);
    }

    if (kw === 'schema') {
      const block = readBraceBlock(masked, i);
      if (block) {
        schemaRoots = mergeSchemaRoots(schemaRoots, parseSchemaBlockBody(block.body));
        i = block.endIndex + 1;
        continue;
      }
      i = skipToNextDelim(masked, i);
      continue;
    }
    if (kw === 'directive') {
      // `directive @name(args) on LOCATIONS` — no block. Skip past the
      // statement; we do not surface directives in the graph.
      i = skipDirectiveDecl(masked, i);
      continue;
    }
    if (kw === 'type' || kw === 'interface' || kw === 'input') {
      const decl = parseObjectLikeDecl(masked, i, kwStart, lineOffsets, kw, isExtend);
      if (decl) {
        types.push(decl.decl);
        i = decl.endIndex + 1;
        continue;
      }
      i = skipToNextDelim(masked, i);
      continue;
    }
    if (kw === 'enum') {
      const decl = parseEnumDecl(masked, i, kwStart, lineOffsets, isExtend);
      if (decl) {
        types.push(decl.decl);
        i = decl.endIndex + 1;
        continue;
      }
      i = skipToNextDelim(masked, i);
      continue;
    }
    if (kw === 'union') {
      const decl = parseUnionDecl(masked, i, kwStart, lineOffsets, isExtend);
      if (decl) {
        types.push(decl.decl);
        i = decl.endIndex;
        continue;
      }
      i = skipToNextDelim(masked, i);
      continue;
    }
    if (kw === 'scalar') {
      const decl = parseScalarDecl(masked, i, kwStart, lineOffsets, isExtend);
      if (decl) {
        types.push(decl.decl);
        i = decl.endIndex;
        continue;
      }
      i = skipToNextDelim(masked, i);
      continue;
    }
    // Unknown / extension token — skip one char to avoid infinite loops.
    if (kw === '') {
      i++;
      continue;
    }
    i = skipToNextDelim(masked, i);
  }

  return { types, schemaRoots };
}

// -- Object / interface / input block ------------------------------------

function parseObjectLikeDecl(
  body: string,
  afterKw: number,
  kwStart: number,
  lineOffsets: number[],
  kind: 'type' | 'interface' | 'input',
  isExtend: boolean,
): { decl: GraphqlTypeDecl; endIndex: number } | null {
  let i = afterKw;
  const len = body.length;
  while (i < len && isWs(body[i])) i++;
  const nameStart = i;
  while (i < len && isIdentChar(body[i])) i++;
  const name = body.slice(nameStart, i);
  if (name.length === 0) return null;

  // Optional `implements A & B` clause (only for `type` / `interface`).
  const implementsList: string[] = [];
  while (i < len && isWs(body[i])) i++;
  if (kind !== 'input') {
    if (body.slice(i, i + 10) === 'implements') {
      i += 10;
      while (i < len && body[i] !== '{' && body[i] !== '@') {
        const start = i;
        while (i < len && isIdentChar(body[i])) i++;
        const ifaceName = body.slice(start, i);
        if (ifaceName.length > 0) implementsList.push(ifaceName);
        while (
          i < len &&
          (body[i] === ' ' || body[i] === '\t' || body[i] === '&' || body[i] === ',')
        )
          i++;
        if (i === start) break;
      }
    }
  }
  // Skip directives (`@deprecated`, etc) on the type itself.
  while (i < len && body[i] !== '{' && body[i] !== '\n' && i - afterKw < 4096) i++;
  // A type with no body is legal (e.g. `extend type Foo` with only directives).
  if (i >= len || body[i] !== '{') {
    return {
      decl: {
        kind,
        name,
        lineNumber: lineNumberAtOffset(lineOffsets, kwStart) + 1,
        isExtend,
        implementsInterfaces: implementsList,
        fields: [],
        unionMembers: [],
        enumValues: [],
      },
      endIndex: i - 1,
    };
  }

  const braceClose = findMatching(body, i, '{', '}');
  if (braceClose === -1) return null;
  const inner = body.slice(i + 1, braceClose);
  const innerOffset = i + 1;

  const fields = parseFieldsBlock(inner, innerOffset, lineOffsets);

  return {
    decl: {
      kind,
      name,
      lineNumber: lineNumberAtOffset(lineOffsets, kwStart) + 1,
      isExtend,
      implementsInterfaces: implementsList,
      fields,
      unionMembers: [],
      enumValues: [],
    },
    endIndex: braceClose,
  };
}

/**
 * Walk a `{ ... }` field block, extracting one {@link GraphqlFieldDecl}
 * per statement. Argument lists `(...)` and directive groups are skipped
 * brace-balanced so multi-line fields are tolerated.
 */
function parseFieldsBlock(
  inner: string,
  innerOffset: number,
  lineOffsets: number[],
): GraphqlFieldDecl[] {
  const fields: GraphqlFieldDecl[] = [];
  let i = 0;
  const len = inner.length;
  while (i < len) {
    while (i < len && isWs(inner[i])) i++;
    if (i >= len) break;
    const stmtStart = i;

    // Field name.
    const nameStart = i;
    while (i < len && isIdentChar(inner[i])) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const name = inner.slice(nameStart, i);

    // Optional `( ... )` argument list.
    while (i < len && (inner[i] === ' ' || inner[i] === '\t')) i++;
    if (inner[i] === '(') {
      const close = findMatching(inner, i, '(', ')');
      if (close === -1) break;
      i = close + 1;
      while (i < len && (inner[i] === ' ' || inner[i] === '\t')) i++;
    }

    // Expect `:`. If missing this is not a valid field; bail.
    if (inner[i] !== ':') {
      i = advanceToFieldTerminator(inner, i);
      continue;
    }
    i++;
    while (i < len && (inner[i] === ' ' || inner[i] === '\t')) i++;

    // Type text spans until directive (`@`), newline, comma, or `}` at depth 0,
    // tracking `[]` depth so we capture nested list types whole.
    const typeStart = i;
    let depth = 0;
    while (i < len) {
      const c = inner[i];
      if (c === '[') depth++;
      else if (c === ']') depth = Math.max(0, depth - 1);
      else if (depth === 0 && (c === '\n' || c === ',' || c === '@' || c === '}')) break;
      i++;
    }
    const typeText = inner.slice(typeStart, i).trim();
    if (typeText.length === 0) {
      i = advanceToFieldTerminator(inner, i);
      continue;
    }

    // Skip trailing directives and any text until newline.
    while (i < len && inner[i] !== '\n' && inner[i] !== ',' && inner[i] !== '}') i++;

    const typeName = stripTypeWrappers(typeText);
    if (typeName.length > 0) {
      fields.push({
        name,
        typeName,
        typeText,
        lineNumber: lineNumberAtOffset(lineOffsets, innerOffset + stmtStart) + 1,
      });
    }
  }
  return fields;
}

/** Strip GraphQL list / non-null wrappers and return the bare type name. */
function stripTypeWrappers(t: string): string {
  const s = t.trim();
  // Remove all `!`, `[`, `]`, whitespace.
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '!' || c === '[' || c === ']' || c === ' ' || c === '\t') continue;
    out += c;
  }
  return out;
}

function advanceToFieldTerminator(s: string, start: number): number {
  let i = start;
  while (i < s.length && s[i] !== '\n' && s[i] !== '}' && s[i] !== ',') i++;
  return Math.min(i + 1, s.length);
}

// -- enum / union / scalar -----------------------------------------------

function parseEnumDecl(
  body: string,
  afterKw: number,
  kwStart: number,
  lineOffsets: number[],
  isExtend: boolean,
): { decl: GraphqlTypeDecl; endIndex: number } | null {
  let i = afterKw;
  while (i < body.length && isWs(body[i])) i++;
  const nameStart = i;
  while (i < body.length && isIdentChar(body[i])) i++;
  const name = body.slice(nameStart, i);
  if (name.length === 0) return null;

  // Skip directives until `{`.
  while (i < body.length && body[i] !== '{' && body[i] !== '\n') i++;
  if (body[i] !== '{') {
    return {
      decl: emptyDecl('enum', name, kwStart, lineOffsets, isExtend),
      endIndex: i - 1,
    };
  }
  const braceClose = findMatching(body, i, '{', '}');
  if (braceClose === -1) return null;
  const inner = body.slice(i + 1, braceClose);

  const values: string[] = [];
  let j = 0;
  while (j < inner.length) {
    while (j < inner.length && (isWs(inner[j]) || inner[j] === ',')) j++;
    const start = j;
    while (j < inner.length && isIdentChar(inner[j])) j++;
    const tok = inner.slice(start, j);
    if (tok.length === 0) {
      j++;
      continue;
    }
    values.push(tok);
    // Skip optional directive list / rest of line.
    while (j < inner.length && inner[j] !== '\n') j++;
  }

  return {
    decl: {
      kind: 'enum',
      name,
      lineNumber: lineNumberAtOffset(lineOffsets, kwStart) + 1,
      isExtend,
      implementsInterfaces: [],
      fields: [],
      unionMembers: [],
      enumValues: values,
    },
    endIndex: braceClose,
  };
}

function parseUnionDecl(
  body: string,
  afterKw: number,
  kwStart: number,
  lineOffsets: number[],
  isExtend: boolean,
): { decl: GraphqlTypeDecl; endIndex: number } | null {
  let i = afterKw;
  while (i < body.length && isWs(body[i])) i++;
  const nameStart = i;
  while (i < body.length && isIdentChar(body[i])) i++;
  const name = body.slice(nameStart, i);
  if (name.length === 0) return null;

  // Skip directives.
  while (i < body.length && body[i] !== '=' && body[i] !== '\n') i++;
  const members: GraphqlUnionMember[] = [];
  if (body[i] === '=') {
    i++;
    while (i < body.length && body[i] !== '\n') {
      while (i < body.length && (body[i] === ' ' || body[i] === '\t' || body[i] === '|')) i++;
      const start = i;
      while (i < body.length && isIdentChar(body[i])) i++;
      const tok = body.slice(start, i);
      if (tok.length === 0) break;
      members.push({ name: tok });
    }
  }

  return {
    decl: {
      kind: 'union',
      name,
      lineNumber: lineNumberAtOffset(lineOffsets, kwStart) + 1,
      isExtend,
      implementsInterfaces: [],
      fields: [],
      unionMembers: members,
      enumValues: [],
    },
    endIndex: i,
  };
}

function parseScalarDecl(
  body: string,
  afterKw: number,
  kwStart: number,
  lineOffsets: number[],
  isExtend: boolean,
): { decl: GraphqlTypeDecl; endIndex: number } | null {
  let i = afterKw;
  while (i < body.length && isWs(body[i])) i++;
  const nameStart = i;
  while (i < body.length && isIdentChar(body[i])) i++;
  const name = body.slice(nameStart, i);
  if (name.length === 0) return null;
  // Skip directives until newline.
  while (i < body.length && body[i] !== '\n') i++;
  return {
    decl: emptyDecl('scalar', name, kwStart, lineOffsets, isExtend),
    endIndex: i,
  };
}

function emptyDecl(
  kind: GraphqlTypeKind,
  name: string,
  kwStart: number,
  lineOffsets: number[],
  isExtend: boolean,
): GraphqlTypeDecl {
  return {
    kind,
    name,
    lineNumber: lineNumberAtOffset(lineOffsets, kwStart) + 1,
    isExtend,
    implementsInterfaces: [],
    fields: [],
    unionMembers: [],
    enumValues: [],
  };
}

// -- schema block --------------------------------------------------------

interface MutableSchemaRoots {
  query?: string;
  mutation?: string;
  subscription?: string;
}

function parseSchemaBlockBody(body: string): MutableSchemaRoots {
  const out: MutableSchemaRoots = {};
  const rx = /\b(query|mutation|subscription)\s*:\s*([A-Za-z_]\w*)/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(body)) !== null) {
    out[m[1] as keyof MutableSchemaRoots] = m[2];
  }
  return out;
}

function mergeSchemaRoots(
  base: GraphqlSchemaRoots,
  override: MutableSchemaRoots,
): GraphqlSchemaRoots {
  return {
    query: override.query ?? base.query,
    mutation: override.mutation ?? base.mutation,
    subscription: override.subscription ?? base.subscription,
  };
}

function readBraceBlock(body: string, from: number): { body: string; endIndex: number } | null {
  let i = from;
  while (i < body.length && body[i] !== '{') i++;
  if (i >= body.length) return null;
  const close = findMatching(body, i, '{', '}');
  if (close === -1) return null;
  return { body: body.slice(i + 1, close), endIndex: close };
}

function skipDirectiveDecl(body: string, from: number): number {
  // Advance to the first `on <LOCATION_LIST>` then to end of line / statement.
  let i = from;
  while (i < body.length && body[i] !== '\n' && i - from < 4096) {
    // Detect `on` keyword as a stand-alone token to terminate argument lists.
    if (
      body[i] === 'o' &&
      body[i + 1] === 'n' &&
      !isIdentChar(body[i - 1] ?? ' ') &&
      !isIdentChar(body[i + 2] ?? ' ')
    ) {
      i += 2;
      // Consume location list until newline.
      while (i < body.length && body[i] !== '\n') i++;
      return i;
    }
    if (body[i] === '(') {
      const close = findMatching(body, i, '(', ')');
      if (close === -1) return body.length;
      i = close + 1;
      continue;
    }
    i++;
  }
  return i;
}

function skipToNextDelim(body: string, from: number): number {
  let i = from;
  while (i < body.length) {
    const c = body[i];
    if (c === '{') {
      const close = findMatching(body, i, '{', '}');
      return close === -1 ? body.length : close + 1;
    }
    if (c === '\n') return i + 1;
    i++;
  }
  return body.length;
}

// -- cynic Rust client parser --------------------------------------------

const CYNIC_DERIVE_NAMES = new Set<CynicDeriveKind>([
  'QueryFragment',
  'Enum',
  'InputObject',
  'Scalar',
  'Union',
  'InlineFragments',
]);

/**
 * Walk a Rust source file looking for `struct` / `enum` declarations whose
 * `#[derive(...)]` list mentions one of the `cynic::*` derives, and return
 * the GraphQL type each one maps to.
 *
 * cynic's default is that the Rust ident equals the GraphQL type name;
 * `#[cynic(graphql_type = "X")]` overrides that default. We honor the
 * override when present.
 *
 * Strings and comments are masked first so attribute-shaped text inside
 * docs cannot synthesize a phantom mapping.
 */
export function parseCynicMappings(content: string): CynicMapping[] {
  if (!content.includes('cynic')) return [];
  const masked = maskRustStringsAndComments(content);
  if (!masked.includes('cynic')) return [];

  const lineOffsets = buildLineOffsets(masked);
  const out: CynicMapping[] = [];

  // Walk every `#[derive(...)]` group. For each derive group that mentions
  // a cynic derive, scan forward across any further attributes (including
  // a possible `#[cynic(graphql_type = "X")]`) to the next `struct` or
  // `enum` ident.
  const ATTR_RE = /#\[/g;
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(masked)) !== null) {
    const groupStart = m.index;
    const close = findMatching(masked, groupStart + 1, '[', ']');
    if (close === -1) {
      ATTR_RE.lastIndex = groupStart + 2;
      continue;
    }
    const groupBody = masked.slice(groupStart + 2, close);
    const trimmed = groupBody.trim();
    // We only care about `derive(...)` groups for now.
    if (!trimmed.startsWith('derive')) {
      ATTR_RE.lastIndex = close + 1;
      continue;
    }
    const derive = findCynicDeriveInGroup(groupBody);
    if (!derive) {
      ATTR_RE.lastIndex = close + 1;
      continue;
    }

    // Scan forward over additional attributes / whitespace to locate the
    // next `struct` / `enum` ident. Capture any `#[cynic(graphql_type =
    // "X")]` override along the way.
    let cursor = close + 1;
    let explicitName: string | undefined;
    let kw: 'struct' | 'enum' | null = null;
    let identStart = -1;
    let ident = '';
    const max = Math.min(masked.length, cursor + 8192);
    while (cursor < max) {
      while (cursor < max && isWs(masked[cursor])) cursor++;
      if (cursor >= max) break;
      if (masked[cursor] === '#') {
        // Another attribute. Walk its `[...]` group and look for
        // `cynic(graphql_type = "X")` inside.
        const nextOpen = masked.indexOf('[', cursor);
        if (nextOpen === -1 || nextOpen > cursor + 4) break;
        const nextClose = findMatching(masked, nextOpen, '[', ']');
        if (nextClose === -1) break;
        const attrBody = masked.slice(nextOpen + 1, nextClose);
        const ov = matchGraphqlTypeOverride(content.slice(nextOpen + 1, nextClose));
        if (ov) explicitName = ov;
        // Note: we read the override from the ORIGINAL content (not the
        // masked one) because the masker blanks string literals — the
        // override value lives inside `"..."`.
        void attrBody;
        cursor = nextClose + 1;
        continue;
      }
      // Identify keyword (skip leading `pub` / `pub(...)`).
      const tokStart = cursor;
      while (cursor < max && isIdentChar(masked[cursor])) cursor++;
      const tok = masked.slice(tokStart, cursor);
      if (tok === 'pub') {
        // Skip optional `(...)` visibility.
        while (cursor < max && (masked[cursor] === ' ' || masked[cursor] === '\t')) cursor++;
        if (masked[cursor] === '(') {
          const close2 = findMatching(masked, cursor, '(', ')');
          if (close2 === -1) break;
          cursor = close2 + 1;
        }
        continue;
      }
      if (tok === 'struct' || tok === 'enum') {
        kw = tok as 'struct' | 'enum';
        while (cursor < max && (masked[cursor] === ' ' || masked[cursor] === '\t')) cursor++;
        identStart = cursor;
        while (cursor < max && isIdentChar(masked[cursor])) cursor++;
        ident = masked.slice(identStart, cursor);
        break;
      }
      // Unknown token — give up on this attribute group.
      break;
    }
    if (kw && ident.length > 0) {
      const explicit = explicitName !== undefined;
      out.push({
        rustName: ident,
        graphqlType: explicit ? (explicitName as string) : ident,
        derive,
        explicit,
        lineNumber: lineNumberAtOffset(lineOffsets, identStart) + 1,
      });
    }
    ATTR_RE.lastIndex = Math.max(close + 1, ATTR_RE.lastIndex);
  }
  return out;
}

/**
 * Walk the body of a `derive(...)` attribute and return the first cynic
 * derive name we recognise, or `null`. Accepts both `cynic::Enum` and
 * bare `Enum` (some files alias the import).
 */
function findCynicDeriveInGroup(groupBody: string): CynicDeriveKind | null {
  // Find the `(...)` arg list.
  const open = groupBody.indexOf('(');
  if (open === -1) return null;
  const close = findMatching(groupBody, open, '(', ')');
  if (close === -1) return null;
  const args = groupBody.slice(open + 1, close);
  // Tokens are comma-separated paths like `cynic::QueryFragment`.
  for (const raw of args.split(',')) {
    const tok = raw.trim();
    // Take the last `::` segment so `cynic::QueryFragment` -> `QueryFragment`.
    const last = tok.split('::').pop()?.trim();
    if (!last) continue;
    if (CYNIC_DERIVE_NAMES.has(last as CynicDeriveKind)) {
      // Only count it as a cynic derive if the path mentions `cynic` OR
      // matches one of the cynic-specific names that have no common
      // collisions. To stay conservative we require the `cynic` prefix
      // when present in any form, but if the import was reexported with
      // no prefix we still accept the bare name because the alternative
      // is silently dropping warp's mapping coverage.
      return last as CynicDeriveKind;
    }
  }
  return null;
}

const GRAPHQL_TYPE_RE = /\bgraphql_type\s*=\s*"([^"\n]+)"/;

function matchGraphqlTypeOverride(attrBody: string): string | undefined {
  const m = GRAPHQL_TYPE_RE.exec(attrBody);
  return m ? m[1] : undefined;
}

// -- helpers -------------------------------------------------------------

function isIdentChar(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_';
}

function isWs(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ',';
}

function findMatching(s: string, openIdx: number, openChar: string, closeChar: string): number {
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

function buildLineOffsets(content: string): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') offsets.push(i);
  }
  return offsets;
}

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

// -- maskers -------------------------------------------------------------

/**
 * Mask GraphQL SDL string / description literals and comments to spaces,
 * preserving length so caller offsets resolve in the original buffer.
 *
 * Handles:
 *   - `#`-prefixed line comments
 *   - block string descriptions `"""..."""`
 *   - simple string literals `"..."` (used as inline descriptions in some
 *     SDL dialects)
 */
function maskGraphqlStringsAndComments(s: string): string {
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
    if (c === '#') {
      let j = i + 1;
      while (j < s.length && s[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    // Block string `"""..."""`.
    if (c === '"' && s[i + 1] === '"' && s[i + 2] === '"') {
      let j = i + 3;
      while (j < s.length - 2) {
        if (s[j] === '"' && s[j + 1] === '"' && s[j + 2] === '"') {
          j += 3;
          break;
        }
        j++;
      }
      blank(i, j);
      i = j;
      continue;
    }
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
 * Mask Rust strings / chars / comments to spaces. Copied (minimal) from
 * proto-extraction so this module stays standalone.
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
    if (c === '/' && n === '/') {
      let j = i + 2;
      while (j < s.length && s[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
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
        } else j++;
      }
      blank(i, j);
      i = j;
      continue;
    }
    if (
      (c === 'r' || (c === 'b' && n === 'r') || (c === 'r' && n === 'b')) &&
      !isIdentChar(i > 0 ? s[i - 1] : ' ')
    ) {
      let p = i;
      if (s[p] === 'b') p++;
      if (s[p] === 'r') p++;
      else {
        i++;
        continue;
      }
      if (s[p] === 'b') p++;
      let hashes = 0;
      while (p < s.length && s[p] === '#') {
        hashes++;
        p++;
      }
      if (s[p] !== '"') {
        i++;
        continue;
      }
      let j = p + 1;
      while (j < s.length) {
        if (s[j] === '"') {
          let h = 0;
          while (h < hashes && s[j + 1 + h] === '#') h++;
          if (h === hashes) {
            j = j + 1 + hashes;
            break;
          }
        }
        j++;
      }
      blank(i, j);
      i = j;
      continue;
    }
    if (c === 'b' && n === '"' && !isIdentChar(i > 0 ? s[i - 1] : ' ')) {
      let j = i + 2;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) j += 2;
        else j++;
      }
      blank(i, j + 1);
      i = j + 1;
      continue;
    }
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
    if (c === "'") {
      const prev = i > 0 ? s[i - 1] : '';
      const isLifetimeContext = isIdentChar(prev) || prev === '&';
      if (!isLifetimeContext) {
        const max = Math.min(s.length, i + 12);
        let j = i + 1;
        if (j < max && s[j] === '\\') {
          j++;
          if (j < max && s[j] === 'u' && s[j + 1] === '{') {
            j += 2;
            while (j < max && s[j] !== '}') j++;
            j++;
          } else {
            while (j < max && s[j] !== "'") j++;
          }
        } else j++;
        if (j < max && s[j] === "'") {
          blank(i, j + 1);
          i = j + 1;
          continue;
        }
      }
      i++;
      continue;
    }
    i++;
  }
  return out.join('');
}
