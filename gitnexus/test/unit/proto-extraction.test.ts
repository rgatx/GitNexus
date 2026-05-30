/**
 * Unit tests for the proto3 / gRPC extractor.
 *
 * Each test exercises {@link parseProtoFile} against a small inline `.proto`
 * fixture and asserts the shape of what the `proto` pipeline phase will
 * emit (services, messages, fields, enums, rpcs). The tests stay below the
 * graph layer so they can run without a LadybugDB instance.
 */

import { describe, it, expect } from 'vitest';
import { parseProtoFile } from '../../src/core/ingestion/pipeline-phases/proto-extraction.js';

describe('parseProtoFile', () => {
  it('returns an empty result for the empty string', () => {
    const r = parseProtoFile('');
    expect(r.syntax).toBeNull();
    expect(r.packageName).toBe('');
    expect(r.messages).toEqual([]);
    expect(r.services).toEqual([]);
    expect(r.enums).toEqual([]);
  });

  it('captures syntax and package directives', () => {
    const src = `
syntax = "proto3";

package warp.example;

message Empty {}
`;
    const r = parseProtoFile(src);
    expect(r.syntax).toBe('proto3');
    expect(r.packageName).toBe('warp.example');
    expect(r.messages.map((m) => m.name)).toEqual(['Empty']);
  });

  it('extracts top-level messages and their fields', () => {
    const src = `
syntax = "proto3";

message Foo {
  string name = 1;
  int32 age = 2;
  repeated Bar children = 3;
  optional bool flag = 4;
  Baz nested_value = 5;
  map<string, int32> kv = 6;
}
`;
    const r = parseProtoFile(src);
    const foo = r.messages.find((m) => m.name === 'Foo')!;
    expect(foo).toBeDefined();
    expect(foo.fields.map((f) => f.name)).toEqual([
      'name',
      'age',
      'children',
      'flag',
      'nested_value',
      'kv',
    ]);
    const children = foo.fields.find((f) => f.name === 'children')!;
    expect(children.isRepeated).toBe(true);
    expect(children.typeText).toBe('Bar');
    const flag = foo.fields.find((f) => f.name === 'flag')!;
    expect(flag.isOptional).toBe(true);
    const kv = foo.fields.find((f) => f.name === 'kv')!;
    expect(kv.typeText).toBe('map<string,int32>');
    expect(kv.fieldNumber).toBe(6);
  });

  it('captures oneof members with their group name', () => {
    const src = `
syntax = "proto3";

message Envelope {
  string id = 1;
  oneof payload {
    Request req = 2;
    Response resp = 3;
  }
}
`;
    const r = parseProtoFile(src);
    const env = r.messages.find((m) => m.name === 'Envelope')!;
    const req = env.fields.find((f) => f.name === 'req')!;
    const resp = env.fields.find((f) => f.name === 'resp')!;
    expect(req.isOneofMember).toBe(true);
    expect(req.oneofName).toBe('payload');
    expect(req.typeText).toBe('Request');
    expect(resp.isOneofMember).toBe(true);
    expect(resp.oneofName).toBe('payload');
  });

  it('promotes nested messages and enums to top-level with dotted names', () => {
    const src = `
syntax = "proto3";

message Outer {
  string id = 1;
  message Inner {
    string label = 1;
  }
  enum Kind {
    KIND_UNSPECIFIED = 0;
    KIND_FOO = 1;
  }
}
`;
    const r = parseProtoFile(src);
    expect(r.messages.map((m) => m.qualifiedName).sort()).toEqual(['Outer', 'Outer.Inner']);
    const inner = r.messages.find((m) => m.qualifiedName === 'Outer.Inner')!;
    expect(inner.name).toBe('Inner');
    expect(inner.fields.map((f) => f.name)).toEqual(['label']);
    expect(r.enums.map((e) => e.qualifiedName)).toEqual(['Outer.Kind']);
    expect(r.enums[0].values).toEqual(['KIND_UNSPECIFIED', 'KIND_FOO']);
  });

  it('extracts services with rpcs and stream flags', () => {
    const src = `
syntax = "proto3";

service GreeterService {
  rpc SayHello (HelloRequest) returns (HelloResponse);
  rpc StreamUpdates (UpdateRequest) returns (stream Update);
  rpc Upload (stream Chunk) returns (UploadAck);
  rpc Chat (stream Msg) returns (stream Msg);
}

message HelloRequest {}
message HelloResponse {}
message UpdateRequest {}
message Update {}
message Chunk {}
message UploadAck {}
message Msg {}
`;
    const r = parseProtoFile(src);
    expect(r.services.map((s) => s.name)).toEqual(['GreeterService']);
    const svc = r.services[0];
    expect(svc.rpcs.map((rpc) => rpc.name)).toEqual([
      'SayHello',
      'StreamUpdates',
      'Upload',
      'Chat',
    ]);
    const stream = svc.rpcs.find((r) => r.name === 'StreamUpdates')!;
    expect(stream.serverStreaming).toBe(true);
    expect(stream.clientStreaming).toBe(false);
    expect(stream.outputType).toBe('Update');
    const upload = svc.rpcs.find((r) => r.name === 'Upload')!;
    expect(upload.clientStreaming).toBe(true);
    expect(upload.serverStreaming).toBe(false);
    expect(upload.inputType).toBe('Chunk');
    const chat = svc.rpcs.find((r) => r.name === 'Chat')!;
    expect(chat.clientStreaming).toBe(true);
    expect(chat.serverStreaming).toBe(true);
  });

  it('ignores proto keywords inside comments and strings', () => {
    const src = `
syntax = "proto3";

// message Fake {} is a comment, not a real message.
/* service AlsoFake {} */
option java_package = "service Inside { rpc X } message Inside { }";

message Real {
  string ok = 1;
}
`;
    const r = parseProtoFile(src);
    expect(r.messages.map((m) => m.name)).toEqual(['Real']);
    expect(r.services).toEqual([]);
  });

  it('handles field options like [deprecated = true]', () => {
    const src = `
syntax = "proto3";

message Thing {
  string old_field = 1 [deprecated = true];
  string new_field = 2;
}
`;
    const r = parseProtoFile(src);
    const thing = r.messages.find((m) => m.name === 'Thing')!;
    expect(thing.fields.map((f) => f.name)).toEqual(['old_field', 'new_field']);
    expect(thing.fields[0].fieldNumber).toBe(1);
    expect(thing.fields[1].fieldNumber).toBe(2);
  });

  it('extracts top-level enums', () => {
    const src = `
syntax = "proto3";

enum Status {
  STATUS_UNSPECIFIED = 0;
  STATUS_OK = 1;
  STATUS_FAILED = 2;
}
`;
    const r = parseProtoFile(src);
    expect(r.enums.map((e) => e.qualifiedName)).toEqual(['Status']);
    expect(r.enums[0].values).toEqual(['STATUS_UNSPECIFIED', 'STATUS_OK', 'STATUS_FAILED']);
  });

  it('records 1-indexed line numbers for declarations', () => {
    const src = [
      'syntax = "proto3";', // line 1
      '', // line 2
      'message Foo {', // line 3
      '  string a = 1;', // line 4
      '}', // line 5
      '',
      'service S {', // line 7
      '  rpc Run (Foo) returns (Foo);', // line 8
      '}',
    ].join('\n');
    const r = parseProtoFile(src);
    const foo = r.messages.find((m) => m.name === 'Foo')!;
    expect(foo.lineNumber).toBe(3);
    expect(foo.fields[0].lineNumber).toBe(4);
    expect(r.services[0].lineNumber).toBe(7);
    expect(r.services[0].rpcs[0].lineNumber).toBe(8);
  });
});

describe('integration: shape the proto phase will consume', () => {
  it('yields a fully resolvable service / message graph', () => {
    const src = `
syntax = "proto3";
package warp.x;

service Foo {
  rpc Do (Req) returns (Resp);
}

message Req {
  string id = 1;
}

message Resp {
  string id = 1;
  Status status = 2;
}

enum Status {
  STATUS_UNSPECIFIED = 0;
  STATUS_OK = 1;
}
`;
    const r = parseProtoFile(src);
    const messageNames = new Set(r.messages.map((m) => m.qualifiedName));
    for (const svc of r.services) {
      for (const rpc of svc.rpcs) {
        expect(messageNames.has(rpc.inputType)).toBe(true);
        expect(messageNames.has(rpc.outputType)).toBe(true);
      }
    }
    expect(r.enums.map((e) => e.qualifiedName)).toEqual(['Status']);
  });
});
