/**
 * Inline proto3 / gRPC schema extraction.
 *
 * Pure parser used by the `proto` phase. Walks `.proto` source files and
 * returns neutral structures describing the wire-protocol surface:
 *
 *   - `syntax` (proto2 / proto3 / unset)
 *   - top-level `package` (used as a name prefix for cross-language joins)
 *   - `service` blocks and their `rpc` declarations (with input / output
 *     message references and client / server streaming flags)
 *   - `message` blocks and their immediate fields, including nested message
 *     and enum declarations promoted to the top level
 *   - `enum` blocks (values are extracted as a flat list)
 *
 * This module is intentionally I/O-free and graph-free so it can be
 * unit-tested against fixture strings; the surrounding phase (`proto.ts`) does
 * the filesystem walking and graph mutation.
 *
 * It is also a direct, dependency-free parser rather than a tree-sitter
 * wrapper so it stays copy-out-able into the engine-agnostic registry.
 *
 * @module
 */

// -- Public types ----------------------------------------------------------

/** A single field inside a `message` body. */
export interface ProtoField {
  /** Snake-case field name as written in the proto source. */
  readonly name: string;
  /** Raw type token (e.g. `string`, `repeated Foo`, `map<string, int32>`). */
  readonly typeText: string;
  /** Field number from the `= <n>` clause when present, otherwise null. */
  readonly fieldNumber: number | null;
  /** Whether the field carries the `repeated` modifier. */
  readonly isRepeated: boolean;
  /** Whether the field carries the `optional` modifier (proto3). */
  readonly isOptional: boolean;
  /** Whether the field lives inside a `oneof { ... }` block. */
  readonly isOneofMember: boolean;
  /** Containing `oneof` group name when `isOneofMember` is true. */
  readonly oneofName?: string;
  /** 1-indexed line number of the field declaration. */
  readonly lineNumber: number;
}

/** A `message` block parsed out of a `.proto` source file. */
export interface ProtoMessage {
  /** Bare message name (without enclosing-message qualifier). */
  readonly name: string;
  /** Dotted qualifier when nested (`Outer.Inner`), else equal to `name`. */
  readonly qualifiedName: string;
  /** Fields in declaration order. */
  readonly fields: readonly ProtoField[];
  /** 1-indexed line of the `message` keyword. */
  readonly lineNumber: number;
}

/** An `enum` block. */
export interface ProtoEnum {
  readonly name: string;
  readonly qualifiedName: string;
  readonly values: readonly string[];
  readonly lineNumber: number;
}

/** A single `rpc Foo (X) returns (Y);` declaration. */
export interface ProtoRpc {
  readonly name: string;
  /** Input message name with `stream` modifier stripped. */
  readonly inputType: string;
  /** Output message name with `stream` modifier stripped. */
  readonly outputType: string;
  readonly clientStreaming: boolean;
  readonly serverStreaming: boolean;
  readonly lineNumber: number;
}

/** A `service { ... }` block. */
export interface ProtoService {
  readonly name: string;
  readonly rpcs: readonly ProtoRpc[];
  readonly lineNumber: number;
}

/** Top-level parser result for a single `.proto` file. */
export interface ProtoFile {
  /** `"proto3"`, `"proto2"`, or `null` if the file has no `syntax` line. */
  readonly syntax: 'proto2' | 'proto3' | null;
  /** Dotted `package` value, or empty string if no `package` directive. */
  readonly packageName: string;
  /** Top-level + recursively-promoted nested messages. */
  readonly messages: readonly ProtoMessage[];
  /** Top-level + recursively-promoted nested enums. */
  readonly enums: readonly ProtoEnum[];
  /** Top-level services. */
  readonly services: readonly ProtoService[];
}

// -- Public entry points ---------------------------------------------------

/**
 * Parse a single `.proto` source string. Always returns a {@link ProtoFile};
 * empty results indicate the file had no recognized declarations.
 */
