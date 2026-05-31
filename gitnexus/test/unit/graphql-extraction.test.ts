/**
 * Unit tests for the GraphQL SDL + cynic-client extractors.
 *
 * Each test exercises one extraction pass against a small inline fixture
 * and asserts the shape of what the graphql pipeline phase will consume:
 *   - SDL types, fields, and schema roots
 *   - cynic Rust client struct/enum -> GraphQL type mappings
 *
 * The tests stay below the graph layer so they can run without a
 * LadybugDB instance.
 */

import { describe, it, expect } from 'vitest';
import {
  parseGraphqlSdl,
  parseCynicMappings,
} from '../../src/core/ingestion/pipeline-phases/graphql-extraction.js';

describe('parseGraphqlSdl', () => {
  it('extracts object types with fields and line numbers', () => {
    const src = `
type AIConversation {
  conversationId: ID!
  artifacts: [AIConversationArtifact!]!
  metadata: ObjectMetadata
}
`;
    const out = parseGraphqlSdl(src);
    expect(out.types).toHaveLength(1);
    const t = out.types[0];
    expect(t.kind).toBe('type');
    expect(t.name).toBe('AIConversation');
    expect(t.lineNumber).toBe(2);
    expect(t.fields.map((f) => f.name)).toEqual(['conversationId', 'artifacts', 'metadata']);
    expect(t.fields[1].typeName).toBe('AIConversationArtifact');
    expect(t.fields[1].typeText).toBe('[AIConversationArtifact!]!');
  });

  it('parses interface, input, enum, union, and scalar declarations', () => {
    const src = `
interface Node {
  id: ID!
}

input CreateUserInput {
  name: String!
  email: String!
}

enum Role {
  ADMIN
  USER
  GUEST
}

union SearchHit = User | Document | Folder

scalar DateTime
`;
    const out = parseGraphqlSdl(src);
    const byKind = new Map(out.types.map((t) => [t.kind + ':' + t.name, t]));
    expect(byKind.has('interface:Node')).toBe(true);
    expect(byKind.has('input:CreateUserInput')).toBe(true);
    expect(byKind.get('input:CreateUserInput')!.fields.map((f) => f.name)).toEqual([
      'name',
      'email',
    ]);
    expect(byKind.get('enum:Role')!.enumValues).toEqual(['ADMIN', 'USER', 'GUEST']);
    expect(byKind.get('union:SearchHit')!.unionMembers.map((m) => m.name)).toEqual([
      'User',
      'Document',
      'Folder',
    ]);
    expect(byKind.has('scalar:DateTime')).toBe(true);
  });

  it('honors the schema { ... } block when overriding root types', () => {
    const src = `
schema {
  query: RootQuery
  mutation: RootMutation
  subscription: RootSubscription
}

type RootQuery {
  hello: String!
}
`;
    const out = parseGraphqlSdl(src);
    expect(out.schemaRoots).toEqual({
      query: 'RootQuery',
      mutation: 'RootMutation',
      subscription: 'RootSubscription',
    });
    expect(out.types.map((t) => t.name)).toEqual(['RootQuery']);
  });

  it('defaults schema roots to Query / Mutation / Subscription when no schema block exists', () => {
    const src = `type Query { hello: String! }`;
    const out = parseGraphqlSdl(src);
    expect(out.schemaRoots.query).toBe('Query');
    expect(out.schemaRoots.mutation).toBe('Mutation');
    expect(out.schemaRoots.subscription).toBe('Subscription');
  });

  it('captures implements clauses on object types', () => {
    const src = `
type User implements Node & Entity {
  id: ID!
  name: String!
}
`;
    const out = parseGraphqlSdl(src);
    expect(out.types[0].implementsInterfaces).toEqual(['Node', 'Entity']);
  });

  it('ignores keywords inside descriptions and comments', () => {
    const src = `
"""
type Phantom { not_a_field: ID }
"""
type Real {
  id: ID!
  # type Comment { ghost: Int }
  name: String
}
`;
    const out = parseGraphqlSdl(src);
    expect(out.types.map((t) => t.name)).toEqual(['Real']);
    expect(out.types[0].fields.map((f) => f.name)).toEqual(['id', 'name']);
  });

  it('strips field type wrappers down to the bare name', () => {
    const src = `
type Bag {
  items: [[Item!]!]!
  optional: Item
  nested: [Item]
}
`;
    const out = parseGraphqlSdl(src);
    const types = out.types[0].fields.map((f) => f.typeName);
    expect(types).toEqual(['Item', 'Item', 'Item']);
  });
});

