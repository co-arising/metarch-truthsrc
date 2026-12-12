// Saga mutation killers, batch B (saga logic group): direct unit
// probes of the participant compile gate, recovery wiring, context
// shapes, phase guards and reconciliation consumers. Assertions are
// exact: whole normalized entries, whole error code lists, and full
// diagnostic messages wherever a mutant could change an interpolated
// value (undefined vs null vs ''). Polarity matrices cover both sides
// of every guard; undefined collections are fed to every `?? []`
// default so dropping the default crashes instead of passing.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  normalizeSagaParticipants, checkSagaParticipantFolds,
  reservationsRecordedByFold, TX_ID_SLOT, RESERVATION_KINDS,
  SAGA_PARTICIPANT_PHASES,
} from '../lib/v2/saga-participant.mjs';
import {
  typeKey, resolveSagaFieldPath, sagaFieldScalaName, sagaRecoveryMode,
  normalizeSagaWiring, SAGA_DEFAULTS, SAGA_RECOVERY_MODES,
} from '../lib/v2/saga-recovery.mjs';
import {
  deriveParticipantContextShapes, domainFieldPath, RESERVATION_SLOT,
  participantReservationBindings,
} from '../lib/v2/saga-context-shapes.mjs';
import {
  deriveParticipantPhaseGuards, reservationContainsScala,
  participantGuardAlreadyAppliedScala, participantGuardProceedScala,
  participantGuardCommentLines, renderHostCommandRuleBlock,
  PARTICIPANT_ALREADY_APPLIED_REASON,
} from '../lib/v2/saga-phase-guards.mjs';
import { collectSagaReconciliationConsumers }
  from '../lib/v2/lineage/_internal/saga-reconciliation-consumers.mjs';

// ---- shared fixtures -------------------------------------------------
const S = () => ({ kind: 'string', typeName: 'String' });
const I = () => ({ kind: 'int', typeName: 'Int' });
const DEC = () => ({ kind: 'decimal', typeName: 'Decimal', scale: 2 });
const B = () => ({ kind: 'bool', typeName: 'Bool' });
const addressRec = () => ({
  kind: 'record', typeName: 'Address',
  fields: { city: S(), zip: S() },
});
const recipientRec = () => ({
  kind: 'record', typeName: 'Recipient',
  fields: { name: S(), address: addressRec() },
});
const payloadFields = () => [
  { name: 'amount', resolvedType: I() },
  { name: 'recipient', resolvedType: recipientRec() },
  { name: 'fee', resolvedType: DEC() },
  { name: 'urgent', resolvedType: B() },
  { name: 'note', resolvedType: S() },
];
const txField = () => ({ name: 'transactionId', resolvedType: S() });
const mapOf = (value) => ({
  kind: 'map', typeName: 'Map', key: S(), value,
});

function makeAgg() {
  const cmd = (name, ev) => ({
    name, parameters: [txField(), ...payloadFields()], produces: [ev],
  });
  const ev = (name) => ({ name, fields: [txField(), ...payloadFields()] });
  return {
    name: 'Account',
    stateFields: [
      { name: 'balance', resolvedType: I() },
      {
        name: 'transferOut', type: 'Map[String, Payload]',
        resolvedType: mapOf({ kind: 'record', typeName: 'Payload', fields: {} }),
      },
      {
        name: 'transferIn', type: 'Map[String, Payload]',
        resolvedType: mapOf({ kind: 'record', typeName: 'Payload', fields: {} }),
      },
    ],
    commands: [
      cmd('Reserve', 'Requested'), cmd('Commit', 'Committed'),
      cmd('Cancel', 'Cancelled'), cmd('RecordIn', 'Recorded'),
    ],
    events: [ev('Requested'), ev('Committed'), ev('Cancelled'), ev('Recorded')],
  };
}
function makeVoMap() {
  return new Map([
    ['Payload', { name: 'Payload', fields: payloadFields() }],
    ['TransferArgs', {
      name: 'TransferArgs',
      fields: [
        { name: 'fromAccount', resolvedType: S() },
        { name: 'toAccount', resolvedType: S() },
        {
          name: 'party',
          resolvedType: {
            kind: 'record', typeName: 'Party',
            fields: { account: S(), recipient: recipientRec() },
          },
        },
        ...payloadFields(),
      ],
    }],
  ]);
}
function completeParticipant(over = {}) {
  return {
    name: 'transferOut', aggregate: 'Account', context: 'Payload',
    reservation: 'transferOut', direction: 'out', entity: 'fromAccount',
    prepare: {
      command: 'Reserve', expects: ['Requested'], reconcileOn: ['Requested'],
      receipt: { fields: ['amount', 'recipient.name', 'recipient.address.city'] },
    },
    confirm: { command: 'Commit', expects: ['Committed'] },
    cancel: { command: 'Cancel', expects: ['Cancelled'] },
    ...over,
  };
}
function completeSaga(partOver = {}, sagaOver = {}) {
  return {
    name: 'transferSaga', args: 'TransferArgs',
    participants: [completeParticipant(partOver)], ...sagaOver,
  };
}
function runParticipants(saga, agg = makeAgg(), voMap = makeVoMap()) {
  const errors = [];
  const out = normalizeSagaParticipants(
    saga, new Map([[agg.name, agg]]),
    (code, message) => errors.push({ code, message }), voMap);
  return { out, errors, codes: errors.map((e) => e.code) };
}
const clone = (v) => structuredClone(v);

describe('saga-participant: complete wiring', () => {
  test('exports are exact', () => {
    assert.equal(TX_ID_SLOT, 'transactionId');
    assert.deepEqual([...RESERVATION_KINDS], ['map', 'sequence', 'optional', 'string']);
    assert.deepEqual(SAGA_PARTICIPANT_PHASES, ['prepare', 'confirm', 'cancel']);
  });

  test('complete participant normalizes to the exact entry, no errors', () => {
    const { out, errors } = runParticipants(completeSaga());
    assert.deepEqual(errors, []);
    assert.deepEqual(out, [{
      name: 'transferOut', aggregate: 'Account',
      prepare: {
        command: 'Reserve',
        receiptFields: ['amount', 'recipient.name', 'recipient.address.city'],
        expects: ['Requested'], reconcileOn: ['Requested'],
      },
      confirm: { command: 'Commit', expects: ['Committed'], reconcileOn: ['Committed'] },
      cancel: { command: 'Cancel', expects: ['Cancelled'], reconcileOn: ['Cancelled'] },
      context: 'Payload', reservation: 'transferOut', direction: 'out',
      entity: 'fromAccount',
      contextFrom: {
        amount: 'amount', recipient: 'recipient', fee: 'fee',
        urgent: 'urgent', note: 'note',
      },
    }]);
  });

  test('direction in is accepted verbatim', () => {
    const { out, errors } = runParticipants(completeSaga({ direction: 'in' }));
    assert.deepEqual(errors, []);
    assert.equal(out[0].direction, 'in');
  });

  test('legacy participant: only prepare, no complete-only keys, no errors', () => {
    const saga = {
      name: 'legacySaga',
      participants: [{ name: 'transferOut', aggregate: 'Account', prepare: 'Reserve' }],
    };
    const { out, errors } = runParticipants(saga);
    assert.deepEqual(errors, []);
    assert.deepEqual(out, [{
      name: 'transferOut', aggregate: 'Account',
      prepare: { command: 'Reserve' }, confirm: null, cancel: null,
    }]);
  });

  test('legacy missing prepare errors without the TCC suffix; confirm still resolves', () => {
    const saga = {
      name: 'legacySaga',
      participants: [{ name: 'transferOut', aggregate: 'Account', confirm: 'Commit' }],
    };
    const { out, errors } = runParticipants(saga);
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_INCOMPLETE',
      message: 'saga "legacySaga" participant "transferOut" must declare a prepare command on aggregate "Account"',
    }]);
    assert.deepEqual(out[0].prepare, null);
    assert.deepEqual(out[0].confirm, { command: 'Commit' });
    assert.deepEqual(out[0].cancel, null);
  });

  for (const phase of ['prepare', 'confirm', 'cancel']) {
    test(`complete missing ${phase} errors with the TCC suffix`, () => {
      const saga = completeSaga({ [phase]: undefined });
      const { out, errors } = runParticipants(saga);
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_PARTICIPANT_INCOMPLETE',
        message: `saga "transferSaga" participant "transferOut" must declare a ${phase} command on aggregate "Account" (generated definition requires all three TCC phases)`,
      }]);
      assert.equal(out[0][phase], null);
    });
  }

  test('role is the name fallback; name wins over role', () => {
    const legacy = (p) => runParticipants({
      name: 's', participants: [{ aggregate: 'Account', prepare: 'Reserve', ...p }],
    });
    assert.equal(legacy({ role: 'byRole' }).out[0].name, 'byRole');
    assert.equal(legacy({ name: 'byName', role: 'byRole' }).out[0].name, 'byName');
    assert.equal(legacy({ name: null, role: 'byRole' }).out[0].name, 'byRole');
  });

  for (const raw of [{ aggregate: 'Account' }, null, undefined, {}]) {
    test(`participant without name/role (${JSON.stringify(raw)}) is invalid and dropped`, () => {
      const { out, errors } = runParticipants({ name: 's', participants: [raw] });
      assert.deepEqual(out, []);
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_PARTICIPANT_INVALID',
        message: 'saga "s" participant declaration is missing a name (role, e.g. transferOut)',
      }]);
    });
  }

  for (const participants of [{}, 'x', 42, true]) {
    test(`participants ${JSON.stringify(participants)} must be a list`, () => {
      const { out, errors } = runParticipants({ name: 's', participants });
      assert.deepEqual(out, []);
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_PARTICIPANT_INVALID',
        message: 'saga "s" participants must be a list of participant declarations',
      }]);
    });
  }

  for (const saga of [{ name: 's' }, { name: 's', participants: null }, { name: 's', participants: [] }]) {
    test(`no participants (${JSON.stringify(saga)}) normalizes empty, no errors`, () => {
      const { out, errors } = runParticipants(saga);
      assert.deepEqual(out, []);
      assert.deepEqual(errors, []);
    });
  }

  test('unknown aggregate and missing aggregate name the reference exactly', () => {
    const ghost = runParticipants({
      name: 's', participants: [{ name: 'p', aggregate: 'Ghost', prepare: 'Reserve' }],
    });
    assert.deepEqual(ghost.out, []);
    assert.deepEqual(ghost.errors, [{
      code: 'V2_SAGA_PARTICIPANT_UNKNOWN_AGGREGATE',
      message: 'saga "s" participant "p" references undeclared aggregate "Ghost"',
    }]);
    const missing = runParticipants({
      name: 's', participants: [{ name: 'p', prepare: 'Reserve' }],
    });
    assert.deepEqual(missing.errors, [{
      code: 'V2_SAGA_PARTICIPANT_UNKNOWN_AGGREGATE',
      message: 'saga "s" participant "p" references undeclared aggregate "null"',
    }]);
  });

  test('unknown args VO: error only, entity kept, no contextFrom', () => {
    const { out, errors } = runParticipants(completeSaga({}, { args: 'Nope' }));
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_ARGS_UNKNOWN',
      message: 'saga "transferSaga" args "Nope" is not a declared valueObject',
    }]);
    assert.equal(out[0].entity, 'fromAccount');
    assert.equal('contextFrom' in out[0], false);
    assert.equal(out[0].context, 'Payload');
  });

  test('unknown args VO plus missing entity still reports the entity', () => {
    const { errors } = runParticipants(
      completeSaga({ entity: undefined }, { args: 'Nope' }));
    assert.deepEqual(errors.map((e) => e.code),
      ['V2_SAGA_ARGS_UNKNOWN', 'V2_SAGA_PARTICIPANT_INCOMPLETE']);
    assert.equal(errors[1].message,
      'saga "transferSaga" participant "transferOut" entity "" is not a String field of saga args "Nope"; '
      + 'declare which args field (or nested path, e.g. party.account) names the aggregate instance');
  });

  test('args VO without fields: contextFrom sources all missing, entity missing', () => {
    const voMap = makeVoMap();
    voMap.set('TransferArgs', { name: 'TransferArgs' });
    const { out, codes } = runParticipants(completeSaga(), makeAgg(), voMap);
    assert.deepEqual(codes, [
      'V2_SAGA_PARTICIPANT_INCOMPLETE', // entity
      'V2_SAGA_PARTICIPANT_INCOMPLETE', 'V2_SAGA_PARTICIPANT_INCOMPLETE',
      'V2_SAGA_PARTICIPANT_INCOMPLETE', 'V2_SAGA_PARTICIPANT_INCOMPLETE',
      'V2_SAGA_PARTICIPANT_INCOMPLETE', // five contextFrom sources
    ]);
    assert.deepEqual(out[0].contextFrom, {});
    assert.equal('entity' in out[0], false);
  });
});

describe('saga-participant: args/context field shapes', () => {
  const withArgsField = (rt) => {
    const voMap = makeVoMap();
    voMap.get('TransferArgs').fields.push({ name: 'extra', resolvedType: rt });
    return runParticipants(completeSaga(), makeAgg(), voMap);
  };
  const unsupported = (fieldPath, reason) => [{
    code: 'V2_SAGA_ARGS_FIELD_UNSUPPORTED',
    message: `saga "transferSaga" args field "${fieldPath}" ${reason}; saga args/context fields must be scalar (String/Int/Decimal/Bool) or nested value-object records of those`,
  }];

  for (const [label, rt, reason] of [
    ['sequence', { kind: 'sequence', element: S() }, 'has type kind "sequence"'],
    ['optional', { kind: 'optional', element: S() }, 'has type kind "optional"'],
    ['map', mapOf(S()), 'has type kind "map"'],
    ['missing type', undefined, 'has type kind "undefined"'],
    ['null type', null, 'has type kind "undefined"'],
    ['exact record', { kind: 'record', typeName: 'Money', exactForm: true, fields: { cents: I() } },
      'is exact type "Money", not a plain value-object record'],
    ['exact+cyclic: exact wins', { kind: 'record', typeName: 'Money', exactForm: 'Money', cyclic: true, fields: { cents: I() } },
      'is exact type "Money", not a plain value-object record'],
    ['cyclic flag', { kind: 'record', typeName: 'Node', cyclic: true, fields: { v: I() } },
      'is recursive (cyclic) through "Node"'],
    ['record without fields', { kind: 'record', typeName: 'Empty', fields: {} },
      'is a record with no declared fields'],
    ['record fields undefined', { kind: 'record', typeName: 'Empty' },
      'is a record with no declared fields'],
    ['record without typeName', { kind: 'record', fields: { v: I() } },
      'is a record with no declared fields'],
    ['record empty typeName', { kind: 'record', typeName: '', fields: { v: I() } },
      'is a record with no declared fields'],
  ]) {
    test(`args field ${label} fails closed`, () => {
      assert.deepEqual(withArgsField(rt).errors, unsupported('extra', reason));
    });
  }

  test('nested unsupported names the full field path', () => {
    const rt = {
      kind: 'record', typeName: 'Wrap',
      fields: { inner: { kind: 'record', typeName: 'Inner', fields: { xs: { kind: 'sequence', element: I() } } } },
    };
    assert.deepEqual(withArgsField(rt).errors,
      unsupported('extra.inner.xs', 'has type kind "sequence"'));
  });

  test('recursion through an ancestor type name fails closed', () => {
    const rt = {
      kind: 'record', typeName: 'Wrap',
      fields: { again: { kind: 'record', typeName: 'TransferArgs', fields: { v: I() } } },
    };
    assert.deepEqual(withArgsField(rt).errors,
      unsupported('extra.again', 'is recursive (cyclic) through "TransferArgs"'));
  });

  test('direct self-reference to the args root fails closed', () => {
    const rt = { kind: 'record', typeName: 'TransferArgs', fields: { v: I() } };
    assert.deepEqual(withArgsField(rt).errors,
      unsupported('extra', 'is recursive (cyclic) through "TransferArgs"'));
  });

  test('deep nested records of scalars are supported', () => {
    const rt = {
      kind: 'record', typeName: 'A',
      fields: {
        b: {
          kind: 'record', typeName: 'B',
          fields: { c: { kind: 'record', typeName: 'C', fields: { s: S(), i: I(), d: DEC(), f: B() } } },
        },
      },
    };
    assert.deepEqual(withArgsField(rt).errors, []);
  });

  test('context field shapes are checked with the context label', () => {
    const voMap = makeVoMap();
    voMap.get('Payload').fields.push(
      { name: 'tags', resolvedType: { kind: 'sequence', element: S() } });
    const agg = makeAgg();
    for (const c of agg.commands) c.parameters.push({ name: 'tags', resolvedType: { kind: 'sequence', element: S() } });
    for (const e of agg.events) e.fields.push({ name: 'tags', resolvedType: { kind: 'sequence', element: S() } });
    voMap.get('TransferArgs').fields.push(
      { name: 'tags', resolvedType: { kind: 'sequence', element: S() } });
    const { errors } = runParticipants(completeSaga(), agg, voMap);
    // args copy is reported first (args checked before participants),
    // then the context copy; lineage itself agrees.
    assert.deepEqual(errors, [
      {
        code: 'V2_SAGA_ARGS_FIELD_UNSUPPORTED',
        message: 'saga "transferSaga" args field "tags" has type kind "sequence"; saga args/context fields must be scalar (String/Int/Decimal/Bool) or nested value-object records of those',
      },
      {
        code: 'V2_SAGA_ARGS_FIELD_UNSUPPORTED',
        message: 'saga "transferSaga" participant "transferOut" context field "tags" has type kind "sequence"; saga args/context fields must be scalar (String/Int/Decimal/Bool) or nested value-object records of those',
      },
    ]);
  });
});