export function parseProtoFile(content: string): ProtoFile {
  if (content.length === 0) {
    return emptyResult();
  }

  // Mask strings + comments so keywords inside docs or option strings cannot
  // trick the block scanner. Length is preserved so all line numbers
  // computed against the masked buffer also resolve in the original.
  const masked = maskProtoStringsAndComments(content);
  const lineOffsets = buildLineOffsets(masked);

  // `syntax` and `package` carry quoted / dotted values that the masker
  // would blank — read them from the raw source instead so the values
  // survive. A `syntax` directive inside a string would not survive the
  // outer `=` / `;` shape required by the regex.
  const syntax = parseSyntax(content);
  const packageName = parsePackage(content);

  const services: ProtoService[] = [];
  const messages: ProtoMessage[] = [];
  const enums: ProtoEnum[] = [];

  walkTopLevelBlocks(masked, lineOffsets, '', services, messages, enums);

  return {
    syntax,
    packageName,
    messages,
    enums,
    services,
  };
}

// -- syntax / package directives ------------------------------------------

/** Locate `syntax = "..."` and normalize to a known token. */
function parseSyntax(content: string): 'proto2' | 'proto3' | null {
  const m = /\bsyntax\s*=\s*"(proto2|proto3)"\s*;/.exec(content);
  return m ? (m[1] as 'proto2' | 'proto3') : null;
}

/** Locate the (first) `package foo.bar;` directive. */
function parsePackage(content: string): string {
  const m = /\bpackage\s+([A-Za-z_][\w.]*)\s*;/.exec(content);
  return m ? m[1] : '';
}

// -- Top-level walker ------------------------------------------------------

/**
 * Walk top-level declarations (service / message / enum) inside `body`,
 * recursing into messages to promote nested messages and enums to the flat
 * result lists with a dotted qualified name (`Outer.Inner`).
 *
 * The walker steps through balanced braces so a stray `message` keyword
 * inside an option string or unrelated declaration cannot confuse it (those
 * have already been blanked by {@link maskProtoStringsAndComments}, so the
 * keyword would not appear at this stage anyway).
 */
function walkTopLevelBlocks(
  body: string,
  lineOffsets: number[],
  parentQualifier: string,
  services: ProtoService[],
  messages: ProtoMessage[],
  enums: ProtoEnum[],
): void {
  let i = 0;
  const len = body.length;
  while (i < len) {
    // Fast skip of whitespace, comments-blanked-to-spaces, and stray semis.
    while (i < len && isSkipChar(body[i])) i++;
    if (i >= len) break;

    // Identify the leading keyword (if any).
    const kwStart = i;
    while (i < len && isIdentChar(body[i])) i++;
    const kw = body.slice(kwStart, i);

    if (kw === 'service') {
      const svc = parseServiceBlock(body, i, kwStart, lineOffsets);
      if (svc) {
        services.push(svc.service);
        i = svc.endIndex + 1;
        continue;
      }
      i = skipToNextSemicolonOrBrace(body, i);
      continue;
    }
    if (kw === 'message') {
      const msg = parseMessageBlock(body, i, kwStart, lineOffsets, parentQualifier);
      if (msg) {
        messages.push(msg.message);
        // Recurse into the nested body to promote nested message / enum.
        walkTopLevelBlocks(
          msg.innerBody,
          lineOffsets,
          msg.message.qualifiedName,
          services,
          messages,
          enums,
        );
        i = msg.endIndex + 1;
        continue;
      }
      i = skipToNextSemicolonOrBrace(body, i);
      continue;
    }
    if (kw === 'enum') {
      const en = parseEnumBlock(body, i, kwStart, lineOffsets, parentQualifier);
      if (en) {
        enums.push(en.enumDecl);
        i = en.endIndex + 1;
        continue;
      }
      i = skipToNextSemicolonOrBrace(body, i);
      continue;
    }

    // Other top-level statements (`syntax`, `package`, `import`, `option`,
    // `extend`, ...) — skip past their terminator. Top-level `option`s and
    // similar use `;`; we already strip strings so quoted braces cannot
    // confuse the scanner.
    if (kw === '') {
      // Unknown character; advance one.
      i++;
      continue;
    }
    i = skipToNextSemicolonOrBrace(body, i);
  }
}

/**
 * Advance past the next `;` or balanced `{ ... }` block, whichever comes
 * first. Used to skip statements / blocks the walker does not understand.
 */
function skipToNextSemicolonOrBrace(body: string, start: number): number {
  let i = start;
  const len = body.length;
  while (i < len) {
    const c = body[i];
    if (c === ';') return i + 1;
    if (c === '{') {
      const end = findMatchingBrace(body, i);
      return end === -1 ? len : end + 1;
    }
    i++;
  }
  return len;
}

