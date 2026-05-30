/**
 * Phase: proto
 *
 * Surfaces the proto3 / gRPC wire-protocol surface of a repository in the
 * knowledge graph. Mirrors the Diesel + FeatureFlag pattern: a pure parser
 * in {@link ./proto-extraction!} produces neutral data structures; this
 * phase resolves code-origin symbols and writes typed `CodeElement` nodes
 * plus typed `CodeRelation` edges.
 *
 * What this phase adds:
 *
 *   - one `CodeElement` per service (`proto service: <name>`)
 *   - one `CodeElement` per message (`proto message: <qualified-name>`),
 *     including nested messages promoted to dotted names (`Outer.Inner`)
 *   - one `CodeElement` per field (`proto field: <message>.<field>`)
 *   - one `CodeElement` per enum (`proto enum: <qualified-name>`)
 *   - one `CodeElement` per rpc (`proto rpc: <service>.<rpc>`)
 *   - `HAS_FIELD` edges from message -> field
 *   - `HAS_RPC` edges from service -> rpc
 *   - `RPC_INPUT` / `RPC_OUTPUT` edges from rpc -> message
 *   - `REFERENCES_MESSAGE` edges from the code origin (enclosing
 *     Function / Method, or the File node) to a proto message or enum
 *     `CodeElement` whenever a Rust source file mentions the bare,
 *     PascalCase type name. This is the cross-language seam between
 *     `.proto` files and the prost-generated Rust types that warp consumes.
 *
 * The `CodeElement -> CodeElement`, `File -> CodeElement`, `Function ->
 * CodeElement`, and `Method -> CodeElement` node pairs are all already in
 * the lbug allow-list, so no schema change is needed.
 *
 * Code-origin rule: REFERENCES_MESSAGE edges use {@link resolveCodeOrigin}
 * so a top-level reference (e.g. inside a `struct Field { foo: MyMessage }`
 * or a `pub type X = MyMessage`) attaches to the File node rather than
 * being silently dropped. This is the declaration case the shared helper
 * exists to handle.
 *
 * @deps    parse  (so Function/Method nodes exist before we link to them)
 * @reads   structure.scannedFiles, structure.allPathSet
 * @writes  graph (CodeElement nodes + HAS_FIELD / HAS_RPC / RPC_INPUT /
 *          RPC_OUTPUT / REFERENCES_MESSAGE edges)
 */

import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import type { StructureOutput } from './structure.js';
import { readFileContents } from '../filesystem-walker.js';
import { generateId } from '../../../lib/utils.js';
import { isDev } from '../utils/env.js';
import { logger } from '../../logger.js';
import { buildSymbolIndex, resolveCodeOrigin } from './code-origin.js';
import { parseProtoFile, type ProtoFile } from './proto-extraction.js';

// -- Public output --------------------------------------------------------

export interface ProtoOutput {
  /** Distinct service CodeElement nodes added. */
  readonly serviceCount: number;
  /** Distinct message CodeElement nodes added (counts nested). */
  readonly messageCount: number;
  /** Distinct field CodeElement nodes added. */
  readonly fieldCount: number;
  /** Distinct enum CodeElement nodes added (counts nested). */
  readonly enumCount: number;
  /** Distinct rpc CodeElement nodes added. */
  readonly rpcCount: number;
  /** HAS_FIELD edges added (message -> field). */
  readonly hasFieldEdges: number;
  /** HAS_RPC edges added (service -> rpc). */
  readonly hasRpcEdges: number;
  /** RPC_INPUT edges added (rpc -> message). */
  readonly rpcInputEdges: number;
  /** RPC_OUTPUT edges added (rpc -> message). */
  readonly rpcOutputEdges: number;
  /** REFERENCES_MESSAGE edges added (Rust origin -> message / enum). */
  readonly referencesMessageEdges: number;
}

// -- Internal helpers -----------------------------------------------------

