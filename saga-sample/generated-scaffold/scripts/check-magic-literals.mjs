#!/usr/bin/env node
// Managed Layer 4 Gate: Zero-dependency Magic-Literal & Duplicate-String Guard (#14).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_DIR, "../..");
const TRIVIAL_NUMBERS = new Set(["0", "1", "-1", "2", "100", "0L", "1L"]);
const IGNORE_DIRS = new Set(["target", "node_modules", ".git", "project"]);
const STRING_RE = /"((?:\\.|[^"\\]){2,})"/gu;
const NUMBER_RE = /(?<![A-Za-z0-9_."'])(-?\d+(?:\.\d+)?[LlDdFf]?)(?![A-Za-z0-9_."'])/gu;
const CONST_RE = /^\s*(?:private\s+|protected\s+)?(?:final\s+)?val\s+[A-Za-z0-9_]+\s*(?::[^=]+)?=/u;

function stripComment(line) {
  const t = line.trim();
  if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("package ") || t.startsWith("import ") || t.startsWith("@")) return "";
  const idx = line.indexOf("//");
  return idx >= 0 ? line.slice(0, idx) : line;
}

function walk(rootDir, dir, ignorePaths, out) {
  const abs = resolve(rootDir, dir);
  if (!existsSync(abs)) return;
  for (const e of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (IGNORE_DIRS.has(e.name)) continue;
    const full = join(abs, e.name);
    const rel = relative(rootDir, full).replaceAll("\\", "/");
    if (ignorePaths.some(p => rel.includes(p))) continue;
    if (e.isDirectory()) walk(rootDir, full, ignorePaths, out);
    else if (e.isFile() && e.name.endsWith(".scala")) out.push({ rel, full });
  }
}

function loadAllow(allowFile) {
  if (!allowFile || !existsSync(allowFile)) return { allowedStrings: new Set(), allowedNumbers: new Set(), ignorePaths: [] };
  const raw = JSON.parse(readFileSync(allowFile, "utf8"));
  return {
    allowedStrings: new Set((raw.allowedStrings ?? []).map(String)),
    allowedNumbers: new Set((raw.allowedNumbers ?? []).map(String)),
    ignorePaths: (raw.ignorePaths ?? []).map(String),
  };
}

const args = process.argv.slice(2);
const customAllow = join(PROJECT_ROOT, "governance", "magic-literals-allow.json");
const defaultAllow = join(SCRIPT_DIR, "magic-literals-allow.json");
const allow = loadAllow(existsSync(customAllow) ? customAllow : defaultAllow);
const dirs = args.includes("--include-generated") ? ["handwritten/scala", "generated-scaffold/scala"] : ["handwritten/scala"];
const files = [];
for (const d of dirs) walk(PROJECT_ROOT, d, allow.ignorePaths, files);

const strings = new Map();
const numbers = new Map();
const rec = (m, k, f, l) => { if (!m.has(k)) m.set(k, { files: new Set(), count: 0, loc: `${f}:${l}` }); const e = m.get(k); e.files.add(f); e.count += 1; };
for (const { rel, full } of files) {
  const lines = readFileSync(full, "utf8").split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const code = stripComment(lines[i]);
    if (!code || CONST_RE.test(code)) continue;
    for (const m of code.matchAll(STRING_RE)) if (!allow.allowedStrings.has(m[1])) rec(strings, m[1], rel, i + 1);
    const noStr = code.replace(STRING_RE, "\"\"");
    for (const m of noStr.matchAll(NUMBER_RE)) if (!TRIVIAL_NUMBERS.has(m[1]) && !allow.allowedNumbers.has(m[1])) rec(numbers, m[1], rel, i + 1);
  }
}
const dupStrings = [...strings.entries()].filter(([, v]) => v.files.size >= 2 || v.count >= 3);
const repNumbers = [...numbers.entries()].filter(([, v]) => v.count >= 3);
const passed = dupStrings.length === 0 && repNumbers.length === 0;
process.stdout.write(`magic-literals: files=${files.length}, duplicateStrings=${dupStrings.length}, repeatedNumbers=${repNumbers.length}, passed=${passed}\n`);
if (!passed && !args.includes("--warn-only")) process.exit(1);