describe('saga-participant: context / reservation / direction / entity', () => {
  test('complete missing context names "" exactly', () => {
    const { out, errors, codes } = runParticipants(completeSaga({ context: undefined }));
    assert.deepEqual(errors[0], {
      code: 'V2_SAGA_PARTICIPANT_INCOMPLETE',
      message: 'saga "transferSaga" participant "transferOut" context "" is not a declared valueObject; declare the TxContext payload type so command/event lineage can be checked by type',
    });
    // receipt fields then have no payload to resolve against
    assert.deepEqual(codes, [
      'V2_SAGA_PARTICIPANT_INCOMPLETE',
      'V2_SAGA_RECEIPT_FIELD_UNKNOWN', 'V2_SAGA_RECEIPT_FIELD_UNKNOWN',
      'V2_SAGA_RECEIPT_FIELD_UNKNOWN',
    ]);
    assert.equal('context' in out[0], false);
    assert.equal('contextFrom' in out[0], false);
  });

  test('unknown context VO is reported in complete and legacy modes', () => {
    const complete = runParticipants(completeSaga({ context: 'Nope' }));
    // reservation type and receipt fields are still checked against
    // the declared (unknown) context name / empty payload.
    assert.deepEqual(complete.codes, [
      'V2_SAGA_PARTICIPANT_INCOMPLETE',
      'V2_SAGA_PARTICIPANT_RESERVATION_TYPE_MISMATCH',
      'V2_SAGA_RECEIPT_FIELD_UNKNOWN', 'V2_SAGA_RECEIPT_FIELD_UNKNOWN',
      'V2_SAGA_RECEIPT_FIELD_UNKNOWN',
    ]);
    assert.equal(complete.errors[0].message,
      'saga "transferSaga" participant "transferOut" context "Nope" is not a declared valueObject; declare the TxContext payload type so command/event lineage can be checked by type');
    const legacy = runParticipants({
      name: 's',
      participants: [{ name: 'p', aggregate: 'Account', context: 'Nope', prepare: 'Reserve' }],
    });
    assert.deepEqual(legacy.codes, ['V2_SAGA_PARTICIPANT_INCOMPLETE']);
  });

  test('context VO without fields: payload is empty, tx-only lineage is clean', () => {
    const voMap = makeVoMap();
    voMap.set('Payload', { name: 'Payload' });
    const agg = makeAgg();
    for (const c of agg.commands) c.parameters = [txField()];
    for (const e of agg.events) e.fields = [txField()];
    const saga = completeSaga({
      prepare: { command: 'Reserve', expects: ['Requested'] },
    });
    const { out, errors } = runParticipants(saga, agg, voMap);
    assert.deepEqual(errors, []);
    assert.equal(out[0].context, 'Payload');
    assert.deepEqual(out[0].contextFrom, {});
  });

  test('zone is renamed loudly, alone, in legacy and complete modes', () => {
    const legacy = runParticipants({
      name: 's',
      participants: [{ name: 'p', aggregate: 'Account', zone: 'transferOut', prepare: 'Reserve' }],
    });
    assert.deepEqual(legacy.errors, [{
      code: 'V2_SAGA_PARTICIPANT_ZONE_RENAMED',
      message: 'saga "s" participant "p" declares "zone: transferOut"; rename the slot to "reservation: transferOut"',
    }]);
    assert.equal('reservation' in legacy.out[0], false);
    const both = runParticipants(completeSaga({ zone: 'transferOut' }));
    assert.deepEqual(both.codes, ['V2_SAGA_PARTICIPANT_ZONE_RENAMED']);
    assert.equal('reservation' in both.out[0], false);
    const zoneNull = runParticipants(completeSaga({ zone: null }));
    assert.deepEqual(zoneNull.errors, []);
    assert.equal(zoneNull.out[0].reservation, 'transferOut');
  });

  test('complete missing reservation names "" exactly', () => {
    const { out, errors } = runParticipants(completeSaga({ reservation: undefined }));
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_INCOMPLETE',
      message: 'saga "transferSaga" participant "transferOut" reservations "" is not a Map state field on aggregate "Account"; declare the reservation state field for this role',
    }]);
    assert.equal('reservation' in out[0], false);
  });

  for (const [label, partOver, aggMut] of [
    ['unknown field', { reservation: 'nope' }, () => {}],
    ['non-map field', { reservation: 'balance' }, () => {}],
    ['no stateFields', {}, (agg) => { delete agg.stateFields; }],
    ['stateFields null', {}, (agg) => { agg.stateFields = null; }],
  ]) {
    test(`reservation ${label} is incomplete`, () => {
      const agg = makeAgg(); aggMut(agg);
      const { out, codes } = runParticipants(completeSaga(partOver), agg);
      assert.deepEqual(codes, ['V2_SAGA_PARTICIPANT_INCOMPLETE']);
      assert.equal('reservation' in out[0], false);
    });
  }

  test('legacy reservation is validated when declared, absent is fine', () => {
    const ok = runParticipants({
      name: 's',
      participants: [{ name: 'p', aggregate: 'Account', reservation: 'transferIn', prepare: 'Reserve' }],
    });
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.out[0].reservation, 'transferIn');
    const bad = runParticipants({
      name: 's',
      participants: [{ name: 'p', aggregate: 'Account', reservation: 'balance', prepare: 'Reserve' }],
    });
    assert.deepEqual(bad.codes, ['V2_SAGA_PARTICIPANT_INCOMPLETE']);
  });

  for (const [label, resolvedType, typeLabel] of [
    ['key not string', { kind: 'map', key: I(), value: { kind: 'record', typeName: 'Payload' } }, 'Map[Int, Payload]'],
    ['value not context', mapOf({ kind: 'record', typeName: 'Other' }), 'Map[String, Other]'],
    ['both wrong, one error', { kind: 'map', key: I(), value: { kind: 'record', typeName: 'Other' } }, 'Map[Int, Other]'],
    ['key missing', { kind: 'map', value: { kind: 'record', typeName: 'Payload' } }, undefined],
    ['value missing', { kind: 'map', key: S() }, undefined],
  ]) {
    test(`reservation type mismatch: ${label}`, () => {
      const agg = makeAgg();
      const f = agg.stateFields.find((x) => x.name === 'transferOut');
      f.resolvedType = resolvedType;
      if (typeLabel === undefined) delete f.type; else f.type = typeLabel;
      const { out, errors } = runParticipants(completeSaga(), agg);
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_PARTICIPANT_RESERVATION_TYPE_MISMATCH',
        message: `saga "transferSaga" participant "transferOut" reservations "transferOut" on aggregate "Account" is declared ${typeLabel ?? 'Map'}; the reservations set stores the domain reservation, declare it Map[String, Payload] so truth, canonical and generated state agree`,
      }]);
      assert.equal(out[0].reservation, 'transferOut');
    });
  }

  test('reservation value type is unchecked without a context', () => {
    const agg = makeAgg();
    agg.stateFields.find((x) => x.name === 'transferIn').resolvedType =
      mapOf({ kind: 'record', typeName: 'Other' });
    const { out, errors } = runParticipants({
      name: 's',
      participants: [{ name: 'p', aggregate: 'Account', reservation: 'transferIn', prepare: 'Reserve' }],
    }, agg);
    assert.deepEqual(errors, []);
    assert.equal(out[0].reservation, 'transferIn');
  });

  for (const [label, over, sagaOver] of [
    ['complete missing', { direction: undefined }, {}],
    ['complete empty', { direction: '' }, {}],
    ['complete sideways', { direction: 'sideways' }, {}],
  ]) {
    test(`direction ${label} is incomplete with exact message`, () => {
      const { out, errors } = runParticipants(completeSaga(over, sagaOver));
      const shown = over.direction ?? '';
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_PARTICIPANT_INCOMPLETE',
        message: `saga "transferSaga" participant "transferOut" direction "${shown}" must be "out" or "in" (reconciliation fixed column)`,
      }]);
      assert.equal('direction' in out[0], false);
    });
  }

  test('legacy direction: absent fine, invalid reported, valid kept', () => {
    const legacy = (direction) => runParticipants({
      name: 's',
      participants: [{ name: 'p', aggregate: 'Account', direction, prepare: 'Reserve' }],
    });
    assert.deepEqual(legacy(undefined).errors, []);
    assert.equal('direction' in legacy(undefined).out[0], false);
    assert.deepEqual(legacy(null).errors, []);
    assert.deepEqual(legacy('sideways').codes, ['V2_SAGA_PARTICIPANT_INCOMPLETE']);
    assert.equal(legacy('in').out[0].direction, 'in');
  });

  for (const [label, entity] of [
    ['missing', undefined], ['empty', ''], ['unknown field', 'nope'],
    ['int field', 'amount'], ['record field', 'party'],
    ['nested record leaf', 'party.recipient'],
    ['through scalar', 'party.account.deep'],
    ['missing nested', 'party.nope'],
  ]) {
    test(`entity ${label} is incomplete`, () => {
      const { out, errors } = runParticipants(completeSaga({ entity }));
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_PARTICIPANT_INCOMPLETE',
        message: `saga "transferSaga" participant "transferOut" entity "${entity ?? ''}" is not a String field of saga args "TransferArgs"; declare which args field (or nested path, e.g. party.account) names the aggregate instance`,
      }]);
      assert.equal('entity' in out[0], false);
    });
  }

  test('entity nested string path is accepted verbatim', () => {
    const { out, errors } = runParticipants(completeSaga({ entity: 'party.account' }));
    assert.deepEqual(errors, []);
    assert.equal(out[0].entity, 'party.account');
  });

  test('legacy entity is kept unchecked; absent is fine', () => {
    const legacy = (entity) => runParticipants({
      name: 's',
      participants: [{ name: 'p', aggregate: 'Account', entity, prepare: 'Reserve' }],
    });
    assert.equal(legacy('anything').out[0].entity, 'anything');
    assert.deepEqual(legacy('anything').errors, []);
    assert.equal('entity' in legacy(undefined).out[0], false);
    assert.deepEqual(legacy(undefined).errors, []);
  });
});

describe('saga-participant: contextFrom', () => {
  test('explicit sources incl. nested path resolve exactly', () => {
    const voMap = makeVoMap();
    voMap.get('TransferArgs').fields.push({ name: 'feeAmount', resolvedType: I() });
    const { out, errors } = runParticipants(completeSaga({
      contextFrom: { amount: 'feeAmount', recipient: 'party.recipient' },
    }), makeAgg(), voMap);
    assert.deepEqual(errors, []);
    assert.deepEqual(out[0].contextFrom, {
      amount: 'feeAmount', recipient: 'party.recipient', fee: 'fee',
      urgent: 'urgent', note: 'note',
    });
  });

  test('missing explicit source and missing default source', () => {
    const explicit = runParticipants(completeSaga({ contextFrom: { amount: 'nope' } }));
    assert.deepEqual(explicit.errors, [{
      code: 'V2_SAGA_PARTICIPANT_INCOMPLETE',
      message: 'saga "transferSaga" participant "transferOut" context field "amount" has no source in saga args (looked for args field "nope"); declare contextFrom: { amount: <argsField> }',
    }]);
    assert.equal('amount' in explicit.out[0].contextFrom, false);
    const voMap = makeVoMap();
    voMap.get('TransferArgs').fields =
      voMap.get('TransferArgs').fields.filter((f) => f.name !== 'note');
    const dflt = runParticipants(completeSaga(), makeAgg(), voMap);
    assert.deepEqual(dflt.errors, [{
      code: 'V2_SAGA_PARTICIPANT_INCOMPLETE',
      message: 'saga "transferSaga" participant "transferOut" context field "note" has no source in saga args (looked for args field "note"); declare contextFrom: { note: <argsField> }',
    }]);
  });

  test('source type drift reports both type keys, nested drift included', () => {
    const flat = runParticipants(completeSaga({ contextFrom: { amount: 'fromAccount' } }));
    assert.deepEqual(flat.errors, [{
      code: 'V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
      message: 'saga "transferSaga" participant "transferOut" context field "amount" type int:Int: != args field "fromAccount" type string:String:',
    }]);
    const voMap = makeVoMap();
    const party = voMap.get('TransferArgs').fields.find((f) => f.name === 'party');
    party.resolvedType.fields.recipient.fields.name = I();
    const nested = runParticipants(
      completeSaga({ contextFrom: { recipient: 'party.recipient' } }), makeAgg(), voMap);
    assert.deepEqual(nested.errors, [{
      code: 'V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
      message: 'saga "transferSaga" participant "transferOut" context field "recipient" type record:Recipient:{name=string:String:,address=record:Address:{city=string:String:,zip=string:String:}} != args field "party.recipient" type record:Recipient:{name=int:Int:,address=record:Address:{city=string:String:,zip=string:String:}}',
    }]);
  });

  for (const contextFrom of [undefined, null, 'x', 42, true]) {
    test(`contextFrom ${JSON.stringify(contextFrom)} falls back to defaults`, () => {
      const { out, errors } = runParticipants(completeSaga({ contextFrom }));
      assert.deepEqual(errors, []);
      assert.equal(out[0].contextFrom.amount, 'amount');
    });
  }

  test('contextFrom null source defaults; empty source is looked up and fails', () => {
    const nul = runParticipants(completeSaga({ contextFrom: { amount: null } }));
    assert.deepEqual(nul.errors, []);
    assert.equal(nul.out[0].contextFrom.amount, 'amount');
    const empty = runParticipants(completeSaga({ contextFrom: { amount: '' } }));
    assert.deepEqual(empty.codes, ['V2_SAGA_PARTICIPANT_INCOMPLETE']);
    assert.equal(empty.errors[0].message,
      'saga "transferSaga" participant "transferOut" context field "amount" has no source in saga args (looked for args field ""); declare contextFrom: { amount: <argsField> }');
  });
});

