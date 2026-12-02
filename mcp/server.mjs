#!/usr/bin/env node
// truthsrc mcp — co-arising 2.0 MCP stdio server (JSON-RPC 2.0, zero dependencies, Node >= 22.13).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const T = (name, description, properties, required, fn) => ({ name, description, properties, required, fn });

// ── tool table ───────────────────────────────────────────────────────────────
const TOOLS = [
  // ── co-arising 2.0 EARS-native tools ───────────────────────────────────────
  T('v2_compile',
    'Compile co-arising 2.0 orthogonal structures + *.ears behaviors through the strict domain-boundary, Path-to-Layer, bilingual, and Z3/SMT hard gate. Returns clarificationCards and file:line:col snippets if blocked.',
    {
      structures: { type: 'string', description: 'Path to structures/ directory.' },
      behaviors: { type: 'string', description: 'Path to behaviors/ directory (or single .ears file).' },
      out: { type: 'string', description: 'Optional output path for canonical-v2.json.' },
      db: { type: 'string', description: 'Optional output path for knowledge.sqlite.' },
      outAc: { type: 'string', description: 'Optional directory for Style E AC projections.' },
      outTables: { type: 'string', description: 'Optional directory for Style B DMN tables.' },
      outSignoff: { type: 'string', description: 'Optional directory for signoff docs (use-cases, prd-coverage, lineage, atlas.html).' },
      strictLineage: { type: 'boolean', description: 'Fail on data-lineage/authz violations.' },
      strictExternProtocol: { type: 'boolean', description: 'Require description and legacyAnchor/counterpartyDocRef on extern protocols.' },
      strictPrdCoverage: { type: 'boolean', description: 'Fail on PRD source drift, uncovered PRD requirements, or orphan stories/useCases.' },
      lang: { type: 'string', enum: ['zh', 'en'], description: 'Language for Style E AC projections (default: zh).' },
      solver: { type: 'string', enum: ['z3', 'cvc5'], description: 'SMT solver binary (default: z3).' },
      checkGaps: { type: 'boolean', description: 'Run SMT completeness gap check (default: true).' },
    },
    ['structures', 'behaviors'],
    async (_g, a) => {
      const { compileCanonicalV2 } = await import('../lib/v2/compiler.mjs');
      const res = compileCanonicalV2({
        structuresDir: a.structures,
        specsPath: a.behaviors,
        outFile: a.out ?? null,
        dbFile: a.db ?? null,
        outAcDir: a.outAc ?? null,
        outTablesDir: a.outTables ?? null,
        outSignoffDir: a.outSignoff ?? null,
        strictLineage: Boolean(a.strictLineage),
        strictExternProtocol: Boolean(a.strictExternProtocol),
        strictPrdCoverage: Boolean(a.strictPrdCoverage),
        projectionLang: a.lang ?? 'zh',
        solver: a.solver ?? 'z3',
        checkGaps: a.checkGaps !== false,
      });
      return {
        passed: res.passed,
        blocked: res.blocked,
        canonicalSha256: res.canonical?.canonicalSha256 ?? null,
        verificationSummary: res.canonical?.verificationSummary ?? null,
        outFile: res.outFile,
        dbInfo: res.dbInfo,
        projections: res.projections,
        bilingualChecks: res.bilingualChecks,
        diagnostics: res.diagnostics,
        clarificationCards: res.clarificationCards,
      };
    }),

  T('v2_query_graph',
    'Query a node and its incoming/outgoing neighbors in the co-arising 2.0 SQLite knowledge graph (agg:*, behavior:*, cloze:*, rule:*, port:*, readmodel:*).',
    {
      db: { type: 'string', description: 'Path to knowledge.sqlite.' },
      nodeId: { type: 'string', description: 'Node ID such as "behavior:QuotaIntake" or "agg:QuotaBucket".' },
    },
    ['db', 'nodeId'],
    async (_g, a) => {
      const { queryV2KnowledgeNeighbors } = await import('../lib/v2/knowledge-db.mjs');
      return queryV2KnowledgeNeighbors(resolve(a.db), a.nodeId);
    }),

  T('v2_tasks',
    'Derive actionable Channel 4B @cloze & S1 effect adapter tasks with automatic dirty invalidation (PENDING | STALE | UNVERIFIED | GREEN_NEEDS_REVIEW | VERIFIED), or record a blind-review verdict.',
    {
      root: { type: 'string', description: 'Project root directory containing truthsrc.v2.json or .truthsrc/.' },
      project: { type: 'string', description: 'Optional explicit path to truthsrc.v2.json.' },
      targets: { type: 'array', items: { type: 'string' }, description: 'Target list (e.g. ["typescript", "scala"]).' },
      next: { type: 'boolean', description: 'Return the highest-priority actionable task bundled with its Sandwich Context Pack.' },
      includeDone: { type: 'boolean', description: 'Include VERIFIED tasks in the returned list.' },
      recordReview: { type: 'boolean', description: 'Record a blind-review verdict into SQLite provenance.' },
      slot: { type: 'string', description: 'Slot ID (required when recordReview=true).' },
      verdict: { type: 'string', enum: ['PASS', 'FAIL'], description: 'Blind review verdict.' },
      reviewer: { type: 'string', description: 'Reviewer identifier.' },
      notes: { type: 'string', description: 'Optional review notes.' },
    },
    ['root'],
    async (_g, a) => {
      const { deriveClozeTasksV2, getNextTaskWithContextPack, recordTaskBlindReviewV2 } = await import('../lib/v2/tasks-v2.mjs');
      if (a.recordReview) {
        return recordTaskBlindReviewV2({
          rootDir: a.root,
          projectFile: a.project ?? null,
          slotId: a.slot,
          verdict: a.verdict,
          reviewer: a.reviewer ?? 'blind-reviewer',
          notes: a.notes ?? '',
        });
      }
      if (a.next) {
        return getNextTaskWithContextPack({ rootDir: a.root, projectFile: a.project ?? null, targets: a.targets ?? null });
      }
      return deriveClozeTasksV2({
        rootDir: a.root,
        projectFile: a.project ?? null,
        targets: a.targets ?? null,
        includeDone: Boolean(a.includeDone),
      });
    }),

  T('v2_context_pack',
    'Export a self-contained Sandwich Context Pack (closed-over types, authoritative EARS rules, @cloze line bounds, and locked @CoArisingSpec acceptance oracles) for a single @cloze slot.',
    {
      canonical: { type: 'string', description: 'Path to canonical-v2.json.' },
      slot: { type: 'string', description: 'Target @cloze slot ID.' },
      db: { type: 'string', description: 'Optional path to knowledge.sqlite.' },
      workspace: { type: 'string', description: 'Optional workspace root to locate editable @cloze line bounds.' },
    },
    ['canonical', 'slot'],
    async (_g, a) => {
      const { buildSandwichContextPack } = await import('../lib/v2/context-pack.mjs');
      const canonicalV2 = JSON.parse(readFileSync(resolve(a.canonical), 'utf8'));
      const res = buildSandwichContextPack({
        canonicalV2,
        dbFile: a.db ? resolve(a.db) : null,
        slotId: a.slot,
        workspaceDir: a.workspace ?? null,
      });
      return { pack: res.pack, markdown: res.markdown };
    }),

  T('v2_verify',
    'Run the Stop Hook triple verification gate: locked test SHA-256 tamper check, live TS/Scala BDD oracle execution (domain/application/interfaces), Onion DIP boundary check, and provenance reconciliation.',
    {
      root: { type: 'string', description: 'Project root directory.' },
      targets: { type: 'array', items: { type: 'string' }, description: 'Targets to verify (default: ["typescript"]).' },
      canonical: { type: 'string', description: 'Optional path to canonical-v2.json.' },
      db: { type: 'string', description: 'Optional path to knowledge.sqlite.' },
      strict: { type: 'boolean', description: 'Fail loudly if required toolchains/jars are missing (default: false unless CI=true).' },
    },
    ['root'],
    async (_g, a) => {
      const { runV2VerifyGate } = await import('../lib/v2/verify-gate.mjs');
      return runV2VerifyGate({
        rootDir: a.root,
        targets: a.targets ?? ['typescript'],
        canonicalFile: a.canonical ?? null,
        dbFile: a.db ?? null,
        strict: a.strict ?? Boolean(process.env.CI),
      });
    }),

  T('v2_view',
    'Export a self-contained, strict-CSP offline HTML visual workbench (truth <-> Onion 5-layer code <-> locked tests) for any co-arising 2.0 project.',
    {
      root: { type: 'string', description: 'Project root directory containing .truthsrc/knowledge.sqlite.' },
      out: { type: 'string', description: 'Destination path for the offline HTML file (e.g. workshop.html).' },
      title: { type: 'string', description: 'Optional custom workbench title.' },
      subtitle: { type: 'string', description: 'Optional custom workbench subtitle.' },
      chapters: { type: 'string', description: 'Optional JSON file with custom curated chapter layout.' },
    },
    ['root', 'out'],
    async (_g, a) => {
      const { exportV2WorkshopHtml } = await import('../lib/v2/view-v2.mjs');
      return exportV2WorkshopHtml({
        rootDir: a.root,
        outFile: a.out,
        title: a.title ?? null,
        subtitle: a.subtitle ?? null,
        chaptersFile: a.chapters ?? null,
      });
    }),

  T('v2_locate',
    'Deterministically locate Knowledge Node(s) and exact truth/ file + line span for any source code file:line (or forward-locate downstream code spans from a truth/ file:line). Persists truth_spans & code_spans in knowledge.sqlite.',
    {
      root: { type: 'string', description: 'Project root directory containing .truthsrc/knowledge.sqlite.' },
      file: { type: 'string', description: 'Relative or absolute path to any source or truth file (supports path:line shorthand).' },
      line: { type: 'number', description: '1-based line number (default: 1).' },
      refreshIndex: { type: 'boolean', description: 'Rebuild truth_spans & code_spans index in SQLite before querying.' },
    },
    ['root', 'file'],
    async (_g, a) => {
      const { locateCodeLineV2 } = await import('../lib/v2/locate-v2.mjs');
      return locateCodeLineV2({
        rootDir: a.root,
        file: a.file,
        line: a.line ?? 1,
        refreshIndex: Boolean(a.refreshIndex),
      });
    }),
];

