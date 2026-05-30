/**
 * Unit tests for the Diesel schema extractors.
 *
 * Each test exercises one extraction pass against a small inline fixture and
 * asserts the *shape* of what the diesel pipeline phase will emit (table
 * names, primary keys, columns, FK pairs, DSL usage). The tests deliberately
 * stay below the graph layer so they can run without a LadybugDB instance.
 */

import { describe, it, expect } from 'vitest';
import {
  parseTableMacros,
  parseJoinableMacros,
  parseSqlReferences,
  extractDieselDslUsages,
} from '../../src/core/ingestion/pipeline-phases/diesel-extraction.js';

describe('parseTableMacros', () => {
  it('parses a single table! block with composite primary key and Nullable<>', () => {
    const src = `
use diesel::sql_types::*;

table! {
    users (id) {
        id -> Integer,
        name -> Text,
        email -> Nullable<Text>,
    }
}

table! {
    posts (id, author_id) {
        id -> Integer,
        author_id -> Integer,
        title -> Text,
        body -> Nullable<Text>,
    }
}
`;
    const tables = parseTableMacros(src);
    expect(tables).toHaveLength(2);

    const users = tables.find((t) => t.name === 'users');
    expect(users).toBeDefined();
    expect(users!.primaryKey).toEqual(['id']);
    expect(users!.columns.map((c) => c.name)).toEqual(['id', 'name', 'email']);
    expect(users!.columns.find((c) => c.name === 'email')!.sqlType).toBe('Nullable<Text>');
    expect(users!.columns.find((c) => c.name === 'id')!.isPrimaryKey).toBe(true);
    expect(users!.columns.find((c) => c.name === 'name')!.isPrimaryKey).toBe(false);

    const posts = tables.find((t) => t.name === 'posts');
    expect(posts).toBeDefined();
    expect(posts!.primaryKey).toEqual(['id', 'author_id']);
    expect(posts!.columns.find((c) => c.name === 'author_id')!.isPrimaryKey).toBe(true);
  });

  it('handles table! with embedded use-statements and comments', () => {
    const src = `
table! {
    use diesel::sql_types::*;
    use crate::custom::Json;

    // Block-level comment.
    /// Doc comment.
    sessions (id) {
        id -> Integer,
        /* mid-line */ meta -> Json,
    }
}
`;
    const tables = parseTableMacros(src);
    expect(tables).toHaveLength(1);
    expect(tables[0].name).toBe('sessions');
    expect(tables[0].columns.map((c) => c.name)).toEqual(['id', 'meta']);
    expect(tables[0].columns[1].sqlType).toBe('Json');
  });

  it('returns empty for files without table! macros', () => {
    expect(parseTableMacros('fn main() {}\n')).toEqual([]);
  });
});

describe('parseJoinableMacros', () => {
  it('extracts child -> parent (fk_col) declarations', () => {
    const src = `
joinable!(posts -> users (author_id));
joinable!(comments -> posts (post_id));
// not a joinable
joinable_no_macro!(x -> y (z));
`;
    const js = parseJoinableMacros(src);
    expect(js).toHaveLength(2);
    expect(js[0]).toMatchObject({ child: 'posts', parent: 'users', fkColumn: 'author_id' });
    expect(js[1]).toMatchObject({ child: 'comments', parent: 'posts', fkColumn: 'post_id' });
  });
});