// -- service block parser --------------------------------------------------

function parseServiceBlock(
  body: string,
  afterKw: number,
  kwStart: number,
  lineOffsets: number[],
): { service: ProtoService; endIndex: number } | null {
  let i = afterKw;
  const len = body.length;
  while (i < len && (body[i] === ' ' || body[i] === '\t' || body[i] === '\n' || body[i] === '\r'))
    i++;
  const nameStart = i;
  while (i < len && isIdentChar(body[i])) i++;
  const name = body.slice(nameStart, i);
  if (name.length === 0) return null;
  while (i < len && body[i] !== '{') i++;
  if (i >= len) return null;
  const braceOpen = i;
  const braceClose = findMatchingBrace(body, braceOpen);
  if (braceClose === -1) return null;

  const inner = body.slice(braceOpen + 1, braceClose);
  const rpcs: ProtoRpc[] = [];
  let j = 0;
  while (j < inner.length) {
    while (j < inner.length && isSkipChar(inner[j])) j++;
    if (j >= inner.length) break;
    // Only `rpc` declarations matter; other statements (option, etc.) are
    // skipped by walking to the next `;` or balanced `{}`.
    const rpcStart = j;
    while (j < inner.length && isIdentChar(inner[j])) j++;
    const kw = inner.slice(rpcStart, j);
    if (kw !== 'rpc') {
      j = skipToNextSemicolonOrBrace(inner, rpcStart === j ? j + 1 : j);
      continue;
    }
    const parsed = parseRpcDecl(inner, j, rpcStart, lineOffsets, braceOpen + 1);
    if (parsed) {
      rpcs.push(parsed.rpc);
      j = parsed.endIndex + 1;
    } else {
      j = skipToNextSemicolonOrBrace(inner, j);
    }
  }

  return {
    service: {
      name,
      rpcs,
      lineNumber: lineNumberAtOffset(lineOffsets, kwStart) + 1,
    },
    endIndex: braceClose,
  };
}

/**
 * Parse a single `rpc Name (Input) returns (Output);` declaration. Both the
 * input and output may carry a leading `stream` modifier.
 */
function parseRpcDecl(
  inner: string,
  afterKw: number,
  rpcStart: number,
  lineOffsets: number[],
  innerOffsetInFile: number,
): { rpc: ProtoRpc; endIndex: number } | null {
  let i = afterKw;
  const len = inner.length;
  while (i < len && (inner[i] === ' ' || inner[i] === '\t')) i++;
  const nameStart = i;
  while (i < len && isIdentChar(inner[i])) i++;
  const name = inner.slice(nameStart, i);
  if (name.length === 0) return null;
  while (i < len && inner[i] !== '(') i++;
  if (i >= len) return null;
  const inputOpen = i;
  const inputClose = findMatching(inner, inputOpen, '(', ')');
  if (inputClose === -1) return null;
  const inputRaw = inner.slice(inputOpen + 1, inputClose).trim();
  const { stream: clientStreaming, name: inputType } = stripStreamPrefix(inputRaw);

  i = inputClose + 1;
  // `returns`
  while (
    i < len &&
    (inner[i] === ' ' || inner[i] === '\t' || inner[i] === '\n' || inner[i] === '\r')
  )
    i++;
  const returnsStart = i;
  while (i < len && isIdentChar(inner[i])) i++;
  if (inner.slice(returnsStart, i) !== 'returns') return null;
  while (i < len && inner[i] !== '(') i++;
  if (i >= len) return null;
  const outOpen = i;
  const outClose = findMatching(inner, outOpen, '(', ')');
  if (outClose === -1) return null;
  const outRaw = inner.slice(outOpen + 1, outClose).trim();
  const { stream: serverStreaming, name: outputType } = stripStreamPrefix(outRaw);

  // Trailing `;` or `{ ... }`
  i = outClose + 1;
  while (
    i < len &&
    (inner[i] === ' ' || inner[i] === '\t' || inner[i] === '\n' || inner[i] === '\r')
  )
    i++;
  let endIdx: number;
  if (i < len && inner[i] === '{') {
    const closeBrace = findMatchingBrace(inner, i);
    endIdx = closeBrace === -1 ? len - 1 : closeBrace;
  } else {
    // Walk to the next `;`.
    while (i < len && inner[i] !== ';') i++;
    endIdx = i < len ? i : len - 1;
  }

  return {
    rpc: {
      name,
      inputType,
      outputType,
      clientStreaming,
      serverStreaming,
      lineNumber: lineNumberAtOffset(lineOffsets, innerOffsetInFile + rpcStart) + 1,
    },
    endIndex: endIdx,
  };
}