describe('saga-participant: phase command references', () => {
  const legacyPrepare = (prepare, agg = makeAgg()) => runParticipants({
    name: 's', participants: [{ name: 'p', aggregate: 'Account', prepare }],
  }, agg);

  for (const [label, prepare] of [
    ['plain string', 'Reserve'],
    ['dotted string', 'Account.Reserve'],
    ['object command', { command: 'Reserve' }],
    ['object name fallback', { name: 'Reserve' }],
    ['command wins over name', { command: 'Reserve', name: 'Commit' }],
    ['null command falls back to name', { command: null, name: 'Reserve' }],
    ['explicit aggregate', { aggregate: 'Account', command: 'Reserve' }],
    ['explicit aggregate + dotted command', { aggregate: 'Account', command: 'Account.Reserve' }],
    ['null aggregate + dotted command', { aggregate: null, command: 'Account.Reserve' }],
  ]) {
    test(`prepare reference ${label} resolves to Reserve`, () => {
      const { out, errors } = legacyPrepare(prepare);
      assert.deepEqual(errors, []);
      assert.deepEqual(out[0].prepare, { command: 'Reserve' });
    });
  }

  for (const [label, prepare, message] of [
    ['dotted ghost', 'Ghost.Reserve',
      'saga "s" participant "p" prepare command "Ghost.Reserve" is not on participant aggregate "Account"'],
    ['object ghost aggregate', { aggregate: 'Ghost', command: 'Reserve' },
      'saga "s" participant "p" prepare command "Ghost.Reserve" is not on participant aggregate "Account"'],
    ['explicit aggregate wins over dotted prefix', { aggregate: 'Ghost', command: 'Account.Reserve' },
      'saga "s" participant "p" prepare command "Ghost.Reserve" is not on participant aggregate "Account"'],
    ['unknown command', 'Nope',
      'saga "s" participant "p" prepare references undeclared command "Account.Nope"'],
    ['empty object', {},
      'saga "s" participant "p" prepare references undeclared command "Account.null"'],
    ['empty command does not fall back to name', { command: '', name: 'Reserve' },
      'saga "s" participant "p" prepare references undeclared command "Account."'],
    ['number reference', 42,
      'saga "s" participant "p" prepare references undeclared command "Account.null"'],
    ['boolean reference', true,
      'saga "s" participant "p" prepare references undeclared command "Account.null"'],
    ['array reference', [],
      'saga "s" participant "p" prepare references undeclared command "Account.null"'],
    ['dotted unknown command', 'Account.Nope',
      'saga "s" participant "p" prepare references undeclared command "Account.Nope"'],
    ['trailing dot', 'Account.',
      'saga "s" participant "p" prepare references undeclared command "Account."'],
  ]) {
    test(`prepare reference ${label} fails exactly`, () => {
      const { out, errors } = legacyPrepare(prepare);
      assert.deepEqual(errors, [{ code: 'V2_SAGA_PARTICIPANT_UNKNOWN_COMMAND', message }]);
      assert.equal(out[0].prepare, null);
    });
  }

  test('aggregate without commands: every phase is undeclared', () => {
    const agg = makeAgg(); delete agg.commands;
    const { errors } = legacyPrepare('Reserve', agg);
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_UNKNOWN_COMMAND',
      message: 'saga "s" participant "p" prepare references undeclared command "Account.Reserve"',
    }]);
  });

  for (const [label, parameters] of [
    ['no tx param', [{ name: 'amount', resolvedType: I() }]],
    ['empty params', []],
    ['params undefined', undefined],
    ['params null', null],
    ['similar name only', [{ name: 'transactionID', resolvedType: S() }]],
  ]) {
    test(`txId slot missing (${label}) fails exactly`, () => {
      const agg = makeAgg();
      agg.commands[0].parameters = parameters;
      const { out, errors } = legacyPrepare('Reserve', agg);
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_PARTICIPANT_TXID_SLOT_MISSING',
        message: 'saga "s" participant "p" prepare command "Account.Reserve" has no transactionId slot: a participant command must carry the transactionId idempotency key',
      }]);
      assert.equal(out[0].prepare, null);
    });
  }

  test('txId slot among other params satisfies the gate regardless of type', () => {
    const agg = makeAgg();
    agg.commands[0].parameters = [
      { name: 'amount', resolvedType: I() },
      { name: 'transactionId', resolvedType: I() },
    ];
    const { out, errors } = legacyPrepare('Reserve', agg);
    assert.deepEqual(errors, []);
    assert.deepEqual(out[0].prepare, { command: 'Reserve' });
  });
});

describe('saga-participant: expects / reconcileOn', () => {
  const prep = (prepare, agg = makeAgg(), sagaOver = {}) => runParticipants(
    completeSaga({ prepare }, sagaOver), agg);

  test('complete phase without expects is incomplete and null', () => {
    const { out, errors } = prep({ command: 'Reserve' });
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_INCOMPLETE',
      message: 'saga "transferSaga" participant "transferOut" prepare command "Account.Reserve" must declare expects: the domain events this phase is expected to produce (references to aggregate events)',
    }]);
    assert.equal(out[0].prepare, null);
  });

  test('legacy phase without expects keeps receipt fields, no expects key', () => {
    const { out, errors } = runParticipants({
      name: 's',
      participants: [{
        name: 'p', aggregate: 'Account', context: 'Payload',
        prepare: { command: 'Reserve', receipt: { fields: ['amount'] } },
      }],
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(out[0].prepare, { command: 'Reserve', receiptFields: ['amount'] });
  });

  test('expects as a single string is wrapped', () => {
    const { out, errors } = prep({ command: 'Reserve', expects: 'Requested' });
    assert.deepEqual(errors, []);
    assert.deepEqual(out[0].prepare.expects, ['Requested']);
    assert.deepEqual(out[0].prepare.reconcileOn, ['Requested']);
  });

  test('expects entries are stringified', () => {
    const agg = makeAgg();
    agg.commands[0].produces = ['123'];
    agg.events.push({ name: '123', fields: [txField(), ...payloadFields()] });
    const { out, errors } = prep({ command: 'Reserve', expects: [123] }, agg);
    assert.deepEqual(errors, []);
    assert.deepEqual(out[0].prepare.expects, ['123']);
  });

  test('unknown expected event: unknown + mismatch, phase null', () => {
    const { out, errors } = prep({ command: 'Reserve', expects: ['Nope'] });
    assert.deepEqual(errors, [
      {
        code: 'V2_SAGA_PARTICIPANT_EXPECTED_EVENT_UNKNOWN',
        message: 'saga "transferSaga" participant "transferOut" prepare expects event "Nope" which aggregate "Account" does not define; expects references aggregate-defined events, it never redefines them',
      },
      {
        code: 'V2_SAGA_PARTICIPANT_EXPECTED_EVENT_MISMATCH',
        message: 'saga "transferSaga" participant "transferOut" prepare command "Account.Reserve" expects [Nope] but the command produces [Requested]; the wiring metadata must reconcile with the slice produces',
      },
    ]);
    assert.equal(out[0].prepare, null);
  });

  test('aggregate without events: unknown only when produces reconciles', () => {
    const agg = makeAgg(); delete agg.events;
    const { out, codes } = prep({ command: 'Reserve', expects: ['Requested'] }, agg);
    assert.deepEqual(codes, [
      'V2_SAGA_PARTICIPANT_EXPECTED_EVENT_UNKNOWN',
      'V2_SAGA_PARTICIPANT_EXPECTED_EVENT_UNKNOWN',
      'V2_SAGA_PARTICIPANT_EXPECTED_EVENT_UNKNOWN',
    ]);
    assert.equal(out[0].prepare, null);
  });

  for (const [label, expects, produces] of [
    ['known but not produced', ['Committed'], ['Requested']],
    ['superset', ['Requested', 'Committed'], ['Requested']],
    ['subset of two produced', ['Requested'], ['Requested', 'Committed']],
    ['same size, different member', ['Committed'], ['Requested']],
    ['empty expects, one produced', [], ['Requested']],
  ]) {
    test(`expects mismatch: ${label}`, () => {
      const agg = makeAgg();
      agg.commands[0].produces = produces;
      const { out, errors } = prep({ command: 'Reserve', expects }, agg);
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_PARTICIPANT_EXPECTED_EVENT_MISMATCH',
        message: `saga "transferSaga" participant "transferOut" prepare command "Account.Reserve" expects [${expects.join(', ')}] but the command produces [${produces.join(', ')}]; the wiring metadata must reconcile with the slice produces`,
      }]);
      assert.equal(out[0].prepare, null);
    });
  }

  test('duplicate expects reconcile by set and are preserved', () => {
    const { out, errors } = prep(
      { command: 'Reserve', expects: ['Requested', 'Requested'] });
    assert.deepEqual(errors, []);
    assert.deepEqual(out[0].prepare.expects, ['Requested', 'Requested']);
    assert.deepEqual(out[0].prepare.reconcileOn, ['Requested', 'Requested']);
  });

  test('two produced events both expected, order preserved', () => {
    const agg = makeAgg();
    agg.commands[0].produces = ['Committed', 'Requested'];
    const { out, errors } = prep(
      { command: 'Reserve', expects: ['Requested', 'Committed'] }, agg);
    assert.deepEqual(errors, []);
    assert.deepEqual(out[0].prepare.expects, ['Requested', 'Committed']);
  });

  test('produces undefined with empty expects is clean; with expects mismatches', () => {
    const agg = makeAgg(); delete agg.commands[0].produces;
    const empty = prep({ command: 'Reserve', expects: [] }, agg);
    assert.deepEqual(empty.errors, []);
    assert.deepEqual(empty.out[0].prepare, {
      command: 'Reserve', expects: [], reconcileOn: [],
    });
    const agg2 = makeAgg(); delete agg2.commands[0].produces;
    const some = prep({ command: 'Reserve', expects: ['Requested'] }, agg2);
    assert.deepEqual(some.errors, [{
      code: 'V2_SAGA_PARTICIPANT_EXPECTED_EVENT_MISMATCH',
      message: 'saga "transferSaga" participant "transferOut" prepare command "Account.Reserve" expects [Requested] but the command produces []; the wiring metadata must reconcile with the slice produces',
    }]);
  });

  test('reconcileOn: string wrapped, subset kept, empty kept, null defaults', () => {
    const agg = makeAgg();
    agg.commands[0].produces = ['Requested', 'Committed'];
    const base = { command: 'Reserve', expects: ['Requested', 'Committed'] };
    assert.deepEqual(prep({ ...base, reconcileOn: 'Committed' }, clone(agg)).out[0].prepare.reconcileOn, ['Committed']);
    assert.deepEqual(prep({ ...base, reconcileOn: [] }, clone(agg)).out[0].prepare.reconcileOn, []);
    assert.deepEqual(prep({ ...base, reconcileOn: null }, clone(agg)).out[0].prepare.reconcileOn, ['Requested', 'Committed']);
    assert.deepEqual(prep({ ...base }, clone(agg)).out[0].prepare.reconcileOn, ['Requested', 'Committed']);
    assert.deepEqual(prep({ ...base, reconcileOn: ['Requested', 'Requested'] }, clone(agg)).out[0].prepare.reconcileOn, ['Requested', 'Requested']);
  });

  test('reconcileOn outside expects is invalid, phase null', () => {
    const { out, errors } = prep({
      command: 'Reserve', expects: ['Requested'], reconcileOn: ['Committed', 'Nope'],
    });
    assert.deepEqual(errors, [
      {
        code: 'V2_SAGA_PARTICIPANT_RECONCILE_ON_INVALID',
        message: 'saga "transferSaga" participant "transferOut" prepare reconcileOn "Committed" is not in expects [Requested]; reconciliation consumes a subset of the expected events',
      },
      {
        code: 'V2_SAGA_PARTICIPANT_RECONCILE_ON_INVALID',
        message: 'saga "transferSaga" participant "transferOut" prepare reconcileOn "Nope" is not in expects [Requested]; reconciliation consumes a subset of the expected events',
      },
    ]);
    assert.equal(out[0].prepare, null);
  });
});

describe('saga-participant: receipt fields', () => {
  const prepReceipt = (receipt, sagaOver = {}, voMap = makeVoMap()) => runParticipants(
    completeSaga({ prepare: { command: 'Reserve', expects: ['Requested'], receipt } }, sagaOver),
    makeAgg(), voMap);

  for (const [label, receipt, expected] of [
    ['whole record + leaves', { fields: ['recipient', 'recipient.address', 'fee', 'urgent', 'note'] },
      ['recipient', 'recipient.address', 'fee', 'urgent', 'note']],
    ['single string', { fields: 'amount' }, ['amount']],
    ['empty list is kept', { fields: [] }, []],
  ]) {
    test(`receipt ${label}`, () => {
      const { out, errors } = prepReceipt(receipt);
      assert.deepEqual(errors, []);
      assert.deepEqual(out[0].prepare.receiptFields, expected);
    });
  }

  for (const receipt of [undefined, null, {}, { fields: null }, { fields: undefined }]) {
    test(`receipt ${JSON.stringify(receipt)} declares nothing`, () => {
      const { out, errors } = prepReceipt(receipt);
      assert.deepEqual(errors, []);
      assert.equal('receiptFields' in out[0].prepare, false);
    });
  }

  for (const field of ['nope', 'recipient.nope', 'recipient.name.deep', '',
    '.amount', 'recipient.', 'recipient..name', 'amount.x']) {
    test(`receipt field "${field}" is unknown`, () => {
      const { out, errors } = prepReceipt({ fields: [field] });
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_RECEIPT_FIELD_UNKNOWN',
        message: `saga "transferSaga" participant "transferOut" prepare receipt field "${field}" is not a field of the declared context payload; receipt fields narrow real event/context fields (a nested leaf is named by path, e.g. recipient.name), they never redefine them`,
      }]);
      assert.equal('receiptFields' in out[0].prepare, false);
      assert.deepEqual(out[0].prepare.expects, ['Requested']);
    });
  }

  test('receipt scala-name collisions name both declarations in order', () => {
    const dup = prepReceipt({ fields: ['amount', 'amount'] });
    assert.deepEqual(dup.errors, [{
      code: 'V2_SAGA_RECEIPT_FIELD_UNKNOWN',
      message: 'saga "transferSaga" participant "transferOut" prepare receipt fields "amount" and "amount" both generate receipt field "amount"; declare only one of them',
    }]);
    const run2 = (fields) => {
      const vm = makeVoMap();
      vm.get('Payload').fields.push({ name: 'recipientName', resolvedType: S() });
      vm.get('TransferArgs').fields.push({ name: 'recipientName', resolvedType: S() });
      const a = makeAgg();
      for (const c of a.commands) c.parameters.push({ name: 'recipientName', resolvedType: S() });
      for (const e of a.events) e.fields.push({ name: 'recipientName', resolvedType: S() });
      return runParticipants(completeSaga({
        prepare: { command: 'Reserve', expects: ['Requested'], receipt: { fields } },
      }), a, vm);
    };
    assert.deepEqual(run2(['recipient.name', 'recipientName']).errors, [{
      code: 'V2_SAGA_RECEIPT_FIELD_UNKNOWN',
      message: 'saga "transferSaga" participant "transferOut" prepare receipt fields "recipient.name" and "recipientName" both generate receipt field "recipientName"; declare only one of them',
    }]);
    assert.deepEqual(run2(['recipientName', 'recipient.name']).errors, [{
      code: 'V2_SAGA_RECEIPT_FIELD_UNKNOWN',
      message: 'saga "transferSaga" participant "transferOut" prepare receipt fields "recipientName" and "recipient.name" both generate receipt field "recipientName"; declare only one of them',
    }]);
    assert.deepEqual(run2(['recipient.name', 'recipient.address.city']).errors, []);
  });

  test('receipt fields in retry mode are a mode mismatch; verified keeps them', () => {
    const retry = prepReceipt({ fields: ['amount'] }, { recovery: 'retry' });
    assert.deepEqual(retry.errors, [{
      code: 'V2_SAGA_RECEIPT_MODE_MISMATCH',
      message: 'saga "transferSaga" participant "transferOut" prepare declares receipt fields but recovery is "retry": retry mode has no receipt (no codec, no query, no authorizer); remove the receipt declaration or switch to recovery: verified',
    }]);
    assert.equal('receiptFields' in retry.out[0].prepare, false);
    assert.deepEqual(retry.out[0].prepare.expects, ['Requested']);
    assert.deepEqual(prepReceipt({ fields: ['amount'] }, { recovery: 'verified' }).errors, []);
    assert.deepEqual(prepReceipt({ fields: ['amount'] }, { recovery: 'bogus' }).errors, []);
    const retryNone = runParticipants(completeSaga({
      prepare: { command: 'Reserve', expects: ['Requested'] },
    }, { recovery: 'retry' }));
    assert.deepEqual(retryNone.errors, []);
  });
});

