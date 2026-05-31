/**
 * Inline settings macro extraction.
 *
 * Pure parser used by the `settings` phase. Warp's settings system is built
 * around the bespoke `define_settings_group!` and `define_setting!` macros
 * (with the underlying `maybe_define_setting!` primitive used for standalone
 * settings). GitNexus does not expand macros, so tree-sitter only sees an
 * opaque `macro_invocation` token tree. To recover the settings topology we
 * descend into the macro bodies ourselves with focused regex / brace-aware
 * scanning, the same approach used for Diesel `table!` blocks.
 *
 * This module is intentionally I/O-free and graph-free so it can be
 * unit-tested against fixture strings; the surrounding phase
 * (`settings.ts`) does the filesystem walking and graph mutation.
 *
 * Inputs handled:
 *   - `define_settings_group!(GroupName, settings: [ var: Setting { ... }, ... ]);`
 *     (the `!{...}` invocation form is also accepted)
 *   - Top-level positional `define_setting!(name: type, default: ..., group: G, ...);`
 *
 * @module
 */

// -- Public types ---------------------------------------------------------

/** A single setting nested inside a `define_settings_group!` body. */
export interface SettingsGroupEntry {
  /** Snake-case field name as written in the macro body. */
  readonly varName: string;
  /** PascalCase setting struct name. */
  readonly settingName: string;
  /** 1-indexed line number of the entry inside the group body. */
  readonly lineNumber: number;
  /** TOML key from `toml_path: "..."`, when present. */
  readonly tomlPath?: string;
  /** Raw type text from `type: T`, when the inline block is present. */
  readonly settingType?: string;
  /** Raw default expression text from `default: <expr>`, when present. */
  readonly defaultValue?: string;
  /** Storage key override from `storage_key: "..."`. */
  readonly storageKey?: string;
  /** Whether `private: true` was set (defaults to undefined when absent). */
  readonly isPrivate?: boolean;
  /** Description literal from `description: "..."`. */
  readonly description?: string;
}

/** A `define_settings_group!` macro invocation. */
export interface SettingsGroup {
  /** PascalCase group identifier (e.g. `CodeSettings`). */
  readonly name: string;
  /** Generated change event type name: `${name}ChangedEvent`. */
  readonly eventName: string;
  /** 1-indexed line number where the macro invocation starts. */
  readonly lineNumber: number;
  /** Settings declared inside the `settings: [ ... ]` array. */
  readonly settings: readonly SettingsGroupEntry[];
}

/**
 * A top-level `define_setting!` invocation (positional form).
 *
 * Warp's `define_settings_group!` expands per-setting to internal
 * `define_setting!` calls but those are emitted by the macro itself, not by
 * user code; the macro_invocation token tree we see is always the outer
 * `define_settings_group!`. We still parse standalone `define_setting!`
 * because the plan mandates support for it and external callers may use it.
 */
export interface StandaloneSetting {
  /** Setting ident (first positional arg before the `:` type). */
  readonly name: string;
  /** 1-indexed line number of the invocation. */
  readonly lineNumber: number;
  /** Owning group identifier (last `::` segment of `group: ...`). */
  readonly group?: string;
  /** Raw type text from the first `name: <type>` pair. */
  readonly settingType?: string;
  /** Raw default expression text from `default: <expr>`. */
  readonly defaultValue?: string;
  /** TOML key from `toml_path: "..."`. */
  readonly tomlPath?: string;
  /** Storage key override from `storage_key: "..."`. */
  readonly storageKey?: string;
  /** Description literal from `description: "..."`. */
  readonly description?: string;
}

// -- define_settings_group! parser ----------------------------------------

/**
 * Match the start of a `define_settings_group!` macro invocation.
 * Warp uses either `!(...)` or `!{...}`; both Rust delimiter forms are
 * accepted. The capture only locates the position; the body is then
 * scanned brace-balanced because the macro body contains nested braces.
 */
