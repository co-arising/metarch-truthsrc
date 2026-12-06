import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkProtoWireCompatibility,
  parseProtoSchema,
  parseProtoSchemaMap,
} from '../lib/v2/proto-compat.mjs';

test('parseProtoSchema parses messages, oneofs, maps, modifiers, reserved tags, and comments', () => {
  const proto = `
    syntax = "proto3";
    // top-level comment
    message AccountState {
      reserved 99, 100;
      int64 balance = 1; // inline comment
      optional string memo = 2;
      repeated string tags = 3;
      map<string, int32> counters = 4;
      oneof payload {
        string text_body = 5;
        int64 numeric_body = 6;
      }
    }
  `;
  const msgs = parseProtoSchema(proto, 'account.proto');
  assert.equal(msgs.size, 1);
  const acc = msgs.get('AccountState');
  assert.ok(acc);
  assert.equal(acc.filePath, 'account.proto');
  assert.deepEqual([...acc.reservedNumbers], [99, 100]);
  assert.deepEqual(acc.fields.get('balance'), { name: 'balance', type: 'int64', modifier: '', number: 1, oneof: null });
  assert.deepEqual(acc.fields.get('memo'), { name: 'memo', type: 'string', modifier: 'optional', number: 2, oneof: null });
  assert.deepEqual(acc.fields.get('tags'), { name: 'tags', type: 'string', modifier: 'repeated', number: 3, oneof: null });
  assert.deepEqual(acc.fields.get('counters'), { name: 'counters', type: 'map<string,int32>', modifier: '', number: 4, oneof: null });
  assert.deepEqual(acc.fields.get('text_body'), { name: 'text_body', type: 'string', modifier: '', number: 5, oneof: 'payload' });
  assert.deepEqual(acc.fields.get('numeric_body'), { name: 'numeric_body', type: 'int64', modifier: '', number: 6, oneof: 'payload' });
  assert.equal(acc.byNumber.get(5), 'text_body');

  assert.equal(parseProtoSchema(null).size, 0);
  assert.equal(parseProtoSchemaMap(null).size, 0);
});

test('checkProtoWireCompatibility allows safe additive evolution and catches all 5 wire-breaking violations', () => {
  const v1 = {
    'account.proto': `
      message Account {
        int64 balance = 1;
        string status = 2;
        optional string legacy_note = 3;
      }
      message AuditEntry {
        string id = 1;
      }
    `,
  };

  const v2Safe = {
    'account.proto': `
      message Account {
        reserved 3;
        int64 balance = 1;
        string status = 2;
        optional string memo = 4;
      }
      message AuditEntry {
        string id = 1;
      }
      message NewMessage {
        string extra = 1;
      }
    `,
  };
  const safeRes = checkProtoWireCompatibility(v1, v2Safe);
  assert.equal(safeRes.compatible, true, JSON.stringify(safeRes.violations));
  assert.equal(safeRes.prevMessageCount, 2);
  assert.equal(safeRes.nextMessageCount, 3);

  const v2Breaking = {
    'account.proto': `
      message Account {
        string balance = 10;
        repeated string status = 2;
        string hijacked = 3;
      }
    `,
  };
  const breakRes = checkProtoWireCompatibility(v1, v2Breaking);
  assert.equal(breakRes.compatible, false);
  const codes = new Set(breakRes.violations.map((v) => v.code));
  assert.ok(codes.has('PROTO_MESSAGE_REMOVED'), JSON.stringify(breakRes.violations));
  assert.ok(codes.has('PROTO_TAG_REUSED'), JSON.stringify(breakRes.violations));
  assert.ok(codes.has('PROTO_TAG_DRIFT'), JSON.stringify(breakRes.violations));
  assert.ok(codes.has('PROTO_TYPE_CHANGED'), JSON.stringify(breakRes.violations));
  assert.ok(codes.has('PROTO_CARDINALITY_CHANGED'), JSON.stringify(breakRes.violations));
});