describe('saga-participant: context lineage', () => {
  const lineageMsg = (label, problems) =>
    `${label}: context lineage broken (${problems}); declared participant command/event fields must be exactly transactionId + the declared payload fields (command wraps them in TxContext[Payload], event carries them as reservation: Payload)`;
  const cmdLabel = 'saga "transferSaga" participant "transferOut" prepare command "Account.Reserve"';
  const evLabel = 'saga "transferSaga" participant "transferOut" prepare expected event "Account.Requested"';

  test('command missing + extra + drifted fields are all named in order', () => {
    const agg = makeAgg();
    agg.commands[0].parameters = [
      txField(),
      { name: 'amount', resolvedType: S() },
      { name: 'recipient', resolvedType: recipientRec() },
      { name: 'surprise', resolvedType: I() },
    ];
    const { out, errors } = runParticipants(completeSaga(), agg);
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
      message: lineageMsg(cmdLabel,
        'field "amount" type string:String: != context type int:Int:; '
        + 'missing field "fee"; missing field "urgent"; missing field "note"; '
        + 'unexpected field "surprise" outside the context'),
    }]);
    // lineage failure does not drop the phase entry
    assert.deepEqual(out[0].prepare.expects, ['Requested']);
  });

  test('event lineage is checked per expected event', () => {
    const agg = makeAgg();
    agg.events[0].fields = [txField(), ...payloadFields().slice(1),
      { name: 'extra', resolvedType: B() }];
    const { errors } = runParticipants(completeSaga(), agg);
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
      message: lineageMsg(evLabel,
        'missing field "amount"; unexpected field "extra" outside the context'),
    }]);
  });

  test('event without fields reports every field missing', () => {
    const agg = makeAgg();
    delete agg.events[0].fields;
    const { errors } = runParticipants(completeSaga(), agg);
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
      message: lineageMsg(evLabel,
        'missing field "transactionId"; missing field "amount"; '
        + 'missing field "recipient"; missing field "fee"; '
        + 'missing field "urgent"; missing field "note"'),
    }]);
  });

  test('transactionId type drift and nested record drift are caught', () => {
    const agg = makeAgg();
    agg.commands[0].parameters[0] = { name: 'transactionId', resolvedType: I() };
    const drifted = recipientRec();
    drifted.fields.address.fields.city = I();
    agg.events[0].fields[2] = { name: 'recipient', resolvedType: drifted };
    const { errors } = runParticipants(completeSaga(), agg);
    assert.deepEqual(errors, [
      {
        code: 'V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
        message: lineageMsg(cmdLabel,
          'field "transactionId" type int:Int: != context type string:String:'),
      },
      {
        code: 'V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
        message: lineageMsg(evLabel,
          'field "recipient" type record:Recipient:{name=string:String:,address=record:Address:{city=int:Int:,zip=string:String:}} '
          + '!= context type record:Recipient:{name=string:String:,address=record:Address:{city=string:String:,zip=string:String:}}'),
      },
    ]);
  });

  test('decimal scale drift is caught', () => {
    const agg = makeAgg();
    agg.commands[0].parameters.find((p) => p.name === 'fee').resolvedType =
      { kind: 'decimal', typeName: 'Decimal', scale: 4 };
    const { errors } = runParticipants(completeSaga(), agg);
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
      message: lineageMsg(cmdLabel,
        'field "fee" type decimal:Decimal:4 != context type decimal:Decimal:2'),
    }]);
  });
});

describe('saga-participant: fold reservations', () => {
  const foldAgg = () => ({
    name: 'Account',
    stateFields: [
      { name: 'transferOut', resolvedType: { kind: 'map' } },
      { name: 'transferIn', resolvedType: { kind: 'sequence' } },
      { name: 'lastTx', resolvedType: { kind: 'string' } },
      { name: 'seen', resolvedType: { kind: 'optional' } },
      { name: 'balance', resolvedType: { kind: 'int' } },
      { name: 'untyped' },
    ],
  });
  const varTx = { kind: 'var', name: 'transactionId' };
  const memberTx = { kind: 'member', field: 'transactionId' };
  const assign = (segments, index, value) => ({ target: { segments, index }, value });

  for (const [label, fold, expected] of [
    ['index var, one segment', { assignments: [assign(['transferOut'], varTx, { kind: 'var', name: 'amount' })] },
      [{ reservations: 'transferOut', kind: 'map' }]],
    ['value member, two segments', { assignments: [assign(['account', 'transferIn'], null, memberTx)] },
      [{ reservations: 'transferIn', kind: 'sequence' }]],
    ['value var tx', { assignments: [assign(['lastTx'], null, varTx)] },
      [{ reservations: 'lastTx', kind: 'string' }]],
    ['index member tx', { assignments: [assign(['seen'], memberTx, null)] },
      [{ reservations: 'seen', kind: 'optional' }]],
    ['nested in array arg', { assignments: [assign(['transferOut'], null, { kind: 'call', args: [{ kind: 'var', name: 'amount' }, varTx] })] },
      [{ reservations: 'transferOut', kind: 'map' }]],
    ['nested in object', { assignments: [assign(['transferOut'], null, { inner: { deep: memberTx } })] },
      [{ reservations: 'transferOut', kind: 'map' }]],
    ['kind preserved even when invalid', { assignments: [assign(['balance'], varTx, null)] },
      [{ reservations: 'balance', kind: 'int' }]],
    ['untyped field kind is null', { assignments: [assign(['untyped'], varTx, null)] },
      [{ reservations: 'untyped', kind: null }]],
    ['duplicate field deduped', { assignments: [assign(['transferOut'], varTx, null), assign(['transferOut'], null, varTx)] },
      [{ reservations: 'transferOut', kind: 'map' }]],
    ['two fields in order', { assignments: [assign(['transferIn'], varTx, null), assign(['transferOut'], varTx, null)] },
      [{ reservations: 'transferIn', kind: 'sequence' }, { reservations: 'transferOut', kind: 'map' }]],
    ['three segments use the second', { assignments: [assign(['a', 'transferOut', 'x'], varTx, null)] },
      [{ reservations: 'transferOut', kind: 'map' }]],
    ['three segments, second not a field', { assignments: [assign(['a', 'b', 'transferOut'], varTx, null)] }, []],
    ['no tx reference', { assignments: [assign(['transferOut'], { kind: 'var', name: 'amount' }, { kind: 'member', field: 'amount' })] }, []],
    ['var with field not name', { assignments: [assign(['transferOut'], null, { kind: 'var', field: 'transactionId' })] }, []],
    ['member with name not field', { assignments: [assign(['transferOut'], null, { kind: 'member', name: 'transactionId' })] }, []],
    ['other var name', { assignments: [assign(['transferOut'], null, { kind: 'var', name: 'txId' })] }, []],
    ['primitive values', { assignments: [assign(['transferOut'], 'transactionId', 42)] }, []],
    ['null index and value', { assignments: [assign(['transferOut'], null, null)] }, []],
    ['empty segments', { assignments: [assign([], varTx, varTx)] }, []],
    ['unknown field', { assignments: [assign(['nope'], varTx, varTx)] }, []],
    ['assign without target', { assignments: [{ value: varTx }] }, []],
    ['target without segments', { assignments: [{ target: { index: varTx }, value: varTx }] }, []],
    ['fold without assignments', {}, []],
    ['fold null', null, []],
    ['fold undefined', undefined, []],
  ]) {
    test(`reservationsRecordedByFold: ${label}`, () => {
      assert.deepEqual(reservationsRecordedByFold(foldAgg(), fold), expected);
    });
  }

  test('aggregate without stateFields records nothing', () => {
    assert.deepEqual(
      reservationsRecordedByFold({ name: 'Account' },
        { assignments: [assign(['transferOut'], varTx, null)] }), []);
  });
});

describe('saga-participant: checkSagaParticipantFolds', () => {
  const foldFor = (event, segments = ['transferOut']) => ({
    aggregate: 'Account', event,
    assignments: [{ target: { segments, index: { kind: 'var', name: 'transactionId' } }, value: null }],
  });
  function structures(partOver = {}, aggOver = {}) {
    const agg = makeAgg();
    Object.assign(agg, aggOver);
    return {
      aggregates: [agg],
      sagas: [{
        name: 'transferSaga',
        participants: [{
          name: 'transferOut', aggregate: 'Account', reservation: 'transferOut',
          prepare: { command: 'Reserve' }, confirm: { command: 'Commit' },
          cancel: { command: 'Cancel' }, ...partOver,
        }],
      }],
    };
  }
  const allFolds = () => [foldFor('Requested'), foldFor('Committed'), foldFor('Cancelled')];
  const runFolds = (structs, folds) => {
    const errors = [];
    checkSagaParticipantFolds(structs, folds,
      (code, message) => errors.push({ code, message }));
    return errors;
  };

  test('all phases folding into the declared reservation is clean', () => {
    assert.deepEqual(runFolds(structures(), allFolds()), []);
  });

  test('missing fold per phase names saga, participant, phase, command', () => {
    const errors = runFolds(structures(), [foldFor('Requested')]);
    assert.deepEqual(errors, [
      {
        code: 'V2_SAGA_PARTICIPANT_TXID_NOT_FOLDED',
        message: 'saga "transferSaga" participant "transferOut" confirm command "Account.Commit": no produced event folds transactionId into state; the fold must record the txId in the state reservations (e.g. transferOut[transactionId] = reservation) so a duplicate prepare can answer AlreadyApplied',
      },
      {
        code: 'V2_SAGA_PARTICIPANT_TXID_NOT_FOLDED',
        message: 'saga "transferSaga" participant "transferOut" cancel command "Account.Cancel": no produced event folds transactionId into state; the fold must record the txId in the state reservations (e.g. transferOut[transactionId] = reservation) so a duplicate prepare can answer AlreadyApplied',
      },
    ]);
  });

  test('fold that does not record the txId counts as not folded', () => {
    const folds = allFolds();
    folds[0] = {
      aggregate: 'Account', event: 'Requested',
      assignments: [{ target: { segments: ['balance'], index: null }, value: { kind: 'var', name: 'amount' } }],
    };
    const errors = runFolds(structures(), folds);
    assert.deepEqual(errors.map((e) => e.code), ['V2_SAGA_PARTICIPANT_TXID_NOT_FOLDED']);
  });

  test('fold into another reservation mismatches the declaration', () => {
    const folds = allFolds();
    folds[0] = foldFor('Requested', ['transferIn']);
    assert.deepEqual(runFolds(structures(), folds), [{
      code: 'V2_SAGA_PARTICIPANT_RESERVATION_MISMATCH',
      message: 'saga "transferSaga" participant "transferOut" prepare command "Account.Reserve": fold records txId into [transferIn] but participant "transferOut" declares reservations "transferOut"; the fold must record into the declared reservations for this role',
    }]);
  });

  test('no declared reservation: any recorded reservation is accepted', () => {
    const folds = [foldFor('Requested', ['transferIn']),
      foldFor('Committed', ['transferIn']), foldFor('Cancelled', ['transferIn'])];
    assert.deepEqual(runFolds(structures({ reservation: undefined }), folds), []);
  });

  test('declared reservation among several recorded is accepted', () => {
    const folds = allFolds();
    folds[0] = {
      aggregate: 'Account', event: 'Requested',
      assignments: [
        { target: { segments: ['transferIn'], index: { kind: 'var', name: 'transactionId' } }, value: null },
        { target: { segments: ['transferOut'], index: { kind: 'var', name: 'transactionId' } }, value: null },
      ],
    };
    assert.deepEqual(runFolds(structures(), folds), []);
  });

  for (const kind of ['map', 'sequence', 'optional', 'string']) {
    test(`reservation kind ${kind} is valid`, () => {
      const agg = makeAgg();
      agg.stateFields.find((f) => f.name === 'transferOut').resolvedType = { kind };
      assert.deepEqual(runFolds(structures({}, { stateFields: agg.stateFields }), allFolds()), []);
    });
  }

  for (const [label, resolvedType, shown] of [
    ['int', { kind: 'int' }, 'int'],
    ['bool', { kind: 'bool' }, 'bool'],
    ['record', { kind: 'record', typeName: 'X' }, 'record'],
    ['untyped', undefined, 'null'],
  ]) {
    test(`reservation kind ${label} is invalid on every phase`, () => {
      const agg = makeAgg();
      const f = agg.stateFields.find((x) => x.name === 'transferOut');
      if (resolvedType === undefined) delete f.resolvedType;
      else f.resolvedType = resolvedType;
      const errors = runFolds(structures({}, { stateFields: agg.stateFields }), allFolds());
      assert.deepEqual(errors.map((e) => e.code), [
        'V2_SAGA_PARTICIPANT_RESERVATION_INVALID',
        'V2_SAGA_PARTICIPANT_RESERVATION_INVALID',
        'V2_SAGA_PARTICIPANT_RESERVATION_INVALID',
      ]);
      assert.equal(errors[0].message,
        `saga "transferSaga" participant "transferOut" prepare command "Account.Reserve": reservations state field "Account.transferOut" has type kind "${shown}"; the reservations must be a Map/Seq/Optional/String state field that can answer whether a txId was seen`);
    });
  }

  test('mismatch and invalid kind are both reported, mismatch first', () => {
    const agg = makeAgg();
    agg.stateFields.find((f) => f.name === 'transferIn').resolvedType = { kind: 'int' };
    const folds = allFolds();
    folds[0] = foldFor('Requested', ['transferIn']);
    const errors = runFolds(structures({}, { stateFields: agg.stateFields }), folds);
    assert.deepEqual(errors.map((e) => e.code), [
      'V2_SAGA_PARTICIPANT_RESERVATION_MISMATCH',
      'V2_SAGA_PARTICIPANT_RESERVATION_INVALID',
    ]);
  });

  test('skips: null phase, unknown command, unknown aggregate, empty structures', () => {
    assert.deepEqual(runFolds(structures({ prepare: null, confirm: null, cancel: null }), []), []);
    assert.deepEqual(runFolds(structures({
      prepare: { command: 'Nope' }, confirm: null, cancel: null,
    }), []), []);
    assert.deepEqual(runFolds(structures({ aggregate: 'Ghost' }), []), []);
    assert.deepEqual(runFolds({}, undefined), []);
    assert.deepEqual(runFolds({ aggregates: [], sagas: [{ name: 's' }] }, []), []);
    assert.deepEqual(runFolds({ sagas: [{ name: 's', participants: [{ name: 'p', aggregate: 'Account', prepare: { command: 'Reserve' } }] }] }, []), []);
  });

  test('command without produces and undefined folds report not-folded', () => {
    const agg = makeAgg();
    delete agg.commands[0].produces;
    const errors = runFolds(
      structures({ confirm: null, cancel: null }, { commands: agg.commands }), undefined);
    assert.deepEqual(errors.map((e) => e.code), ['V2_SAGA_PARTICIPANT_TXID_NOT_FOLDED']);
  });

  test('one of two produced events folding the txId is enough', () => {
    const agg = makeAgg();
    agg.commands[0].produces = ['Requested', 'Committed'];
    const errors = runFolds(
      structures({ confirm: null, cancel: null }, { commands: agg.commands }),
      [foldFor('Committed')]);
    assert.deepEqual(errors, []);
  });
});

