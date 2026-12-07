// Provenance anchor reconciliation and Onion Architecture DIP boundary checks (#19).
import { readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { collectFiles } from './files.mjs';

function collectAnchorIdsFromFiles(files, pattern) {
  const ids = new Set();
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(pattern)) ids.add(m[1]);
  }
  return ids;
}

function reconcileHandwrittenClozeFile(rootDir, f, errors, clozeSlots) {
  const text = readFileSync(f, 'utf8');
  const startMatches = [...text.matchAll(/^\s*\/\/\s*@cloze:start\(([^)]+)\)\s*$/gmu)];
  const endMatches = [...text.matchAll(/^\s*\/\/\s*@cloze:end\(([^)]+)\)\s*$/gmu)];
  const starts = startMatches.map(m => m[1].trim());
  const ends = endMatches.map(m => m[1].trim());
  if (starts.length !== ends.length) {
    errors.push(`unbalanced @cloze markers in ${relative(rootDir, f)}`);
  }
  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i] !== ends[i]) {
      errors.push(`mismatched @cloze marker pair "${starts[i]}" vs "${ends[i]}" in ${relative(rootDir, f)}`);
    } else {
      const slotBody = text.slice(startMatches[i].index, endMatches[i].index + endMatches[i][0].length);
      clozeSlots.push({
        slotId: starts[i],
        file: relative(rootDir, f).split(sep).join('/'),
        unimplemented: slotBody.includes('CLOZE_NOT_IMPLEMENTED'),
      });
    }
  }
}

export function reconcileV2Provenance(rootDir, canonicalV2 = null) {
  const scaffoldFiles = [
    ...collectFiles(join(rootDir, 'generated-scaffold/ts'), '.ts'),
    ...collectFiles(join(rootDir, 'generated-scaffold/scala'), '.scala'),
  ];
  const testFiles = [
    ...collectFiles(join(rootDir, 'generated-tests/ts'), '.ts'),
    ...collectFiles(join(rootDir, 'generated-tests/scala'), '.scala'),
  ];
  const handwrittenFiles = [
    ...collectFiles(join(rootDir, 'handwritten'), '.ts'),
    ...collectFiles(join(rootDir, 'handwritten'), '.scala'),
  ];

  const provenanceIds = collectAnchorIdsFromFiles(scaffoldFiles, /@ProvenanceId\(([^)]+)\)/gu);
  const specAnchors = collectAnchorIdsFromFiles(testFiles, /@CoArisingSpec\(id="([^"]+)"/gu);

  const errors = [];
  const clozeSlots = [];
  for (const f of handwrittenFiles) {
    reconcileHandwrittenClozeFile(rootDir, f, errors, clozeSlots);
  }

  for (const beh of canonicalV2?.behaviors ?? []) {
    for (const rule of beh.rules) {
      if (!specAnchors.has(rule.id)) {
        errors.push(`missing locked @CoArisingSpec anchor for rule [${rule.id}] on ${beh.target}`);
      }
    }
  }

  return {
    passed: errors.length === 0,
    errors,
    provenanceIdCount: provenanceIds.size,
    specAnchorCount: specAnchors.size,
    clozeSlots,
  };
}

