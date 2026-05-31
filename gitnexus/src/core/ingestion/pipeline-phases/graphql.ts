/**
 * Phase: graphql
 *
 * Surfaces the GraphQL schema (SDL) and the cynic Rust-client mapping
 * layer in the knowledge graph. Mirrors the Diesel / FeatureFlag / proto
 * pattern: a pure parser in {@link ./graphql-extraction!} produces neutral
 * data structures; this phase resolves code-origin symbols and writes
 * typed `CodeElement` nodes plus typed `CodeRelation` edges.
 *
 * What this phase adds:
 *
 *   - one `CodeElement` per SDL type
 *     (`graphql type: <name>` — covers `type`, `interface`, `input`,
 *     `enum`, `union`, `scalar`)
 *   - one `CodeElement` per SDL field
 *     (`graphql field: <type>.<field>`)
 *   - one `CodeElement` per GraphQL operation, namely each field on the
 *     `Query` / `Mutation` / `Subscription` root types
 *     (`graphql op: <Query|Mutation|Subscription>.<field>`)
 *   - `HAS_FIELD` edges from type -> field / op
 *   - `FIELD_TYPE` edges from field / op -> referenced type, when that
 *     type's bare name resolves to a known SDL declaration
 *   - `MAPS_TO` edges from each Rust cynic struct / enum origin to its
 *     declared GraphQL type
 *
 * Code-origin rule: SDL declarations have no enclosing function (an SDL
 * file has no functions at all), and the cynic `MAPS_TO` source is a
 * Rust declaration (a `struct` / `enum` at module scope). Both are
 * DECLARATION cases — they use {@link resolveCodeOrigin} so the edge
 * resolves to the File node when no enclosing symbol exists, instead of
 * being silently dropped.
 *
 * The `File -> CodeElement`, `Function -> CodeElement`, `Method ->
 * CodeElement`, and `CodeElement -> CodeElement` node pairs are all
 * already in the lbug allow-list, so no schema change is required.
 *
 * @deps    parse  (so Function/Method nodes exist before we link to them)
 * @reads   structure.scannedFiles, structure.allPathSet
 * @writes  graph (CodeElement nodes + HAS_FIELD / FIELD_TYPE / MAPS_TO edges)
 */

import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import type { StructureOutput } from './structure.js';
import { readFileContents } from '../filesystem-walker.js';
import { generateId } from '../../../lib/utils.js';
import { isDev } from '../utils/env.js';
import { logger } from '../../logger.js';
import { buildSymbolIndex, resolveCodeOrigin } from './code-origin.js';
import {
  parseGraphqlSdl,
  parseCynicMappings,
  type GraphqlTypeDecl,
  type GraphqlSchemaRoots,
} from './graphql-extraction.js';

// -- Public output --------------------------------------------------------

export interface GraphqlOutput {
  /** Distinct SDL type CodeElement nodes added. */
  readonly typeCount: number;
  /** Distinct SDL field CodeElement nodes added. */
  readonly fieldCount: number;
  /** Distinct operation CodeElement nodes added (Query/Mutation/Subscription). */
  readonly opCount: number;
  /** HAS_FIELD edges added (type -> field / op). */
  readonly hasFieldEdges: number;
  /** FIELD_TYPE edges added (field / op -> referenced type). */
  readonly fieldTypeEdges: number;
  /** MAPS_TO edges added (Rust cynic origin -> GraphQL type). */
  readonly mapsToEdges: number;
}

// -- Internal helpers -----------------------------------------------------

/** Index entry for a GraphQL type CodeElement node. */
interface TypeNode {
  readonly id: string;
  readonly name: string;
}

// -- Phase definition -----------------------------------------------------

