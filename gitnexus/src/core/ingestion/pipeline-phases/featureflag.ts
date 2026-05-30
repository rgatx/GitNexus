/**
 * Phase: featureflag
 *
 * Surfaces warp's feature gating and telemetry registration in the knowledge
 * graph. Mirrors the Diesel pattern: a pure parser in
 * {@link ./featureflag-extraction!} produces neutral data structures; this
 * phase resolves code-origin symbols and writes typed CodeElement nodes plus
 * typed CodeRelation edges.
 *
 * What this phase adds:
 *
 *   - one `CodeElement` per FeatureFlag enum variant
 *     (description: `"feature flag: <name>"`)
 *   - one `CodeElement` per `register_telemetry_event!(TypeName)` invocation
 *     (description: `"telemetry event: <name>"`)
 *   - `GATED_BY` edges from the code origin (enclosing Function/Method, or the
 *     File node) to the flag CodeElement for every `FeatureFlag::<Variant>`
 *     reference site outside the enum definition file.
 *   - `REGISTERS_EVENT` edges from the code origin to the telemetry event
 *     CodeElement for every macro invocation. These invocations are typically at
 *     MODULE scope (no enclosing function), so the edge source falls back to the
 *     File node via {@link resolveCodeOrigin}. This is the declaration case: the
 *     edge is never silently dropped.
 *
 * The `Function -> CodeElement`, `Method -> CodeElement`, and `File ->
 * CodeElement` node pairs are all already in the lbug allow-list, so no schema
 * change is needed.
 *
 * @deps    parse  (so Function/Method nodes exist before we link to them)
 * @reads   structure.scannedFiles, structure.allPathSet
 * @writes  graph (CodeElement nodes + GATED_BY / REGISTERS_EVENT edges)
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
  parseFeatureFlagEnumVariants,
  extractFeatureFlagReferences,
  extractTelemetryEventRegistrations,
} from './featureflag-extraction.js';

// -- Public output --------------------------------------------------------

export interface FeatureFlagOutput {
  /** Distinct feature-flag CodeElement nodes added. */
  readonly flagCount: number;
  /** Distinct telemetry-event CodeElement nodes added. */
  readonly telemetryEventCount: number;
  /** GATED_BY edges added (code origin -> flag). */
  readonly gatedByEdges: number;
  /** REGISTERS_EVENT edges added (code origin -> event). */
  readonly registersEventEdges: number;
}

// -- Internal helpers -----------------------------------------------------

/** Index entry for a flag CodeElement node, keyed by bare variant name. */
interface FlagNode {
  readonly id: string;
  readonly name: string;
}

/** Index entry for a telemetry event CodeElement node. */
interface EventNode {
  readonly id: string;
  readonly name: string;
}

// -- Phase definition -----------------------------------------------------

