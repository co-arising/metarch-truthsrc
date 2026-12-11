#!/usr/bin/env node
// Managed Layer 5b Gate: Zero-dependency Scala Method Complexity & Params Guard (#14).
// Scope: enforces CCN <= 15 on domain/application/handwritten methods and params <= 5
// (excluding case classes, DI constructors, and AggregateStateController wiring).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MAX_CCN = 15;
const MAX_PARAMS = 5;
const BRANCH_RE = /\b(?:if|case|while|for|catch)\b|&&|\|\|/gu;
const DEF_RE = /^\s*(?:(?:override|private|protected|final|implicit)\s+)*def\s+([A-Za-z0-9_]+)(?:\[[^\]]+\])?\(([^)]*)\)/u;

function walk(root, cur, out) {
  if (!existsSync(cur)) return;
  for (const e of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name === "target" || e.name === "node_modules" || e.name === ".git") continue;
    const full = join(cur, e.name);
    if (e.isDirectory()) walk(root, full, out);
    else if (e.isFile() && e.name.endsWith(".scala")) out.push(relative(root, full).replaceAll("\\", "/"));
  }
}

function countTopLevelParams(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  let depth = 0;
  let count = 1;
  for (const ch of trimmed) {
    if (ch === "[" || ch === "(") depth += 1;
    else if (ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) count += 1;
  }
  return count;
}

const files = [];
for (const d of ["handwritten/scala", "generated-scaffold/scala"]) walk(PROJECT_ROOT, join(PROJECT_ROOT, d), files);
const scopedFiles = files.filter(f => f.startsWith("handwritten/") || f.includes("/domain/") || f.includes("/application/"));
const violations = [];
for (const rel of scopedFiles) {
  if (/AggregateStateController\.scala$/u.test(rel)) continue;
  const lines = readFileSync(join(PROJECT_ROOT, rel), "utf8").split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const m = DEF_RE.exec(lines[i]);
    if (!m) continue;
    const paramCount = countTopLevelParams(m[2]);
    if (paramCount > MAX_PARAMS) violations.push(`${rel}:${i + 1} def ${m[1]} has ${paramCount} params (max ${MAX_PARAMS})`);
    let depth = 0;
    let started = false;
    let ccn = 1;
    for (let j = i; j < lines.length; j += 1) {
      const line = lines[j];
      const code = line.includes("//") ? line.slice(0, line.indexOf("//")) : line;
      const matches = code.match(BRANCH_RE);
      if (matches) ccn += matches.length;
      for (const ch of code) {
        if (ch === "{") { depth += 1; started = true; }
        else if (ch === "}") depth -= 1;
      }
      if (started && depth <= 0) break;
      if (!started && j > i && /^\s*(?:def|val|object|class|trait)\b/u.test(code)) break;
    }
    if (ccn > MAX_CCN) violations.push(`${rel}:${i + 1} def ${m[1]} has CCN ${ccn} (max ${MAX_CCN})`);
  }
}
process.stdout.write(`scala-complexity: files=${scopedFiles.length}, violations=${violations.length}, passed=${violations.length === 0}\n`);
for (const v of violations.slice(0, 20)) process.stderr.write(`  - ${v}\n`);
if (violations.length > 0) process.exit(1);
