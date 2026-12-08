#!/usr/bin/env node
// Proto3 Wire-Compatibility Gate CLI & Self-Test for metarch-truthsrc.
//
// Usage:
//   node tools/check-proto-compat.mjs --prev <dirA> --next <dirB>
//   node tools/check-proto-compat.mjs --self-test

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { compileCanonicalV2 } = await import(path.join(ROOT, 'lib/v2/compiler.mjs'));
const { generateScalaCqrsPlayServiceV2 } = await import(path.join(ROOT, 'generators/scala-cqrs-play-service-v2/generate.mjs'));
const { checkEventUpcasterCompatibility, checkProtoWireCompatibility } = await import(path.join(ROOT, 'lib/v2/proto-compat.mjs'));

function loadUpcasterEntries(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) return [];
  const stat = fs.statSync(targetPath);
  const readOne = (filePath) => {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.upcasters)) return parsed.upcasters;
    return parsed?.event ? [parsed] : [];
  };
  if (stat.isFile()) return readOne(targetPath);
  const out = [];
  for (const ent of fs.readdirSync(targetPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.isFile() && ent.name.endsWith('.json')) {
      out.push(...readOne(path.join(targetPath, ent.name)));
    }
  }
  return out;
}

function collectProtos(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = cur => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.proto')) {
        const rel = path.relative(dir, full).split(path.sep).join('/');
        out[rel] = fs.readFileSync(full, 'utf8');
      }
    }
  };
  walk(dir);
  return out;
}

function generateProtoMap(tmpDir, yaml, ears, pkg) {
  const structDir = path.join(tmpDir, 'structures');
  const domDir = path.join(tmpDir, 'behaviors', 'domain');
  fs.mkdirSync(structDir, { recursive: true });
  fs.mkdirSync(domDir, { recursive: true });
  fs.writeFileSync(path.join(structDir, 'model.yaml'), yaml.trim() + '\n');
  fs.writeFileSync(path.join(domDir, 'spec.ears'), ears.trim() + '\n');
  const res = compileCanonicalV2({
    structuresDir: structDir,
    specsPath: domDir,
    solver: 'z3',
    checkGaps: true,
    checkBilingual: false,
  });
  assert.equal(res.passed, true, JSON.stringify(res.diagnostics));
  const outDir = path.join(tmpDir, 'out');
  generateScalaCqrsPlayServiceV2(res.canonical, { outDir, packageName: pkg });
  return collectProtos(path.join(outDir, 'generated-scaffold'));
}

function runSelfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-proto-compat-'));
  try {
    const v1Yaml = `
system: protoevo
context: core
aggregates:
  - name: Account
    aliases: [a, state]
    stateFields:
      - balance: Int = 0
      - status: String = "active"
    commands:
      - name: Credit
        parameters:
          - amt: Int
        produces: [Credited]
    events:
      - name: Credited
        fields:
          - amt: Int
    ruleRefs:
      R_AMT: "positive amt"
`;
    const v1Ears = `
slice Account.Credit
rules:
  [R_AMT] IF amt <= 0 THEN SHALL reject request with R_AMT
  [R_OK]  WHILE amt > 0 WHEN Credit SHALL emit Credited
          post:
            a.balance' = a.balance + amt
`;

    // Safe additive v2: appends new optional state field + new event field at the end
    const v2SafeYaml = `
system: protoevo
context: core
aggregates:
  - name: Account
    aliases: [a, state]
    stateFields:
      - balance: Int = 0
      - status: String = "active"
      - memo: Optional[String]
    commands:
      - name: Credit
        parameters:
          - amt: Int
          - note: String
        produces: [Credited]
    events:
      - name: Credited
        fields:
          - amt: Int
          - note: String
    ruleRefs:
      R_AMT: "positive amt"
`;
    const v2SafeEars = `
slice Account.Credit
rules:
  [R_AMT] IF amt <= 0 THEN SHALL reject request with R_AMT
  [R_OK]  WHILE amt > 0 WHEN Credit SHALL emit Credited
          post:
            a.balance' = a.balance + amt
            a.memo' = note
`;

    // Breaking v2: reorders stateFields (balance <-> status), causing Proto3 tag drift!
    const v2DriftYaml = `
system: protoevo
context: core
aggregates:
  - name: Account
    aliases: [a, state]
    stateFields:
      - status: String = "active"
      - balance: Int = 0
    commands:
      - name: Credit
        parameters:
          - amt: Int
        produces: [Credited]
    events:
      - name: Credited
        fields:
          - amt: Int
    ruleRefs:
      R_AMT: "positive amt"
`;

    // Breaking v2: changes balance type from Int to String (wire type mismatch!)
    const v2TypeYaml = `
system: protoevo
context: core
aggregates:
  - name: Account
    aliases: [a, state]
    stateFields:
      - balance: String = "0"
      - status: String = "active"
    commands:
      - name: Credit
        parameters:
          - amt: String
        produces: [Credited]
    events:
      - name: Credited
        fields:
          - amt: String
    ruleRefs:
      R_AMT: "non-empty amt"
`;
    const v2TypeEars = `
slice Account.Credit
rules:
  [R_AMT] IF amt is empty THEN SHALL reject request with R_AMT
  [R_OK]  WHILE amt is not empty WHEN Credit SHALL emit Credited
          post:
            a.balance' = amt
`;

    const pV1 = generateProtoMap(path.join(tmp, 'v1'), v1Yaml, v1Ears, 'example.protoevo');
    const pV2Safe = generateProtoMap(path.join(tmp, 'v2-safe'), v2SafeYaml, v2SafeEars, 'example.protoevo');
    const pV2Drift = generateProtoMap(path.join(tmp, 'v2-drift'), v2DriftYaml, v1Ears, 'example.protoevo');
    const pV2Type = generateProtoMap(path.join(tmp, 'v2-type'), v2TypeYaml, v2TypeEars, 'example.protoevo');

    const safeRes = checkProtoWireCompatibility(pV1, pV2Safe);
    assert.equal(safeRes.compatible, true, `Additive v2 should be compatible: ${JSON.stringify(safeRes.violations)}`);

    const driftRes = checkProtoWireCompatibility(pV1, pV2Drift);
    assert.equal(driftRes.compatible, false, 'Reordered fields must fail with PROTO_TAG_DRIFT');
    assert.ok(driftRes.violations.some(v => v.code === 'PROTO_TAG_DRIFT'), JSON.stringify(driftRes.violations));

    const typeRes = checkProtoWireCompatibility(pV1, pV2Type);
    assert.equal(typeRes.compatible, false, 'Changed field type must fail with PROTO_TYPE_CHANGED');
    assert.ok(typeRes.violations.some(v => v.code === 'PROTO_TYPE_CHANGED'), JSON.stringify(typeRes.violations));

    // U15 Event-Store Upcaster semantic self-test
    const upcasterMissing = checkEventUpcasterCompatibility(pV1, pV2Type);
    assert.equal(upcasterMissing.compatible, false);
    assert.ok(upcasterMissing.violations.some(v => v.code === 'UPCASTER_MISSING_FOR_EVENT_EVOLUTION'));

    const upcasterValid = checkEventUpcasterCompatibility(pV1, pV2Type, {
      upcasters: [{
        event: 'AccountCreditedPO',
        upcasterRef: 'handwritten/AccountEventUpcaster.scala',
        replayFixtures: [{ name: 'v1-int-to-v2-str', legacyPayload: { amt: 100 }, expectedUpcastPayload: { amt: '100' } }],
      }],
    });
    assert.equal(upcasterValid.compatible, true, JSON.stringify(upcasterValid.violations));

    process.stdout.write(JSON.stringify({
      selfTest: 'PASS',
      protoFilesChecked: Object.keys(pV1).length,
      v1Messages: safeRes.prevMessageCount,
      safeAdditiveCompatible: safeRes.compatible,
      driftDetectedCodes: [...new Set(driftRes.violations.map(v => v.code))],
      typeChangeDetectedCodes: [...new Set(typeRes.violations.map(v => v.code))],
      upcasterSemanticSelfTest: upcasterValid.compatible ? 'PASS' : 'FAIL',
    }, null, 2) + '\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args.includes('--self-test') || args.length === 0) {
  runSelfTest();
} else {
  const prevIdx = args.indexOf('--prev');
  const nextIdx = args.indexOf('--next');
  const upcIdx = args.indexOf('--upcasters');
  const prevDir = prevIdx >= 0 ? args[prevIdx + 1] : null;
  const nextDir = nextIdx >= 0 ? args[nextIdx + 1] : null;
  const upcastersPath = upcIdx >= 0 ? args[upcIdx + 1] : null;
  const requireAdditive = args.includes('--require-upcaster-on-additive');
  if (!prevDir || !nextDir) {
    process.stderr.write('Usage: node tools/check-proto-compat.mjs --prev <dirA> --next <dirB> [--upcasters <file|dir>] [--require-upcaster-on-additive] | --self-test\n');
    process.exit(2);
  }
  const prevProtos = collectProtos(prevDir);
  const nextProtos = collectProtos(nextDir);
  const wireRes = checkProtoWireCompatibility(prevProtos, nextProtos);
  const upcasters = loadUpcasterEntries(upcastersPath);
  const upcasterRes = checkEventUpcasterCompatibility(prevProtos, nextProtos, {
    upcasters,
    requireUpcasterOnAdditive: requireAdditive,
  });
  const combined = {
    ...wireRes,
    upcasterCompatible: upcasterRes.compatible,
    compatible: wireRes.compatible && upcasterRes.compatible,
    upcasterCheck: upcasterRes,
  };
  process.stdout.write(JSON.stringify(combined, null, 2) + '\n');
  if (!combined.compatible) process.exit(1);
}
