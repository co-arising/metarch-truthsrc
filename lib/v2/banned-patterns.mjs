// Explicit Banned-Patterns List & Unified Gate (#25).
// Single source of truth for non-negotiable architectural bans in generated/handwritten Scala:
//   1. single-http-adapter           — forbid legacy/duplicate HTTP routers beside Play controllers
//   2. no-unimplemented-outside-manual — forbid `???` placeholders outside @cloze / MANUAL zones
//   3. no-db-access-in-domain        — forbid direct JDBC/Slick/Mongo/Play-DB access in domain layer
//   4. no-throw-or-require-in-domain-app — forbid `throw` and `require(` in pure domain/application layers
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export const BANNED_PATTERNS_CATALOG = Object.freeze([
  {
    id: 'banned/single-http-adapter',
    layers: ['interfaces', 'modules', 'all'],
    description: 'Only one HTTP adapter (Play controllers -> pure story cores) is permitted; duplicate routers/bridges are forbidden.',
    remediation: 'Route all HTTP endpoints through generated Play controllers + EndpointAuthz.decide instead of adding a second router.',
  },
  {
    id: 'banned/no-unimplemented-outside-manual',
    layers: ['domain', 'application', 'interfaces', 'infrastructure', 'modules'],
    description: 'Unimplemented Scala `???` stubs are forbidden outside explicit @cloze or MANUAL blocks.',
    remediation: 'Implement the method deterministically or place manual business logic strictly inside an @cloze / MANUAL zone.',
  },
  {
    id: 'banned/no-db-access-in-domain',
    layers: ['domain'],
    description: 'Domain layer must remain pure and never import or call JDBC, Slick, Mongo, Hikari, or Play DB APIs.',
    remediation: 'Move persistence behind an infrastructure repository/projection adapter and keep domain pure.',
  },
  {
    id: 'banned/no-throw-or-require-in-domain-app',
    layers: ['domain', 'application'],
    description: 'Domain and application layers must express rejections via typed Either/Left instead of throw or require().',
    remediation: 'Return Left(RejectionCode) / typed error values instead of throwing exceptions or calling require().',
  },
]);

const DUPLICATE_ROUTER_RE = /\b(?:PlayHttpBridge|OnionBootstrap|provideHttpRouter)\b|interfaces[./]http[./]HttpRouter\b/u;
const DOMAIN_DB_RE = /\b(?:java\.sql|javax\.sql|play\.api\.db|org\.mongodb|com\.zaxxer\.hikari|slick\.jdbc|JdbcProjection)\b/u;
const THROW_OR_REQUIRE_RE = /\bthrow\s+(?:new\s+)?[A-Za-z0-9_.]|\brequire\s*\(/u;
const TRIPLE_Q_RE = /\?\?\?/u;
const MANUAL_START_RE = /@cloze:start\b|MANUAL:START\b|BEGIN\s+MANUAL\b/u;
const MANUAL_END_RE = /@cloze:end\b|MANUAL:END\b|END\s+MANUAL\b/u;

export function detectScalaLayer(filePath) {
  const norm = String(filePath).replaceAll('\\', '/');
  if (/(?:^|\/)domain\//u.test(norm)) return 'domain';
  if (/(?:^|\/)application\//u.test(norm)) return 'application';
  if (/(?:^|\/)interfaces\//u.test(norm)) return 'interfaces';
  if (/(?:^|\/)infrastructure\//u.test(norm)) return 'infrastructure';
  if (/(?:^|\/)modules\//u.test(norm)) return 'modules';
  return 'other';
}

function stripLineComment(line) {
  const idx = line.indexOf('//');
  return idx >= 0 ? line.slice(0, idx) : line;
}

function checkCodeLineBannedPatterns(code, lineNo, { filePath, layer, inManualZone, strictPurity }) {
  const found = [];
  if (DUPLICATE_ROUTER_RE.test(code)) {
    found.push({
      file: filePath,
      line: lineNo,
      layer,
      rule: 'banned/single-http-adapter',
      severity: 'error',
      excerpt: code.trim().slice(0, 120),
    });
  }
  if (!inManualZone && TRIPLE_Q_RE.test(code)) {
    found.push({
      file: filePath,
      line: lineNo,
      layer,
      rule: 'banned/no-unimplemented-outside-manual',
      severity: 'error',
      excerpt: code.trim().slice(0, 120),
    });
  }
  if (layer === 'domain' && DOMAIN_DB_RE.test(code)) {
    found.push({
      file: filePath,
      line: lineNo,
      layer,
      rule: 'banned/no-db-access-in-domain',
      severity: 'error',
      excerpt: code.trim().slice(0, 120),
    });
  }
  if ((layer === 'domain' || layer === 'application') && THROW_OR_REQUIRE_RE.test(code)) {
    found.push({
      file: filePath,
      line: lineNo,
      layer,
      rule: 'banned/no-throw-or-require-in-domain-app',
      severity: strictPurity ? 'error' : 'warning',
      excerpt: code.trim().slice(0, 120),
    });
  }
  return found;
}

export function scanScalaFileForBannedPatterns(filePath, sourceText, { strictPurity = true } = {}) {
  const layer = detectScalaLayer(filePath);
  const lines = String(sourceText ?? '').split(/\r?\n/u);
  const findings = [];
  let inManualZone = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (MANUAL_START_RE.test(raw)) {
      inManualZone = true;
      continue;
    }
    if (MANUAL_END_RE.test(raw)) {
      inManualZone = false;
      continue;
    }
    const code = stripLineComment(raw);
    if (!code.trim()) continue;
    findings.push(...checkCodeLineBannedPatterns(code, i + 1, { filePath, layer, inManualZone, strictPurity }));
  }
  return findings;
}

function walkScalaFiles(rootDir, curDir, out) {
  if (!existsSync(curDir)) return;
  for (const entry of readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'target' || entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = join(curDir, entry.name);
    if (entry.isDirectory()) {
      walkScalaFiles(rootDir, full, out);
    } else if (entry.isFile() && entry.name.endsWith('.scala')) {
      out.push(relative(rootDir, full).replaceAll('\\', '/'));
    }
  }
}

export function auditScalaBannedPatterns(rootDir, { strictPurity = true, dirs = ['app', 'handwritten', 'generated'] } = {}) {
  const absRoot = resolve(rootDir);
  const files = [];
  for (const d of dirs) walkScalaFiles(absRoot, join(absRoot, d), files);
  const findings = [];
  for (const rel of files) {
    const text = readFileSync(join(absRoot, rel), 'utf8');
    findings.push(...scanScalaFileForBannedPatterns(rel, text, { strictPurity }));
  }
  const errors = findings.filter(f => f.severity === 'error');
  const warnings = findings.filter(f => f.severity === 'warning');
  return {
    schemaVersion: 'co-arising.banned-patterns-gate/v1',
    passed: errors.length === 0,
    filesChecked: files.length,
    catalogSize: BANNED_PATTERNS_CATALOG.length,
    errors,
    warnings,
    findings,
  };
}
