#!/usr/bin/env node
// Deterministic excuse-comment lint gate (#23).
// Fails on workaround-justifying comments ("暂时", "先绕过", "以后再说", "workaround",
// "hack for now", "fix later", bare unlinked TODO/FIXME) while allow-listing
// @knowledge annotations, @cloze / MANUAL TODO(intent), and issue-linked TODO #123.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_SCAN_DIRS = ['lib', 'generators', 'tools', 'bin', 'mcp'];
const DEFAULT_EXTENSIONS = new Set(['.mjs', '.js', '.ts', '.scala']);
const IGNORE_DIRS = new Set(['node_modules', '.git', 'target', 'cache', '_deprecated']);
const SELF_FILE_REL = 'tools/check-excuse-comments.mjs';

export const BANNED_EXCUSE_PATTERNS = [
  { id: 'excuse/zh-temporary', regex: /暂时|先绕过|以后再说|临时方案|先凑合/u, label: 'Chinese temporary/bypass excuse' },
  { id: 'excuse/en-workaround', regex: /\b(?:workaround|hack\s+for\s+now|fix\s+later|quick\s+hack|temporary\s+fix)\b/iu, label: 'English workaround/hack excuse' },
  { id: 'excuse/unlinked-todo', regex: /\b(?:TODO|FIXME)\b(?!\s*\(intent\)|\s*[:(-]?\s*#\d+)/u, label: 'bare TODO/FIXME without linked #issue or TODO(intent)' },
];

const ALLOWLIST_RE = /@knowledge\b|@cloze\b|TODO\s*\(intent\)/u;

function extractCommentText(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith('//')) return trimmed.slice(2).trim();
  if (trimmed.startsWith('/*')) return trimmed.slice(2).replace(/\*\/$/u, '').trim();
  if (trimmed.startsWith('*')) return trimmed.slice(1).trim();
  const inlineIdx = findTrailingLineComment(line);
  if (inlineIdx >= 0) return line.slice(inlineIdx + 2).trim();
  return null;
}

function findTrailingLineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length - 1; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') return i;
  }
  return -1;
}

export function scanSourceForExcuseComments(sourceText, filePath = '<inline>') {
  const violations = [];
  const lines = String(sourceText ?? '').split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const comment = extractCommentText(lines[i]);
    if (!comment || ALLOWLIST_RE.test(comment)) continue;
    for (const rule of BANNED_EXCUSE_PATTERNS) {
      if (rule.regex.test(comment)) {
        violations.push({
          file: filePath,
          line: i + 1,
          rule: rule.id,
          label: rule.label,
          excerpt: comment.slice(0, 120),
          remediation: 'Fix the root cause or encode a deterministic test/lint gate instead of justifying a workaround in comments.',
        });
        break;
      }
    }
  }
  return violations;
}

function walkScanFiles(rootDir, relDir, extensions, out) {
  const absDir = join(rootDir, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const rel = join(relDir, entry.name);
    if (entry.isDirectory()) {
      walkScanFiles(rootDir, rel, extensions, out);
    } else if (entry.isFile() && extensions.has(extname(entry.name))) {
      out.push(rel);
    }
  }
}

export function auditExcuseComments(rootDir, { dirs = DEFAULT_SCAN_DIRS, extensions = DEFAULT_EXTENSIONS } = {}) {
  const absRoot = resolve(rootDir);
  const files = [];
  for (const d of dirs) walkScanFiles(absRoot, d, extensions, files);
  const violations = [];
  for (const rel of files) {
    if (rel === SELF_FILE_REL) continue;
    const text = readFileSync(join(absRoot, rel), 'utf8');
    violations.push(...scanSourceForExcuseComments(text, rel));
  }
  return {
    schemaVersion: 'co-arising.excuse-comment-gate/v1',
    passed: violations.length === 0,
    filesChecked: files.length,
    violations,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const rootDir = rootIdx >= 0 && args[rootIdx + 1]
    ? resolve(args[rootIdx + 1])
    : resolve(fileURLToPath(new URL('..', import.meta.url)));
  const res = auditExcuseComments(rootDir);
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.passed) {
    process.stdout.write(`excuse-comment-gate ok: ${res.filesChecked} files checked, 0 violations.\n`);
  } else {
    for (const v of res.violations) {
      process.stderr.write(`${relative(rootDir, join(rootDir, v.file))}:${v.line} [${v.rule}] ${v.excerpt}\n`);
    }
    process.stderr.write(`excuse-comment-gate FAIL: ${res.violations.length} violation(s).\n`);
  }
  process.exit(res.passed ? 0 : 1);
}
