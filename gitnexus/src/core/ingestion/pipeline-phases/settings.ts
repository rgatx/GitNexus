/**
 * Phase: settings
 *
 * Surfaces warp's settings system in the knowledge graph. Mirrors the Diesel
 * pattern: a pure parser in {@link ./settings-extraction!} produces neutral
 * data structures; this phase resolves code-origin symbols and writes typed
 * `CodeElement` nodes plus typed `CodeRelation` edges.
 *
 * What this phase adds:
 *
 *   - one `CodeElement` per `define_settings_group!` invocation
 *     (description: `"settings group: <name>"`)
 *   - one `CodeElement` per nested setting
 *     (description: `"setting: <group>.<varName>"`)
 *   - `HAS_SETTING` edges from the group `CodeElement` to each setting
 *     `CodeElement` it owns
 *   - one `CodeElement` per top-level `define_setting!` invocation (these are
 *     standalone settings declared outside a group body; warp's user code does
 *     not currently use this form but the plan mandates support for it). When
 *     a standalone setting names a parsed group via `group: <Path>`, a
 *     `HAS_SETTING` edge links the group to the standalone setting.
 *
 * Settings groups and settings are TOP-LEVEL DECLARATIONS, never operations
 * inside a function body, so the code-origin choice does not arise here:
 * `HAS_SETTING` always flows between two CodeElements (group -> setting), and
 * both ends are synthesized by this phase. `CodeElement -> CodeElement` is
 * already on the lbug allow-list, so no schema change is needed.
 *
 * @deps    parse  (matches the sibling extractor phases for ordering parity)
 * @reads   structure.allPaths
 * @writes  graph (CodeElement nodes + HAS_SETTING edges)
 */

import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import type { StructureOutput } from './structure.js';
import { readFileContents } from '../filesystem-walker.js';
import { generateId } from '../../../lib/utils.js';
import { isDev } from '../utils/env.js';
import { logger } from '../../logger.js';
import {
  parseSettingsGroups,
  parseStandaloneSettings,
  type SettingsGroup,
  type SettingsGroupEntry,
  type StandaloneSetting,
} from './settings-extraction.js';

// -- Public output --------------------------------------------------------

export interface SettingsOutput {
  /** Distinct settings-group CodeElement nodes added. */
  readonly groupCount: number;
  /** Distinct setting CodeElement nodes added (nested + standalone). */
  readonly settingCount: number;
  /** HAS_SETTING edges added (group -> setting). */
  readonly hasSettingEdges: number;
  /** Standalone `define_setting!` invocations that resolved to a known group. */
  readonly standaloneSettingsLinked: number;
  /**
   * Standalone `define_setting!` invocations whose `group: <Path>` could NOT
   * be resolved against any parsed `define_settings_group!`. Reported for
   * visibility; these are emitted as setting `CodeElement` nodes only when
   * a group match exists (otherwise they would be edge-less). Expected to be
   * 0 on warp because warp does not use the standalone form.
   */
  readonly standaloneSettingsUnlinked: number;
}

// -- Internal helpers -----------------------------------------------------

interface GroupNode {
  readonly id: string;
  readonly name: string;
}

// -- Phase definition -----------------------------------------------------

export const settingsPhase: PipelinePhase<SettingsOutput> = {
  name: 'settings',
  // Matches sibling extractor phases (diesel, featureflag, proto, graphql)
  // for predictable ordering even though this phase does not link to
  // Function/Method nodes.
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<SettingsOutput> {
    type ParseWithStructure = StructureOutput & {
      readonly allPaths: readonly string[];
      readonly allPathSet: ReadonlySet<string>;
    };
    const parseOut = getPhaseOutput<ParseWithStructure>(deps, 'parse');
    const allPaths = parseOut.allPaths;

    // Quick exit: nothing to do for repos without any Rust files.
    const rustPaths = allPaths.filter((p) => p.endsWith('.rs'));
    if (rustPaths.length === 0) return emptyOutput();

    // Read every Rust file once. We need the full file content because the
    // macros can live anywhere a top-level item is valid.
    const rustContents = await readFileContents(ctx.repoPath, rustPaths);

    // -- Pass 1: parse settings groups + nested settings. ----------------
    const groupIndex = new Map<string, GroupNode>();
    let groupCount = 0;
    let settingCount = 0;
    let hasSettingEdges = 0;
    const seenHasSetting = new Set<string>();
    const perFileGroups = new Map<string, readonly SettingsGroup[]>();

    for (const [filePath, content] of rustContents) {
      if (!content.includes('define_settings_group!')) continue;
      const groups = parseSettingsGroups(content);
      if (groups.length === 0) continue;
      perFileGroups.set(filePath, groups);
      for (const group of groups) {
        const groupRecord = upsertGroupNode(ctx, groupIndex, filePath, group);
        if (groupRecord.created) groupCount++;

        for (const setting of group.settings) {
          const settingId = upsertSettingNode(ctx, filePath, group.name, setting);
          if (settingId.created) settingCount++;
          if (
            addHasSetting(
              ctx,
              seenHasSetting,
              groupRecord.id,
              settingId.id,
              `group-entry:${setting.varName}`,
            )
          ) {
            hasSettingEdges++;
          }
        }
      }
    }

    // -- Pass 2: parse standalone define_setting! invocations. -----------
    let standaloneSettingsLinked = 0;
    let standaloneSettingsUnlinked = 0;
    for (const [filePath, content] of rustContents) {
      // Skip the settings crate macro definition itself: it contains
      // `define_setting!` recursive arms inside its own `macro_rules!` body.
      // Those are filtered by the `@base` guard in `parseStandaloneSettings`,
      // but skipping the file outright also avoids the regex cost.
      if (!content.includes('define_setting!')) continue;
      const standalones = parseStandaloneSettings(content);
      if (standalones.length === 0) continue;

      for (const s of standalones) {
        const group = s.group ? groupIndex.get(s.group) : undefined;
        if (!group) {
          standaloneSettingsUnlinked++;
          continue;
        }
        const synthesized: SettingsGroupEntry = synthesizeEntryFromStandalone(s);
        const settingId = upsertSettingNode(ctx, filePath, group.name, synthesized);
        if (settingId.created) settingCount++;
        if (addHasSetting(ctx, seenHasSetting, group.id, settingId.id, `standalone:${s.name}`)) {
          hasSettingEdges++;
        }
        standaloneSettingsLinked++;
      }
    }

    if (isDev) {
      logger.info(
        `Settings: ${groupCount} groups, ${settingCount} settings, ${hasSettingEdges} HAS_SETTING (${standaloneSettingsLinked} standalone linked, ${standaloneSettingsUnlinked} unlinked)`,
      );
    }

    return {
      groupCount,
      settingCount,
      hasSettingEdges,
      standaloneSettingsLinked,
      standaloneSettingsUnlinked,
    };
  },
};