describe('saga-recovery: typeKey / field paths / defaults', () => {
  test('defaults and modes are exact and frozen', () => {
    assert.deepEqual(SAGA_DEFAULTS, {
      version: 1, recoveryMode: 'verified', maxRetries: 3,
      retryBackoff: { fixedSeconds: 1 }, reconciliationBinding: 'derived',
    });
    assert.equal(Object.isFrozen(SAGA_DEFAULTS), true);
    assert.equal(Object.isFrozen(SAGA_DEFAULTS.retryBackoff), true);
    assert.deepEqual(SAGA_RECOVERY_MODES, ['verified', 'retry']);
    assert.equal(Object.isFrozen(SAGA_RECOVERY_MODES), true);
  });

  for (const [label, rt, expected] of [
    ['null', null, 'unknown'],
    ['undefined', undefined, 'unknown'],
    ['string', 'String', 'unknown'],
    ['number', 42, 'unknown'],
    ['empty object', {}, 'undefined::'],
    ['scalar no typeName', { kind: 'string' }, 'string::'],
    ['scalar', S(), 'string:String:'],
    ['decimal scale', DEC(), 'decimal:Decimal:2'],
    ['decimal scale zero', { kind: 'decimal', typeName: 'Decimal', scale: 0 }, 'decimal:Decimal:0'],
    ['map', mapOf(I()), 'map:Map:[string:String:,int:Int:]'],
    ['map missing key/value', { kind: 'map' }, 'map::[unknown,unknown]'],
    ['sequence', { kind: 'sequence', typeName: 'Seq', element: S() }, 'sequence:Seq:[string:String:]'],
    ['optional', { kind: 'optional', typeName: 'Option', element: I() }, 'optional:Option:[int:Int:]'],
    ['sequence missing element', { kind: 'sequence' }, 'sequence::[unknown]'],
    ['record', recipientRec(),
      'record:Recipient:{name=string:String:,address=record:Address:{city=string:String:,zip=string:String:}}'],
    ['record no fields', { kind: 'record', typeName: 'Empty' }, 'record:Empty:{}'],
    ['record null field type', { kind: 'record', typeName: 'R', fields: { a: null } },
      'record:R:{a=unknown}'],
    ['nested map of sequence', mapOf({ kind: 'sequence', element: DEC() }),
      'map:Map:[string:String:,sequence::[decimal:Decimal:2]]'],
  ]) {
    test(`typeKey ${label}`, () => {
      assert.equal(typeKey(rt), expected);
    });
  }

  const pathFields = () => [
    { name: 'amount', resolvedType: I() },
    { name: 'recipient', resolvedType: recipientRec() },
    { name: 'untyped' },
    { name: 'null', resolvedType: S() },
    { name: 'undefined', resolvedType: B() },
    { name: '42', resolvedType: DEC() },
  ];
  for (const [label, fields, path, expected] of [
    ['flat', pathFields(), 'amount', I()],
    ['nested leaf', pathFields(), 'recipient.address.city', S()],
    ['nested record', pathFields(), 'recipient.address', addressRec()],
    ['missing flat', pathFields(), 'nope', null],
    ['missing nested', pathFields(), 'recipient.nope', null],
    ['through scalar', pathFields(), 'amount.x', null],
    ['through missing', pathFields(), 'nope.x', null],
    ['fields undefined', undefined, 'amount', null],
    ['fields null', null, 'amount', null],
    ['untyped field', pathFields(), 'untyped', null],
    ['empty path', pathFields(), '', null],
    ['null path does not find field "null"', pathFields(), null, null],
    ['undefined path does not find field "undefined"', pathFields(), undefined, null],
    ['leading dot', pathFields(), '.amount', null],
    ['trailing dot', pathFields(), 'recipient.', null],
    ['double dot', pathFields(), 'recipient..name', null],
    ['numeric path stringified', pathFields(), 42, DEC()],
  ]) {
    test(`resolveSagaFieldPath ${label}`, () => {
      assert.deepEqual(resolveSagaFieldPath(fields, path), expected);
    });
  }

  for (const [path, expected] of [
    ['amount', 'amount'],
    ['recipient.name', 'recipientName'],
    ['recipient.address.city', 'recipientAddressCity'],
    ['a.bC.d', 'aBCD'],
    ['a..b', 'aB'],
    ['', ''],
    ['x', 'x'],
  ]) {
    test(`sagaFieldScalaName "${path}" -> "${expected}"`, () => {
      assert.equal(sagaFieldScalaName(path), expected);
    });
  }

  for (const [saga, expected] of [
    [{ recovery: 'retry' }, 'retry'],
    [{ recovery: 'verified' }, 'verified'],
    [{ recovery: 'Retry' }, 'verified'],
    [{ recovery: null }, 'verified'],
    [{}, 'verified'],
    [null, 'verified'],
    [undefined, 'verified'],
  ]) {
    test(`sagaRecoveryMode ${JSON.stringify(saga)} -> ${expected}`, () => {
      assert.equal(sagaRecoveryMode(saga), expected);
    });
  }
});

const wiring = (saga, participants = [], aggByName = new Map(), voMap = makeVoMap()) => {
  const errors = [];
  const out = normalizeSagaWiring(saga, participants, aggByName, voMap,
    (code, message) => errors.push({ code, message }));
  return { out, errors, codes: errors.map((e) => e.code) };
};

describe('saga-recovery: normalizeSagaWiring shell', () => {
  test('no args, no reconciliation: both null, no errors', () => {
    const { out, errors } = wiring({ name: 's' });
    assert.deepEqual(errors, []);
    assert.deepEqual(out, { reconciliation: null, definitionMeta: null });
  });

  for (const recovery of ['verified', 'retry', null, undefined]) {
    test(`recovery ${recovery} without args is clean`, () => {
      const { out, errors } = wiring({ name: 's', recovery });
      assert.deepEqual(errors, []);
      assert.deepEqual(out, { reconciliation: null, definitionMeta: null });
    });
  }

  test('invalid recovery mode is reported exactly', () => {
    const { out, errors } = wiring({ name: 's', recovery: 'bogus' });
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_RECOVERY_MODE_INVALID',
      message: 'saga "s" recovery "bogus" must be "verified" (query + receipt + authorized Reconcile; the default) or "retry" (idempotent retry under a declared policy, no query/receipt/authorizer)',
    }]);
    assert.deepEqual(out, { reconciliation: null, definitionMeta: null });
  });

  test('invalid recovery with args falls back to verified meta', () => {
    const { out, codes } = wiring({ name: 's', recovery: 'bogus', args: 'TransferArgs' });
    assert.deepEqual(codes, ['V2_SAGA_RECOVERY_MODE_INVALID']);
    assert.equal(out.definitionMeta.recovery, 'verified');
  });

  test('verified meta defaults are exact', () => {
    const { out, errors } = wiring({ name: 's', args: 'TransferArgs' });
    assert.deepEqual(errors, []);
    assert.deepEqual(out.definitionMeta, {
      version: 1, recovery: 'verified', args: 'TransferArgs',
      resilience: {}, preCheck: [], onResult: null,
    });
    assert.equal('errorRules' in out.definitionMeta, false);
  });

  for (const [version, expected] of [[3, 3], [0, 0], [-1, -1], [1.5, 1], ['2', 1], [null, 1], [undefined, 1]]) {
    test(`version ${JSON.stringify(version)} -> ${expected}`, () => {
      assert.equal(wiring({ name: 's', args: 'TransferArgs', version }).out.definitionMeta.version, expected);
    });
  }

  for (const [onResult, expected] of [['done', 'done'], ['', ''], [42, null], [null, null], [{}, null], [undefined, null]]) {
    test(`onResult ${JSON.stringify(onResult)} -> ${JSON.stringify(expected)}`, () => {
      assert.equal(wiring({ name: 's', args: 'TransferArgs', onResult }).out.definitionMeta.onResult, expected);
    });
  }

  test('args VO missing from voMap: meta still produced, preCheck fields unknown', () => {
    const { out, errors } = wiring(
      { name: 's', args: 'Nope', preCheck: [{ positive: 'amount' }] },
      [], new Map(), new Map());
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_INVALID',
      message: 'saga "s" preCheck positive "amount" is not a numeric args field',
    }]);
    assert.equal(out.definitionMeta.args, 'Nope');
    assert.deepEqual(out.definitionMeta.preCheck, []);
  });

  test('args VO without fields behaves like an empty args shape', () => {
    const voMap = new Map([['A', { name: 'A' }]]);
    const { out, errors } = wiring({ name: 's', args: 'A' }, [], new Map(), voMap);
    assert.deepEqual(errors, []);
    assert.deepEqual(out.definitionMeta.preCheck, []);
  });
});

