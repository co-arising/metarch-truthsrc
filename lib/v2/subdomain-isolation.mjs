// Subdomain package isolation configuration, normalization, and cross-subdomain import gate (Issue #27).
//
// Enables a single set of four quadrants (`generated-scaffold/`, `generated-tests/`,
// `handwritten/scala/`, `handwritten/test/`) hosting multiple subdomains isolated by
// logical package namespace (`<rootPkg>.<subdomain>.{domain,application,infrastructure,interfaces}`).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

function collectFilesByExt(dir, ext, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesByExt(full, ext, out);
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

const PACKAGE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/u;
const FORBIDDEN_CROSS_SUBDOMAIN_SEGMENTS = new Set(['domain', 'infrastructure', 'modules']);
const DEFAULT_ALLOWED_CONTRACT_SEGMENTS = new Set(['events', 'ports', 'contracts', 'api']);

export function slugifySubdomainPackageSegment(rawName) {
  const cleaned = String(rawName ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/gu, '_')
    .replace(/^_+|_+$/gu, '');
  if (!cleaned) return 'core';
  return /^[0-9]/u.test(cleaned) ? `sub_${cleaned}` : cleaned;
}

export function deriveSubdomainPackageName(basePackage, subdomainName, explicitPackage = null) {
  if (explicitPackage) {
    const trimmed = String(explicitPackage).trim();
    if (!PACKAGE_RE.test(trimmed)) {
      throw new Error(`V2_SUBDOMAIN_ISOLATION_INVALID: invalid packageName "${trimmed}" for subdomain "${subdomainName}"`);
    }
    return trimmed;
  }
  const base = String(basePackage ?? 'example.v2').trim();
  if (!PACKAGE_RE.test(base)) {
    throw new Error(`V2_SUBDOMAIN_ISOLATION_INVALID: invalid base packageName "${base}"`);
  }
  const seg = slugifySubdomainPackageSegment(subdomainName);
  return `${base}.${seg}`;
}

export function deriveDeterministicSerializerId(packageName) {
  const digest = createHash('sha256').update(String(packageName)).digest();
  const offset = digest.readUInt32BE(0) % 700000;
  return 741001 + offset;
}

function normalizeDeclaredSubdomain(entry, basePackage, absRoot, idx) {
  if (typeof entry === 'string') {
    const raw = entry.trim();
    if (!raw) throw new Error(`V2_SUBDOMAIN_ISOLATION_INVALID: empty subdomain entry at index ${idx}`);
    const name = raw.split('/').filter(Boolean).pop() || raw;
    return {
      name,
      truthRoot: resolve(absRoot, raw),
      packageName: deriveSubdomainPackageName(basePackage, name),
      hasHandwrittenTests: null,
    };
  }
  if (!entry || typeof entry !== 'object') {
    throw new Error(`V2_SUBDOMAIN_ISOLATION_INVALID: invalid subdomain entry at index ${idx}`);
  }
  const name = String(entry.name ?? entry.subdomain ?? entry.context ?? '').trim();
  if (!name) {
    throw new Error(`V2_SUBDOMAIN_ISOLATION_INVALID: subdomain entry at index ${idx} is missing "name"`);
  }
  const truthRel = entry.truthRoot ?? entry.truth ?? `truth/${name}`;
  return {
    name,
    truthRoot: resolve(absRoot, String(truthRel)),
    packageName: deriveSubdomainPackageName(basePackage, name, entry.packageName ?? entry.package ?? null),
    hasHandwrittenTests: typeof entry.hasHandwrittenTests === 'boolean' ? entry.hasHandwrittenTests : null,
  };
}

function validateUniqueSubdomains(subdomains) {
  const seenNames = new Set();
  const seenPkgs = [];
  for (const sub of subdomains) {
    if (seenNames.has(sub.name)) {
      throw new Error(`V2_SUBDOMAIN_ISOLATION_INVALID: duplicate subdomain name "${sub.name}"`);
    }
    seenNames.add(sub.name);
    for (const prev of seenPkgs) {
      if (prev.packageName === sub.packageName) {
        throw new Error(
          `V2_SUBDOMAIN_ISOLATION_INVALID: subdomains "${prev.name}" and "${sub.name}" collide on packageName "${sub.packageName}"`,
        );
      }
      if (sub.packageName.startsWith(`${prev.packageName}.`) || prev.packageName.startsWith(`${sub.packageName}.`)) {
        throw new Error(
          `V2_SUBDOMAIN_ISOLATION_INVALID: overlapping package prefixes "${prev.packageName}" (${prev.name}) and "${sub.packageName}" (${sub.name})`,
        );
      }
    }
    seenPkgs.push(sub);
  }
}

export function resolveSubdomainIsolationConfig(config, absRoot) {
  if (!config || typeof config !== 'object') return null;
  const rawSubs = Array.isArray(config.subdomains) ? config.subdomains : [];
  const enabled = config.packageIsolation === 'subdomain'
    || config.packageIsolation === true
    || rawSubs.length > 0;
  if (!enabled) return null;
  if (rawSubs.length === 0) {
    throw new Error('V2_SUBDOMAIN_ISOLATION_INVALID: packageIsolation="subdomain" requires a non-empty "subdomains" array in truthsrc.v2.json');
  }
  const basePackage = String(config.packageName ?? 'example.v2').trim();
  const subdomains = rawSubs.map((entry, idx) => normalizeDeclaredSubdomain(entry, basePackage, absRoot, idx));
  validateUniqueSubdomains(subdomains);
  const rootBuild = config.rootBuild === true
    || config.buildSbtMode === 'omit'
    || config.buildSbtMode === 'shim';
  const buildSbtMode = config.buildSbtMode ?? (config.rootBuild ? 'omit' : 'standard');
  return {
    enabled: true,
    basePackage,
    rootBuild,
    buildSbtMode,
    domainMapPath: config.domainMap ? resolve(absRoot, String(config.domainMap)) : null,
    subdomains,
  };
}

export function buildAllowedCrossSubdomainRules(subdomains, domainMap = null) {
  const pkgByName = new Map(subdomains.map(s => [s.name, s.packageName]));
  const allowed = [];
  const rawIntegrations = domainMap?.integrations ?? domainMap?.contextMap ?? [];
  for (const rel of rawIntegrations) {
    const upstream = rel.upstreamSubdomain ?? rel.upstream ?? rel.from ?? rel.producer;
    const downstream = rel.downstreamSubdomain ?? rel.downstream ?? rel.to ?? rel.consumer;
    if (!upstream || !downstream || upstream === downstream) continue;
    const upstreamPkg = pkgByName.get(upstream);
    const downstreamPkg = pkgByName.get(downstream);
    if (!upstreamPkg || !downstreamPkg) continue;
    const customAllowed = Array.isArray(rel.allowedPackages)
      ? rel.allowedPackages.map(String)
      : [
          `${upstreamPkg}.application.ports`,
          `${upstreamPkg}.application.events`,
          `${upstreamPkg}.contracts`,
          `${upstreamPkg}.api`,
        ];
    allowed.push({
      id: rel.id ?? `${upstream}-to-${downstream}`,
      fromSubdomain: downstream,
      toSubdomain: upstream,
      allowedPrefixes: [...new Set(customAllowed)],
    });
  }
  return allowed;
}

export function buildSubdomainIsolationMetadata({ basePackage, subdomains, domainMap = null, buildSbtMode = 'standard' }) {
  validateUniqueSubdomains(subdomains);
  const allowedCrossSubdomain = buildAllowedCrossSubdomainRules(subdomains, domainMap);
  return {
    enabled: true,
    strategy: 'single-quadrant-package-isolation',
    basePackage,
    buildSbtMode,
    subdomains: subdomains.map(s => ({
      name: s.name,
      packageName: s.packageName,
      hasHandwrittenTests: s.hasHandwrittenTests ?? null,
    })),
    allowedCrossSubdomain,
  };
}

function readRootConfigIfPresent(absRoot) {
  const cfgPath = join(absRoot, 'truthsrc.v2.json');
  if (!existsSync(cfgPath)) return null;
  try {
    return JSON.parse(readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    throw new Error(`V2_SUBDOMAIN_ISOLATION_INVALID: malformed JSON in ${cfgPath}: ${err.message}`, { cause: err });
  }
}

function resolveIsolationSpecForGate(absRoot, canonicalV2, explicitIsolation) {
  if (explicitIsolation?.enabled && Array.isArray(explicitIsolation.subdomains)) {
    return explicitIsolation;
  }
  if (canonicalV2?.subdomainIsolation?.enabled && Array.isArray(canonicalV2.subdomainIsolation.subdomains)) {
    return canonicalV2.subdomainIsolation;
  }
  const cfg = readRootConfigIfPresent(absRoot);
  const fromCfg = resolveSubdomainIsolationConfig(cfg, absRoot);
  if (!fromCfg) return null;
  return buildSubdomainIsolationMetadata({
    basePackage: fromCfg.basePackage,
    subdomains: fromCfg.subdomains,
    buildSbtMode: fromCfg.buildSbtMode,
  });
}

function detectFileOwnerSubdomain(scalaText, subdomains) {
  const pkgMatch = scalaText.match(/^\s*package\s+([a-z][a-z0-9_.]*)/mu);
  if (!pkgMatch) return null;
  const declaredPkg = pkgMatch[1];
  for (const sub of subdomains) {
    if (declaredPkg === sub.packageName || declaredPkg.startsWith(`${sub.packageName}.`)) {
      return { subdomain: sub, declaredPkg };
    }
  }
  return null;
}

function isTargetReferenceAllowed(fromSub, targetSub, importedPath, allowedRules) {
  const suffix = importedPath.slice(targetSub.packageName.length + 1);
  const firstSeg = suffix.split('.')[0];
  if (FORBIDDEN_CROSS_SUBDOMAIN_SEGMENTS.has(firstSeg)) return false;
  for (const rule of allowedRules) {
    if (rule.fromSubdomain !== fromSub.name || rule.toSubdomain !== targetSub.name) continue;
    for (const prefix of rule.allowedPrefixes) {
      if (importedPath === prefix || importedPath.startsWith(`${prefix}.`)) {
        return true;
      }
    }
  }
  return false;
}

function extractScalaReferencesOnLine(trimmed, targetPkg) {
  const refs = [];
  const escaped = targetPkg.replaceAll('.', '\\.');
  const importRe = new RegExp(`^import\\s+(?:_root_\\.)?(${escaped}(?:\\.[A-Za-z0-9_.*{},\\s]+)?)$`, 'u');
  const imp = trimmed.match(importRe);
  if (imp) {
    refs.push({ kind: 'import', target: imp[1].replace(/\s+/gu, ' ').trim() });
    return refs;
  }
  const fqnRe = new RegExp(`\\b(${escaped}\\.[A-Za-z0-9_.]+)`, 'gu');
  for (const m of trimmed.matchAll(fqnRe)) {
    refs.push({ kind: 'qualified-ref', target: m[1] });
  }
  return refs;
}

function scanScalaFileForIsolation(absFile, absRoot, subdomains, allowedRules, violations) {
  const text = readFileSync(absFile, 'utf8');
  const owner = detectFileOwnerSubdomain(text, subdomains);
  if (!owner) return false;
  const rel = relative(absRoot, absFile).split(sep).join('/');
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('package ')) {
      continue;
    }
    for (const other of subdomains) {
      if (other.name === owner.subdomain.name) continue;
      if (!trimmed.includes(other.packageName)) continue;
      const refs = extractScalaReferencesOnLine(trimmed, other.packageName);
      for (const ref of refs) {
        if (isTargetReferenceAllowed(owner.subdomain, other, ref.target, allowedRules)) continue;
        violations.push({
          file: rel,
          line: i + 1,
          rule: 'V2_SUBDOMAIN_PACKAGE_ISOLATION_VIOLATION',
          fromSubdomain: owner.subdomain.name,
          toSubdomain: other.name,
          kind: ref.kind,
          target: ref.target,
          message: `V2_SUBDOMAIN_PACKAGE_ISOLATION_VIOLATION: subdomain "${owner.subdomain.name}" (${rel}:${i + 1}) directly references "${other.name}" via ${ref.kind} "${ref.target}"; cross-subdomain coupling must go through declared domain-map ports/events`,
        });
      }
    }
  }
  return true;
}

