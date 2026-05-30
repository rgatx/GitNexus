/**
 * Inline feature-flag and telemetry-event extraction.
 *
 * Pure parser used by the `featureflag` phase. Locates three things in Rust
 * source files:
 *
 *   1. The `FeatureFlag` enum body (typically a single `enum FeatureFlag {
 *      ... }` block). We return the variant names so the phase can synthesize
 *      one CodeElement per flag.
 *   2. `FeatureFlag::<Variant>` reference sites anywhere in the codebase, so
 *      the phase can join each reference to its enclosing Function/Method and
 *      emit a `GATED_BY` edge.
 *   3. `register_telemetry_event!(TypeName)` macro invocations, so the phase
 *      can synthesize one CodeElement per registered event and emit a
 *      `REGISTERS_EVENT` edge from the enclosing symbol.
 *
 * This module is intentionally I/O-free and graph-free so it can be
 * unit-tested against fixture strings; the surrounding phase
 * (`featureflag.ts`) does the filesystem walking and graph mutation.
 *
 * @module
 */

// -- Public types ---------------------------------------------------------

/** A `FeatureFlag` enum variant captured from the definition site. */
export interface FeatureFlagVariant {
  /** Variant name as written in the enum body (e.g. `Changelog`). */
  readonly name: string;
  /** 1-indexed line number of the variant inside the enum body. */
  readonly lineNumber: number;
}

/** A `FeatureFlag::<Variant>` reference site. */
export interface FeatureFlagReference {
  readonly variant: string;
  /** 1-indexed line number of the reference. */
  readonly lineNumber: number;
}

/** A `register_telemetry_event!(TypeName)` macro invocation. */
export interface TelemetryEventRegistration {
  /** The single ident passed to the macro. */
  readonly name: string;
  /** 1-indexed line number of the invocation. */
  readonly lineNumber: number;
}

// -- FeatureFlag enum body parser -----------------------------------------

/**
 * Match a Rust enum definition for `FeatureFlag` (with or without `pub`).
 * We scan for the keyword + name; the opening brace is located afterwards
 * with a small forward scan so we can tolerate `#[derive(...)]` or generic
 * parameters between `enum FeatureFlag` and `{`.
 */
const FEATUREFLAG_ENUM_RE = /\b(?:pub(?:\s*\([^)]*\))?\s+)?enum\s+FeatureFlag\b/g;

/**
 * Parse every `FeatureFlag` enum block in a Rust source file and return the
 * variant names.
 *
 * The enum body is found by locating `enum FeatureFlag`, scanning forward to
 * the first top-level `{`, then walking brace-balanced to its matching `}`.
 * String/char literals and comments are masked first so a `// FeatureFlag::X`
 * comment or a doc-comment `/// FeatureFlag::Y` cannot pollute the variant
 * list.
 */
export function parseFeatureFlagEnumVariants(content: string): FeatureFlagVariant[] {
  if (!content.includes('FeatureFlag')) return [];
  const masked = maskRustStringsAndComments(content);
  if (!FEATUREFLAG_ENUM_RE.test(masked)) return [];

  const lineOffsets = buildLineOffsets(masked);
  const variants: FeatureFlagVariant[] = [];

  FEATUREFLAG_ENUM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FEATUREFLAG_ENUM_RE.exec(masked)) !== null) {
    // Scan forward from the end of the match for the opening `{`. Anything
    // between `enum FeatureFlag` and `{` is whitespace or attributes that
    // were already blanked by the masker.
    let i = m.index + m[0].length;
    while (i < masked.length && masked[i] !== '{') i++;
    if (i >= masked.length) continue;
    const bodyEnd = findMatchingDelimiter(masked, i, '{', '}');
    if (bodyEnd === -1) continue;

    const body = masked.slice(i + 1, bodyEnd);
    extractEnumVariants(body, i + 1, lineOffsets, variants);
    FEATUREFLAG_ENUM_RE.lastIndex = bodyEnd + 1;
  }
  return variants;
}