describe('saga-recovery: resilience by mode', () => {
  const meta = (over) => wiring({ name: 's', args: 'TransferArgs', ...over });

  for (const [label, over, slots] of [
    ['maxRetries', { resilience: { maxRetries: 3 } }, 'resilience.maxRetries'],
    ['maxRetries zero still counts', { resilience: { maxRetries: 0 } }, 'resilience.maxRetries'],
    ['backoff', { resilience: { backoff: { fixedSeconds: 1 } } }, 'resilience.backoff'],
    ['recovery', { resilience: { recovery: 'retryIfOngoing' } }, 'resilience.recovery'],
    ['errorRules', { errorRules: { nonRetryable: [] } }, 'errorRules'],
    ['errorRules empty object', { errorRules: {} }, 'errorRules'],
    ['all four in declaration order', {
      resilience: { maxRetries: 1, backoff: { fixedSeconds: 1 }, recovery: 'retryIfOngoing' },
      errorRules: {},
    }, 'resilience.maxRetries, resilience.backoff, resilience.recovery, errorRules'],
  ]) {
    test(`verified rejects retry-only ${label}`, () => {
      const { out, errors } = meta(over);
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_RESILIENCE_MODE_MISMATCH',
        message: `saga "s" declares ${slots} but recovery is "verified" (the default): the verified coordinator never retries, it verifies (reservation query + authorized Reconcile), so these slots would be silently dropped. Declare recovery: retry to consume them, or remove them; resilience.timeoutPerAttemptSeconds is shared by both modes`,
      }]);
      assert.deepEqual(out.definitionMeta.resilience, {});
      assert.equal('errorRules' in out.definitionMeta, false);
    });
  }

  test('verified null retry-only slots are absent, timeout is shared', () => {
    const { out, errors } = meta({
      resilience: {
        maxRetries: null, backoff: null, recovery: null,
        timeoutPerAttemptSeconds: 5,
      },
      errorRules: null,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(out.definitionMeta.resilience, { timeoutPerAttemptSeconds: 5 });
  });

  for (const [label, timeout, valid] of [
    ['positive', 5, true], ['fraction', 0.5, true], ['zero', 0, false],
    ['negative', -1, false], ['string', '5', false],
    ['infinity', Infinity, false], ['NaN', NaN, false],
  ]) {
    test(`timeoutPerAttemptSeconds ${label} valid=${valid}`, () => {
      const { out, errors } = meta({ resilience: { timeoutPerAttemptSeconds: timeout } });
      if (valid) assert.deepEqual(errors, []);
      else {
        assert.deepEqual(errors, [{
          code: 'V2_SAGA_PARTICIPANT_INVALID',
          message: 'saga "s" resilience.timeoutPerAttemptSeconds must be > 0',
        }]);
      }
      assert.deepEqual(out.definitionMeta.resilience, { timeoutPerAttemptSeconds: timeout });
    });
  }

  test('timeout null is preserved as absence', () => {
    const { out, errors } = meta({ resilience: { timeoutPerAttemptSeconds: null } });
    assert.deepEqual(errors, []);
    assert.deepEqual(out.definitionMeta.resilience, {});
  });

  test('retry defaults are exact', () => {
    const { out, errors } = meta({ recovery: 'retry' });
    assert.deepEqual(errors, []);
    assert.deepEqual(out.definitionMeta, {
      version: 1, recovery: 'retry', args: 'TransferArgs',
      resilience: { maxRetries: 3, backoff: { fixedSeconds: 1 } },
      errorRules: { nonRetryable: [] }, preCheck: [], onResult: null,
    });
  });

  for (const [maxRetries, expected, valid] of [
    [0, 0, true], [5, 5, true], [-1, -1, false],
    [1.5, 3, false], ['3', 3, false], [null, 3, true], [undefined, 3, true],
    [NaN, 3, false], [Infinity, 3, false],
  ]) {
    test(`retry maxRetries ${String(maxRetries)} -> ${expected} valid=${valid}`, () => {
      const { out, errors } = meta({ recovery: 'retry', resilience: { maxRetries } });
      if (valid) assert.deepEqual(errors, []);
      else {
        assert.deepEqual(errors, [{
          code: 'V2_SAGA_PARTICIPANT_INVALID',
          message: 'saga "s" resilience.maxRetries must be an integer >= 0',
        }]);
      }
      assert.equal(out.definitionMeta.resilience.maxRetries, expected);
    });
  }

  for (const [label, backoff, expected, valid] of [
    ['absent', undefined, { fixedSeconds: 1 }, true],
    ['null', null, { fixedSeconds: 1 }, true],
    ['fixed', { fixedSeconds: 2.5 }, { fixedSeconds: 2.5 }, true],
    ['fixed + null exponential', { fixedSeconds: 2, exponential: null }, { fixedSeconds: 2 }, true],
    ['exponential', { exponential: { initialSeconds: 1, factor: 2, maxSeconds: 30 } },
      { exponential: { initialSeconds: 1, factor: 2, maxSeconds: 30 } }, true],
    ['exponential factor 1 boundary', { exponential: { initialSeconds: 2, factor: 1, maxSeconds: 2 } },
      { exponential: { initialSeconds: 2, factor: 1, maxSeconds: 2 } }, true],
    ['exponential + null fixed', { fixedSeconds: null, exponential: { initialSeconds: 1, factor: 3, maxSeconds: 9 } },
      { exponential: { initialSeconds: 1, factor: 3, maxSeconds: 9 } }, true],
    ['fixed zero', { fixedSeconds: 0 }, { fixedSeconds: 1 }, false],
    ['fixed negative', { fixedSeconds: -1 }, { fixedSeconds: 1 }, false],
    ['fixed string', { fixedSeconds: '2' }, { fixedSeconds: 1 }, false],
    ['fixed infinity', { fixedSeconds: Infinity }, { fixedSeconds: 1 }, false],
    ['fixed NaN', { fixedSeconds: NaN }, { fixedSeconds: 1 }, false],
    ['both forms', { fixedSeconds: 1, exponential: { initialSeconds: 1, factor: 2, maxSeconds: 4 } },
      { fixedSeconds: 1 }, false],
    ['empty object', {}, { fixedSeconds: 1 }, false],
    ['string backoff', 'fast', { fixedSeconds: 1 }, false],
    ['factor below 1', { exponential: { initialSeconds: 1, factor: 0.99, maxSeconds: 4 } },
      { fixedSeconds: 1 }, false],
    ['factor string', { exponential: { initialSeconds: 1, factor: '2', maxSeconds: 4 } },
      { fixedSeconds: 1 }, false],
    ['factor infinity', { exponential: { initialSeconds: 1, factor: Infinity, maxSeconds: 4 } },
      { fixedSeconds: 1 }, false],
    ['max below initial', { exponential: { initialSeconds: 5, factor: 2, maxSeconds: 4 } },
      { fixedSeconds: 1 }, false],
    ['initial zero', { exponential: { initialSeconds: 0, factor: 2, maxSeconds: 4 } },
      { fixedSeconds: 1 }, false],
    ['max zero', { exponential: { initialSeconds: 1, factor: 2, maxSeconds: 0 } },
      { fixedSeconds: 1 }, false],
    ['exponential missing factor', { exponential: { initialSeconds: 1, maxSeconds: 4 } },
      { fixedSeconds: 1 }, false],
  ]) {
    test(`retry backoff ${label}`, () => {
      const { out, errors } = meta({ recovery: 'retry', resilience: { backoff } });
      if (valid) assert.deepEqual(errors, []);
      else {
        assert.deepEqual(errors, [{
          code: 'V2_SAGA_BACKOFF_INVALID',
          message: 'saga "s" resilience.backoff must be { fixedSeconds: >0 } or { exponential: { initialSeconds: >0, factor: >=1, maxSeconds: >= initialSeconds } }',
        }]);
      }
      assert.deepEqual(out.definitionMeta.resilience.backoff, expected);
    });
  }

  test('retry resilience.recovery: retryIfOngoing kept, others mismatch but kept', () => {
    const ok = meta({ recovery: 'retry', resilience: { recovery: 'retryIfOngoing' } });
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.out.definitionMeta.resilience.recovery, 'retryIfOngoing');
    const bad = meta({ recovery: 'retry', resilience: { recovery: 'failIfOngoing' } });
    assert.deepEqual(bad.errors, [{
      code: 'V2_SAGA_RESILIENCE_MODE_MISMATCH',
      message: 'saga "s" resilience.recovery "failIfOngoing" contradicts recovery: retry (the retry coordinator always resumes and re-executes under the idempotency guard); declare resilience.recovery: retryIfOngoing or remove it',
    }]);
    assert.equal(bad.out.definitionMeta.resilience.recovery, 'failIfOngoing');
    const nul = meta({ recovery: 'retry', resilience: { recovery: null } });
    assert.deepEqual(nul.errors, []);
    assert.equal('recovery' in nul.out.definitionMeta.resilience, false);
  });

  test('retry errorRules nonRetryable is stringified; absence defaults empty', () => {
    const { out, errors } = meta({
      recovery: 'retry', errorRules: { nonRetryable: [1, 'X', null, true] },
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(out.definitionMeta.errorRules, { nonRetryable: ['1', 'X', 'null', 'true'] });
    assert.deepEqual(meta({ recovery: 'retry', errorRules: {} }).out.definitionMeta.errorRules,
      { nonRetryable: [] });
    assert.deepEqual(meta({ recovery: 'retry', errorRules: null }).out.definitionMeta.errorRules,
      { nonRetryable: [] });
  });

  test('retry timeout rides along with maxRetries and backoff', () => {
    const { out, errors } = meta({
      recovery: 'retry',
      resilience: { maxRetries: 2, timeoutPerAttemptSeconds: 7, backoff: { fixedSeconds: 3 } },
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(out.definitionMeta.resilience, {
      maxRetries: 2, timeoutPerAttemptSeconds: 7, backoff: { fixedSeconds: 3 },
    });
  });
});

describe('saga-recovery: preCheck', () => {
  const meta = (preCheck) => wiring({ name: 's', args: 'TransferArgs', preCheck });

  test('positive int and decimal, distinct pair, order preserved', () => {
    const { out, errors } = meta([
      { positive: 'amount' }, { positive: 'fee' },
      { distinct: ['fromAccount', 'toAccount'] },
    ]);
    assert.deepEqual(errors, []);
    assert.deepEqual(out.definitionMeta.preCheck, [
      { positive: 'amount' }, { positive: 'fee' },
      { distinct: ['fromAccount', 'toAccount'] },
    ]);
  });

  for (const [label, check, message] of [
    ['positive string field', { positive: 'fromAccount' },
      'saga "s" preCheck positive "fromAccount" is not a numeric args field'],
    ['positive bool field', { positive: 'urgent' },
      'saga "s" preCheck positive "urgent" is not a numeric args field'],
    ['positive record field', { positive: 'recipient' },
      'saga "s" preCheck positive "recipient" is not a numeric args field'],
    ['positive missing field', { positive: 'nope' },
      'saga "s" preCheck positive "nope" is not a numeric args field'],
    ['distinct first missing', { distinct: ['nope', 'toAccount'] },
      'saga "s" preCheck distinct [nope, toAccount] must name args fields'],
    ['distinct second missing', { distinct: ['fromAccount', 'nope'] },
      'saga "s" preCheck distinct [fromAccount, nope] must name args fields'],
    ['distinct both missing', { distinct: ['a', 'b'] },
      'saga "s" preCheck distinct [a, b] must name args fields'],
  ]) {
    test(`preCheck ${label}`, () => {
      const { out, errors } = meta([check]);
      assert.deepEqual(errors, [{ code: 'V2_SAGA_PARTICIPANT_INVALID', message }]);
      assert.deepEqual(out.definitionMeta.preCheck, []);
    });
  }

  test('distinct same field twice and numeric names stringified', () => {
    assert.deepEqual(meta([{ distinct: ['amount', 'amount'] }]).out.definitionMeta.preCheck,
      [{ distinct: ['amount', 'amount'] }]);
    const numeric = meta([{ distinct: [1, 2] }]);
    assert.deepEqual(numeric.errors, [{
      code: 'V2_SAGA_PARTICIPANT_INVALID',
      message: 'saga "s" preCheck distinct [1, 2] must name args fields',
    }]);
  });

  for (const check of [
    { positive: 42 }, { positive: null }, { distinct: ['amount'] },
    { distinct: ['a', 'b', 'c'] }, { distinct: 'ab' }, {}, null, 'x', 42, [],
  ]) {
    test(`preCheck entry ${JSON.stringify(check)} is not a declared check`, () => {
      const { out, errors } = meta([check]);
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_PARTICIPANT_INVALID',
        message: `saga "s" preCheck entry ${JSON.stringify(check)} is not a declared check (positive: <field> | distinct: [<field>, <field>])`,
      }]);
      assert.deepEqual(out.definitionMeta.preCheck, []);
    });
  }

  test('positive wins over distinct in one entry; mixed list filters invalid', () => {
    const { out, codes } = meta([
      { positive: 'amount', distinct: ['nope', 'nope2'] },
      { positive: 'nope' },
      { distinct: ['fromAccount', 'toAccount'] },
    ]);
    assert.deepEqual(codes, ['V2_SAGA_PARTICIPANT_INVALID']);
    assert.deepEqual(out.definitionMeta.preCheck, [
      { positive: 'amount' }, { distinct: ['fromAccount', 'toAccount'] },
    ]);
  });

  for (const preCheck of [undefined, null, []]) {
    test(`preCheck ${JSON.stringify(preCheck)} defaults empty`, () => {
      const { out, errors } = meta(preCheck);
      assert.deepEqual(errors, []);
      assert.deepEqual(out.definitionMeta.preCheck, []);
    });
  }
});

describe('saga-recovery: reconciliation', () => {
  const participants = () => [{
    name: 'transferOut', aggregate: 'Account',
    prepare: { command: 'Reserve', expects: ['Requested'], reconcileOn: ['Requested'] },
    confirm: { command: 'Commit', expects: ['Committed'], reconcileOn: ['Committed'] },
    cancel: { command: 'Cancel', expects: ['Cancelled'], reconcileOn: ['Cancelled'] },
  }];
  const aggMap = (agg = makeAgg()) => new Map([[agg.name, agg]]);
  const recon = (reconciliation, ...rest) => {
    const parts = rest.length === 0 ? participants() : rest[0];
    const aggByName = rest[1] ?? aggMap();
    if (parts !== undefined) return wiring({ name: 's', reconciliation }, parts, aggByName);
    // pass a genuine undefined through to normalizeSagaWiring
    const errors = [];
    const out = normalizeSagaWiring({ name: 's', reconciliation }, undefined,
      aggByName, makeVoMap(), (code, message) => errors.push({ code, message }));
    return { out, errors, codes: errors.map((e) => e.code) };
  };

  test('absent reconciliation is null; empty object derives no columns', () => {
    assert.deepEqual(recon(undefined).out.reconciliation, null);
    assert.deepEqual(recon(null).out.reconciliation, null);
    const empty = recon({});
    assert.deepEqual(empty.errors, []);
    assert.deepEqual(empty.out.reconciliation, { binding: 'derived', columns: [] });
    assert.deepEqual(recon({ binding: null }).out.reconciliation,
      { binding: 'derived', columns: [] });
    assert.deepEqual(recon({ binding: 'derived' }).out.reconciliation,
      { binding: 'derived', columns: [] });
  });

  for (const binding of ['magic', '', 'DERIVED', 42]) {
    test(`binding ${JSON.stringify(binding)} is invalid`, () => {
      const { out, errors } = recon({ binding });
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_RECONCILIATION_BINDING_INVALID',
        message: `saga "s" reconciliation binding "${binding}" must be "derived" (default, from participant metadata) or "explicit" (declared handler override)`,
      }]);
      assert.equal(out.reconciliation, null);
    });
  }

  test('explicit binding names its handler and drops columns', () => {
    const { out, errors } = recon({
      binding: 'explicit', handler: 'com.acme.ReconHandler',
      columns: [{ name: 'amount' }],
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(out.reconciliation, {
      binding: 'explicit', handler: 'com.acme.ReconHandler', columns: [],
    });
  });

  for (const handler of [undefined, null, '', 42, {}]) {
    test(`explicit binding handler ${JSON.stringify(handler)} is invalid`, () => {
      const { out, errors } = recon({ binding: 'explicit', handler });
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_RECONCILIATION_BINDING_INVALID',
        message: 'saga "s" reconciliation binding is explicit but names no handler; an explicit override must declare its handler class, never silently replace the derived binding',
      }]);
      assert.equal(out.reconciliation, null);
    });
  }

  test('derived columns resolve exact types from every reconciled event', () => {
    const { out, errors } = recon({
      columns: [
        { name: 'amount' },
        { name: 'amt', from: 'amount' },
        { name: 'city', from: 'recipient.address.city' },
        { name: 'fee', from: null },
        { name: 'urgent' },
        { name: 'note_1', from: 'note' },
      ],
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(out.reconciliation, {
      binding: 'derived',
      columns: [
        { name: 'amount', from: 'amount', resolvedType: I() },
        { name: 'amt', from: 'amount', resolvedType: I() },
        { name: 'city', from: 'recipient.address.city', resolvedType: S() },
        { name: 'fee', from: 'fee', resolvedType: DEC() },
        { name: 'urgent', from: 'urgent', resolvedType: B() },
        { name: 'note_1', from: 'note', resolvedType: S() },
      ],
    });
  });

  for (const [label, col, shown] of [
    ['missing name', { from: 'amount' }, ''],
    ['null column', null, ''],
    ['empty object', {}, ''],
    ['leading digit', { name: '1abc' }, '1abc'],
    ['hyphen', { name: 'a-b' }, 'a-b'],
    ['dot', { name: 'a.b' }, 'a.b'],
    ['empty name', { name: '' }, ''],
    ['numeric name', { name: 42 }, '42'],
    ['underscore start', { name: '_amount' }, '_amount'],
  ]) {
    test(`column ${label} is not a valid column name`, () => {
      const { out, errors } = recon({ columns: [col] });
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
        message: `saga "s" reconciliation column "${shown}" is not a valid column name`,
      }]);
      assert.deepEqual(out.reconciliation.columns, []);
    });
  }

  for (const [label, parts, aggByName] of [
    ['no participants', [], aggMap()],
    ['participants undefined', undefined, aggMap()],
    ['no reconcileOn', [{ name: 'p', aggregate: 'Account', prepare: { command: 'Reserve' } }], aggMap()],
    ['aggregate unknown', participants(), new Map()],
    ['event not defined', [{
      name: 'p', aggregate: 'Account',
      prepare: { reconcileOn: ['Nope'] },
    }], aggMap()],
  ]) {
    test(`column with ${label}: no events to source from`, () => {
      const { out, errors } = recon({ columns: [{ name: 'amount' }] }, parts, aggByName);
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
        message: 'saga "s" reconciliation column "amount" declared but no participant reconcileOn events exist to source it from',
      }]);
      assert.deepEqual(out.reconciliation.columns, []);
    });
  }

  test('aggregate without events also sources nothing', () => {
    const agg = makeAgg(); delete agg.events;
    const { errors } = recon({ columns: [{ name: 'amount' }] }, participants(), aggMap(agg));
    assert.deepEqual(errors.map((e) => e.code), ['V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN']);
  });

  test('no columns and no events is clean', () => {
    const { out, errors } = recon({ columns: [] }, [], new Map());
    assert.deepEqual(errors, []);
    assert.deepEqual(out.reconciliation, { binding: 'derived', columns: [] });
  });

  test('column field missing on the confirm event names participant and phase', () => {
    const agg = makeAgg();
    agg.events.find((e) => e.name === 'Committed').fields =
      agg.events.find((e) => e.name === 'Committed').fields
        .filter((f) => f.name !== 'note');
    const { out, errors } = recon({ columns: [{ name: 'note' }] }, participants(), aggMap(agg));
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
      message: 'saga "s" reconciliation column "note" maps from field "note" which does not exist on reconciled event "Committed" (participant "transferOut" confirm); business columns map from event/context fields that really exist (a nested record leaf is named by path, e.g. recipient.name)',
    }]);
    assert.deepEqual(out.reconciliation.columns, []);
  });

  test('column from empty string does not default to the name', () => {
    const { errors } = recon({ columns: [{ name: 'amount', from: '' }] });
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
      message: 'saga "s" reconciliation column "amount" maps from field "" which does not exist on reconciled event "Requested" (participant "transferOut" prepare); business columns map from event/context fields that really exist (a nested record leaf is named by path, e.g. recipient.name)',
    }]);
  });

  for (const [label, from, kind] of [
    ['whole record', 'recipient', 'record'],
    ['nested record', 'recipient.address', 'record'],
  ]) {
    test(`column from ${label} is unsupported`, () => {
      const { out, errors } = recon({ columns: [{ name: 'rcpt', from }] });
      assert.deepEqual(errors, [{
        code: 'V2_SAGA_RECONCILIATION_COLUMN_UNSUPPORTED',
        message: `saga "s" reconciliation column "rcpt" maps from "${from}" of kind "${kind}" on reconciled event "Requested" (participant "transferOut" prepare); a business column holds one scalar value, so extract a leaf by path (e.g. from: ${from}.name) instead of mapping the whole record`,
      }]);
      assert.deepEqual(out.reconciliation.columns, []);
    });
  }

  test('column from a sequence field is unsupported', () => {
    const agg = makeAgg();
    for (const e of agg.events) {
      e.fields.push({ name: 'tags', resolvedType: { kind: 'sequence', element: S() } });
    }
    const { errors } = recon({ columns: [{ name: 'tags' }] }, participants(), aggMap(agg));
    assert.deepEqual(errors.map((e) => e.code), ['V2_SAGA_RECONCILIATION_COLUMN_UNSUPPORTED']);
    assert.equal(errors[0].message,
      'saga "s" reconciliation column "tags" maps from "tags" of kind "sequence" on reconciled event "Requested" (participant "transferOut" prepare); a business column holds one scalar value, so extract a leaf by path (e.g. from: tags.name) instead of mapping the whole record');
  });

  test('column type drift across reconciled events is unknown', () => {
    const agg = makeAgg();
    agg.events.find((e) => e.name === 'Cancelled')
      .fields.find((f) => f.name === 'amount').resolvedType = S();
    const { out, errors } = recon({ columns: [{ name: 'amount' }] }, participants(), aggMap(agg));
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
      message: 'saga "s" reconciliation column "amount" field "amount" type drifts across reconciled events',
    }]);
    assert.deepEqual(out.reconciliation.columns, []);
  });

  test('decimal scale drift across events is caught', () => {
    const agg = makeAgg();
    agg.events.find((e) => e.name === 'Committed')
      .fields.find((f) => f.name === 'fee').resolvedType =
      { kind: 'decimal', typeName: 'Decimal', scale: 4 };
    const { errors } = recon({ columns: [{ name: 'fee' }] }, participants(), aggMap(agg));
    assert.deepEqual(errors.map((e) => e.code), ['V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN']);
  });

  test('valid and invalid columns: valid kept in order', () => {
    const { out, codes } = recon({
      columns: [{ name: 'amount' }, { name: 'nope' }, { name: 'note' }],
    });
    assert.deepEqual(codes, ['V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN']);
    assert.deepEqual(out.reconciliation.columns.map((c) => c.name), ['amount', 'note']);
  });
});

