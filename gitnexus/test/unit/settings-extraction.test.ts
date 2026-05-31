/**
 * Unit tests for the settings macro extractor.
 *
 * Each test exercises one extraction pass against a small inline fixture and
 * asserts the shape of what the `settings` pipeline phase will emit: groups,
 * nested settings (with TOML path / type / description), and standalone
 * `define_setting!` invocations. The tests stay below the graph layer so they
 * can run without a LadybugDB instance.
 */

import { describe, it, expect } from 'vitest';
import {
  parseSettingsGroups,
  parseStandaloneSettings,
} from '../../src/core/ingestion/pipeline-phases/settings-extraction.js';

describe('parseSettingsGroups', () => {
  it('parses a simple define_settings_group! with one inline setting', () => {
    const src = `
use settings::macros::define_settings_group;

define_settings_group!(CodeSettings, settings: [
    code_as_default_editor: CodeAsDefaultEditor {
        type: bool,
        default: false,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Never,
        private: false,
        toml_path: "code.editor.use_warp_as_default_editor",
        description: "Whether Warp is used as the default code editor.",
    },
]);
`;
    const groups = parseSettingsGroups(src);
    expect(groups).toHaveLength(1);
    const g = groups[0];
    expect(g.name).toBe('CodeSettings');
    expect(g.eventName).toBe('CodeSettingsChangedEvent');
    expect(g.settings).toHaveLength(1);
    const s = g.settings[0];
    expect(s.varName).toBe('code_as_default_editor');
    expect(s.settingName).toBe('CodeAsDefaultEditor');
    expect(s.tomlPath).toBe('code.editor.use_warp_as_default_editor');
    expect(s.settingType).toBe('bool');
    expect(s.defaultValue).toBe('false');
    expect(s.description).toBe('Whether Warp is used as the default code editor.');
    expect(s.isPrivate).toBe(false);
  });

  it('parses multiple settings with optional storage_key and private flag', () => {
    const src = `
define_settings_group!(PrivacySettings, settings: [
    is_telemetry_enabled: IsTelemetryEnabled {
        type: bool,
        default: true,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::No),
        private: false,
        storage_key: "TelemetryEnabled",
        toml_path: "privacy.telemetry_enabled",
        description: "Whether anonymous usage telemetry is collected.",
    },
    has_initialized: HasInitialized {
        type: bool,
        default: false,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Never,
        private: true,
    },
]);
`;
    const groups = parseSettingsGroups(src);
    expect(groups).toHaveLength(1);
    const g = groups[0];
    expect(g.settings.map((s) => s.varName)).toEqual(['is_telemetry_enabled', 'has_initialized']);
    expect(g.settings[0].storageKey).toBe('TelemetryEnabled');
    expect(g.settings[0].tomlPath).toBe('privacy.telemetry_enabled');
    expect(g.settings[1].isPrivate).toBe(true);
    // Settings without a toml_path leave the field undefined.
    expect(g.settings[1].tomlPath).toBeUndefined();
  });

  it('handles entries declared without an inline block (var: Setting,)', () => {
    const src = `
define_settings_group!(EnumGroup, settings: [
    my_enum: MyEnum,
    another: Another,
]);
`;
    const groups = parseSettingsGroups(src);
    expect(groups).toHaveLength(1);
    expect(groups[0].settings.map((s) => s.varName)).toEqual(['my_enum', 'another']);
    expect(groups[0].settings.map((s) => s.settingName)).toEqual(['MyEnum', 'Another']);
    // Block-derived fields are undefined when no block is present.
    expect(groups[0].settings[0].tomlPath).toBeUndefined();
    expect(groups[0].settings[0].settingType).toBeUndefined();
  });

  it('skips define_settings_group! mentions inside comments and string literals', () => {
    const src = `
// define_settings_group!(NotReal, settings: [ fake: Fake, ]);
const NOTE: &str = "define_settings_group!(AlsoNotReal, settings: [])";

define_settings_group!(Real, settings: [
    only: Only { type: bool, default: false, supported_platforms: X, sync_to_cloud: Y, private: false, toml_path: "r.only" },
]);
`;
    const groups = parseSettingsGroups(src);
    expect(groups.map((g) => g.name)).toEqual(['Real']);
    expect(groups[0].settings[0].tomlPath).toBe('r.only');
  });

  it('reports a line number that points at the group, not the file header', () => {
    const src = `
// header comment
use settings::macros::define_settings_group;

define_settings_group!(FontSettings, settings: [
    font_family: FontFamily { type: String, default: "sans".into(), supported_platforms: X, sync_to_cloud: Y, private: false, toml_path: "font.family" },
]);
`;
    const groups = parseSettingsGroups(src);
    expect(groups).toHaveLength(1);
    expect(groups[0].lineNumber).toBe(5);
    // The setting line points at the entry, not the macro header.
    expect(groups[0].settings[0].lineNumber).toBe(6);
  });

  it('treats a closing block-brace as an entry terminator when the trailing comma is omitted (matches warp app/src/settings/code.rs)', () => {
    // This mirrors the exact shape that bit warp's CodeSettings: the first
    // block ends with `}` and no comma on the line, immediately followed by
    // the next entry. Macro grammar accepts this; a naive
    // split-on-top-level-commas parser conflates the two entries.
    const src = `
define_settings_group!(CodeSettings, settings: [
    code_as_default_editor: CodeAsDefaultEditor {
        type: bool,
        default: false,
        toml_path: "code.editor.use_warp_as_default_editor",
    }
    codebase_context_enabled: CodebaseContextEnabled {
        type: bool,
        default: true,
        toml_path: "code.indexing.agent_mode_codebase_context",
    },
    auto_indexing_enabled: AutoIndexingEnabled {
        type: bool,
        default: false,
        toml_path: "code.indexing.agent_mode_codebase_context_auto_indexing",
    },
]);
`;
    const groups = parseSettingsGroups(src);
    expect(groups).toHaveLength(1);
    expect(groups[0].settings.map((s) => s.varName)).toEqual([
      'code_as_default_editor',
      'codebase_context_enabled',
      'auto_indexing_enabled',
    ]);
    expect(groups[0].settings.map((s) => s.tomlPath)).toEqual([
      'code.editor.use_warp_as_default_editor',
      'code.indexing.agent_mode_codebase_context',
      'code.indexing.agent_mode_codebase_context_auto_indexing',
    ]);
  });

  it('handles the !{ ... } invocation form as well as !( ... )', () => {
    const src = `
define_settings_group!{
    BraceForm, settings: [
        only: Only { type: bool, default: false, supported_platforms: X, sync_to_cloud: Y, private: false, toml_path: "b.only" },
    ]
}
`;
    const groups = parseSettingsGroups(src);
    expect(groups.map((g) => g.name)).toEqual(['BraceForm']);
    expect(groups[0].settings[0].tomlPath).toBe('b.only');
  });

  it('returns empty for files without the macro', () => {
    expect(parseSettingsGroups('fn main() {}\n')).toEqual([]);
  });
});

