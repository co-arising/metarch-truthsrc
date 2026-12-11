// Solution-space Runtime Binding for co-arising 2.0 (`bindings/*runtime*.yaml`).
// Deployment/runtime selections that are not problem-space knowledge live
// here, next to readside/testing bindings. Slots: sqlDialect
// (Barry 2026-12-11 21:39, H-08: configure in bindings, default
// postgresql) and sagaTimeoutSeconds (Barry 2026-12-11 late: saga
// ask timeout default lives here, not buried in templates; a truth
// resilience.timeoutPerAttemptSeconds declaration wins over it).
// Absent declaration is not an error: the generator default applies.
// An invalid or conflicting declaration fails closed.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseStructuredDoc } from './yaml-parser.mjs';

export const SQL_DIALECTS = Object.freeze(['postgresql', 'mysql']);
export const DEFAULT_SQL_DIALECT = 'postgresql';
export const DEFAULT_SAGA_TIMEOUT_SECONDS = 5;

export function isValidSagaTimeoutSeconds(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Resolve the saga ask timeout (seconds): truth declaration
 * (resilience.timeoutPerAttemptSeconds) > bindings sagaTimeoutSeconds
 * > DEFAULT_SAGA_TIMEOUT_SECONDS. Invalid values fail closed.
 */
export function resolveSagaTimeoutSeconds(canonicalV2, saga) {
  const declared = saga?.resilience?.timeoutPerAttemptSeconds ?? null;
  if (declared !== null) {
    if (!isValidSagaTimeoutSeconds(declared)) {
      throw new Error(
        `INVALID_SAGA_TIMEOUT: saga "${saga?.name}" resilience.timeoutPerAttemptSeconds `
        + `must be a positive number, got ${JSON.stringify(declared)}`);
    }
    return declared;
  }
  const bound = canonicalV2?.runtime?.sagaTimeoutSeconds ?? null;
  if (bound !== null) {
    if (!isValidSagaTimeoutSeconds(bound)) {
      throw new Error(
        'INVALID_SAGA_TIMEOUT: runtime.sagaTimeoutSeconds must be a positive '
        + `number, got ${JSON.stringify(bound)}`);
    }
    return bound;
  }
  return DEFAULT_SAGA_TIMEOUT_SECONDS;
}

function collectRuntimeBindingFiles(bindingPath) {
  if (!bindingPath) return [];
  const abs = resolve(bindingPath);
  if (!existsSync(abs)) return [];
  const st = statSync(abs);
  if (st.isFile()) return /runtime.*\.(?:yaml|yml|json)$/iu.test(abs) ? [abs] : [];
  const files = [];
  const walk = dir => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /runtime.*\.(?:yaml|yml|json)$/iu.test(entry.name)) files.push(full);
    }
  };
  walk(abs);
  return files;
}

/**
 * Load `bindings/*runtime*.yaml`. Shape:
 *   schemaVersion: co-arising.runtime-binding/v2
 *   sqlDialect: postgresql | mysql        (or runtime: { sqlDialect: ... })
 *   sagaTimeoutSeconds: <positive number> (or runtime: { sagaTimeoutSeconds: ... })
 * Returns { runtime: { sqlDialect?, sagaTimeoutSeconds? } | null, diagnostics }.
 */
function mergeDeclared(state, declared, file, diagnostics, { valid, invalidCode, conflictCode, label }) {
  if (declared === null) return state;
  if (!valid(declared)) {
    diagnostics.push({
      severity: 'error', code: invalidCode, file,
      message: label.invalid(declared),
    });
    return state;
  }
  if (state.value !== null && state.value !== declared) {
    diagnostics.push({
      severity: 'error', code: conflictCode, file,
      message: label.conflict(declared, state),
    });
    return state;
  }
  return { value: declared, declaredIn: file };
}

const DIALECT_SLOT = {
  valid: v => SQL_DIALECTS.includes(v),
  invalidCode: 'V2_RUNTIME_INVALID_SQL_DIALECT',
  conflictCode: 'V2_RUNTIME_CONFLICTING_SQL_DIALECT',
  label: {
    invalid: v => `sqlDialect must be one of ${SQL_DIALECTS.join(' | ')}, got "${v}"`,
    conflict: (v, s) => `sqlDialect "${v}" conflicts with "${s.value}" declared in ${s.declaredIn}`,
  },
};

const TIMEOUT_SLOT = {
  valid: isValidSagaTimeoutSeconds,
  invalidCode: 'V2_RUNTIME_INVALID_SAGA_TIMEOUT',
  conflictCode: 'V2_RUNTIME_CONFLICTING_SAGA_TIMEOUT',
  label: {
    invalid: v => `sagaTimeoutSeconds must be a positive number, got ${JSON.stringify(v)}`,
    conflict: (v, s) => `sagaTimeoutSeconds ${v} conflicts with ${s.value} declared in ${s.declaredIn}`,
  },
};

export function loadAndValidateRuntimeBindings(bindingPath) {
  const diagnostics = [];
  let dialect = { value: null, declaredIn: null };
  let timeout = { value: null, declaredIn: null };
  for (const file of collectRuntimeBindingFiles(bindingPath)) {
    const doc = parseStructuredDoc(readFileSync(file, 'utf8'), file);
    if (doc.schemaVersion && doc.schemaVersion !== 'co-arising.runtime-binding/v2') {
      diagnostics.push({
        severity: 'error',
        code: 'V2_RUNTIME_INVALID_SCHEMA',
        file,
        message: `runtime binding schemaVersion must be "co-arising.runtime-binding/v2", got "${doc.schemaVersion}"`,
      });
      continue;
    }
    timeout = mergeDeclared(timeout,
      doc.sagaTimeoutSeconds ?? doc.runtime?.sagaTimeoutSeconds ?? null,
      file, diagnostics, TIMEOUT_SLOT);
    dialect = mergeDeclared(dialect,
      doc.sqlDialect ?? doc.runtime?.sqlDialect ?? null,
      file, diagnostics, DIALECT_SLOT);
  }
  const runtime = {
    ...(dialect.value ? { sqlDialect: dialect.value } : {}),
    ...(timeout.value !== null ? { sagaTimeoutSeconds: timeout.value } : {}),
  };
  return { runtime: Object.keys(runtime).length > 0 ? runtime : null, diagnostics };
}