describe('saga-context-shapes: deriveParticipantContextShapes', () => {
  const shapePart = (over = {}) => ({
    name: 'transferOut', aggregate: 'Account', context: 'Payload',
    reservation: 'transferOut', direction: 'out', entity: 'fromAccount',
    prepare: { command: 'Reserve', expects: ['Requested'] },
    confirm: { command: 'Commit', expects: ['Committed'] },
    cancel: { command: 'Cancel', expects: ['Cancelled'] },
    ...over,
  });
  const canonical = (sagas, vos) => ({
    structures: {
      sagas,
      valueObjects: vos ?? [{ name: 'Payload', fields: payloadFields() }],
    },
  });
  const sagaOf = (participants, over = {}) => ({
    name: 'transferSaga', args: 'TransferArgs', participants, ...over,
  });
  const plain = (byAgg) => Object.fromEntries([...byAgg].map(([agg, shapes]) => [agg, {
    commands: Object.fromEntries(shapes.commands),
    events: Object.fromEntries(shapes.events),
    reservations: Object.fromEntries(shapes.reservations),
    payloadVos: [...shapes.payloadVos],
  }]));
  const shape = (phase, over = {}) => ({
    role: 'transferOut', phase, contextVo: 'Payload',
    payloadFields: payloadFields(), reservation: 'transferOut',
    direction: 'out', ...over,
  });

  test('complete participant derives exact command/event/reservation shapes', () => {
    const byAgg = deriveParticipantContextShapes(canonical([sagaOf([shapePart()])]));
    assert.deepEqual(plain(byAgg), {
      Account: {
        commands: {
          Reserve: shape('prepare'), Commit: shape('confirm'), Cancel: shape('cancel'),
        },
        events: {
          Requested: shape('prepare'), Committed: shape('confirm'),
          Cancelled: shape('cancel'),
        },
        reservations: {
          transferOut: { ...shape('prepare'), verification: true },
        },
        payloadVos: ['Payload'],
      },
    });
  });

  for (const [label, input] of [
    ['empty canonical', {}],
    ['structures empty', { structures: {} }],
    ['sagas undefined', { structures: { valueObjects: [] } }],
    ['saga without args', canonical([sagaOf([shapePart()], { args: undefined })])],
    ['saga args null', canonical([sagaOf([shapePart()], { args: null })])],
    ['participants undefined', canonical([{ name: 's', args: 'A' }])],
    ['participants empty', canonical([sagaOf([])])],
  ]) {
    test(`derive shapes: ${label} -> empty map`, () => {
      assert.deepEqual(plain(deriveParticipantContextShapes(input)), {});
    });
  }

  for (const [label, over] of [
    ['no context', { context: undefined }],
    ['no reservation', { reservation: undefined }],
    ['no entity', { entity: undefined }],
    ['prepare missing', { prepare: null }],
    ['prepare no command', { prepare: { expects: ['Requested'] } }],
    ['prepare no expects', { prepare: { command: 'Reserve' } }],
    ['confirm no expects', { confirm: { command: 'Commit' } }],
    ['cancel missing', { cancel: undefined }],
  ]) {
    test(`incomplete participant (${label}) skips the whole saga`, () => {
      const byAgg = deriveParticipantContextShapes(
        canonical([sagaOf([shapePart(), shapePart({ name: 'other', ...over })])]));
      assert.deepEqual(plain(byAgg), {});
    });
  }

  test('empty expects list still counts as complete', () => {
    const part = shapePart({ prepare: { command: 'Reserve', expects: [] } });
    const byAgg = deriveParticipantContextShapes(canonical([sagaOf([part])]));
    assert.deepEqual(Object.keys(plain(byAgg).Account.commands),
      ['Reserve', 'Commit', 'Cancel']);
    assert.deepEqual(Object.keys(plain(byAgg).Account.events),
      ['Committed', 'Cancelled']);
  });

  test('missing context VO yields empty payload fields', () => {
    const byAgg = deriveParticipantContextShapes(
      canonical([sagaOf([shapePart()])], []));
    assert.equal(plain(byAgg).Account.commands.Reserve.payloadFields.length, 0);
    const noVos = deriveParticipantContextShapes({
      structures: { sagas: [sagaOf([shapePart()])] },
    });
    assert.deepEqual(plain(noVos).Account.commands.Reserve.payloadFields, []);
  });

  test('retry saga shapes carry verification false; invalid recovery verifies', () => {
    const retry = deriveParticipantContextShapes(
      canonical([sagaOf([shapePart()], { recovery: 'retry' })]));
    assert.equal(plain(retry).Account.reservations.transferOut.verification, false);
    const bogus = deriveParticipantContextShapes(
      canonical([sagaOf([shapePart()], { recovery: 'bogus' })]));
    assert.equal(plain(bogus).Account.reservations.transferOut.verification, true);
  });

  test('shared reservation: verified wins in either order, retry+retry stays false', () => {
    const retrySaga = sagaOf([shapePart()], { recovery: 'retry' });
    const verifiedSaga = sagaOf([shapePart({ name: 'second' })]);
    const retryThenVerified = deriveParticipantContextShapes(
      canonical([retrySaga, verifiedSaga]));
    assert.equal(
      plain(retryThenVerified).Account.reservations.transferOut.verification, true);
    const verifiedThenRetry = deriveParticipantContextShapes(
      canonical([verifiedSaga, retrySaga]));
    assert.equal(
      plain(verifiedThenRetry).Account.reservations.transferOut.verification, true);
    const retryRetry = deriveParticipantContextShapes(canonical([
      sagaOf([shapePart()], { recovery: 'retry' }),
      sagaOf([shapePart({ name: 'second' })], { recovery: 'retry' }),
    ]));
    assert.equal(plain(retryRetry).Account.reservations.transferOut.verification, false);
  });

  test('two roles on one aggregate accumulate; later command shape wins', () => {
    const inPart = shapePart({
      name: 'transferIn', reservation: 'transferIn', direction: 'in',
      prepare: { command: 'RecordIn', expects: ['Recorded', 'Requested'] },
      confirm: { command: 'CommitIn', expects: ['CommittedIn'] },
      cancel: { command: 'CancelIn', expects: ['CancelledIn'] },
    });
    const byAgg = plain(deriveParticipantContextShapes(
      canonical([sagaOf([shapePart(), inPart])])));
    assert.deepEqual(Object.keys(byAgg.Account.commands),
      ['Reserve', 'Commit', 'Cancel', 'RecordIn', 'CommitIn', 'CancelIn']);
    assert.equal(byAgg.Account.events.Requested.role, 'transferIn');
    assert.deepEqual(Object.keys(byAgg.Account.reservations),
      ['transferOut', 'transferIn']);
    assert.equal(byAgg.Account.reservations.transferIn.direction, 'in');
    assert.deepEqual(byAgg.Account.payloadVos, ['Payload']);
  });

  test('direction absent is preserved as undefined in shapes', () => {
    const byAgg = deriveParticipantContextShapes(
      canonical([sagaOf([shapePart({ direction: undefined })])]));
    assert.equal(plain(byAgg).Account.commands.Reserve.direction, undefined);
    assert.equal('direction' in plain(byAgg).Account.commands.Reserve, true);
  });

  test('domainFieldPath: transactionId flat, payload under reservation', () => {
    assert.equal(RESERVATION_SLOT, 'reservation');
    assert.equal(domainFieldPath('transactionId'), 'transactionId');
    assert.equal(domainFieldPath('amount'), 'reservation.amount');
    assert.equal(domainFieldPath(''), 'reservation.');
  });
});

describe('saga-context-shapes: participantReservationBindings', () => {
  const structures = (sagas, vos) => ({
    sagas,
    valueObjects: vos ?? [{ name: 'Payload', fields: payloadFields() }],
  });

  test('bindings per phase in order, expects carried, absent expects empty', () => {
    const out = participantReservationBindings(structures([{
      name: 's',
      participants: [{
        name: 'transferOut', aggregate: 'Account', context: 'Payload',
        prepare: { command: 'Reserve', expects: ['Requested'] },
        confirm: { command: 'Commit' },
        cancel: null,
      }],
    }]));
    assert.deepEqual(out, [
      {
        aggregate: 'Account', command: 'Reserve', context: 'Payload',
        payloadFields: payloadFields(), events: ['Requested'],
      },
      {
        aggregate: 'Account', command: 'Commit', context: 'Payload',
        payloadFields: payloadFields(), events: [],
      },
    ]);
  });

  for (const [label, input] of [
    ['empty structures', {}],
    ['sagas undefined', { valueObjects: [] }],
    ['participants undefined', structures([{ name: 's' }])],
    ['no context', structures([{ participants: [{ aggregate: 'Account', prepare: { command: 'Reserve' } }] }])],
    ['no aggregate', structures([{ participants: [{ context: 'Payload', prepare: { command: 'Reserve' } }] }])],
    ['phase without command', structures([{
      participants: [{
        aggregate: 'Account', context: 'Payload',
        prepare: { expects: ['Requested'] }, confirm: {}, cancel: undefined,
      }],
    }])],
  ]) {
    test(`bindings: ${label} -> []`, () => {
      assert.deepEqual(participantReservationBindings(input), []);
    });
  }

  test('missing context VO yields empty payload fields; incomplete still binds', () => {
    const out = participantReservationBindings({
      sagas: [{
        participants: [{
          aggregate: 'Account', context: 'Ghost',
          prepare: { command: 'Reserve', expects: ['Requested'] },
        }],
      }],
    });
    assert.deepEqual(out, [{
      aggregate: 'Account', command: 'Reserve', context: 'Ghost',
      payloadFields: [], events: ['Requested'],
    }]);
  });
});

describe('saga-phase-guards: deriveParticipantPhaseGuards', () => {
  const guardAgg = (over = {}) => ({
    name: 'Account',
    stateFields: [
      { name: 'transferOut', resolvedType: { kind: 'map' } },
      { name: 'transferIn', resolvedType: { kind: 'sequence' } },
      { name: 'balance', resolvedType: { kind: 'int' } },
    ],
    commands: [
      { name: 'Reserve', produces: ['Requested'] },
      { name: 'Commit', produces: ['Committed'] },
      { name: 'Cancel', produces: ['Cancelled'] },
    ],
    ...over,
  });
  const fold = (event, field = 'transferOut') => ({
    aggregate: 'Account', event,
    assignments: [{
      target: { segments: [field], index: { kind: 'var', name: 'transactionId' } },
      value: null,
    }],
  });
  const canonical = (participant, folds = [], agg = guardAgg()) => ({
    structures: {
      aggregates: [agg],
      sagas: [{ name: 's', participants: [participant] }],
    },
    eventFolds: folds,
  });
  const part = (over = {}) => ({
    name: 'transferOut', aggregate: 'Account', reservation: 'transferOut',
    prepare: { command: 'Reserve' }, confirm: { command: 'Commit' },
    cancel: { command: 'Cancel' }, ...over,
  });
  const plain = (m) => Object.fromEntries(m);

  test('declared reservation guards every phase exactly', () => {
    assert.deepEqual(plain(deriveParticipantPhaseGuards(canonical(part()))), {
      'Account.Reserve': [{ phase: 'prepare', reservations: 'transferOut', kind: 'map' }],
      'Account.Commit': [{ phase: 'confirm', reservations: 'transferOut', kind: 'map' }],
      'Account.Cancel': [{ phase: 'cancel', reservations: 'transferOut', kind: 'map' }],
    });
  });

  for (const kind of ['map', 'sequence', 'optional', 'string']) {
    test(`declared reservation kind ${kind} guards`, () => {
      const agg = guardAgg({
        stateFields: [{ name: 'transferOut', resolvedType: { kind } }],
      });
      const out = plain(deriveParticipantPhaseGuards(canonical(part(), [], agg)));
      assert.deepEqual(out['Account.Reserve'],
        [{ phase: 'prepare', reservations: 'transferOut', kind }]);
    });
  }

  test('declared reservation wins over the fold set', () => {
    const out = plain(deriveParticipantPhaseGuards(
      canonical(part(), [fold('Requested', 'transferIn')])));
    assert.deepEqual(out['Account.Reserve'],
      [{ phase: 'prepare', reservations: 'transferOut', kind: 'map' }]);
  });

  test('missing declared field falls back to the fold set', () => {
    const out = plain(deriveParticipantPhaseGuards(canonical(
      part({ reservation: 'nope' }), [fold('Requested', 'transferIn')])));
    assert.deepEqual(out, {
      'Account.Reserve': [{ phase: 'prepare', reservations: 'transferIn', kind: 'sequence' }],
    });
  });

  test('invalid declared kind falls back to the fold set', () => {
    const out = plain(deriveParticipantPhaseGuards(canonical(
      part({ reservation: 'balance' }), [fold('Requested')])));
    assert.deepEqual(out, {
      'Account.Reserve': [{ phase: 'prepare', reservations: 'transferOut', kind: 'map' }],
    });
  });

  test('no declared reservation: fold set per phase, invalid kinds filtered', () => {
    const folds = [fold('Requested'), fold('Committed', 'balance'), fold('Cancelled', 'transferIn')];
    const out = plain(deriveParticipantPhaseGuards(
      canonical(part({ reservation: undefined }), folds)));
    assert.deepEqual(out, {
      'Account.Reserve': [{ phase: 'prepare', reservations: 'transferOut', kind: 'map' }],
      'Account.Cancel': [{ phase: 'cancel', reservations: 'transferIn', kind: 'sequence' }],
    });
  });

  test('no reservation and no folds: no guards', () => {
    assert.deepEqual(plain(deriveParticipantPhaseGuards(
      canonical(part({ reservation: undefined })))), {});
    assert.deepEqual(plain(deriveParticipantPhaseGuards({
      structures: {
        aggregates: [guardAgg()],
        sagas: [{ participants: [part({ reservation: undefined })] }],
      },
    })), {});
  });

  for (const [label, input] of [
    ['empty canonical', {}],
    ['structures empty', { structures: {} }],
    ['unknown aggregate', canonical(part({ aggregate: 'Ghost' }))],
    ['unknown command', canonical(part({
      prepare: { command: 'Nope' }, confirm: null, cancel: null,
    }))],
    ['null phases', canonical(part({ prepare: null, confirm: null, cancel: null }))],
  ]) {
    test(`derive guards: ${label} -> empty`, () => {
      assert.deepEqual(plain(deriveParticipantPhaseGuards(input)), {});
    });
  }

  test('aggregate without commands or stateFields falls back cleanly', () => {
    const noCmds = guardAgg(); delete noCmds.commands;
    assert.deepEqual(plain(deriveParticipantPhaseGuards(canonical(part(), [], noCmds))), {});
    const noFields = guardAgg(); delete noFields.stateFields;
    assert.deepEqual(plain(deriveParticipantPhaseGuards(
      canonical(part(), [fold('Requested')], noFields))), {});
  });

  test('command without produces has no fold guards', () => {
    const agg = guardAgg({
      commands: [{ name: 'Reserve' }, { name: 'Commit', produces: [] }, { name: 'Cancel' }],
    });
    assert.deepEqual(plain(deriveParticipantPhaseGuards(
      canonical(part({ reservation: undefined }), [fold('Requested')], agg))), {});
  });

  test('duplicate guards dedupe; different phase or set accumulate', () => {
    const input = {
      structures: {
        aggregates: [guardAgg()],
        sagas: [{
          name: 's',
          participants: [
            part(),
            part({ name: 'again' }),
            part({
              name: 'in', reservation: 'transferIn',
              prepare: { command: 'Reserve' }, confirm: null, cancel: null,
            }),
            part({
              name: 'confirmSame', prepare: null,
              confirm: { command: 'Reserve' }, cancel: null,
            }),
          ],
        }],
      },
      eventFolds: [],
    };
    assert.deepEqual(plain(deriveParticipantPhaseGuards(input)), {
      'Account.Reserve': [
        { phase: 'prepare', reservations: 'transferOut', kind: 'map' },
        { phase: 'prepare', reservations: 'transferIn', kind: 'sequence' },
        { phase: 'confirm', reservations: 'transferOut', kind: 'map' },
      ],
      'Account.Commit': [{ phase: 'confirm', reservations: 'transferOut', kind: 'map' }],
      'Account.Cancel': [{ phase: 'cancel', reservations: 'transferOut', kind: 'map' }],
    });
  });
});