/**
 * Pull variant names from an enum body. Variants are top-level identifiers
 * that appear at the start of a top-level item, optionally followed by
 * `(...)` (tuple variant), `{...}` (struct variant), `= <expr>`
 * (discriminant), or a trailing `,`.
 *
 * The body has already been comment/string masked, so a stray `Foo` inside a
 * comment will appear as blanks. We track depth on `<>`, `()`, `[]`, and
 * `{}` so type parameters, tuple/struct payloads, and nested expressions do
 * not contribute false variants.
 */
function extractEnumVariants(
  body: string,
  bodyStartOffset: number,
  lineOffsets: number[],
  out: FeatureFlagVariant[],
): void {
  // Capture items split by top-level commas, mirroring the SQL parser's
  // splitter but tolerant of all four bracket pairs.
  const items = splitTopLevelCommas(body);
  let cursor = 0;
  for (const raw of items) {
    const start = body.indexOf(raw, cursor);
    cursor = start + raw.length;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    // Strip leading attribute lines like `#[serde(rename = "x")]` that
    // attach to the variant. Attributes can span multiple lines via
    // bracket-balanced `[...]`, so we walk them off the front rather than
    // running a single-line regex.
    const stripped = stripLeadingAttributes(trimmed);
    if (stripped.length === 0) continue;
    const variantMatch = /^([A-Z][A-Za-z0-9_]*)\b/.exec(stripped);
    if (!variantMatch) continue;
    const variantName = variantMatch[1];
    // Locate the variant ident inside the raw slice so the line number
    // points at the variant, not at a preceding attribute or whitespace.
    const variantOffsetInRaw = raw.indexOf(variantName);
    const absOffset =
      variantOffsetInRaw >= 0
        ? bodyStartOffset + start + variantOffsetInRaw
        : bodyStartOffset + start;
    out.push({
      name: variantName,
      lineNumber: lineNumberAtOffset(lineOffsets, absOffset) + 1,
    });
  }
}

/**
 * Walk leading `#[...]` attribute groups (and surrounding whitespace) off
 * the front of an enum-variant slice. Attributes can be nested or span
 * multiple lines so we depth-count `[...]`.
 */
function stripLeadingAttributes(s: string): string {
  let i = 0;

  while (true) {
    // Skip leading whitespace.
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++;
    if (i >= s.length) return '';
    if (s[i] !== '#') break;
    // Consume `#` then optional `!` then a `[...]` group.
    i++;
    if (s[i] === '!') i++;
    if (s[i] !== '[') return s.slice(i).trim();
    let depth = 1;
    i++;
    while (i < s.length && depth > 0) {
      if (s[i] === '[') depth++;
      else if (s[i] === ']') depth--;
      i++;
    }
  }
  return s.slice(i);
}

// -- FeatureFlag reference scanner ----------------------------------------

/**
 * `FeatureFlag::<Variant>` reference. We accept the bare path (most common)
 * as well as a path-qualified form like `warp_features::FeatureFlag::X`
 * by anchoring on `FeatureFlag::` and capturing the trailing ident.
 *
 * Restricting the captured ident to PascalCase keeps us from matching
 * `FeatureFlag::some_function` style accesses, which are not enum variants.
 */
const FEATUREFLAG_REF_RE = /\bFeatureFlag::([A-Z][A-Za-z0-9_]*)\b/g;

/**
 * Extract all `FeatureFlag::<Variant>` reference sites from a Rust source
 * file.
 *
 * Strings, char literals, and comments are masked before scanning so a
 * `// FeatureFlag::X is used here` line cannot synthesize a phantom edge.
 *
 * Reference sites inside the enum definition itself are NOT filtered out
 * here; callers that want to exclude the definition file can pass it
 * through with `lineNumber` knowledge or simply skip the schema file
 * altogether. Today's phase keeps all sites because the enum file rarely
 * mentions its own variants via the `FeatureFlag::X` path syntax.
 */