const SETTINGS_GROUP_MACRO_RE = /\bdefine_settings_group!\s*[({[]/g;

/**
 * Parse every `define_settings_group!` invocation in a Rust source file.
 *
 * Returns one {@link SettingsGroup} per macro invocation. Macro bodies that
 * fail to parse are skipped silently so that one malformed invocation never
 * swallows the rest of a file.
 */
export function parseSettingsGroups(content: string): SettingsGroup[] {
  if (!content.includes('define_settings_group!')) return [];
  // Mask strings/comments BEFORE locating the macro so a doc-comment example
  // of `define_settings_group!` cannot synthesize a phantom group.
  const masked = maskRustStringsAndComments(content);
  const lineOffsets = buildLineOffsets(masked);
  const groups: SettingsGroup[] = [];

  SETTINGS_GROUP_MACRO_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SETTINGS_GROUP_MACRO_RE.exec(masked)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const openChar = masked[openIdx];
    const closeChar = openChar === '{' ? '}' : openChar === '(' ? ')' : ']';
    const bodyEnd = findMatchingDelimiter(masked, openIdx, openChar, closeChar);
    if (bodyEnd === -1) continue;

    // Use the masked body for structural scanning, but read string literals
    // (toml_path, storage_key, description) from the ORIGINAL content via
    // absolute offsets — masking blanks string bodies, so reading them off
    // the masked text would yield empty strings.
    const maskedBody = masked.slice(openIdx + 1, bodyEnd);
    const group = parseGroupBody(
      maskedBody,
      content,
      openIdx + 1,
      lineNumberAtOffset(lineOffsets, m.index) + 1,
      lineOffsets,
    );
    if (group) groups.push(group);

    SETTINGS_GROUP_MACRO_RE.lastIndex = bodyEnd + 1;
  }
  return groups;
}

/**
 * Parse one `define_settings_group!` body.
 *
 * Body shape: `GroupName, settings: [ var: Setting { ... }, var2: Setting2, ... ]`.
 * We pull off the leading group ident, locate the `settings:` keyword, then
 * walk the `[...]` array splitting on top-level commas.
 */
function parseGroupBody(
  maskedBody: string,
  originalContent: string,
  bodyStartOffset: number,
  startLine: number,
  lineOffsets: number[],
): SettingsGroup | null {
  // First non-whitespace token is the group ident.
  const headerRe = /\s*([A-Z][A-Za-z0-9_]*)\s*,\s*settings\s*:\s*\[/;
  const headerMatch = headerRe.exec(maskedBody);
  if (!headerMatch) return null;

  const name = headerMatch[1];
  const arrayOpen = headerMatch.index + headerMatch[0].length - 1; // index of `[`
  const arrayEnd = findMatchingDelimiter(maskedBody, arrayOpen, '[', ']');
  if (arrayEnd === -1) return null;

  const arrayBodyMasked = maskedBody.slice(arrayOpen + 1, arrayEnd);
  const arrayBodyAbsStart = bodyStartOffset + arrayOpen + 1;
  const settings = parseGroupEntries(
    arrayBodyMasked,
    originalContent,
    arrayBodyAbsStart,
    lineOffsets,
  );

  return {
    name,
    eventName: `${name}ChangedEvent`,
    lineNumber: startLine,
    settings,
  };
}

/**
 * Walk the `settings: [ ... ]` array body and emit one entry per
 * `var: Setting [{ ... }] [,]` item.
 *
 * The macro grammar makes the trailing comma OPTIONAL after a block-form
 * entry (`{ ... }` is itself a terminator), so a naive `splitTopLevelCommas`
 * pass conflates two adjacent block entries that lack a comma between them.
 * Instead we scan the body incrementally:
 *
 *   1. skip whitespace and any leading `#[...]` attribute groups
 *   2. capture `varName: SettingName`
 *   3. if the next non-whitespace char is `{`, balance-match the block and
 *      parse its key/value pairs; otherwise the entry has no block
 *   4. consume an optional trailing `,`
 *
 * `masked` is the string-and-comment-blanked body; `original` is the raw
 * source. Both share offsets so that string-literal values (toml_path,
 * description) can be read from `original`.
 */
function parseGroupEntries(
  masked: string,
  original: string,
  bodyAbsStart: number,
  lineOffsets: number[],
): SettingsGroupEntry[] {
  const out: SettingsGroupEntry[] = [];
  const entryHeaderRe = /^([a-z_][\w]*)\s*:\s*([A-Z][A-Za-z0-9_]*)/;
  let i = 0;
  while (i < masked.length) {
    // Skip whitespace and stray top-level commas between entries.
    while (
      i < masked.length &&
      (masked[i] === ' ' ||
        masked[i] === '\t' ||
        masked[i] === '\n' ||
        masked[i] === '\r' ||
        masked[i] === ',')
    ) {
      i++;
    }
    if (i >= masked.length) break;

    // Skip leading `#[...]` attribute groups attached to the entry.
    while (masked[i] === '#') {
      let j = i + 1;
      if (masked[j] === '!') j++;
      if (masked[j] !== '[') break;
      const close = findMatchingDelimiter(masked, j, '[', ']');
      if (close === -1) {
        i = masked.length;
        break;
      }
      i = close + 1;
      while (
        i < masked.length &&
        (masked[i] === ' ' || masked[i] === '\t' || masked[i] === '\n' || masked[i] === '\r')
      ) {
        i++;
      }
    }
    if (i >= masked.length) break;

    const entryStart = i;
    const slice = masked.slice(i);
    const headerMatch = entryHeaderRe.exec(slice);
    if (!headerMatch) {
      // Could not align on a header; advance past the next comma or `}` to
      // try again so one malformed entry does not stall the whole pass.
      i++;
      continue;
    }
    const varName = headerMatch[1];
    const settingName = headerMatch[2];
    const entryLine = lineNumberAtOffset(lineOffsets, bodyAbsStart + entryStart) + 1;
    i += headerMatch[0].length;

    // Skip whitespace to find an optional `{ ... }` block.
    let tomlPath: string | undefined;
    let settingType: string | undefined;
    let defaultValue: string | undefined;
    let storageKey: string | undefined;
    let isPrivate: boolean | undefined;
    let description: string | undefined;

    while (
      i < masked.length &&
      (masked[i] === ' ' || masked[i] === '\t' || masked[i] === '\n' || masked[i] === '\r')
    ) {
      i++;
    }
    if (masked[i] === '{') {
      const braceEnd = findMatchingDelimiter(masked, i, '{', '}');
      if (braceEnd === -1) {
        // Unbalanced — stop processing this group; the remainder cannot be
        // parsed safely.
        break;
      }
      const blockMasked = masked.slice(i + 1, braceEnd);
      const blockOriginal = original.slice(bodyAbsStart + i + 1, bodyAbsStart + braceEnd);
      const fields = parseKeyValueBlock(blockMasked, blockOriginal);
      tomlPath = fields.tomlPath;
      settingType = fields.settingType;
      defaultValue = fields.defaultValue;
      storageKey = fields.storageKey;
      isPrivate = fields.isPrivate;
      description = fields.description;
      i = braceEnd + 1;
    }

    out.push({
      varName,
      settingName,
      lineNumber: entryLine,
      tomlPath,
      settingType,
      defaultValue,
      storageKey,
      isPrivate,
      description,
    });

    // Consume an optional trailing comma.
    while (
      i < masked.length &&
      (masked[i] === ' ' || masked[i] === '\t' || masked[i] === '\n' || masked[i] === '\r')
    ) {
      i++;
    }
    if (masked[i] === ',') i++;
  }
  return out;
}

// -- define_setting! parser -----------------------------------------------

/**
 * Match the start of a top-level `define_setting!` invocation. The macro
 * uses positional `name: type, default: ..., group: ...` syntax. Path-
 * qualified call sites (`settings::macros::define_setting!`) are also
 * matched via the optional path prefix.
 */
const STANDALONE_SETTING_MACRO_RE = /\b(?:[A-Za-z_][\w]*::)*define_setting!\s*[({[]/g;

/**
 * Parse every top-level `define_setting!` invocation in a Rust source file.
 *
 * Returns one {@link StandaloneSetting} per macro invocation. The invocations
 * emitted by `define_settings_group!`'s own expansion are filtered out by
 * the `$crate::macros::define_setting!` path prefix in the macro body, which
 * is masked out as a comment/string by the time user code runs. We skip
 * lines that contain the `@base` arm tag because those are internal recursive
 * calls inside the macro definition itself.
 */
export function parseStandaloneSettings(content: string): StandaloneSetting[] {
  if (!content.includes('define_setting!')) return [];
  const masked = maskRustStringsAndComments(content);
  const lineOffsets = buildLineOffsets(masked);
  const out: StandaloneSetting[] = [];

  STANDALONE_SETTING_MACRO_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = STANDALONE_SETTING_MACRO_RE.exec(masked)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const openChar = masked[openIdx];
    const closeChar = openChar === '{' ? '}' : openChar === '(' ? ')' : ']';
    const bodyEnd = findMatchingDelimiter(masked, openIdx, openChar, closeChar);
    if (bodyEnd === -1) continue;

    const bodyMasked = masked.slice(openIdx + 1, bodyEnd);
    // Skip the recursive `@base` arm and `@<tag>` style internal forwarders
    // emitted by macro definitions themselves.
    if (/^\s*@/.test(bodyMasked)) {
      STANDALONE_SETTING_MACRO_RE.lastIndex = bodyEnd + 1;
      continue;
    }

    const headerRe = /^\s*([A-Z][A-Za-z0-9_]*)\s*:\s*([^,]+?),/;
    const headerMatch = headerRe.exec(bodyMasked);
    if (!headerMatch) {
      STANDALONE_SETTING_MACRO_RE.lastIndex = bodyEnd + 1;
      continue;
    }
    const name = headerMatch[1];
    const settingType = headerMatch[2].trim();

    // Parse the remainder as a comma-separated key:value list.
    const restMasked = bodyMasked.slice(headerMatch[0].length);
    const restAbsStart = openIdx + 1 + headerMatch[0].length;
    const restOriginal = content.slice(restAbsStart, openIdx + 1 + bodyMasked.length);
    const fields = parseKeyValueBlock(restMasked, restOriginal);

    let group: string | undefined;
    // `group: <path>` value lives in fields as raw text; pluck the last
    // `::` segment so callers can name-resolve regardless of import path.
    if (fields.rawFields && fields.rawFields.group) {
      const raw = fields.rawFields.group;
      group = raw.includes('::') ? raw.slice(raw.lastIndexOf('::') + 2) : raw;
      group = group.trim();
    }

    out.push({
      name,
      lineNumber: lineNumberAtOffset(lineOffsets, m.index) + 1,
      group,
      settingType,
      defaultValue: fields.defaultValue,
      tomlPath: fields.tomlPath,
      storageKey: fields.storageKey,
      description: fields.description,
    });

    STANDALONE_SETTING_MACRO_RE.lastIndex = bodyEnd + 1;
  }
  return out;
}

// -- Key-value block parsing ----------------------------------------------

interface KeyValueFields {
  readonly tomlPath?: string;
  readonly settingType?: string;
  readonly defaultValue?: string;
  readonly storageKey?: string;
  readonly isPrivate?: boolean;
  readonly description?: string;
  /** Raw per-field text, indexed by snake_case key. */
  readonly rawFields?: Readonly<Record<string, string>>;
}

/**
 * Parse a comma-separated `key: value, key: value` block.
 *
 * Both arguments are passed:
 *   - `masked`   — strings/comments blanked out (length-preserving), used
 *                  for structural splitting so commas inside string literals
 *                  do not break the parse.
 *   - `original` — the unmasked source, used to read string-literal values
 *                  (toml_path, storage_key, description) with quotes intact.
 *
 * The two strings must have the same length and offsets so we can index
 * `original` with positions discovered in `masked`.
 */
function parseKeyValueBlock(masked: string, original: string): KeyValueFields {
  const fields: Record<string, string> = {};
  const parts = splitTopLevelCommas(masked);
  let cursor = 0;
  for (const partMasked of parts) {
    const partStart = masked.indexOf(partMasked, cursor);
    cursor = partStart + partMasked.length;
    const trimmed = partMasked.trim();
    if (trimmed.length === 0) continue;

    const keyRe = /^([a-z_][\w]*)\s*:\s*/;
    const keyMatch = keyRe.exec(trimmed);
    if (!keyMatch) continue;
    const key = keyMatch[1];

    // Locate the value span in `masked` so we can read it from `original`
    // (where string literals still have their quoted bodies).
    const trimmedStartOffset = partMasked.indexOf(trimmed);
    const valueStartInMasked = partStart + trimmedStartOffset + keyMatch[0].length;
    const valueLen = partMasked.length - (trimmedStartOffset + keyMatch[0].length);
    const valueAbsRel = original.slice(valueStartInMasked, valueStartInMasked + valueLen);
    fields[key] = valueAbsRel.trim();
  }

  return {
    tomlPath: extractStringLiteral(fields.toml_path),
    settingType: fields.type,
    defaultValue: fields.default,
    storageKey: extractStringLiteral(fields.storage_key),
    isPrivate: typeof fields.private === 'string' ? fields.private === 'true' : undefined,
    description: extractStringLiteral(fields.description),
    rawFields: fields,
  };
}

/**
 * Unquote a Rust string-literal value like `"privacy.telemetry_enabled"`.
 * Returns `undefined` when the input is missing or does not start with `"`.
 * Trailing punctuation (`,` or `;`) tolerated.
 */
function extractStringLiteral(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/[,;]\s*$/, '');
  if (trimmed.length < 2) return undefined;
  if (trimmed[0] !== '"') return undefined;
  const end = trimmed.indexOf('"', 1);
  if (end === -1) return undefined;
  return trimmed.slice(1, end);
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
 * and `<>`).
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
 * Walk leading `#[...]` attribute groups (and surrounding whitespace) off
 * the front of an item slice. Attributes can be nested or span multiple
 * lines so we depth-count `[...]`.
 */
function stripLeadingAttributes(s: string): string {
  let i = 0;
  while (true) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++;
    if (i >= s.length) return '';
    if (s[i] !== '#') break;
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
