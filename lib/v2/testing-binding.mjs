// Solution-space Layered Testing Strategy Binding for co-arising 2.0 (`bindings/*-testing.yaml`).
// Declares per-Onion-layer test harnesses (Pure DI, Mockito, Akka TestKit, Play Test, Effect TCK,
// H2/Testcontainers), behavioral coverage thresholds, and parallel TDD worktree isolation.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseStructuredDoc } from './yaml-parser.mjs';

const VALID_DOMAIN_HARNESSES = new Set(['pure-unit', 'property-based']);
const VALID_APP_HARNESSES = new Set([
  'constructor-di',
  'akka-testkit',
  'akka-persistence-testkit',
  'mockito',
  'hybrid',
]);
const VALID_INTERFACE_HARNESSES = new Set([
  'in-process-router',
  'play-test',
  'supertest',
  'http-smoke',
]);
const VALID_INFRA_HARNESSES = new Set([
  'effect-tck',
  'h2-in-memory',
  'testcontainers',
  'wiremock',
  'real-dependency-smoke',
  'hybrid',
]);
const VALID_DOUBLE_STRATEGIES = new Set([
  'fake-stub',
  'mockito',
  'akka-probe',
  'wiremock',
  'in-memory',
]);
const VALID_WORKSPACE_MODES = new Set(['share', 'branch', 'inherit']);
const VALID_MERGE_STRATEGIES = new Set(['slot-patch', 'git-merge']);

function collectTestingBindingFiles(bindingPath) {
  if (!bindingPath) return [];
  const abs = resolve(bindingPath);
  if (!existsSync(abs)) return [];
  const st = statSync(abs);
  if (st.isFile()) return /(?:testing|test-strategy)/iu.test(abs) ? [abs] : [];
  const files = [];
  const walk = dir => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /(?:testing|test-strategy).*\.(?:yaml|yml|json)$/iu.test(entry.name)) {
        files.push(full);
      }
    }
  };
  walk(abs);
  return files;
}

function validatePct(val, label, file, diagnostics) {
  if (val === undefined || val === null) return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_TESTING_INVALID_COVERAGE',
      file,
      message: `${label} must be a number between 0 and 100, got "${val}"`,
    });
    return null;
  }
  return num;
}

function validateEnumField(rawValue, fallback, allowedSet, fieldPath, { file, diagnostics }) {
  const value = String(rawValue ?? fallback).trim();
  if (!allowedSet.has(value)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_TESTING_INVALID_HARNESS',
      file,
      message: `${fieldPath} "${value}" is invalid (allowed: ${[...allowedSet].join(', ')})`,
    });
  }
  return value;
}

function parseDomainLayer(rawDomain, { file, diagnostics }) {
  const domainHarness = String(rawDomain.harness ?? 'pure-unit').trim();
  if (!VALID_DOMAIN_HARNESSES.has(domainHarness)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_TESTING_FORBIDDEN_DOMAIN_HARNESS',
      file,
      message: `domain layer harness "${domainHarness}" is forbidden (domain must remain pure; allowed: ${[...VALID_DOMAIN_HARNESSES].join(', ')}; place mockito/akka-testkit under layers.application or layers.infrastructure)`,
    });
  }
  return {
    harness: domainHarness,
    minLineCoverage: validatePct(rawDomain.minLineCoverage, 'layers.domain.minLineCoverage', file, diagnostics),
    minBranchCoverage: validatePct(rawDomain.minBranchCoverage, 'layers.domain.minBranchCoverage', file, diagnostics),
    requireAllRuleHits: rawDomain.requireAllRuleHits !== false,
    mutationGate: Boolean(rawDomain.mutationGate),
    forbidNondeterministicApis: rawDomain.forbidNondeterministicApis !== false,
  };
}