export const featureflagPhase: PipelinePhase<FeatureFlagOutput> = {
  name: 'featureflag',
  // `parse` is required so that Function/Method nodes (with startLine/endLine)
  // are populated before we walk Rust files looking for enclosing symbols.
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<FeatureFlagOutput> {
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

    // Read every Rust file once. We need full file content for both the
    // FeatureFlag enum definition sweep and the per-file reference /
    // telemetry sweeps, and `parse` does not expose raw content to other
    // phases.
    const rustContents = await readFileContents(ctx.repoPath, rustPaths);

    // Step 1: find the FeatureFlag enum definition(s) and synthesize one
    // CodeElement per variant.
    const flagIndex = new Map<string, FlagNode>();
    const flagEnumFiles = new Set<string>();
    let flagCount = 0;
    for (const [filePath, content] of rustContents) {
      // Cheap pre-filter on the rare token.
      if (!content.includes('enum FeatureFlag')) continue;
      const variants = parseFeatureFlagEnumVariants(content);
      if (variants.length === 0) continue;
      flagEnumFiles.add(filePath);
      for (const v of variants) {
        if (flagIndex.has(v.name)) continue;
        const id = generateId('CodeElement', `featureflag:${v.name}`);
        if (!ctx.graph.getNode(id)) {
          ctx.graph.addNode({
            id,
            label: 'CodeElement',
            properties: {
              name: v.name,
              filePath,
              startLine: v.lineNumber,
              description: `feature flag: ${v.name}`,
              featureFlag: true,
            },
          });
          flagCount++;
        }
        flagIndex.set(v.name, { id, name: v.name });
      }
    }

    // Step 2: scan every Rust file for `FeatureFlag::<Variant>` references
    // and `register_telemetry_event!(TypeName)` invocations.
    const symbolIndex = buildSymbolIndex(ctx.graph);
    const seenGatedBy = new Set<string>();
    let gatedByEdges = 0;

    const eventIndex = new Map<string, EventNode>();
    let telemetryEventCount = 0;
    const seenRegistersEvent = new Set<string>();
    let registersEventEdges = 0;

    for (const [filePath, content] of rustContents) {
      // -- GATED_BY edges --
      // Skip the enum file itself: the variants do not "gate" themselves.
      const refs = flagEnumFiles.has(filePath) ? [] : extractFeatureFlagReferences(content);
      for (const ref of refs) {
        const flag = flagIndex.get(ref.variant);
        if (!flag) continue;
        // A flag reference is operation-like, but a module-level reference (e.g.
        // in a const table) must still produce an edge, so resolve-or-File.
        const sourceId = resolveCodeOrigin(symbolIndex, filePath, ref.lineNumber);
        const key = `${sourceId}->${flag.id}`;
        if (seenGatedBy.has(key)) continue;
        seenGatedBy.add(key);
        ctx.graph.addRelationship({
          id: generateId('GATED_BY', key),
          sourceId,
          targetId: flag.id,
          type: 'GATED_BY',
          confidence: 0.95,
          reason: `feature-flag-ref:${ref.variant}`,
        });
        gatedByEdges++;
      }

      // -- REGISTERS_EVENT edges + telemetry CodeElements --
      const events = extractTelemetryEventRegistrations(content);
      if (events.length === 0) continue;
      for (const ev of events) {
        let evNode = eventIndex.get(ev.name);
        if (!evNode) {
          const id = generateId('CodeElement', `telemetry-event:${ev.name}`);
          if (!ctx.graph.getNode(id)) {
            ctx.graph.addNode({
              id,
              label: 'CodeElement',
              properties: {
                name: ev.name,
                filePath,
                startLine: ev.lineNumber,
                description: `telemetry event: ${ev.name}`,
                telemetryEvent: true,
              },
            });
            telemetryEventCount++;
          }
          evNode = { id, name: ev.name };
          eventIndex.set(ev.name, evNode);
        }
        // register_telemetry_event! is a module-level declaration: there is
        // usually no enclosing function, so resolveCodeOrigin falls back to the
        // File node. The edge is never silently dropped.
        const sourceId = resolveCodeOrigin(symbolIndex, filePath, ev.lineNumber);
        const key = `${sourceId}->${evNode.id}`;
        if (seenRegistersEvent.has(key)) continue;
        seenRegistersEvent.add(key);
        ctx.graph.addRelationship({
          id: generateId('REGISTERS_EVENT', key),
          sourceId,
          targetId: evNode.id,
          type: 'REGISTERS_EVENT',
          confidence: 0.95,
          reason: `register-telemetry-event:${ev.name}`,
        });
        registersEventEdges++;
      }
    }

    if (isDev) {
      logger.info(
        `FeatureFlag: ${flagCount} flags, ${gatedByEdges} GATED_BY, ${telemetryEventCount} telemetry events, ${registersEventEdges} REGISTERS_EVENT`,
      );
    }

    return {
      flagCount,
      telemetryEventCount,
      gatedByEdges,
      registersEventEdges,
    };
  },
};

// -- Helpers --------------------------------------------------------------

function emptyOutput(): FeatureFlagOutput {
  return {
    flagCount: 0,
    telemetryEventCount: 0,
    gatedByEdges: 0,
    registersEventEdges: 0,
  };
}