export function checkOnionDipBoundaries(rootDir) {
  const absRoot = resolve(rootDir);
  const violations = [];
  const checkedFiles = [];

  const checkFile = (absFile, layer, rules) => {
    const rel = relative(absRoot, absFile).split(sep).join('/');
    checkedFiles.push({ file: rel, layer });
    const lines = readFileSync(absFile, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      for (const r of rules) {
        if (r.re.test(trimmed)) {
          violations.push({
            file: rel,
            line: i + 1,
            layer,
            rule: r.id,
            message: `${r.id}: ${layer} file "${rel}:${i + 1}" violates Onion DIP (${r.reason})`,
          });
        }
      }
    }
  };

  const tsDomainRules = [
    { id: 'ONION_DOMAIN_NO_OUTER_TS', re: /\bfrom\s+["'][^"']*(?:\/(?:application|interfaces|infrastructure|modules|handwritten)\/|node:http)/u, reason: 'domain must never depend on application/interfaces/infrastructure/modules/http' },
  ];
  const tsAppRules = [
    { id: 'ONION_APP_NO_OUTER_TS', re: /\bfrom\s+["'][^"']*(?:\/(?:interfaces|infrastructure|modules|handwritten)\/|node:http)/u, reason: 'application must never depend on interfaces/infrastructure/modules/http' },
  ];
  const tsIfRules = [
    { id: 'ONION_INTERFACES_NO_INFRA_TS', re: /\bfrom\s+["'][^"']*\/(?:infrastructure|modules|handwritten)\//u, reason: 'interfaces must never depend on infrastructure/modules' },
  ];
  const tsInfraRules = [
    { id: 'ONION_INFRA_NO_INTERFACES_TS', re: /\bfrom\s+["'][^"']*\/(?:interfaces|modules|handwritten)\//u, reason: 'infrastructure must never depend on interfaces/modules' },
  ];

  for (const absFile of collectFiles(join(absRoot, 'generated-scaffold/ts'), '.ts')) {
    const rel = relative(absRoot, absFile).split(sep).join('/');
    if (rel.startsWith('generated-scaffold/ts/domain/') || /^generated-scaffold\/ts\/(?:exact|types|[^/]+\.behavior)\.ts$/u.test(rel)) {
      checkFile(absFile, 'domain', tsDomainRules);
    } else if (rel.startsWith('generated-scaffold/ts/application/') || /^generated-scaffold\/ts\/[^/]+\.port\.ts$/u.test(rel)) {
      checkFile(absFile, 'application', tsAppRules);
    } else if (rel.startsWith('generated-scaffold/ts/interfaces/')) {
      checkFile(absFile, 'interfaces', tsIfRules);
    } else if (rel.startsWith('generated-scaffold/ts/infrastructure/')) {
      checkFile(absFile, 'infrastructure', tsInfraRules);
    }
  }

  const scDomainRules = [
    { id: 'ONION_DOMAIN_NO_OUTER_SCALA', re: /^import\s+(?:play\.|akka\.|[^\s]+\.(?:application|interfaces|infrastructure|modules)\.)/u, reason: 'Scala domain must remain 100% pure with zero framework or outer-layer imports' },
  ];
  const scAppRules = [
    { id: 'ONION_APP_NO_OUTER_SCALA', re: /^import\s+(?:play\.|[^\s]+\.(?:interfaces|infrastructure|modules)\.)/u, reason: 'Scala application layer must never import interfaces/infrastructure/modules/play' },
  ];
  const scIfRules = [
    { id: 'ONION_INTERFACES_NO_INFRA_SCALA', re: /^import\s+[^\s]+\.(?:infrastructure|modules)\./u, reason: 'Scala interfaces layer must never import infrastructure/modules' },
  ];
  const scInfraRules = [
    { id: 'ONION_INFRA_NO_INTERFACES_SCALA', re: /^import\s+[^\s]+\.(?:interfaces(?!\.api\.ApiAcknowledgements\b)|modules)\./u, reason: 'Scala infrastructure layer must never import interfaces/modules' },
  ];

  for (const absFile of collectFiles(join(absRoot, 'generated-scaffold/scala'), '.scala')) {
    const rel = relative(absRoot, absFile).split(sep).join('/');
    if (rel.includes('/domain/') || /(?:DomainTypes|Behavior)\.scala$/u.test(rel)) {
      checkFile(absFile, 'domain', scDomainRules);
    } else if (rel.includes('/application/') || /Port\.scala$/u.test(rel)) {
      checkFile(absFile, 'application', scAppRules);
    } else if (rel.includes('/interfaces/')) {
      checkFile(absFile, 'interfaces', scIfRules);
    } else if (rel.includes('/infrastructure/')) {
      checkFile(absFile, 'infrastructure', scInfraRules);
    }
  }

  return {
    passed: violations.length === 0,
    checkedCount: checkedFiles.length,
    violations,
  };
}