function stripStreamPrefix(raw: string): { stream: boolean; name: string } {
  const m = /^stream\s+(.+)$/.exec(raw);
  if (m) return { stream: true, name: m[1].trim() };
  return { stream: false, name: raw };
}

// -- message block parser --------------------------------------------------

function parseMessageBlock(
  body: string,
  afterKw: number,
  kwStart: number,
  lineOffsets: number[],
  parentQualifier: string,
): { message: ProtoMessage; innerBody: string; endIndex: number } | null {
  let i = afterKw;
  const len = body.length;
  while (i < len && (body[i] === ' ' || body[i] === '\t' || body[i] === '\n' || body[i] === '\r'))
    i++;
  const nameStart = i;
  while (i < len && isIdentChar(body[i])) i++;
  const name = body.slice(nameStart, i);
  if (name.length === 0) return null;
  while (i < len && body[i] !== '{') i++;
  if (i >= len) return null;
  const braceOpen = i;
  const braceClose = findMatchingBrace(body, braceOpen);
  if (braceClose === -1) return null;

  const innerBody = body.slice(braceOpen + 1, braceClose);
  const fields = parseMessageFields(innerBody, lineOffsets, braceOpen + 1);
  const qualifiedName = parentQualifier ? `${parentQualifier}.${name}` : name;

  return {
    message: {
      name,
      qualifiedName,
      fields,
      lineNumber: lineNumberAtOffset(lineOffsets, kwStart) + 1,
    },
    innerBody,
    endIndex: braceClose,
  };
}

/**
 * Parse field declarations out of a message body. Handles plain fields,
 * `repeated`, `optional`, `oneof { ... }` groups, and `map<K, V>` types.
 *
 * Nested `message` / `enum` declarations inside the body are NOT returned
 * here — they are recursed into by {@link walkTopLevelBlocks} so they
 * surface as top-level entries with a dotted qualified name.
 */
function parseMessageFields(
  body: string,
  lineOffsets: number[],
  bodyOffsetInFile: number,
): ProtoField[] {
  const out: ProtoField[] = [];
  let i = 0;
  const len = body.length;
  while (i < len) {
    while (i < len && isSkipChar(body[i])) i++;
    if (i >= len) break;

    // Identify the leading token. Could be a modifier, a type, `oneof`,
    // `reserved`, `extensions`, a nested `message` / `enum`, an `option`.
    const tokStart = i;
    while (i < len && isIdentChar(body[i])) i++;
    const tok = body.slice(tokStart, i);

    if (tok === 'oneof') {
      // `oneof Name { field type = n; ... }`
      while (i < len && (body[i] === ' ' || body[i] === '\t')) i++;
      const nameStart = i;
      while (i < len && isIdentChar(body[i])) i++;
      const oneofName = body.slice(nameStart, i);
      while (i < len && body[i] !== '{') i++;
      if (i >= len) break;
      const open = i;
      const close = findMatchingBrace(body, open);
      if (close === -1) break;
      const inner = body.slice(open + 1, close);
      parseFlatFields(inner, lineOffsets, bodyOffsetInFile + open + 1, oneofName, out);
      i = close + 1;
      continue;
    }
    if (tok === 'message' || tok === 'enum') {
      // Nested type — skip the whole block; the outer walker handles them.
      while (i < len && body[i] !== '{') i++;
      if (i >= len) break;
      const close = findMatchingBrace(body, i);
      if (close === -1) break;
      i = close + 1;
      continue;
    }
    if (tok === 'reserved' || tok === 'extensions' || tok === 'option' || tok === 'extend') {
      // Not a field; skip to the next `;` or balanced block.
      i = skipToNextSemicolonOrBrace(body, i);
      continue;
    }
    if (tok === '') {
      // Stray character; advance.
      i++;
      continue;
    }

    // Otherwise treat `tok` as the start of a field. Re-parse from `tokStart`
    // to recover modifier flags and the type token.
    const stmtEnd = findStatementEnd(body, tokStart);
    const stmt = body.slice(tokStart, stmtEnd);
    const field = parseFieldStatement(stmt);
    if (field) {
      out.push({
        ...field,
        isOneofMember: false,
        lineNumber: lineNumberAtOffset(lineOffsets, bodyOffsetInFile + tokStart) + 1,
      });
    }
    i = stmtEnd + 1;
  }
  return out;
}