export function extractFeatureFlagReferences(content: string): FeatureFlagReference[] {
  if (!content.includes('FeatureFlag::')) return [];
  const masked = maskRustStringsAndComments(content);
  if (!masked.includes('FeatureFlag::')) return [];

  const lineOffsets = buildLineOffsets(masked);
  const out: FeatureFlagReference[] = [];

  FEATUREFLAG_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FEATUREFLAG_REF_RE.exec(masked)) !== null) {
    out.push({
      variant: m[1],
      lineNumber: lineNumberAtOffset(lineOffsets, m.index) + 1,
    });
  }
  return out;
}

// -- Telemetry event registration scanner ---------------------------------

/**
 * `register_telemetry_event!(TypeName)`, with optional path prefix
 * (`warp_core::register_telemetry_event!(...)`). The macro takes a single
 * ident in every observed call site in warp.
 */
const REGISTER_TELEMETRY_RE =
  /\b(?:[A-Za-z_][\w]*::)*register_telemetry_event!\s*\(\s*([A-Za-z_][\w]*)\s*\)/g;

/**
 * Extract all `register_telemetry_event!(TypeName)` invocations from a Rust
 * source file. As with the FeatureFlag scanner, strings/comments are masked
 * first so docs that mention the macro do not pollute the registry.
 */
export function extractTelemetryEventRegistrations(content: string): TelemetryEventRegistration[] {
  if (!content.includes('register_telemetry_event!')) return [];
  const masked = maskRustStringsAndComments(content);
  if (!masked.includes('register_telemetry_event!')) return [];

  const lineOffsets = buildLineOffsets(masked);
  const out: TelemetryEventRegistration[] = [];

  REGISTER_TELEMETRY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REGISTER_TELEMETRY_RE.exec(masked)) !== null) {
    out.push({
      name: m[1],
      lineNumber: lineNumberAtOffset(lineOffsets, m.index) + 1,
    });
  }
  return out;
}

// -- Helpers (copied from diesel-extraction to keep this module standalone)

function isIdentChar(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_';
}

/**
 * Find the index of the delimiter that closes the one at `openIdx`.
 * Naive depth counter. Returns `-1` if no match is found.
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

/**
 * Split a body string on top-level commas (ignoring nested `()`, `[]`, `{}`,
 * and `<>`). Used to isolate one enum variant per slice.
 */
function splitTopLevelCommas(s: string): string[] {
  const parts: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let depthAngle = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depthParen++;
    else if (c === ')') depthParen = Math.max(0, depthParen - 1);
    else if (c === '[') depthBracket++;
    else if (c === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (c === '{') depthBrace++;
    else if (c === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (c === '<') depthAngle++;
    else if (c === '>') depthAngle = Math.max(0, depthAngle - 1);
    else if (
      c === ',' &&
      depthParen === 0 &&
      depthBracket === 0 &&
      depthBrace === 0 &&
      depthAngle === 0
    ) {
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
 * resolve against the original source. See diesel-extraction.ts for the
 * documented edge cases this handles.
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
    // Char literal vs lifetime.
    if (c === "'") {
      const prev = i > 0 ? s[i - 1] : '';
      const isLifetimeContext = isIdentChar(prev) || prev === '&';
      const closeIdx = findRustCharClose(s, i);
      if (!isLifetimeContext && closeIdx !== -1) {
        blank(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
      i++;
      continue;
    }
    // Raw / byte-raw string.
    if (
      (c === 'r' || (c === 'b' && n === 'r') || (c === 'r' && n === 'b')) &&
      !isIdentChar(i > 0 ? s[i - 1] : '')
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
    // Byte string b"...".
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

function findRustCharClose(s: string, i: number): number {
  const max = Math.min(s.length, i + 12);
  let j = i + 1;
  if (j >= max) return -1;
  if (s[j] === '\\') {
    j++;
    if (j < max && s[j] === 'u' && s[j + 1] === '{') {
      j += 2;
      while (j < max && s[j] !== '}') j++;
      j++;
    } else {
      while (j < max && s[j] !== "'") j++;
    }
  } else {
    j++;
  }
  if (j < max && s[j] === "'") return j;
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