describe('saga-phase-guards: scala rendering', () => {
  const g = (phase, reservations = 'transferOut', kind = 'map') =>
    ({ phase, reservations, kind });

  test('reason constant is exact', () => {
    assert.equal(PARTICIPANT_ALREADY_APPLIED_REASON, 'PARTICIPANT_TXID_ALREADY_APPLIED');
  });

  for (const [kind, expected] of [
    ['string', 'state.lastTx == p.transactionId'],
    ['map', 'state.lastTx.contains(p.transactionId)'],
    ['sequence', 'state.lastTx.contains(p.transactionId)'],
    ['optional', 'state.lastTx.contains(p.transactionId)'],
  ]) {
    test(`reservationContainsScala kind ${kind}`, () => {
      assert.equal(reservationContainsScala({ reservations: 'lastTx', kind }), expected);
    });
  }

  test('already-applied polarity per phase and multi-guard join', () => {
    assert.equal(participantGuardAlreadyAppliedScala([g('prepare')]),
      'state.transferOut.contains(p.transactionId)');
    assert.equal(participantGuardAlreadyAppliedScala([g('confirm')]),
      '!(state.transferOut.contains(p.transactionId))');
    assert.equal(participantGuardAlreadyAppliedScala([g('cancel', 'lastTx', 'string')]),
      '!(state.lastTx == p.transactionId)');
    assert.equal(
      participantGuardAlreadyAppliedScala([g('prepare'), g('confirm', 'transferIn', 'sequence')]),
      'state.transferOut.contains(p.transactionId) || !(state.transferIn.contains(p.transactionId))');
    assert.equal(participantGuardAlreadyAppliedScala([]), '');
  });

  test('proceed polarity is the exact inverse per phase', () => {
    assert.equal(participantGuardProceedScala([g('prepare')]),
      '!(state.transferOut.contains(p.transactionId))');
    assert.equal(participantGuardProceedScala([g('confirm')]),
      'state.transferOut.contains(p.transactionId)');
    assert.equal(participantGuardProceedScala([g('cancel', 'lastTx', 'string')]),
      'state.lastTx == p.transactionId');
    assert.equal(
      participantGuardProceedScala([g('prepare'), g('cancel', 'transferIn')]),
      '!(state.transferOut.contains(p.transactionId)) && state.transferIn.contains(p.transactionId)');
    assert.equal(participantGuardProceedScala([]), '');
  });

  test('comment lines per phase, mixed order preserved', () => {
    assert.deepEqual(participantGuardCommentLines([g('prepare')]), [
      'participant prepare idempotency: reservation already held',
      'for this transactionId -> AlreadyApplied, emit nothing;',
      'no terminal set is kept, the held reservation is the evidence.',
    ]);
    assert.deepEqual(participantGuardCommentLines([g('confirm')]), [
      'participant confirm idempotency: no reservation held for this',
      'transactionId -> AlreadyApplied, settle/release nothing; the',
      'coordinator only sends confirm after a confirmed prepare, so',
      'absence means already closed (no terminal set is kept, and',
      'query reads the same absence as confirmation).',
    ]);
    assert.deepEqual(participantGuardCommentLines([g('cancel')]), [
      'participant cancel idempotency: no reservation held for this',
      'transactionId -> AlreadyApplied, settle/release nothing; the',
      'coordinator only sends cancel after a confirmed prepare, so',
      'absence means already closed (no terminal set is kept, and',
      'query reads the same absence as confirmation).',
    ]);
    assert.equal(participantGuardCommentLines([g('prepare'), g('confirm')]).length, 8);
    assert.deepEqual(participantGuardCommentLines([]), []);
  });

  const agg = { name: 'Account' };
  const hc = { cmd: { name: 'Reserve' } };
  const plainBlock = [
    '  // @knowledge source:doc1#/aggregates/Account/commands/Reserve',
    '  final class ReserveRule(hosts: AccountComputations)',
    '      extends DecisionInvariantRule[Event, State, ReserveParams] {',
    '    override def decide(state: State, p: ReserveParams): Either[iMadzError, Decision[Event]] =',
    '      hosts.decideReserve(state, p).flatMap(events => AccountAxioms.checkAfter(state, events)).map(events => Decision.fromEvents(events))',
    '  }',
  ].join('\n');

  for (const [label, guards] of [
    ['null map', null], ['undefined map', undefined],
    ['empty map', new Map()], ['other key', new Map([['Account.Other', [g('prepare')]]])],
    ['empty guard list', new Map([['Account.Reserve', []]])],
  ]) {
    test(`host block without guards (${label}) keeps the plain shape`, () => {
      assert.equal(renderHostCommandRuleBlock(agg, hc, 'doc1', guards, 'decideReserve'),
        plainBlock);
    });
  }

  test('host block with prepare guard renders the exact guarded shape', () => {
    const guards = new Map([['Account.Reserve', [g('prepare')]]]);
    assert.equal(renderHostCommandRuleBlock(agg, hc, 'doc1', guards, 'decideReserve'), [
      '  // @knowledge source:doc1#/aggregates/Account/commands/Reserve',
      '  final class ReserveRule(hosts: AccountComputations)',
      '      extends DecisionInvariantRule[Event, State, ReserveParams] {',
      '    override def decide(state: State, p: ReserveParams): Either[iMadzError, Decision[Event]] = {',
      '      // @knowledge source:doc1#/sagas/participants/Account.Reserve',
      '      // participant prepare idempotency: reservation already held',
      '      // for this transactionId -> AlreadyApplied, emit nothing;',
      '      // no terminal set is kept, the held reservation is the evidence.',
      '      if (state.transferOut.contains(p.transactionId)) Right(Decision.AlreadyApplied("PARTICIPANT_TXID_ALREADY_APPLIED"))',
      '      else hosts.decideReserve(state, p).flatMap(events => AccountAxioms.checkAfter(state, events)).map(events => Decision.fromEvents(events))',
      '    }',
      '  }',
    ].join('\n'));
  });

  test('host block with confirm+prepare guards joins polarity exactly', () => {
    const guards = new Map([['Account.Reserve',
      [g('confirm'), g('prepare', 'transferIn', 'sequence')]]]);
    const block = renderHostCommandRuleBlock(agg, hc, 'doc9', guards, 'hostReserve');
    assert.equal(block, [
      '  // @knowledge source:doc9#/aggregates/Account/commands/Reserve',
      '  final class ReserveRule(hosts: AccountComputations)',
      '      extends DecisionInvariantRule[Event, State, ReserveParams] {',
      '    override def decide(state: State, p: ReserveParams): Either[iMadzError, Decision[Event]] = {',
      '      // @knowledge source:doc9#/sagas/participants/Account.Reserve',
      '      // participant confirm idempotency: no reservation held for this',
      '      // transactionId -> AlreadyApplied, settle/release nothing; the',
      '      // coordinator only sends confirm after a confirmed prepare, so',
      '      // absence means already closed (no terminal set is kept, and',
      '      // query reads the same absence as confirmation).',
      '      // participant prepare idempotency: reservation already held',
      '      // for this transactionId -> AlreadyApplied, emit nothing;',
      '      // no terminal set is kept, the held reservation is the evidence.',
      '      if (!(state.transferOut.contains(p.transactionId)) || state.transferIn.contains(p.transactionId)) Right(Decision.AlreadyApplied("PARTICIPANT_TXID_ALREADY_APPLIED"))',
      '      else hosts.hostReserve(state, p).flatMap(events => AccountAxioms.checkAfter(state, events)).map(events => Decision.fromEvents(events))',
      '    }',
      '  }',
    ].join('\n'));
  });
});

describe('saga-reconciliation-consumers', () => {
  const collect = (structures, initial = []) => {
    const state = { consumedEventFields: new Set(initial) };
    collectSagaReconciliationConsumers(structures, state);
    return [...state.consumedEventFields];
  };
  const saga = (over = {}) => ({
    name: 's',
    reconciliation: { columns: [{ name: 'amount' }, { name: 'city', from: 'recipient.address.city' }] },
    participants: [{
      name: 'transferOut', aggregate: 'Account',
      prepare: { expects: ['Requested'] },
      confirm: { expects: ['Committed'] },
      cancel: { expects: ['Cancelled'] },
    }],
    ...over,
  });

  test('consumed roots per phase event in exact order', () => {
    assert.deepEqual(collect({ sagas: [saga()] }), [
      'Account.Requested.amount', 'Account.Requested.recipient',
      'Account.Committed.amount', 'Account.Committed.recipient',
      'Account.Cancelled.amount', 'Account.Cancelled.recipient',
    ]);
  });

  for (const [label, structures] of [
    ['empty', {}],
    ['sagas undefined', { sagas: undefined }],
    ['no reconciliation', { sagas: [saga({ reconciliation: undefined })] }],
    ['columns undefined', { sagas: [saga({ reconciliation: {} })] }],
    ['columns empty', { sagas: [saga({ reconciliation: { columns: [] } })] }],
    ['participants undefined', { sagas: [saga({ participants: undefined })] }],
    ['participant without aggregate', {
      sagas: [saga({ participants: [{ prepare: { expects: ['Requested'] } }] })],
    }],
    ['phases without expects', {
      sagas: [saga({
        participants: [{ aggregate: 'Account', prepare: {}, confirm: null }],
      })],
    }],
  ]) {
    test(`collect consumers: ${label} adds nothing`, () => {
      assert.deepEqual(collect(structures, ['pre.existing']), ['pre.existing']);
    });
  }

  test('column root fallbacks: from null uses name, empty from and bare column filtered', () => {
    const out = collect({
      sagas: [saga({
        reconciliation: {
          columns: [
            { name: 'amount', from: null },
            { name: 'note', from: '' },
            {},
            { from: 'fee' },
          ],
        },
        participants: [{ aggregate: 'Account', prepare: { expects: ['Requested'] } }],
      })],
    });
    assert.deepEqual(out, ['Account.Requested.amount', 'Account.Requested.fee']);
  });

  test('duplicates across sagas and columns dedupe in the set', () => {
    const out = collect({ sagas: [saga(), saga()] });
    assert.equal(out.length, 6);
  });

  test('second participant and second aggregate accumulate', () => {
    const out = collect({
      sagas: [saga({
        participants: [
          { aggregate: 'Account', prepare: { expects: ['Requested'] } },
          { aggregate: 'Ledger', cancel: { expects: ['Voided'] } },
        ],
      })],
    });
    assert.deepEqual(out, [
      'Account.Requested.amount', 'Account.Requested.recipient',
      'Ledger.Voided.amount', 'Ledger.Voided.recipient',
    ]);
  });
});

describe('saga mut-b: survivor mop-up', () => {
  test('function phase reference is not an object reference', () => {
    const fn = Object.assign(() => {}, { command: 'Reserve' });
    const { out, errors } = runParticipants({
      name: 's', participants: [{ name: 'p', aggregate: 'Account', prepare: fn }],
    });
    assert.deepEqual(errors, [{
      code: 'V2_SAGA_PARTICIPANT_UNKNOWN_COMMAND',
      message: 'saga "s" participant "p" prepare references undeclared command "Account.null"',
    }]);
    assert.equal(out[0].prepare, null);
  });

  test('receipt collision drops the receipt fields, phase otherwise kept', () => {
    const { out, codes } = runParticipants(completeSaga({
      prepare: {
        command: 'Reserve', expects: ['Requested'],
        receipt: { fields: ['amount', 'amount'] },
      },
    }));
    assert.deepEqual(codes, ['V2_SAGA_RECEIPT_FIELD_UNKNOWN']);
    assert.deepEqual(out[0].prepare, {
      command: 'Reserve', expects: ['Requested'], reconcileOn: ['Requested'],
    });
  });

  test('fold check with aggregate without commands skips silently', () => {
    const agg = makeAgg(); delete agg.commands;
    const errors = [];
    checkSagaParticipantFolds({
      aggregates: [agg],
      sagas: [{
        name: 's',
        participants: [{
          name: 'p', aggregate: 'Account', reservation: 'transferOut',
          prepare: { command: 'Reserve' },
        }],
      }],
    }, [], (code, message) => errors.push({ code, message }));
    assert.deepEqual(errors, []);
  });

  test('phase guards: saga without participants adds nothing', () => {
    const out = deriveParticipantPhaseGuards({
      structures: {
        aggregates: [{ name: 'Account', stateFields: [], commands: [] }],
        sagas: [{ name: 's' }, { name: 't', participants: null }],
      },
      eventFolds: [],
    });
    assert.deepEqual(Object.fromEntries(out), {});
  });
});