export const graphqlPhase: PipelinePhase<GraphqlOutput> = {
  name: 'graphql',
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<GraphqlOutput> {
    type ParseWithStructure = StructureOutput & {
      readonly allPaths: readonly string[];
      readonly allPathSet: ReadonlySet<string>;
    };
    const parseOut = getPhaseOutput<ParseWithStructure>(deps, 'parse');
    const allPaths = parseOut.allPaths;

    const sdlPaths = allPaths.filter((p) => p.endsWith('.graphql') || p.endsWith('.graphqls'));
    const rustPaths = allPaths.filter((p) => p.endsWith('.rs'));
    if (sdlPaths.length === 0 && rustPaths.length === 0) {
      return emptyOutput();
    }

    // Step 1: parse every SDL file. We keep a per-file list so that line
    // numbers + filePath properties land on the right node.
    const sdlContents =
      sdlPaths.length > 0
        ? await readFileContents(ctx.repoPath, sdlPaths)
        : new Map<string, string>();
    interface SdlFileResult {
      readonly filePath: string;
      readonly types: readonly GraphqlTypeDecl[];
      readonly schemaRoots: GraphqlSchemaRoots;
    }
    const sdlFiles: SdlFileResult[] = [];
    for (const [filePath, content] of sdlContents) {
      const parsed = parseGraphqlSdl(content);
      if (parsed.types.length === 0) continue;
      sdlFiles.push({ filePath, types: parsed.types, schemaRoots: parsed.schemaRoots });
    }

    // Synthesize type CodeElements. Types are keyed by bare name across
    // the whole repo so `extend type Foo` and a later `type Foo` resolve
    // to the same node, and so cynic mappings can resolve by name.
    const typeIndex = new Map<string, TypeNode>();
    const rootTypeNames = new Set<string>(); // Names that act as Query/Mutation/Subscription roots.
    let typeCount = 0;
    let fieldCount = 0;
    let opCount = 0;
    let hasFieldEdges = 0;
    let fieldTypeEdges = 0;

    // First pass — register every declared type so FIELD_TYPE can resolve
    // forward references (a field on `Foo` referencing `Bar` declared
    // later in the file).
    for (const sf of sdlFiles) {
      // Track Query/Mutation/Subscription root names per file. We unify
      // them into a single repo-wide set so an op declared in any file
      // is treated as an op.
      rootTypeNames.add(sf.schemaRoots.query);
      rootTypeNames.add(sf.schemaRoots.mutation);
      rootTypeNames.add(sf.schemaRoots.subscription);

      for (const t of sf.types) {
        if (typeIndex.has(t.name)) continue;
        const id = generateId('CodeElement', `graphql:type:${t.name}`);
        if (!ctx.graph.getNode(id)) {
          ctx.graph.addNode({
            id,
            label: 'CodeElement',
            properties: {
              name: t.name,
              filePath: sf.filePath,
              startLine: t.lineNumber,
              description: `graphql type: ${t.name}`,
              graphqlType: true,
              graphqlKind: t.kind,
            },
          });
          typeCount++;
        }
        typeIndex.set(t.name, { id, name: t.name });
      }
    }

    // Second pass — synthesize fields + ops, plus HAS_FIELD / FIELD_TYPE
    // edges. We do this after the type index is fully populated so
    // forward references resolve.
    const seenHasField = new Set<string>();
    const seenFieldType = new Set<string>();

    for (const sf of sdlFiles) {
      const rootSet = new Set([
        sf.schemaRoots.query,
        sf.schemaRoots.mutation,
        sf.schemaRoots.subscription,
      ]);
      for (const t of sf.types) {
        if (t.fields.length === 0) continue;
        const parentNode = typeIndex.get(t.name);
        if (!parentNode) continue;
        const isRoot = rootSet.has(t.name);

        for (const f of t.fields) {
          // Operations on root types are surfaced as `graphql op:` to
          // distinguish them from regular object fields in queries. A
          // root type's field is BOTH the field and the operation; we
          // emit only the op node to keep the graph un-duplicated.
          const opLike = isRoot;
          const idKey = opLike
            ? `graphql:op:${t.name}.${f.name}`
            : `graphql:field:${t.name}.${f.name}`;
          const desc = opLike
            ? `graphql op: ${t.name}.${f.name}`
            : `graphql field: ${t.name}.${f.name}`;
          const childId = generateId('CodeElement', idKey);
          if (!ctx.graph.getNode(childId)) {
            ctx.graph.addNode({
              id: childId,
              label: 'CodeElement',
              properties: {
                name: f.name,
                filePath: sf.filePath,
                startLine: f.lineNumber,
                description: desc,
                graphqlField: !opLike,
                graphqlOp: opLike,
                parentType: t.name,
                typeText: f.typeText,
              },
            });
            if (opLike) opCount++;
            else fieldCount++;
          }

          const hfKey = `${parentNode.id}->${childId}`;
          if (!seenHasField.has(hfKey)) {
            seenHasField.add(hfKey);
            ctx.graph.addRelationship({
              id: generateId('HAS_FIELD', hfKey),
              sourceId: parentNode.id,
              targetId: childId,
              type: 'HAS_FIELD',
              confidence: 1.0,
              reason: opLike ? 'graphql-root-op' : 'graphql-type-field',
            });
            hasFieldEdges++;
          }

          const target = typeIndex.get(f.typeName);
          if (target) {
            const ftKey = `${childId}->${target.id}`;
            if (!seenFieldType.has(ftKey)) {
              seenFieldType.add(ftKey);
              ctx.graph.addRelationship({
                id: generateId('FIELD_TYPE', ftKey),
                sourceId: childId,
                targetId: target.id,
                type: 'FIELD_TYPE',
                confidence: 0.95,
                reason: `graphql-field-type:${f.typeText}`,
              });
              fieldTypeEdges++;
            }
          }
        }
      }

      // Also emit FIELD_TYPE-style edges from union types to each of
      // their members, so a query that wants "what types does this
      // union resolve to" can be answered. We model this with
      // FIELD_TYPE because there is no first-class UNION_MEMBER edge.
      for (const t of sf.types) {
        if (t.kind !== 'union' || t.unionMembers.length === 0) continue;
        const parentNode = typeIndex.get(t.name);
        if (!parentNode) continue;
        for (const member of t.unionMembers) {
          const target = typeIndex.get(member.name);
          if (!target) continue;
          const key = `${parentNode.id}->${target.id}:union-member`;
          if (seenFieldType.has(key)) continue;
          seenFieldType.add(key);
          ctx.graph.addRelationship({
            id: generateId('FIELD_TYPE', key),
            sourceId: parentNode.id,
            targetId: target.id,
            type: 'FIELD_TYPE',
            confidence: 0.95,
            reason: `graphql-union-member:${member.name}`,
          });
          fieldTypeEdges++;
        }
      }
    }

    // Step 2: parse Rust files for cynic mappings and emit MAPS_TO edges
    // from the code origin (enclosing function, or File when at module
    // scope — which is the common case for cynic structs/enums).
    let mapsToEdges = 0;
    if (rustPaths.length > 0 && typeIndex.size > 0) {
      const rustContents = await readFileContents(ctx.repoPath, rustPaths);
      const symbolIndex = buildSymbolIndex(ctx.graph);
      const seenMapsTo = new Set<string>();
      for (const [filePath, content] of rustContents) {
        if (!content.includes('cynic')) continue;
        const mappings = parseCynicMappings(content);
        if (mappings.length === 0) continue;
        for (const m of mappings) {
          const target = typeIndex.get(m.graphqlType);
          if (!target) continue;
          const sourceId = resolveCodeOrigin(symbolIndex, filePath, m.lineNumber);
          const key = `${sourceId}->${target.id}:${m.rustName}`;
          if (seenMapsTo.has(key)) continue;
          seenMapsTo.add(key);
          ctx.graph.addRelationship({
            id: generateId('MAPS_TO', key),
            sourceId,
            targetId: target.id,
            type: 'MAPS_TO',
            confidence: m.explicit ? 0.95 : 0.85,
            reason: `cynic-${m.derive}:${m.rustName}->${m.graphqlType}`,
          });
          mapsToEdges++;
        }
      }
    }

    if (isDev) {
      logger.info(
        `graphql: ${typeCount} types, ${fieldCount} fields, ${opCount} ops; ` +
          `${hasFieldEdges} HAS_FIELD, ${fieldTypeEdges} FIELD_TYPE, ${mapsToEdges} MAPS_TO`,
      );
    }

    return {
      typeCount,
      fieldCount,
      opCount,
      hasFieldEdges,
      fieldTypeEdges,
      mapsToEdges,
    };
  },
};

// -- helpers ------------------------------------------------------------

function emptyOutput(): GraphqlOutput {
  return {
    typeCount: 0,
    fieldCount: 0,
    opCount: 0,
    hasFieldEdges: 0,
    fieldTypeEdges: 0,
    mapsToEdges: 0,
  };
}