interface MessageNode {
  readonly id: string;
  /** Bare name (without dotted qualifier). */
  readonly name: string;
  /** Dotted qualifier when nested, else equal to `name`. */
  readonly qualifiedName: string;
}

interface EnumNode {
  readonly id: string;
  readonly name: string;
  readonly qualifiedName: string;
}

interface PerFileResult {
  readonly filePath: string;
  readonly proto: ProtoFile;
}

// -- Phase definition -----------------------------------------------------

export const protoPhase: PipelinePhase<ProtoOutput> = {
  name: 'proto',
  // `parse` is required so that Function/Method nodes (with startLine/endLine)
  // are populated before we walk Rust files looking for enclosing symbols.
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<ProtoOutput> {
    type ParseWithStructure = StructureOutput & {
      readonly allPaths: readonly string[];
      readonly allPathSet: ReadonlySet<string>;
    };
    const parseOut = getPhaseOutput<ParseWithStructure>(deps, 'parse');
    const allPaths = parseOut.allPaths;

    const protoPaths = allPaths.filter((p) => p.endsWith('.proto'));
    if (protoPaths.length === 0) {
      return emptyOutput();
    }

    // Step 1: parse every .proto file.
    const protoContents = await readFileContents(ctx.repoPath, protoPaths);
    const perFile: PerFileResult[] = [];
    for (const [filePath, content] of protoContents) {
      const proto = parseProtoFile(content);
      if (proto.messages.length === 0 && proto.services.length === 0 && proto.enums.length === 0) {
        continue;
      }
      perFile.push({ filePath, proto });
    }
    if (perFile.length === 0) return emptyOutput();

    // Step 2: synthesize service / message / enum / field / rpc CodeElements.
    // Bare-name -> ordered list of message nodes (qualified-name preserved on
    // each entry). This is the index the cross-language linker uses to join
    // Rust identifiers to proto types: a Rust file that uses `MyMessage`
    // could be referring to one or more proto messages that share the bare
    // name across packages.
    const messageIndex = new Map<string, MessageNode[]>();
    const enumIndex = new Map<string, EnumNode[]>();

    let serviceCount = 0;
    let messageCount = 0;
    let fieldCount = 0;
    let enumCount = 0;
    let rpcCount = 0;
    let hasFieldEdges = 0;
    let hasRpcEdges = 0;
    let rpcInputEdges = 0;
    let rpcOutputEdges = 0;

    // Edge dedupe — protect against the same (src,dst,type) being emitted
    // twice when the index re-runs over an existing graph.
    const seenHasField = new Set<string>();
    const seenHasRpc = new Set<string>();
    const seenRpcInput = new Set<string>();
    const seenRpcOutput = new Set<string>();

    for (const { filePath, proto } of perFile) {
      const pkgPrefix = proto.packageName ? `${proto.packageName}.` : '';

      // -- messages + fields + HAS_FIELD edges --
      for (const msg of proto.messages) {
        const msgId = generateId('CodeElement', `proto:${filePath}:message:${msg.qualifiedName}`);
        if (!ctx.graph.getNode(msgId)) {
          ctx.graph.addNode({
            id: msgId,
            label: 'CodeElement',
            properties: {
              name: msg.name,
              filePath,
              startLine: msg.lineNumber,
              description: `proto message: ${msg.qualifiedName}`,
              protoMessage: true,
              protoPackage: proto.packageName,
              qualifiedName: `${pkgPrefix}${msg.qualifiedName}`,
            },
          });
          messageCount++;
        }
        const idxEntry = messageIndex.get(msg.name) ?? [];
        if (!idxEntry.some((n) => n.id === msgId)) {
          idxEntry.push({ id: msgId, name: msg.name, qualifiedName: msg.qualifiedName });
        }
        messageIndex.set(msg.name, idxEntry);

        for (const f of msg.fields) {
          const fieldId = generateId(
            'CodeElement',
            `proto:${filePath}:field:${msg.qualifiedName}.${f.name}`,
          );
          if (!ctx.graph.getNode(fieldId)) {
            ctx.graph.addNode({
              id: fieldId,
              label: 'CodeElement',
              properties: {
                name: f.name,
                filePath,
                startLine: f.lineNumber,
                description: `proto field: ${msg.qualifiedName}.${f.name}`,
                protoField: true,
                fieldNumber: f.fieldNumber ?? undefined,
                isRepeated: f.isRepeated,
                isOptional: f.isOptional,
                isOneofMember: f.isOneofMember,
                oneofName: f.oneofName,
                typeText: f.typeText,
                messageName: msg.qualifiedName,
              },
            });
            fieldCount++;
          }
          const key = `${msgId}->${fieldId}`;
          if (!seenHasField.has(key)) {
            seenHasField.add(key);
            ctx.graph.addRelationship({
              id: generateId('HAS_FIELD', key),
              sourceId: msgId,
              targetId: fieldId,
              type: 'HAS_FIELD',
              confidence: 1.0,
              reason: 'proto-message-field',
            });
            hasFieldEdges++;
          }
        }
      }

      // -- enums --
      for (const en of proto.enums) {
        const enumId = generateId('CodeElement', `proto:${filePath}:enum:${en.qualifiedName}`);
        if (!ctx.graph.getNode(enumId)) {
          ctx.graph.addNode({
            id: enumId,
            label: 'CodeElement',
            properties: {
              name: en.name,
              filePath,
              startLine: en.lineNumber,
              description: `proto enum: ${en.qualifiedName}`,
              protoEnum: true,
              protoPackage: proto.packageName,
              qualifiedName: `${pkgPrefix}${en.qualifiedName}`,
              valueCount: en.values.length,
            },
          });
          enumCount++;
        }
        const idxEntry = enumIndex.get(en.name) ?? [];
        if (!idxEntry.some((n) => n.id === enumId)) {
          idxEntry.push({ id: enumId, name: en.name, qualifiedName: en.qualifiedName });
        }
        enumIndex.set(en.name, idxEntry);
      }

      // -- services + rpcs + HAS_RPC / RPC_INPUT / RPC_OUTPUT --
      for (const svc of proto.services) {
        const svcId = generateId('CodeElement', `proto:${filePath}:service:${svc.name}`);
        if (!ctx.graph.getNode(svcId)) {
          ctx.graph.addNode({
            id: svcId,
            label: 'CodeElement',
            properties: {
              name: svc.name,
              filePath,
              startLine: svc.lineNumber,
              description: `proto service: ${svc.name}`,
              protoService: true,
              protoPackage: proto.packageName,
            },
          });
          serviceCount++;
        }

        for (const rpc of svc.rpcs) {
          const rpcId = generateId('CodeElement', `proto:${filePath}:rpc:${svc.name}.${rpc.name}`);
          if (!ctx.graph.getNode(rpcId)) {
            ctx.graph.addNode({
              id: rpcId,
              label: 'CodeElement',
              properties: {
                name: rpc.name,
                filePath,
                startLine: rpc.lineNumber,
                description: `proto rpc: ${svc.name}.${rpc.name}`,
                protoRpc: true,
                serviceName: svc.name,
                inputType: rpc.inputType,
                outputType: rpc.outputType,
                clientStreaming: rpc.clientStreaming,
                serverStreaming: rpc.serverStreaming,
              },
            });
            rpcCount++;
          }
          const hasRpcKey = `${svcId}->${rpcId}`;
          if (!seenHasRpc.has(hasRpcKey)) {
            seenHasRpc.add(hasRpcKey);
            ctx.graph.addRelationship({
              id: generateId('HAS_RPC', hasRpcKey),
              sourceId: svcId,
              targetId: rpcId,
              type: 'HAS_RPC',
              confidence: 1.0,
              reason: 'proto-service-rpc',
            });
            hasRpcEdges++;
          }

          // Resolve rpc input / output to message CodeElements. The proto
          // grammar allows fully-qualified `foo.Bar` references; we match
          // by bare name (last `.` segment) since prost ignores the
          // package in generated Rust types anyway.
          rpcInputEdges += linkRpcType(
            ctx,
            messageIndex,
            rpcId,
            rpc.inputType,
            'RPC_INPUT',
            seenRpcInput,
          );
          rpcOutputEdges += linkRpcType(
            ctx,
            messageIndex,
            rpcId,
            rpc.outputType,
            'RPC_OUTPUT',
            seenRpcOutput,
          );
        }
      }
    }

    // Step 3: cross-language link Rust source files to proto messages and
    // enums. prost generates Rust types whose names match the bare proto
    // name, so we scan Rust source for word-boundary identifier matches
    // against the message + enum bare-name set.
    //
    // To avoid noise (e.g. matching common short names like `Empty`), we
    // require the bare name to be at least 4 characters AND PascalCase. The
    // proto extractor already enforces PascalCase via the field-statement
    // regex on the parser side, but the bare-name set may legitimately
    // include short / generic names, so we also skip those here.
    const linkableTargets = new Map<string, string[]>();
    for (const [name, nodes] of messageIndex.entries()) {
      if (!shouldLinkBareName(name)) continue;
      linkableTargets.set(
        name,
        nodes.map((n) => n.id),
      );
    }
    for (const [name, nodes] of enumIndex.entries()) {
      if (!shouldLinkBareName(name)) continue;
      const existing = linkableTargets.get(name) ?? [];
      for (const en of nodes) {
        if (!existing.includes(en.id)) existing.push(en.id);
      }
      linkableTargets.set(name, existing);
    }

    let referencesMessageEdges = 0;
    if (linkableTargets.size > 0) {
      const rustPaths = allPaths.filter((p) => p.endsWith('.rs'));
      if (rustPaths.length > 0) {
        const rustContents = await readFileContents(ctx.repoPath, rustPaths);
        const symbolIndex = buildSymbolIndex(ctx.graph);
        const seenRefs = new Set<string>();
        // Build a combined regex matching any of the bare names; cheaper
        // than scanning per-name across hundreds of files.
        const namesAlt = Array.from(linkableTargets.keys())
          .map((n) => escapeRegExp(n))
          .join('|');
        const refRegex = new RegExp(`\\b(${namesAlt})\\b`, 'g');

        for (const [filePath, content] of rustContents) {
          // Skip files that don't mention any of the names at all — saves
          // the comment masker on the long tail of unrelated Rust files.
          if (!hasAnyName(content, linkableTargets)) continue;
          const masked = maskRustStringsAndComments(content);
          const lineOffsets = buildLineOffsets(masked);
          refRegex.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = refRegex.exec(masked)) !== null) {
            const targets = linkableTargets.get(m[1]);
            if (!targets) continue;
            const line = lineNumberAtOffset(lineOffsets, m.index) + 1;
            // resolveCodeOrigin returns the enclosing Function/Method id
            // when the reference is inside a function body, and falls
            // back to the File node id otherwise. Declarations (struct
            // field types, type aliases, const tables) thus produce a
            // valid File -> CodeElement edge instead of being dropped.
            const sourceId = resolveCodeOrigin(symbolIndex, filePath, line);
            for (const targetId of targets) {
              // Dedupe by (source, target) pair; one Rust function may
              // mention `Foo` many times but we only want one edge.
              const key = `${sourceId}->${targetId}`;
              if (seenRefs.has(key)) continue;
              seenRefs.add(key);
              ctx.graph.addRelationship({
                id: generateId('REFERENCES_MESSAGE', key),
                sourceId,
                targetId,
                type: 'REFERENCES_MESSAGE',
                confidence: 0.8,
                reason: `proto-type-ref:${m[1]}`,
              });
              referencesMessageEdges++;
            }
          }
        }
      }
    }

    if (isDev) {
      logger.info(
        `proto: ${serviceCount} services, ${messageCount} messages, ${fieldCount} fields, ${enumCount} enums, ${rpcCount} rpcs; ` +
          `${hasFieldEdges} HAS_FIELD, ${hasRpcEdges} HAS_RPC, ${rpcInputEdges} RPC_INPUT, ${rpcOutputEdges} RPC_OUTPUT, ${referencesMessageEdges} REFERENCES_MESSAGE`,
      );
    }

    return {
      serviceCount,
      messageCount,
      fieldCount,
      enumCount,
      rpcCount,
      hasFieldEdges,
      hasRpcEdges,
      rpcInputEdges,
      rpcOutputEdges,
      referencesMessageEdges,
    };
  },
};

