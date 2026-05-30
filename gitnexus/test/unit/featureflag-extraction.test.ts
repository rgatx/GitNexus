/**
 * Unit tests for the FeatureFlag + telemetry extractors.
 *
 * Each test exercises one extraction pass against a small inline fixture and
 * asserts the shape of what the featureflag pipeline phase will emit
 * (variant names + line numbers, FeatureFlag reference sites, telemetry
 * event registrations). The tests stay below the graph layer so they can
 * run without a LadybugDB instance.
 */

import { describe, it, expect } from 'vitest';
import {
  parseFeatureFlagEnumVariants,
  extractFeatureFlagReferences,
  extractTelemetryEventRegistrations,
} from '../../src/core/ingestion/pipeline-phases/featureflag-extraction.js';

describe('parseFeatureFlagEnumVariants', () => {
  it('extracts variants from a simple pub enum FeatureFlag block', () => {
    const src = `
#[derive(Copy, Clone, Hash, PartialEq, Eq, Debug, Sequence)]
pub enum FeatureFlag {
    Changelog,
    CocoaSentry,
    CrashReporting,
}
`;
    const variants = parseFeatureFlagEnumVariants(src);
    expect(variants.map((v) => v.name)).toEqual(['Changelog', 'CocoaSentry', 'CrashReporting']);
    // Line numbers point at the variant lines, not the enum header.
    expect(variants[0].lineNumber).toBe(4);
    expect(variants[2].lineNumber).toBe(6);
  });

  it('skips doc comments, attribute lines, and blank lines between variants', () => {
    const src = `
pub enum FeatureFlag {
    /// First flag.
    Changelog,

    /// Second flag with a payload-style doc comment.
    /// Multi-line.
    CocoaSentry,

    #[deprecated]
    Legacy,
}
`;
    const variants = parseFeatureFlagEnumVariants(src);
    expect(variants.map((v) => v.name)).toEqual(['Changelog', 'CocoaSentry', 'Legacy']);
  });

  it('ignores FeatureFlag mentions in comments and strings', () => {
    const src = `
// pub enum FeatureFlag { FakeFlag, } -- this is just a comment
const NOTE: &str = "pub enum FeatureFlag { FakeFlag }";

pub enum FeatureFlag {
    Real,
}
`;
    const variants = parseFeatureFlagEnumVariants(src);
    expect(variants.map((v) => v.name)).toEqual(['Real']);
  });

  it('returns empty for files without a FeatureFlag enum definition', () => {
    expect(parseFeatureFlagEnumVariants('fn main() {}\n')).toEqual([]);
    expect(parseFeatureFlagEnumVariants('pub enum Other { A, B }\n')).toEqual([]);
  });

  it('handles bare (non-pub) enum FeatureFlag form', () => {
    const src = `
enum FeatureFlag {
    OnlyOne,
}
`;
    expect(parseFeatureFlagEnumVariants(src).map((v) => v.name)).toEqual(['OnlyOne']);
  });
});

describe('extractFeatureFlagReferences', () => {
  it('captures bare FeatureFlag::Variant reference sites with line numbers', () => {
    const src = `
fn gated(flags: &FeatureFlagSet) {
    if flags.is_enabled(FeatureFlag::Changelog) {
        do_thing();
    }
    let _ = FeatureFlag::CocoaSentry;
}
`;
    const refs = extractFeatureFlagReferences(src);
    expect(refs.map((r) => r.variant).sort()).toEqual(['Changelog', 'CocoaSentry']);
    const changelog = refs.find((r) => r.variant === 'Changelog')!;
    expect(changelog.lineNumber).toBe(3);
  });

  it('captures path-qualified warp_features::FeatureFlag::Variant references', () => {
    const src = `
use warp_features::FeatureFlag;

fn check() -> bool {
    is_enabled(warp_features::FeatureFlag::Autoupdate)
}
`;
    const refs = extractFeatureFlagReferences(src);
    expect(refs.map((r) => r.variant)).toContain('Autoupdate');
  });

  it('ignores FeatureFlag::Variant inside strings and comments', () => {
    const src = `
fn nope() {
    // FeatureFlag::Ignored in a line comment.
    let s = "FeatureFlag::AlsoIgnored";
    let r = r#"FeatureFlag::RawAlsoIgnored"#;
    /* FeatureFlag::BlockIgnored */
    let real = FeatureFlag::Real;
}
`;
    const refs = extractFeatureFlagReferences(src);
    expect(refs.map((r) => r.variant)).toEqual(['Real']);
  });

  it('does not match FeatureFlag::snake_case (non-PascalCase trailing ident)', () => {
    const src = `
fn check() {
    FeatureFlag::all_variants();
    FeatureFlag::Real;
}
`;
    const refs = extractFeatureFlagReferences(src);
    expect(refs.map((r) => r.variant)).toEqual(['Real']);
  });

  it('returns empty when the file does not mention FeatureFlag::', () => {
    expect(extractFeatureFlagReferences('fn main() { println!("hi"); }')).toEqual([]);
    // Even FeatureFlag without `::` is ignored.
    expect(extractFeatureFlagReferences('fn x(_: FeatureFlag) {}')).toEqual([]);
  });
});

describe('extractTelemetryEventRegistrations', () => {
  it('captures bare register_telemetry_event!(TypeName) invocations', () => {
    const src = `
register_telemetry_event!(RepoMetadataTelemetryEvent);
`;
    const events = extractTelemetryEventRegistrations(src);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: 'RepoMetadataTelemetryEvent', lineNumber: 2 });
  });

  it('captures path-qualified warp_core::register_telemetry_event! invocations', () => {
    const src = `
warp_core::register_telemetry_event!(LspTelemetryEvent);
`;
    const events = extractTelemetryEventRegistrations(src);
    expect(events.map((e) => e.name)).toEqual(['LspTelemetryEvent']);
  });

  it('ignores macro mentions in strings and comments', () => {
    const src = `
// register_telemetry_event!(NotReal) in a comment.
const NOTE: &str = "register_telemetry_event!(AlsoNotReal)";
/* register_telemetry_event!(BlockNotReal) */

register_telemetry_event!(Real);
`;
    const events = extractTelemetryEventRegistrations(src);
    expect(events.map((e) => e.name)).toEqual(['Real']);
  });

  it('returns empty for files without the macro', () => {
    expect(extractTelemetryEventRegistrations('fn main() {}')).toEqual([]);
  });
});

describe('integration: shape the featureflag phase will consume', () => {
  it('produces consistent variants + references + events ready for graph emission', () => {
    const enumSrc = `
pub enum FeatureFlag {
    Changelog,
    CocoaSentry,
}
`;
    const callSiteSrc = `
fn enabled_a(flags: &FeatureFlagSet) -> bool {
    flags.is_enabled(FeatureFlag::Changelog)
}

fn enabled_b(flags: &FeatureFlagSet) -> bool {
    flags.is_enabled(FeatureFlag::CocoaSentry)
}
`;
    const telemetrySrc = `
register_telemetry_event!(MyEvent);
`;

    const variants = parseFeatureFlagEnumVariants(enumSrc);
    const refs = extractFeatureFlagReferences(callSiteSrc);
    const events = extractTelemetryEventRegistrations(telemetrySrc);

    expect(variants.map((v) => v.name).sort()).toEqual(['Changelog', 'CocoaSentry']);
    // Every reference resolves against a known variant.
    const variantNames = new Set(variants.map((v) => v.name));
    for (const r of refs) {
      expect(variantNames.has(r.variant)).toBe(true);
    }
    expect(events.map((e) => e.name)).toEqual(['MyEvent']);
  });
});