describe('parseCynicMappings', () => {
  it('captures the implicit (struct name == graphql type) cynic mapping', () => {
    const src = `
#[derive(cynic::QueryFragment, Debug, Clone)]
pub struct Folder {
    pub name: String,
}
`;
    const out = parseCynicMappings(src);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      rustName: 'Folder',
      graphqlType: 'Folder',
      derive: 'QueryFragment',
      explicit: false,
    });
    expect(out[0].lineNumber).toBe(3);
  });

  it('honors an explicit graphql_type override', () => {
    const src = `
#[derive(cynic::QueryFragment, Debug, Clone)]
#[cynic(graphql_type = "AIConversation")]
pub struct AIConversation {
    pub conversation_id: cynic::Id,
}
`;
    const out = parseCynicMappings(src);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      rustName: 'AIConversation',
      graphqlType: 'AIConversation',
      derive: 'QueryFragment',
      explicit: true,
    });
  });

  it('captures a cynic::Enum with an override and a casing change', () => {
    const src = `
#[derive(cynic::Enum, Clone, Debug, PartialEq, Eq)]
#[cynic(graphql_type = "AICreditsUsageBucket")]
pub enum AiCreditsUsageBucket {
    Ai,
    Code,
}
`;
    const out = parseCynicMappings(src);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      rustName: 'AiCreditsUsageBucket',
      graphqlType: 'AICreditsUsageBucket',
      derive: 'Enum',
      explicit: true,
    });
  });

  it('captures multiple mappings from one file', () => {
    const src = `
#[derive(cynic::QueryFragment)]
pub struct A {}

#[derive(cynic::InputObject)]
#[cynic(graphql_type = "BInput")]
pub struct B {}
`;
    const out = parseCynicMappings(src);
    expect(out.map((m) => [m.rustName, m.graphqlType, m.derive])).toEqual([
      ['A', 'A', 'QueryFragment'],
      ['B', 'BInput', 'InputObject'],
    ]);
  });

  it('ignores derive groups that do not mention a cynic derive', () => {
    const src = `
#[derive(Debug, Clone, serde::Deserialize)]
pub struct NotCynic {
    pub x: i32,
}
`;
    expect(parseCynicMappings(src)).toEqual([]);
  });

  it('returns empty for files that do not mention cynic', () => {
    expect(parseCynicMappings('pub struct Foo {}')).toEqual([]);
  });

  it('ignores cynic mentions inside strings and comments', () => {
    const src = `
// #[derive(cynic::QueryFragment)] pub struct Phantom {}
const NOTE: &str = "#[derive(cynic::Enum)] pub enum Ignored {}";
`;
    expect(parseCynicMappings(src)).toEqual([]);
  });
});

describe('integration: shape the graphql phase will consume', () => {
  it('produces SDL types, fields, root types, and cynic mappings ready for graph emission', () => {
    const sdl = `
schema {
  query: RootQuery
}

type RootQuery {
  folder(id: ID!): Folder
}

type Folder {
  name: String!
  metadata: ObjectMetadata!
}

type ObjectMetadata {
  createdAt: String!
}
`;
    const cynic = `
#[derive(cynic::QueryFragment)]
pub struct Folder {
    pub name: String,
}

#[derive(cynic::QueryFragment)]
#[cynic(graphql_type = "ObjectMetadata")]
pub struct ObjectMetadata {
    pub created_at: String,
}
`;
    const sdlParsed = parseGraphqlSdl(sdl);
    const cynicParsed = parseCynicMappings(cynic);

    const typeNames = new Set(sdlParsed.types.map((t) => t.name));
    expect(typeNames.has('RootQuery')).toBe(true);
    expect(typeNames.has('Folder')).toBe(true);
    expect(typeNames.has('ObjectMetadata')).toBe(true);

    // RootQuery's fields are operations because RootQuery is the
    // resolved query root.
    expect(sdlParsed.schemaRoots.query).toBe('RootQuery');

    // Every cynic mapping should land on a declared SDL type.
    for (const m of cynicParsed) {
      expect(typeNames.has(m.graphqlType)).toBe(true);
    }
  });
});