function parseAppDoubles(rawDoubles, portNames, { file, diagnostics }) {
  const doubles = [];
  for (const dbl of rawDoubles ?? []) {
    const targetPort = String(dbl.port ?? '').trim();
    const strategy = String(dbl.strategy ?? 'fake-stub').trim();
    if (!targetPort || (portNames.size > 0 && !portNames.has(targetPort))) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_TESTING_UNKNOWN_PORT',
        file,
        message: `layers.application.doubles references undeclared port/extern "${targetPort}"`,
      });
    }
    if (!VALID_DOUBLE_STRATEGIES.has(strategy)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_TESTING_INVALID_HARNESS',
        file,
        message: `layers.application.doubles "${targetPort}" has invalid strategy "${strategy}" (allowed: ${[...VALID_DOUBLE_STRATEGIES].join(', ')})`,
      });
    }
    doubles.push({
      port: targetPort,
      strategy,
      ...(dbl.notes ? { notes: String(dbl.notes) } : {}),
    });
  }
  return doubles;
}

function parseApplicationLayer(rawApp, portNames, ctx) {
  const { file, diagnostics } = ctx;
  return {
    harness: validateEnumField(rawApp.harness, 'constructor-di', VALID_APP_HARNESSES, 'layers.application.harness', ctx),
    minLineCoverage: validatePct(rawApp.minLineCoverage, 'layers.application.minLineCoverage', file, diagnostics),
    minBranchCoverage: validatePct(rawApp.minBranchCoverage, 'layers.application.minBranchCoverage', file, diagnostics),
    doubles: parseAppDoubles(rawApp.doubles, portNames, ctx),
  };
}

function parseParallelTdd(rawParallel, ctx) {
  return {
    workspaceMode: validateEnumField(rawParallel.workspaceMode, 'share', VALID_WORKSPACE_MODES, 'parallelTdd.workspaceMode', ctx),
    mergeStrategy: validateEnumField(rawParallel.mergeStrategy, 'slot-patch', VALID_MERGE_STRATEGIES, 'parallelTdd.mergeStrategy', ctx),
    isolationDirPrefix: String(rawParallel.isolationDirPrefix ?? '.truthsrc/worktrees'),
  };
}

function parseTestingBindingDoc(doc, file, portNames, diagnostics) {
  if (doc.schemaVersion && doc.schemaVersion !== 'co-arising.testing-binding/v2') {
    diagnostics.push({
      severity: 'error',
      code: 'V2_TESTING_INVALID_SCHEMA',
      file,
      message: `testing binding schemaVersion must be "co-arising.testing-binding/v2", got "${doc.schemaVersion}"`,
    });
    return null;
  }

  const ctx = { file, diagnostics };
  const layers = doc.layers ?? {};
  const rawIf = layers.interfaces ?? {};
  const rawInfra = layers.infrastructure ?? {};

  return {
    schemaVersion: 'co-arising.testing-binding/v2',
    layers: {
      domain: parseDomainLayer(layers.domain ?? {}, ctx),
      application: parseApplicationLayer(layers.application ?? {}, portNames, ctx),
      interfaces: {
        harness: validateEnumField(rawIf.harness, 'in-process-router', VALID_INTERFACE_HARNESSES, 'layers.interfaces.harness', ctx),
        verifyAuthzMatrix: rawIf.verifyAuthzMatrix !== false,
      },
      infrastructure: {
        harness: validateEnumField(rawInfra.harness, 'effect-tck', VALID_INFRA_HARNESSES, 'layers.infrastructure.harness', ctx),
        requireTck: rawInfra.requireTck !== false,
      },
    },
    parallelTdd: parseParallelTdd(doc.parallelTdd ?? {}, ctx),
  };
}

export function loadAndValidateTestingBindings(bindingPath, structures) {
  const files = collectTestingBindingFiles(bindingPath);
  const diagnostics = [];
  if (files.length === 0) {
    return { testing: null, diagnostics };
  }

  const portNames = new Set([
    ...(structures.ports ?? []).map(p => p.name),
    ...(structures.externContracts ?? []).map(e => e.name),
    ...(structures.sagas ?? []).map(s => s.name),
    ...(structures.readModels ?? []).map(r => r.name),
  ]);

  let merged = null;
  for (const file of files) {
    const doc = parseStructuredDoc(readFileSync(file, 'utf8'), file);
    const parsed = parseTestingBindingDoc(doc, file, portNames, diagnostics);
    if (parsed) merged = parsed;
  }

  return { testing: merged, diagnostics };
}