// -- helpers ------------------------------------------------------------

function emptyOutput(): ProtoOutput {
  return {
    serviceCount: 0,
    messageCount: 0,
    fieldCount: 0,
    enumCount: 0,
    rpcCount: 0,
    hasFieldEdges: 0,
    hasRpcEdges: 0,
    rpcInputEdges: 0,
    rpcOutputEdges: 0,
    referencesMessageEdges: 0,
  };
}

/**
 * Emit an RPC_INPUT / RPC_OUTPUT edge from `rpcId` to every message node
 * matching the bare name of `typeText`. Returns the number of edges
 * actually added (de-duplication is honored across the caller).
 */
function linkRpcType(
  ctx: PipelineContext,
  messageIndex: Map<string, MessageNode[]>,
  rpcId: string,
  typeText: string,
  type: 'RPC_INPUT' | 'RPC_OUTPUT',
  seen: Set<string>,
): number {
  // `foo.bar.Baz` -> `Baz`; strip leading `.` if present.
  const last = typeText.replace(/^\./, '').split('.').pop() ?? typeText;
  const matches = messageIndex.get(last);
  if (!matches || matches.length === 0) return 0;
  let added = 0;
  for (const m of matches) {
    const key = `${rpcId}->${m.id}:${type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ctx.graph.addRelationship({
      id: generateId(type, key),
      sourceId: rpcId,
      targetId: m.id,
      type,
      confidence: 0.95,
      reason: `proto-rpc-${type === 'RPC_INPUT' ? 'input' : 'output'}:${typeText}`,
    });
    added++;
  }
  return added;
}

/**
 * Whether a proto type's bare name is specific enough to safely cross-link
 * to Rust identifiers without flooding the graph with noise from short,
 * common names. Conservative: PascalCase + length >= 4.
 */
function shouldLinkBareName(name: string): boolean {
  if (name.length < 4) return false;
  // Require uppercase first letter (PascalCase). Proto messages are
  // PascalCase by convention; this guard also rejects all-uppercase enum
  // value names that occasionally collide with bare message names.
  if (name[0] < 'A' || name[0] > 'Z') return false;
  return true;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasAnyName(content: string, targets: Map<string, string[]>): boolean {
  // Tiny optimization: cheap substring check before paying for the masker
  // + the combined regex. We bail as soon as we find any name match.
  for (const name of targets.keys()) {
    if (content.includes(name)) return true;
  }
  return false;
}

// -- Rust comment / string masker (copied to keep this file standalone) -

function maskRustStringsAndComments(s: string): string {
  const out: string[] = new Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s[i];
  const blank = (start: number, end: number): void => {
    for (let k = start; k < end && k < s.length; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
  };
  const isIdent = (c: string): boolean =>
    (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_';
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
    // Raw / byte-raw strings.
    if (
      (c === 'r' || (c === 'b' && n === 'r') || (c === 'r' && n === 'b')) &&
      !isIdent(i > 0 ? s[i - 1] : '')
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
    if (c === 'b' && n === '"' && !isIdent(i > 0 ? s[i - 1] : '')) {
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
    // Char literal vs lifetime — skip a leading `'X'`.
    if (c === "'") {
      const prev = i > 0 ? s[i - 1] : '';
      const isLifetimeContext = isIdent(prev) || prev === '&';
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
