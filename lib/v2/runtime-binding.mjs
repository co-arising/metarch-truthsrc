// Solution-space Runtime Binding for co-arising 2.0 (`bindings/*runtime*.yaml`).
// Deployment/runtime selections that are not problem-space knowledge live
// here, next to readside/testing bindings. First slot: sqlDialect
// (Barry 2026-12-11 21:39, H-08: configure in bindings, default
// postgresql). Absent declaration is not an error: the generator default
// applies. An invalid or conflicting declaration fails closed.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseStructuredDoc } from './yaml-parser.mjs';

export const SQL_DIALECTS = Object.freeze(['postgresql', 'mysql']);
export const DEFAULT_SQL_DIALECT = 'postgresql';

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
 * Returns { runtime: { sqlDialect } | null, diagnostics }.
 */
export function loadAndValidateRuntimeBindings(bindingPath) {
  const diagnostics = [];
  let sqlDialect = null;
  let declaredIn = null;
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
    const declared = doc.sqlDialect ?? doc.runtime?.sqlDialect ?? null;
    if (declared === null) continue;
    if (!SQL_DIALECTS.includes(declared)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_RUNTIME_INVALID_SQL_DIALECT',
        file,
        message: `sqlDialect must be one of ${SQL_DIALECTS.join(' | ')}, got "${declared}"`,
      });
      continue;
    }
    if (sqlDialect !== null && sqlDialect !== declared) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_RUNTIME_CONFLICTING_SQL_DIALECT',
        file,
        message: `sqlDialect "${declared}" conflicts with "${sqlDialect}" declared in ${declaredIn}`,
      });
      continue;
    }
    sqlDialect = declared;
    declaredIn = file;
  }
  return { runtime: sqlDialect ? { sqlDialect } : null, diagnostics };
}