describe('parseStandaloneSettings', () => {
  it('parses a top-level define_setting! with positional args', () => {
    const src = `
define_setting!(MySetting: bool, default: false, supported_platforms: SupportedPlatforms::ALL, group: settings::CodeSettings, sync_to_cloud: SyncToCloud::Never, private: false, toml_path: "code.my_setting", description: "Demo setting.");
`;
    const out = parseStandaloneSettings(src);
    expect(out).toHaveLength(1);
    const s = out[0];
    expect(s.name).toBe('MySetting');
    expect(s.settingType).toBe('bool');
    // The trailing `::` segment of the `group:` path is kept.
    expect(s.group).toBe('CodeSettings');
    expect(s.tomlPath).toBe('code.my_setting');
    expect(s.description).toBe('Demo setting.');
  });

  it('skips internal @base recursive arms inside macros.rs', () => {
    // This mirrors the shape inside crates/settings/src/macros.rs, where the
    // macro definition recurses via `$crate::macros::define_setting!(@base ...)`.
    const src = `
$crate::macros::define_setting!(@base $name: $type, default: $default);
`;
    expect(parseStandaloneSettings(src)).toEqual([]);
  });

  it('returns empty for files without the macro', () => {
    expect(parseStandaloneSettings('fn main() {}\n')).toEqual([]);
  });
});

describe('integration: shape the settings phase will consume', () => {
  it('produces consistent groups + nested settings ready for graph emission', () => {
    const src = `
define_settings_group!(CodeSettings, settings: [
    a: A { type: bool, default: false, supported_platforms: X, sync_to_cloud: Y, private: false, toml_path: "code.a" },
    b: B { type: bool, default: true,  supported_platforms: X, sync_to_cloud: Y, private: false, toml_path: "code.b" },
]);

define_settings_group!(FontSettings, settings: [
    family: Family { type: String, default: "sans".into(), supported_platforms: X, sync_to_cloud: Y, private: false, toml_path: "font.family" },
]);
`;
    const groups = parseSettingsGroups(src);
    expect(groups.map((g) => g.name).sort()).toEqual(['CodeSettings', 'FontSettings']);
    const code = groups.find((g) => g.name === 'CodeSettings')!;
    expect(code.settings.map((s) => s.varName)).toEqual(['a', 'b']);
    expect(code.settings.map((s) => s.tomlPath)).toEqual(['code.a', 'code.b']);
    expect(code.eventName).toBe('CodeSettingsChangedEvent');
  });
});
