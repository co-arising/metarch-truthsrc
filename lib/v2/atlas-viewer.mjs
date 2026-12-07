// Unified self-contained offline HTML Atlas viewer for ALL Problem-Space & Solution-Space diagrams.
// Publication-grade visual ergonomics: Light/Dark theme switch, 3-level information density
// (Compact / Standard / Detailed), CJK-aware adaptive node sizing (zero ugly truncation),
// interactive Pan/Zoom/Fit-to-Screen SVG viewport, Spotlight neighbor highlighting,
// dedicated Sequence Diagram SVG renderer, Timeline-grouped sticky 2D Event Matrix,
// true 2D Stage x Release Story Map, nested Onion 5-Layer diagram, and 1-click SVG/Mermaid/CSV/CML export.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseStructuredDoc } from './yaml-parser.mjs';
import { auditSystemLineageV2 } from './system-lineage.mjs';
import { buildAtlasBundle, emitDiagramBundleFiles } from './diagrams.mjs';

const ATLAS_HTML_TEMPLATE = readFileSync(
  new URL('./atlas-viewer/_internal/atlas-template.html', import.meta.url),
  'utf8',
);

const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}

function sanitizeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/&/gu, '\\u0026')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
}

function sanitizeLocalPathsDeep(value) {
  if (typeof value === 'string') {
    return value.replace(/\/Users\/[^\s"'<>]+/gu, '[local-path-redacted]');
  }
  if (Array.isArray(value)) return value.map(sanitizeLocalPathsDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeLocalPathsDeep(v);
    return out;
  }
  return value;
}

export function renderAtlasHtml(bundle) {
  const safeBundle = sanitizeLocalPathsDeep(bundle);
  const embeddedJson = sanitizeJsonForScript(safeBundle);
  const pageTitle = escapeHtml(safeBundle.title || 'co-arising 2.0 Architecture Atlas');

  return ATLAS_HTML_TEMPLATE
    .replace('{{ATLAS_TITLE}}', () => pageTitle)
    .replace('{{ATLAS_BUNDLE_JSON}}', () => embeddedJson);
}

function loadAtlasCanonicals(canonicalFile, canonicalFiles) {
  if (Array.isArray(canonicalFiles) && canonicalFiles.length > 0) {
    return canonicalFiles.map(f => JSON.parse(readFileSync(resolve(f), 'utf8')));
  }
  if (canonicalFile) {
    return [JSON.parse(readFileSync(resolve(canonicalFile), 'utf8'))];
  }
  return [];
}

function loadAtlasDomainAndLineage(canonicals, domainMapFile) {
  const dmPath = domainMapFile ? resolve(domainMapFile) : null;
  const domainMap = dmPath ? parseStructuredDoc(readFileSync(dmPath, 'utf8'), dmPath) : null;
  const shouldAuditLineage = canonicals.length > 0 && (canonicals.length > 1 || Boolean(dmPath));
  const systemLineage = shouldAuditLineage
    ? auditSystemLineageV2({ canonicals, domainMapPath: dmPath, dbFile: ':memory:' })
    : null;
  return { domainMap, systemLineage };
}

/**
 * Generates the unified offline Atlas HTML viewer (and optional diagram bundle directory).
 */
export function exportAtlasV2({
  canonicalFile = null,
  canonicalFiles = null,
  domainMapFile = null,
  v1TreeDir = null,
  ingestJsonPath = null,
  outFile,
  outDir = null,
  title = null,
} = {}) {
  if (!outFile) throw new Error('atlas-v2 requires --out <atlas.html>');
  const canonicals = loadAtlasCanonicals(canonicalFile, canonicalFiles);
  const { domainMap, systemLineage } = loadAtlasDomainAndLineage(canonicals, domainMapFile);

  const bundle = buildAtlasBundle({
    canonicals: canonicals.length > 0 ? canonicals : null,
    systemLineage,
    domainMap,
    v1TreeDir,
    ingestJsonPath,
    title,
  });

  const html = renderAtlasHtml(bundle);
  if (/\/Users\//u.test(html)) {
    throw new Error('V2_ATLAS_PATH_LEAK: refusing to emit atlas HTML containing a local home path');
  }

  const absOut = resolve(outFile);
  mkdirSync(dirname(absOut), { recursive: true });
  writeFileSync(absOut, html, 'utf8');

  const emittedFiles = outDir ? emitDiagramBundleFiles(bundle, outDir) : [];
  const bytes = Buffer.byteLength(html, 'utf8');

  return {
    schemaVersion: 'co-arising.atlas-v2/v1',
    outFile: absOut,
    bytes,
    kb: Number((bytes / 1024).toFixed(1)),
    htmlSha256: sha256Hex(Buffer.from(html, 'utf8')),
    meta: bundle.meta,
    diagrams: bundle.diagrams.map(d => ({ id: d.id, space: d.space, title: d.title, summary: d.summary })),
    emittedFiles,
  };
}