// -- Helpers --------------------------------------------------------------

function emptyOutput(): SettingsOutput {
  return {
    groupCount: 0,
    settingCount: 0,
    hasSettingEdges: 0,
    standaloneSettingsLinked: 0,
    standaloneSettingsUnlinked: 0,
  };
}

interface UpsertResult {
  readonly id: string;
  readonly created: boolean;
}

function upsertGroupNode(
  ctx: PipelineContext,
  groupIndex: Map<string, GroupNode>,
  filePath: string,
  group: SettingsGroup,
): UpsertResult {
  const existing = groupIndex.get(group.name);
  if (existing) return { id: existing.id, created: false };
  const id = generateId('CodeElement', `settings-group:${group.name}`);
  let created = false;
  if (!ctx.graph.getNode(id)) {
    ctx.graph.addNode({
      id,
      label: 'CodeElement',
      properties: {
        name: group.name,
        filePath,
        startLine: group.lineNumber,
        description: `settings group: ${group.name}`,
        settingsGroup: true,
        eventName: group.eventName,
        settingCount: group.settings.length,
      },
    });
    created = true;
  }
  groupIndex.set(group.name, { id, name: group.name });
  return { id, created };
}

function upsertSettingNode(
  ctx: PipelineContext,
  filePath: string,
  groupName: string,
  entry: SettingsGroupEntry,
): UpsertResult {
  // Key by `<group>.<varName>` so two groups sharing a field name still get
  // distinct setting nodes. Including the filePath would over-fragment if
  // the same group is `cfg(test)`-mirrored across modules.
  const id = generateId('CodeElement', `setting:${groupName}.${entry.varName}`);
  if (ctx.graph.getNode(id)) return { id, created: false };
  ctx.graph.addNode({
    id,
    label: 'CodeElement',
    properties: {
      name: entry.varName,
      filePath,
      startLine: entry.lineNumber,
      description: `setting: ${groupName}.${entry.varName}`,
      setting: true,
      groupName,
      settingTypeName: entry.settingName,
      tomlPath: entry.tomlPath,
      settingType: entry.settingType,
      defaultValue: entry.defaultValue,
      storageKey: entry.storageKey,
      isPrivate: entry.isPrivate,
      settingDescription: entry.description,
    },
  });
  return { id, created: true };
}

function addHasSetting(
  ctx: PipelineContext,
  seen: Set<string>,
  sourceId: string,
  targetId: string,
  reason: string,
): boolean {
  const key = `${sourceId}->${targetId}`;
  if (seen.has(key)) return false;
  seen.add(key);
  ctx.graph.addRelationship({
    id: generateId('HAS_SETTING', key),
    sourceId,
    targetId,
    type: 'HAS_SETTING',
    confidence: 1.0,
    reason,
  });
  return true;
}

/**
 * Re-shape a standalone `define_setting!` invocation as a {@link SettingsGroupEntry}
 * so it can flow through {@link upsertSettingNode}. The standalone form has
 * the PascalCase setting name in the first positional slot; we use it as both
 * `varName` (since there is no separate field name) and `settingName`.
 */
function synthesizeEntryFromStandalone(s: StandaloneSetting): SettingsGroupEntry {
  return {
    varName: s.name,
    settingName: s.name,
    lineNumber: s.lineNumber,
    tomlPath: s.tomlPath,
    settingType: s.settingType,
    defaultValue: s.defaultValue,
    storageKey: s.storageKey,
    isPrivate: undefined,
    description: s.description,
  };
}