/**
 * Parse the inner of a `oneof { ... }` block. Each member is a normal field
 * statement (no `repeated`, no `optional`); the parser still accepts them
 * defensively.
 */
function parseFlatFields(
  body: string,
  lineOffsets: number[],
  bodyOffsetInFile: number,
  oneofName: string,
  out: ProtoField[],
): void {
  let i = 0;
  const len = body.length;
  while (i < len) {
    while (i < len && isSkipChar(body[i])) i++;
    if (i >= len) break;
    const tokStart = i;
    while (i < len && isIdentChar(body[i])) i++;
    const tok = body.slice(tokStart, i);
    if (tok === 'option' || tok === 'reserved') {
      i = skipToNextSemicolonOrBrace(body, i);
      continue;
    }
    if (tok === '') {
      i++;
      continue;
    }
    const stmtEnd = findStatementEnd(body, tokStart);
    const stmt = body.slice(tokStart, stmtEnd);
    const field = parseFieldStatement(stmt);
    if (field) {
      out.push({
        ...field,
        isOneofMember: true,
        oneofName,
        lineNumber: lineNumberAtOffset(lineOffsets, bodyOffsetInFile + tokStart) + 1,
      });
    }
    i = stmtEnd + 1;
  }
}

/**
 * Find the index of the `;` that closes a field statement starting at
 * `start`. Honors `<>` depth so `map<string, int32> foo = 1;` is treated as
 * a single statement.
 */
function findStatementEnd(body: string, start: number): number {
  let depthAngle = 0;
  let depthBracket = 0;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (c === '<') depthAngle++;
    else if (c === '>') depthAngle = Math.max(0, depthAngle - 1);
    else if (c === '[') depthBracket++;
    else if (c === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (c === ';' && depthAngle === 0 && depthBracket === 0) return i;
  }
  return body.length;
}

/**
 * Parse a single proto field statement (without the trailing `;`). Returns
 * `null` if the statement does not look like a field.
 *
 * Accepts:
 *   - `Type name = 1;`
 *   - `repeated Type name = 1;`
 *   - `optional Type name = 1;`
 *   - `map<K, V> name = 1;`
 *   - `Type name = 1 [deprecated = true];`
 */
function parseFieldStatement(
  stmt: string,
): Omit<ProtoField, 'lineNumber' | 'isOneofMember' | 'oneofName'> | null {
  // Strip trailing `[options]` block if present.
  let s = stmt;
  const optIdx = findUnquotedChar(s, '[');
  if (optIdx !== -1) s = s.slice(0, optIdx);
  s = s.trim();
  if (s.length === 0) return null;

  // Pull off `repeated` / `optional` modifiers.
  let isRepeated = false;
  let isOptional = false;
  const repMatch = /^(repeated)\s+(.+)$/.exec(s);
  if (repMatch) {
    isRepeated = true;
    s = repMatch[2];
  }
  const optMatch = /^(optional)\s+(.+)$/.exec(s);
  if (optMatch) {
    isOptional = true;
    s = optMatch[2];
  }

  // `map<K, V> name = n`
  if (s.startsWith('map')) {
    const m = /^(map\s*<[^>]+>)\s+([A-Za-z_]\w*)\s*=\s*(\d+)\s*$/.exec(s);
    if (m) {
      return {
        name: m[2],
        typeText: m[1].replace(/\s+/g, ''),
        fieldNumber: Number(m[3]),
        isRepeated,
        isOptional,
      };
    }
  }

  // `Type name = n` (the type may contain `.`; the name is the last ident
  // before `=`, the type is everything before that). `=` is required.
  const eqIdx = s.indexOf('=');
  if (eqIdx === -1) {
    // Field number is optional in older proto syntax; we still want to
    // capture name + type for visibility.
    const m = /^([\w.]+)\s+([A-Za-z_]\w*)\s*$/.exec(s.trim());
    if (!m) return null;
    return {
      name: m[2],
      typeText: m[1],
      fieldNumber: null,
      isRepeated,
      isOptional,
    };
  }
  const head = s.slice(0, eqIdx).trim();
  const tail = s.slice(eqIdx + 1).trim();
  const headMatch = /^([\w.]+)\s+([A-Za-z_]\w*)\s*$/.exec(head);
  if (!headMatch) return null;
  const numMatch = /^(\d+)\s*$/.exec(tail);
  return {
    name: headMatch[2],
    typeText: headMatch[1],
    fieldNumber: numMatch ? Number(numMatch[1]) : null,
    isRepeated,
    isOptional,
  };
}

