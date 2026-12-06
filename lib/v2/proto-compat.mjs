// Proto3 Wire-Compatibility & Schema Evolution Gate for metarch-truthsrc.
//
// Parses generated `.proto` schemas (messages, fields, oneofs, reserved tags) and
// detects wire-breaking changes between a baseline (v1) and candidate (v2) schema set:
//   - PROTO_TAG_DRIFT:          existing field changed its wire tag number
//   - PROTO_TYPE_CHANGED:       existing field changed its Proto3 type
//   - PROTO_CARDINALITY_CHANGED: existing field changed modifier (scalar <-> optional <-> repeated)
//   - PROTO_TAG_REUSED:         a removed field's wire tag was reassigned to a different field name
//   - PROTO_MESSAGE_REMOVED:    an existing top-level message was deleted

const MSG_START_RE = /^\s*message\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/u;
const ONEOF_START_RE = /^\s*oneof\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/u;
const FIELD_RE = /^\s*(?:(optional|repeated)\s+)?(map<[^>]+>|\.?[A-Za-z_][A-Za-z0-9_.]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)\s*;/u;
const RESERVED_RE = /^\s*reserved\s+([^;]+);/u;

function addProtoField(msg, fm, oneofName) {
  const [, mod = '', type, name, numStr] = fm;
  const number = Number(numStr);
  msg.fields.set(name, { name, type: type.replace(/\s+/gu, ''), modifier: mod, number, oneof: oneofName });
  msg.byNumber.set(number, name);
}

function addReservedNumbers(msg, reservedList) {
  for (const tok of reservedList.split(',')) {
    const n = Number(tok.trim());
    if (Number.isInteger(n) && n > 0) msg.reservedNumbers.add(n);
  }
}

function tryStartMessage(state, line, filePath, messages) {
  const m = line.match(MSG_START_RE);
  if (!m) return;
  const curMsg = {
    name: m[1],
    filePath,
    fields: new Map(), // fieldName -> { name, type, modifier, number, oneof }
    byNumber: new Map(), // number -> fieldName
    reservedNumbers: new Set(),
  };
  messages.set(curMsg.name, curMsg);
  state.curMsg = curMsg;
  state.braceDepth = 1;
}

function parseOneofLine(state, line) {
  if (line.startsWith('}')) {
    state.curOneof = null;
    state.braceDepth -= 1;
    return;
  }
  const fm = line.match(FIELD_RE);
  if (fm) addProtoField(state.curMsg, fm, state.curOneof);
}

function parseMessageLine(state, line) {
  const om = line.match(ONEOF_START_RE);
  if (om) {
    state.curOneof = om[1];
    state.braceDepth += 1;
    return;
  }
  const rm = line.match(RESERVED_RE);
  if (rm) {
    addReservedNumbers(state.curMsg, rm[1]);
    return;
  }
  const fm = line.match(FIELD_RE);
  if (fm) {
    addProtoField(state.curMsg, fm, null);
    return;
  }
  if (line.includes('}')) {
    state.braceDepth -= 1;
    if (state.braceDepth <= 0) {
      state.curMsg = null;
      state.braceDepth = 0;
    }
  }
}

export function parseProtoSchema(protoText, filePath = '<memory>') {
  const messages = new Map();
  const lines = String(protoText ?? '').split(/\r?\n/u);
  const state = { curMsg: null, curOneof: null, braceDepth: 0 };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\/\/.*$/u, '').trim();
    if (!line) continue;
    if (!state.curMsg) tryStartMessage(state, line, filePath, messages);
    else if (state.curOneof) parseOneofLine(state, line);
    else parseMessageLine(state, line);
  }

  return messages;
}

export function parseProtoSchemaMap(protoMap) {
  const allMessages = new Map();
  for (const [filePath, text] of Object.entries(protoMap ?? {})) {
    const msgs = parseProtoSchema(text, filePath);
    for (const [name, def] of msgs) {
      allMessages.set(`${filePath}::${name}`, def);
    }
  }
  return allMessages;
}

function checkFieldCompatibility(prev, fieldName, pf, next) {
  const violations = [];
  const nf = next.fields.get(fieldName);
  if (!nf) {
    // Removed field: tag number must not be reused by a different field name!
    const reusedBy = next.byNumber.get(pf.number);
    if (reusedBy && reusedBy !== fieldName) {
      violations.push({
        code: 'PROTO_TAG_REUSED',
        file: prev.filePath,
        message: prev.name,
        field: fieldName,
        tag: pf.number,
        reusedBy,
        detail: `removed field "${prev.name}.${fieldName}" tag #${pf.number} was reused by "${reusedBy}"`,
      });
    }
    return violations;
  }

  if (nf.number !== pf.number) {
    violations.push({
      code: 'PROTO_TAG_DRIFT',
      file: prev.filePath,
      message: prev.name,
      field: fieldName,
      prevTag: pf.number,
      nextTag: nf.number,
      detail: `field "${prev.name}.${fieldName}" tag drifted from #${pf.number} to #${nf.number}`,
    });
  }

  if (nf.type !== pf.type) {
    violations.push({
      code: 'PROTO_TYPE_CHANGED',
      file: prev.filePath,
      message: prev.name,
      field: fieldName,
      prevType: pf.type,
      nextType: nf.type,
      detail: `field "${prev.name}.${fieldName}" type changed from "${pf.type}" to "${nf.type}"`,
    });
  }

  if (nf.modifier !== pf.modifier) {
    violations.push({
      code: 'PROTO_CARDINALITY_CHANGED',
      file: prev.filePath,
      message: prev.name,
      field: fieldName,
      prevModifier: pf.modifier || 'singular',
      nextModifier: nf.modifier || 'singular',
      detail: `field "${prev.name}.${fieldName}" cardinality changed from "${pf.modifier || 'singular'}" to "${nf.modifier || 'singular'}"`,
    });
  }

  return violations;
}

export function checkProtoWireCompatibility(prevProtoMap, nextProtoMap) {
  const prevMsgs = parseProtoSchemaMap(prevProtoMap);
  const nextMsgs = parseProtoSchemaMap(nextProtoMap);
  const violations = [];

  for (const [key, prev] of prevMsgs) {
    const next = nextMsgs.get(key);
    if (!next) {
      violations.push({
        code: 'PROTO_MESSAGE_REMOVED',
        file: prev.filePath,
        message: prev.name,
        detail: `message "${prev.name}" was removed in candidate schema`,
      });
      continue;
    }

    for (const [fieldName, pf] of prev.fields) {
      violations.push(...checkFieldCompatibility(prev, fieldName, pf, next));
    }
  }

  return {
    compatible: violations.length === 0,
    prevMessageCount: prevMsgs.size,
    nextMessageCount: nextMsgs.size,
    violations,
  };
}