describe('parseSqlReferences', () => {
  it('extracts inline column REFERENCES inside CREATE TABLE', () => {
    const sql = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  author_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT
);
`;
    const fks = parseSqlReferences(sql);
    expect(fks).toHaveLength(1);
    expect(fks[0]).toMatchObject({
      fromTable: 'posts',
      fromColumn: 'author_id',
      toTable: 'users',
      toColumn: 'id',
    });
  });

  it('extracts FOREIGN KEY (...) REFERENCES clauses', () => {
    const sql = `
CREATE TABLE comments (
  id INTEGER PRIMARY KEY,
  post_id INTEGER NOT NULL,
  FOREIGN KEY (post_id) REFERENCES posts(id)
);
`;
    const fks = parseSqlReferences(sql);
    expect(fks).toHaveLength(1);
    expect(fks[0]).toMatchObject({
      fromTable: 'comments',
      fromColumn: 'post_id',
      toTable: 'posts',
      toColumn: 'id',
    });
  });

  it('extracts ALTER TABLE ... ADD FOREIGN KEY', () => {
    const sql = `
ALTER TABLE comments ADD CONSTRAINT fk_post FOREIGN KEY (post_id) REFERENCES posts(id);
`;
    const fks = parseSqlReferences(sql);
    expect(fks).toHaveLength(1);
    expect(fks[0]).toMatchObject({
      fromTable: 'comments',
      fromColumn: 'post_id',
      toTable: 'posts',
    });
  });

  it('returns empty when no REFERENCES are present', () => {
    expect(parseSqlReferences('SELECT 1;')).toEqual([]);
  });
});

describe('extractDieselDslUsages', () => {
  it('classifies insert_into / update / delete as WRITES', () => {
    const src = `
fn write_things(conn: &mut PgConnection) {
    diesel::insert_into(schema::users::table).values(&new_user).execute(conn).unwrap();
    diesel::update(schema::posts::table).set(title.eq("x")).execute(conn).unwrap();
    diesel::delete(comments::table).execute(conn).unwrap();
}
`;
    const u = extractDieselDslUsages(src);
    const writes = u.filter((x) => x.kind === 'WRITES');
    expect(writes.map((w) => w.table).sort()).toEqual(['comments', 'posts', 'users']);
    expect(writes.find((w) => w.table === 'users')!.pattern).toBe('insert_into');
    expect(writes.find((w) => w.table === 'posts')!.pattern).toBe('update');
    expect(writes.find((w) => w.table === 'comments')!.pattern).toBe('delete');
  });

  it('captures bare <table>::table references as REFERENCES_TABLE', () => {
    const src = `
fn count_users(conn: &mut PgConnection) -> i64 {
    schema::users::table.count().get_result(conn).unwrap()
}
`;
    const u = extractDieselDslUsages(src);
    const refs = u.filter((x) => x.kind === 'REFERENCES_TABLE');
    expect(refs.map((r) => r.table)).toContain('users');
  });

  it('captures <table>::dsl imports as QUERIES', () => {
    const src = `
use schema::posts::dsl::*;

fn list_posts(conn: &mut PgConnection) {
    let _ = posts.filter(title.eq("x")).load::<Post>(conn);
}
`;
    const u = extractDieselDslUsages(src);
    const qs = u.filter((x) => x.kind === 'QUERIES');
    expect(qs.map((q) => q.table)).toContain('posts');
  });

  it('returns empty for files with no Diesel DSL hints', () => {
    expect(extractDieselDslUsages('fn main() { println!("hi"); }')).toEqual([]);
  });
});

describe('extractDieselDslUsages — regression: post-review fixes', () => {
  it('does not double-emit a REFERENCES_TABLE for an insert_into site (#bug1)', () => {
    // Before the fix, INSERT_RE matched at the `diesel::insert_into` start
    // while TABLE_PATH_RE matched at the `users` identifier (a different
    // offset), so the de-dup Set (keyed on `m.index`) missed the overlap and
    // we emitted BOTH a WRITES and a REFERENCES_TABLE for the same call.
    const src = `
fn write_one(conn: &mut PgConnection) {
    diesel::insert_into(users::table).values(&u).execute(conn).unwrap();
}
`;
    const u = extractDieselDslUsages(src);
    const forUsers = u.filter((x) => x.table === 'users');
    expect(forUsers).toHaveLength(1);
    expect(forUsers[0].kind).toBe('WRITES');
    expect(forUsers[0].pattern).toBe('insert_into');
    expect(forUsers.some((x) => x.kind === 'REFERENCES_TABLE')).toBe(false);
  });

  it('does not double-emit for update() or delete() either', () => {
    const src = `
fn write_many(conn: &mut PgConnection) {
    diesel::update(posts::table).set(title.eq("x")).execute(conn).unwrap();
    diesel::delete(comments::table).execute(conn).unwrap();
}
`;
    const u = extractDieselDslUsages(src);
    expect(u.filter((x) => x.table === 'posts')).toHaveLength(1);
    expect(u.filter((x) => x.table === 'posts')[0].kind).toBe('WRITES');
    expect(u.filter((x) => x.table === 'comments')).toHaveLength(1);
    expect(u.filter((x) => x.table === 'comments')[0].kind).toBe('WRITES');
  });

  it('still emits a REFERENCES_TABLE for bare ::table outside a write call', () => {
    // Sanity: the suppression must NOT swallow legitimate bare-path references.
    const src = `
fn count_things(conn: &mut PgConnection) -> i64 {
    users::table.count().get_result(conn).unwrap()
}
`;
    const u = extractDieselDslUsages(src);
    const forUsers = u.filter((x) => x.table === 'users');
    expect(forUsers).toHaveLength(1);
    expect(forUsers[0].kind).toBe('REFERENCES_TABLE');
    expect(forUsers[0].pattern).toBe('table_path');
  });

  it('ignores DSL hits inside string literals and comments (#bug3)', () => {
    const src = `
// Mentions schema::users::table in a comment.
fn nope() {
    let s = "users::table";
    let r = r#"posts::dsl::id.eq(1)"#;
    /* schema::comments::table inside a block comment */
    let c = 'X'; // a char literal, not a lifetime
}
`;
    const u = extractDieselDslUsages(src);
    expect(u).toEqual([]);
  });

  it('does not get confused by lifetimes that look like char literal starts', () => {
    // The masker must not treat `'a` in `&'a str` as a char literal — if it
    // did, it would blank chunks of real code and could mask out genuine DSL.
    const src = `
fn lifetimes<'a>(x: &'a str, conn: &mut PgConnection) {
    let _ = users::table.count().get_result::<i64>(conn).unwrap();
}
`;
    const u = extractDieselDslUsages(src);
    expect(u.map((x) => x.table)).toContain('users');
  });
});

describe('parseSqlReferences — regression: post-review fixes', () => {
  it('keeps parsing FKs after a column with an unbalanced paren in a SQL string literal (#bug2)', () => {
    // Before the fix, the naive paren counter closed the CREATE TABLE body at
    // the `)` inside `'hi (there'`, so the trailing `uid INTEGER REFERENCES
    // users(id)` column was never seen and the FK was lost.
    const sql = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT
);

CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  note TEXT DEFAULT 'hi (there',
  uid INTEGER REFERENCES users(id)
);
`;
    const fks = parseSqlReferences(sql);
    expect(fks).toHaveLength(1);
    expect(fks[0]).toMatchObject({
      fromTable: 'posts',
      fromColumn: 'uid',
      toTable: 'users',
      toColumn: 'id',
    });
  });

  it('ignores REFERENCES that appear only inside a SQL string literal', () => {
    const sql = `
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  doc TEXT DEFAULT 'this looks like REFERENCES other(id) but is a string'
);
`;
    expect(parseSqlReferences(sql)).toEqual([]);
  });

  it('ignores REFERENCES that appear only inside a SQL line comment', () => {
    const sql = `
CREATE TABLE notes (
  id INTEGER PRIMARY KEY -- REFERENCES other(id) but is a comment
);
`;
    expect(parseSqlReferences(sql)).toEqual([]);
  });

  it("handles SQL standard '' escape inside a string literal", () => {
    const sql = `
CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  greeting TEXT DEFAULT 'it''s fine, no (paren) trouble',
  uid INTEGER REFERENCES users(id)
);
`;
    const fks = parseSqlReferences(sql);
    expect(fks).toHaveLength(1);
    expect(fks[0]).toMatchObject({ fromTable: 'posts', toTable: 'users' });
  });
});

describe('integration: schema graph the diesel phase would emit', () => {
  it('produces consistent tables + joinables ready for graph emission', () => {
    const schemaRs = `
table! {
    users (id) {
        id -> Integer,
        name -> Text,
    }
}

table! {
    posts (id) {
        id -> Integer,
        author_id -> Integer,
        title -> Text,
    }
}

joinable!(posts -> users (author_id));
allow_tables_to_appear_in_same_query!(posts, users);
`;
    const migrationSql = `
CREATE TABLE comments (
  id INTEGER PRIMARY KEY,
  post_id INTEGER NOT NULL REFERENCES posts(id)
);
`;
    const tables = parseTableMacros(schemaRs);
    const joinables = parseJoinableMacros(schemaRs);
    const fks = parseSqlReferences(migrationSql);

    // Tables: users + posts (comments isn't in schema.rs in this fixture —
    // it's DDL-only, so the diesel phase would skip emitting a REFERENCES_TABLE
    // edge for it. The unit test surface here checks the raw extractors.)
    expect(tables.map((t) => t.name).sort()).toEqual(['posts', 'users']);

    // Joinables produce one (child -> parent) pair: posts -> users.
    expect(joinables).toHaveLength(1);
    expect(joinables[0]).toMatchObject({ child: 'posts', parent: 'users', fkColumn: 'author_id' });

    // SQL FK: comments(post_id) -> posts(id).
    expect(fks).toHaveLength(1);
    expect(fks[0]).toMatchObject({
      fromTable: 'comments',
      fromColumn: 'post_id',
      toTable: 'posts',
      toColumn: 'id',
    });

    // The union of (joinable! ∪ DDL) gives:
    //   posts -> users   (from joinable!)
    //   comments -> posts (from DDL, would be flagged ddl-only)
    const unionPairs = new Set<string>();
    for (const j of joinables) unionPairs.add(`${j.child}->${j.parent}`);
    for (const f of fks) unionPairs.add(`${f.fromTable}->${f.toTable}`);
    expect([...unionPairs].sort()).toEqual(['comments->posts', 'posts->users']);
  });
});