// ── JSON-RPC over stdio ──────────────────────────────────────────────────────
const inputSchema = (t) => ({
  type: 'object',
  properties: t.properties,
  required: [...new Set(t.required)],
  additionalProperties: true,
});

const PKG_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

async function handle(req) {
  const { id, method, params = {} } = req;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  try {
    if (method === 'initialize') {
      return ok({
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'truthsrc', version: PKG_VERSION },
      });
    }
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null; // no response for notifications
    }
    if (method === 'tools/list') {
      return ok({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchema(t) })) });
    }
    if (method === 'tools/call') {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return err(-32602, `unknown tool: ${params.name}`);
      const args = params.arguments || {};
      for (const r of tool.required) {
        if (args[r] === undefined || args[r] === null || args[r] === '')
          return err(-32602, `missing required argument: ${r}`);
      }
      const envelope = await tool.fn(null, args);
      return ok({ content: [{ type: 'text', text: JSON.stringify(envelope, null, 2) }] });
    }
    return err(-32601, `method not found: ${method}`);
  } catch (e) {
    return err(-32603, `tool error: ${e.message}`);
  }
}

export function runMcpServer() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return; // not a complete JSON-RPC message — ignore
    }
    const res = await handle(req);
    if (res) process.stdout.write(JSON.stringify(res) + '\n');
  });
}