/**
 * Verify that no subdomain directly imports or references another subdomain's internal
 * packages across both `generated-scaffold/scala` and `handwritten/scala`.
 * Root composition packages (`<basePkg>.modules.*`, `controllers.*`) are outside subdomain
 * prefixes and are permitted to wire subdomain entrypoints.
 */
export function checkSubdomainPackageIsolation(rootDir, { canonicalV2 = null, isolation = null } = {}) {
  const absRoot = resolve(rootDir);
  const spec = resolveIsolationSpecForGate(absRoot, canonicalV2, isolation);
  if (!spec || (spec.subdomains?.length ?? 0) < 2) {
    return {
      enabled: false,
      passed: true,
      checkedCount: 0,
      subdomains: spec?.subdomains?.map(s => s.name) ?? [],
      violations: [],
    };
  }

  const scalaFiles = [
    ...collectFilesByExt(join(absRoot, 'generated-scaffold/scala'), '.scala'),
    ...collectFilesByExt(join(absRoot, 'handwritten/scala'), '.scala'),
  ];
  const allowedRules = spec.allowedCrossSubdomain ?? [];
  const violations = [];
  let checkedCount = 0;

  for (const absFile of scalaFiles) {
    if (scanScalaFileForIsolation(absFile, absRoot, spec.subdomains, allowedRules, violations)) {
      checkedCount += 1;
    }
  }

  return {
    enabled: true,
    passed: violations.length === 0,
    checkedCount,
    subdomains: spec.subdomains.map(s => ({ name: s.name, packageName: s.packageName })),
    allowedContractSegmentHints: [...DEFAULT_ALLOWED_CONTRACT_SEGMENTS],
    violations,
  };
}
