#!/usr/bin/env node
// Managed Layer 5a Gate: Explicit Banned-Patterns Catalog (#25).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DUPLICATE_ROUTER_RE = /\b(?:PlayHttpBridge|OnionBootstrap|provideHttpRouter)\b|interfaces[./]http[./]HttpRouter\b/u;
const DOMAIN_DB_RE = /\b(?:java\.sql|javax\.sql|play\.api\.db|org\.mongodb|com\.zaxxer\.hikari|slick\.jdbc|JdbcProjection)\b/u;
const THROW_OR_REQUIRE_RE = /\bthrow\s+(?:new\s+)?[A-Za-z0-9_.]|\brequire\s*\(/u;
const TRIPLE_Q_RE = /\?\?\?/u;
const MANUAL_START_RE = /@cloze:start\b|MANUAL:START\b|BEGIN\s+MANUAL\b/u;
const MANUAL_END_RE = /@cloze:end\b|MANUAL:END\b|END\s+MANUAL\b/u;

function layerOf(p) {
  if (/(?:^|\/)domain\//u.test(p)) return "domain";
  if (/(?:^|\/)application\//u.test(p)) return "application";
  return "other";
}

function walk(root, cur, out) {
  if (!existsSync(cur)) return;
  for (const e of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name === "target" || e.name === "node_modules" || e.name === ".git") continue;
    const full = join(cur, e.name);
    if (e.isDirectory()) walk(root, full, out);
    else if (e.isFile() && e.name.endsWith(".scala")) out.push(relative(root, full).replaceAll("\\", "/"));
  }
}

const files = [];
for (const d of ["generated-scaffold/scala", "handwritten/scala"]) walk(PROJECT_ROOT, join(PROJECT_ROOT, d), files);
const errors = [];
for (const rel of files) {
  const layer = layerOf(rel);
  const lines = readFileSync(join(PROJECT_ROOT, rel), "utf8").split(/\r?\n/u);
  let inManual = false;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (MANUAL_START_RE.test(raw)) { inManual = true; continue; }
    if (MANUAL_END_RE.test(raw)) { inManual = false; continue; }
    const idx = raw.indexOf("//");
    const code = (idx >= 0 ? raw.slice(0, idx) : raw).trim();
    if (!code) continue;
    if (DUPLICATE_ROUTER_RE.test(code)) errors.push(`${rel}:${i + 1} [banned/single-http-adapter]`);
    if (!inManual && TRIPLE_Q_RE.test(code)) errors.push(`${rel}:${i + 1} [banned/no-unimplemented-outside-manual]`);
    if (layer === "domain" && DOMAIN_DB_RE.test(code)) errors.push(`${rel}:${i + 1} [banned/no-db-access-in-domain]`);
    if ((layer === "domain" || layer === "application") && THROW_OR_REQUIRE_RE.test(code)) errors.push(`${rel}:${i + 1} [banned/no-throw-or-require-in-domain-app]`);
  }
}
process.stdout.write(`banned-patterns: files=${files.length}, errors=${errors.length}, passed=${errors.length === 0}\n`);
for (const e of errors.slice(0, 20)) process.stderr.write(`  - ${e}\n`);
if (errors.length > 0) process.exit(1);