// -- enum block parser ----------------------------------------------------

function parseEnumBlock(
  body: string,
  afterKw: number,
  kwStart: number,
  lineOffsets: number[],
  parentQualifier: string,
): { enumDecl: ProtoEnum; endIndex: number } | null {
  let i = afterKw;
  const len = body.length;
  while (i < len && (body[i] === ' ' || body[i] === '\t' || body[i] === '\n' || body[i] === '\r'))
    i++;
  const nameStart = i;
  while (i < len && isIdentChar(body[i])) i++;
  const name = body.slice(nameStart, i);
  if (name.length === 0) return null;
  while (i < len && body[i] !== '{') i++;
  if (i >= len) return null;
  const braceOpen = i;
  const braceClose = findMatchingBrace(body, braceOpen);
  if (braceClose === -1) return null;
  const inner = body.slice(braceOpen + 1, braceClose);

  const values: string[] = [];
  let j = 0;
  while (j < inner.length) {
    while (j < inner.length && isSkipChar(inner[j])) j++;
    if (j >= inner.length) break;
    const tokStart = j;
    while (j < inner.length && isIdentChar(inner[j])) j++;
    const tok = inner.slice(tokStart, j);
    if (tok === 'option' || tok === 'reserved') {
      j = skipToNextSemicolonOrBrace(inner, j);
      continue;
    }
    if (tok === '') {
      j++;
      continue;
    }
    // Expect `IDENT = NUMBER;`
    const stmtEnd = findStatementEnd(inner, tokStart);
    const stmt = inner.slice(tokStart, stmtEnd);
    const m = /^([A-Za-z_]\w*)\s*=\s*-?\d+\s*(?:\[.*\])?\s*$/.exec(stmt.trim());
    if (m) values.push(m[1]);
    j = stmtEnd + 1;
  }

  const qualifiedName = parentQualifier ? `${parentQualifier}.${name}` : name;
  return {
    enumDecl: {
      name,
      qualifiedName,
      values,
      lineNumber: lineNumberAtOffset(lineOffsets, kwStart) + 1,
    },
    endIndex: braceClose,
  };
}

// -- shared helpers --------------------------------------------------------

function emptyResult(): ProtoFile {
  return { syntax: null, packageName: '', messages: [], enums: [], services: [] };
}

function isIdentChar(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_';
}

function isSkipChar(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ';';
}

function findMatchingBrace(s: string, openIdx: number): number {
  return findMatching(s, openIdx, '{', '}');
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

/**
 * Find the first occurrence of `ch` outside of nested `()`, `{}`, `[]`, and
 * `<>` groups. Returns `-1` when not present.
 */
function findUnquotedChar(s: string, ch: string): number {
  let dp = 0;
  let db = 0;
  let dk = 0;
  let da = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    // Match the target before any depth update so callers can locate the
    // opener of a bracket group (e.g. `[`) at top level.
    if (c === ch && dp === 0 && db === 0 && dk === 0 && da === 0) return i;
    if (c === '(') dp++;
    else if (c === ')') dp = Math.max(0, dp - 1);
    else if (c === '{') db++;
    else if (c === '}') db = Math.max(0, db - 1);
    else if (c === '[') dk++;
    else if (c === ']') dk = Math.max(0, dk - 1);
    else if (c === '<') da++;
    else if (c === '>') da = Math.max(0, da - 1);
  }
  return -1;
}

/**
 * Replace proto strings and line / block comments with spaces, preserving
 * length and newline positions so caller offsets resolve against the
 * original buffer.
 */
function maskProtoStringsAndComments(s: string): string {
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
      while (j < s.length - 1 && !(s[j] === '*' && s[j + 1] === '/')) j++;
      j += 2;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      let j = i + 1;
      while (j < s.length && s[j] !== quote) {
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
