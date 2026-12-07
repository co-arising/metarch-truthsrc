#!/usr/bin/env node
// Layer 4 Static Check for generated/handwritten Scala (#14):
// Zero-dependency Magic-Literal & Duplicate-String Guard
// (Checkstyle MagicNumber / MultipleStringLiterals, Sonar S109 / S1192, Clean Code G25).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_TRIVIAL_NUMBERS = new Set(['0', '1', '-1', '2', '100', '0L', '1L']);
const DEFAULT_IGNORE_DIRS = new Set(['target', 'node_modules', '.git', 'project']);
const STRING_LITERAL_RE = /"((?:\\.|[^"\\]){2,})"/gu;
const NUMBER_LITERAL_RE = /(?<![A-Za-z0-9_."'])(-?\d+(?:\.\d+)?[LlDdFf]?)(?![A-Za-z0-9_."'])/gu;
const CONST_DECL_RE = /^\s*(?:private\s+|protected\s+)?(?:final\s+)?val\s+[A-Za-z0-9_]+\s*(?::[^=]+)?=/u;

function stripCommentsAndAnnotations(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('package ') || trimmed.startsWith('import ') || trimmed.startsWith('@')) {
    return '';
  }
  const idx = line.indexOf('//');
  return idx >= 0 ? line.slice(0, idx) : line;
}

function walkScalaFiles(rootDir, relOrAbsDir, ignorePaths, out) {
  const absDir = resolve(rootDir, relOrAbsDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (DEFAULT_IGNORE_DIRS.has(entry.name)) continue;
    const full = join(absDir, entry.name);
    const rel = relative(rootDir, full).replaceAll('\\', '/');
    if (ignorePaths.some(p => rel.includes(p))) continue;
    if (entry.isDirectory()) {
      walkScalaFiles(rootDir, full, ignorePaths, out);
    } else if (entry.isFile() && entry.name.endsWith('.scala')) {
      out.push({ rel, full });
    }
  }
}

function recordOccurrence(map, literal, file, line) {
  if (!map.has(literal)) map.set(literal, { literal, files: new Set(), occurrences: [] });
  const entry = map.get(literal);
  entry.files.add(file);
  entry.occurrences.push({ file, line });
}

function loadAllowlist(allowFile) {
  if (!allowFile || !existsSync(allowFile)) {
    return { allowedStrings: new Set(), allowedNumbers: new Set(), ignorePaths: [] };
  }
  const raw = JSON.parse(readFileSync(allowFile, 'utf8'));
  return {
    allowedStrings: new Set((raw.allowedStrings ?? []).map(String)),
    allowedNumbers: new Set((raw.allowedNumbers ?? []).map(String)),
    ignorePaths: (raw.ignorePaths ?? []).map(String),
  };
}

export function scanScalaMagicLiterals(rootDir, {
  dirs = ['app', 'handwritten', 'generated', 'generated-scaffold/scala'],
  allowFile = null,
  minStringFiles = 2,
  minStringUses = 3,
  minNumberUses = 3,
} = {}) {
  const absRoot = resolve(rootDir);
  const allow = loadAllowlist(allowFile ? resolve(allowFile) : null);
  const files = [];
  for (const d of dirs) walkScalaFiles(absRoot, d, allow.ignorePaths, files);

  const stringMap = new Map();
  const numberMap = new Map();

  for (const { rel, full } of files) {
    const lines = readFileSync(full, 'utf8').split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      const code = stripCommentsAndAnnotations(lines[i]);
      if (!code || CONST_DECL_RE.test(code)) continue;
      for (const m of code.matchAll(STRING_LITERAL_RE)) {
        const val = m[1];
        if (!allow.allowedStrings.has(val)) recordOccurrence(stringMap, val, rel, i + 1);
      }
      const noStrings = code.replace(STRING_LITERAL_RE, '""');
      for (const m of noStrings.matchAll(NUMBER_LITERAL_RE)) {
        const num = m[1];
        if (!DEFAULT_TRIVIAL_NUMBERS.has(num) && !allow.allowedNumbers.has(num)) {
          recordOccurrence(numberMap, num, rel, i + 1);
        }
      }
    }
  }

  const duplicateStrings = [...stringMap.values()]
    .filter(e => e.files.size >= minStringFiles || e.occurrences.length >= minStringUses)
    .map(e => ({ literal: e.literal, fileCount: e.files.size, count: e.occurrences.length, locations: e.occurrences.slice(0, 10) }))
    .sort((a, b) => b.count - a.count || a.literal.localeCompare(b.literal));

  const repeatedNumbers = [...numberMap.values()]
    .filter(e => e.occurrences.length >= minNumberUses)
    .map(e => ({ literal: e.literal, fileCount: e.files.size, count: e.occurrences.length, locations: e.occurrences.slice(0, 10) }))
    .sort((a, b) => b.count - a.count || a.literal.localeCompare(b.literal));

  return {
    schemaVersion: 'co-arising.magic-literals-gate/v1',
    passed: duplicateStrings.length === 0 && repeatedNumbers.length === 0,
    filesChecked: files.length,
    duplicateStrings,
    repeatedNumbers,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const allowIdx = args.indexOf('--allow');
  const dirsIdx = args.indexOf('--dirs');
  const rootDir = rootIdx >= 0 && args[rootIdx + 1] ? resolve(args[rootIdx + 1]) : process.cwd();
  const allowFile = allowIdx >= 0 && args[allowIdx + 1] ? resolve(args[allowIdx + 1]) : null;
  const dirs = dirsIdx >= 0 && args[dirsIdx + 1] ? args[dirsIdx + 1].split(',').map(s => s.trim()).filter(Boolean) : undefined;
  const res = scanScalaMagicLiterals(rootDir, { allowFile, ...(dirs ? { dirs } : {}) });
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`magic-literals: files=${res.filesChecked}, duplicateStrings=${res.duplicateStrings.length}, repeatedNumbers=${res.repeatedNumbers.length}, passed=${res.passed}\n`);
  }
  if (!res.passed && !args.includes('--warn-only')) process.exit(1);
}
