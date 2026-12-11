#!/usr/bin/env node
// Black-box end-to-end smoke test for generated `scala-cqrs-play-service-v2` projects.
//
// Phases:
//   1. Generate a fresh `scala-cqrs-play-service-v2` project via `truthsrc init-v2`.
//   2. Run `truthsrc check-v2 --strict` and assert generated production runtime invariants
//      (Guice BootstrapModule, CSRFFilter, fail-closed AuthorizationPort, AuthedWriteBuilder.withRequest,
//      ReadSide/Policy wiring, single HTTP adapter, route -> Play action -> HTTP core wiring). The starter truth does
//      not opt into the GetState API, so nothing of it may exist yet.
//   2b. Opt the same project in through truth (`stateApi`), regenerate, run `check-v2 --strict` again and assert the
//      GetState wiring (route -> Play action gated by the Endpoint DSL -> framework-free core -> <Agg>Protocol.GetState).
//   3. Unless `--gen-only` is passed:
//      - Run `sbt -batch stage` inside `generated-scaffold/`.
//      - Boot the staged Play binary on a free ephemeral port using the local-only
//        `-Dconfig.file=<proj>/handwritten/local/dev.conf` (H-08: dev.conf is not in prod conf).
//      - Poll `GET /health` until HTTP 200.
//      - Fire black-box HTTP assertions:
//        * `GET /health` -> 200 JSON liveness report of the single Play adapter.
//        * Unauthenticated POST `/api/v1/core/quota-port/submit` -> 401 (fail-closed authz).
//        * Authenticated POST `/api/v1/core/quota-port/submit` with JSON body + query param -> 200 success envelope
//          (404/501/503 would mean the route exists but is not wired; 401/403 would mean the gate mis-reads the caller).
//        * GetState `GET /api/v1/core/aggregates/quota-bucket/<id>`: 401 without a caller, 403 without the tenant,
//          then 200 with the write-side state before and after the write above (the write must be observable in it).
//        * GET `/api/v1/core/__unknown__` -> 404 (the Play router rejects unknown paths).
//      - Tear down the Play JVM cleanly in `finally`.
//
// Usage:
//   node tools/e2e-play-smoke.mjs [--gen-only] [--require-sbt] [--keep-tmp]

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseProtoSchema } from '../lib/v2/proto-compat.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'truthsrc.js');

const args = new Set(process.argv.slice(2));
const genOnly = args.has('--gen-only');
const requireSbt = args.has('--require-sbt');
const keepTmp = args.has('--keep-tmp');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function hasCommand(cmd) {
  const res = spawnSync('which', [cmd], { encoding: 'utf8', stdio: 'pipe' });
  return res.status === 0 && Boolean(String(res.stdout || '').trim());
}

/** Body of every Play action of a controller: from its `def` up to the next action or the end of the class. */
function playActionBodies(controllerSrc) {
  const actions = new Map();
  for (const m of controllerSrc.matchAll(/^  def ([A-Za-z0-9_]+)\(\): Action\[AnyContent\] =/gmu)) {
    const rest = controllerSrc.slice(m.index + m[0].length);
    const end = rest.search(/\n  def |\n\}\s*$/u);
    actions.set(m[1], end >= 0 ? rest.slice(0, end) : rest);
  }
  return actions;
}

/**
 * The single HTTP adapter is only wired when the chain is unbroken for every business route:
 * conf/routes -> controllers.<Story>PlayController.<action> (built through the Endpoint DSL gate, the one place that
 * applies EndpointAuthz.decide) -> serve("<operation>") -> interfaces.http.<Story>Controller `case "<operation>"`.
 * A route whose action or operation is missing is exactly the "route exists but answers 404/503" failure this catches.
 */
function assertSingleAdapterWiring(scalaDir, scalaFiles, routes) {
  const coreByStory = new Map(
    scalaFiles
      .filter(rel => /\/interfaces\/http\/[A-Za-z0-9_]+Controller\.scala$/u.test(rel))
      .map(rel => [path.basename(rel, 'Controller.scala'), rel])
  );
  const controllers = new Map();
  const controllerOf = story => {
    if (!controllers.has(story)) {
      const src = fs.readFileSync(path.join(scalaDir, 'controllers', `${story}PlayController.scala`), 'utf8');
      const actions = playActionBodies(src);
      // Outside the gated action bodies only the private `serve` definition may remain: no action bypasses the gate.
      const outsideActions = [...actions.values()].reduce((rest, body) => rest.split(body).join(''), src);
      controllers.set(story, { src, actions, outsideActions });
    }
    return controllers.get(story);
  };
  let businessRoutes = 0;
  for (const rawLine of routes.split('\n')) {
    const line = rawLine.trim();
    // /health is liveness; the opt-in GetState routes are proven by assertGetStateWiring.
    if (!line || line.startsWith('#') || /^GET\s+\/health\b/u.test(line) || /\/aggregates\//u.test(line)) continue;
    businessRoutes += 1;
    const m = /^(GET|POST|PUT|PATCH|DELETE)\s+(\S+)\s+controllers\.([A-Za-z0-9_]+)PlayController\.([A-Za-z0-9_]+)\(\)$/u.exec(line);
    assert.ok(m, `every business route must target a Play controller action: "${line}"`);
    const [, method, routePath, story, action] = m;
    const { src: controllerSrc, actions, outsideActions } = controllerOf(story);
    const body = actions.get(action);
    assert.ok(body, `route ${method} ${routePath} points at ${story}PlayController.${action}(), which is not defined`);
    assert.match(body, /api\.(global|tenant|anonymous)\.(read|write)\b/u, `${story}PlayController.${action} must be built through the Endpoint DSL gate`);
    const handover = /serve\("([A-Za-z0-9_.]+)", rawPayload, (?:Some\(ctx\)|None)\)/u.exec(body);
    assert.ok(handover, `${story}PlayController.${action} must hand over to the HTTP core via serve("<operation>", ...)`);
    assert.equal([...outsideActions.matchAll(/\bserve\(/gu)].length, 1, `${story}PlayController must not reach the HTTP core outside a gated action`);
    const coreRel = coreByStory.get(story);
    assert.ok(coreRel, `story ${story} must own a framework-free HTTP core under interfaces/http`);
    const coreSrc = fs.readFileSync(path.join(scalaDir, coreRel), 'utf8');
    assert.ok(coreSrc.includes(`case "${handover[1]}" =>`), `${story}Controller must dispatch operation ${handover[1]} handed over by ${story}PlayController.${action}`);
    // A story with an external-pdp route consults the PDP inside its core: the Play controller must inject and pass it through.
    if (/pdp:\s*AuthorizationPort/u.test(coreSrc)) {
      assert.match(controllerSrc, /pdp:\s*AuthorizationPort/u, `${story}PlayController must inject AuthorizationPort for its PDP-gated core`);
      assert.match(controllerSrc, new RegExp(`new ${story}Controller\\([^)]*\\bpdp\\b`, 'u'), `${story}PlayController must pass the PDP port into ${story}Controller`);
    }
  }
  assert.ok(businessRoutes > 0, 'routes must expose at least one business route');
  return businessRoutes;
}

/** The GetState API files of a generated project (Play shell + framework-free core). */
const STATE_API_FILES = /(?:^|\/)(?:AggregateStatePlayController|AggregateStateController)\.scala$/u;

/** The GetState API is opt-in (truth `stateApi`): until truth declares it, nothing of it may exist in the project. */
function assertGetStateAbsent(scalaFiles, routes) {
  assert.deepEqual(
    scalaFiles.filter(rel => STATE_API_FILES.test(rel)),
    [],
    'the GetState API must not be generated unless truth opts in (stateApi)'
  );
  assert.doesNotMatch(routes, /\/aggregates\//u, 'conf/routes must carry no GetState route unless truth opts in (stateApi)');
}

/**
 * The GetState API is wired when, for every state route, the chain is unbroken:
 * conf/routes -> controllers.AggregateStatePlayController.<aggregate>(id: String) (the identity parameter is always
 * `id`; the action is gated through the Endpoint DSL) -> serve(core.<aggregate>(id, _)) ->
 * interfaces.http.AggregateStateController.<aggregate>(id, _), and the shell asks that aggregate through the typed
 * <Agg>Protocol.GetState. Returns the number of state routes.
 */
function assertGetStateWiring(scalaDir, scalaFiles, routes) {
  const shellRel = scalaFiles.find(rel => /(?:^|\/)AggregateStatePlayController\.scala$/u.test(rel));
  const coreRel = scalaFiles.find(rel => /\/interfaces\/http\/AggregateStateController\.scala$/u.test(rel));
  assert.ok(shellRel && coreRel, 'the GetState API must be emitted as a Play shell over a framework-free core under interfaces/http');
  const shell = fs.readFileSync(path.join(scalaDir, shellRel), 'utf8');
  const core = fs.readFileSync(path.join(scalaDir, coreRel), 'utf8');
  const actionBodies = new Map();
  for (const m of shell.matchAll(/^  def ([A-Za-z0-9_]+)\(id: String\): Action\[AnyContent\] =/gmu)) {
    const rest = shell.slice(m.index + m[0].length);
    const end = rest.search(/\n  def |\n\}\s*$/u);
    actionBodies.set(m[1], end >= 0 ? rest.slice(0, end) : rest);
  }
  const kebabToPascal = segment => segment.split('-').map(p => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  const stateRoutes = routes.split('\n').map(l => l.trim()).filter(l => /\/aggregates\//u.test(l));
  const askedAggregates = [];
  for (const line of stateRoutes) {
    const m = /^GET\s+(\S+)\/aggregates\/([a-z0-9-]+)\/:id\s+controllers\.AggregateStatePlayController\.([A-Za-z0-9_]+)\(id: String\)$/u.exec(line);
    assert.ok(m, `every GetState route must address one aggregate by the identity parameter id: "${line}"`);
    const [, , segment, action] = m;
    const body = actionBodies.get(action);
    assert.ok(body, `GetState route "${line}" points at AggregateStatePlayController.${action}(id: String), which is not defined`);
    assert.match(body, /api\.(global|tenant)\.read\(/u, `AggregateStatePlayController.${action} must be gated through the Endpoint DSL`);
    assert.match(body, new RegExp(`serve\\(core\\.${action}\\(id, Some\\(ctx\\)\\)\\)`, 'u'), `AggregateStatePlayController.${action} must hand the very id to the framework-free core`);
    assert.match(core, new RegExp(`def ${action}\\(id: String, ctx: Option\\[AuthContext\\]\\): Future\\[HttpResponse\\]`, 'u'), `the GetState core must expose ${action}(id, ctx)`);
    askedAggregates.push([kebabToPascal(segment), action]);
  }
  const asks = [...shell.matchAll(/(\w+)Repository\.entityRefFor\(id\)\.ask\[([A-Za-z0-9_]+)Entity\.State\]\(replyTo => \2Protocol\.GetState\(replyTo\)\)/gu)].map(m => m[2]);
  assert.equal(asks.length, stateRoutes.length, 'every GetState route must own exactly one typed <Agg>Protocol.GetState ask');
  for (const [aggregate] of askedAggregates) {
    assert.ok(asks.includes(aggregate), `the route of aggregate ${aggregate} must ask ${aggregate}Protocol.GetState`);
  }
  assert.equal(actionBodies.size, stateRoutes.length, 'AggregateStatePlayController must define exactly one gated action per GetState route');
  return stateRoutes.length;
}

async function waitForHealth(baseUrl, proc, logBuf, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Play process exited prematurely (code=${proc.exitCode}):\n${logBuf.slice(-40).join('\n')}`);
    }
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        return await res.text();
      }
    } catch {
      // Server not listening yet.
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health after ${timeoutMs}ms:\n${logBuf.slice(-40).join('\n')}`);
}

async function main() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-e2e-play-'));
  const projDir = path.join(tmpBase, 'smoke-service');
  let child = null;
  const logBuf = [];

  try {
    process.stdout.write(`[e2e-play] 1/4 Generating scala-cqrs-play-service-v2 project in ${projDir}\n`);
    execFileSync(
      process.execPath,
      [BIN, 'init-v2', projDir, '--target', 'scala-cqrs-play-service-v2', '--package', 'example.smoke'],
      { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' }
    );

    process.stdout.write('[e2e-play] 2/4 Running check-v2 --strict & verifying Play scaffold invariants\n');
    execFileSync(
      process.execPath,
      [BIN, 'check-v2', '--root', projDir, ...(genOnly ? [] : ['--strict']), '--format', 'json'],
      { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' }
    );

    const scaffoldDir = path.join(projDir, 'generated-scaffold');
    const scalaDir = path.join(scaffoldDir, 'scala');
    const scalaFiles = fs.readdirSync(scalaDir, { recursive: true }).map(String);
    const serviceConf = fs.readFileSync(path.join(scaffoldDir, 'conf', 'service.conf'), 'utf8');
    const routes = fs.readFileSync(path.join(scaffoldDir, 'conf', 'routes'), 'utf8');
    const buildSbt = fs.readFileSync(path.join(scaffoldDir, 'build.sbt'), 'utf8');
    const controller = fs.readFileSync(
      path.join(scalaDir, 'controllers', 'QuotaIntakePlayController.scala'),
      'utf8'
    );
    const endpointDsl = fs.readFileSync(
      path.join(scalaDir, 'example', 'smoke', 'infrastructure', 'api', 'AuthEndpointDsl.scala'),
      'utf8'
    );

    assert.match(serviceConf, /play\.modules\.enabled\s*\+=\s*"example\.smoke\.modules\.BootstrapModule"/u, 'service.conf must enable Guice BootstrapModule');
    assert.doesNotMatch(serviceConf, /play\.application\.loader/u, 'service.conf must not use play.application.loader');
    assert.match(serviceConf, /play\.filters\.enabled\s*\+=\s*"play\.filters\.csrf\.CSRFFilter"/u, 'service.conf must enable CSRFFilter');
    assert.match(buildSbt, /akka-projection-jdbc/u, 'build.sbt must declare akka-projection-jdbc');
    assert.match(routes, /GET\s+\/health\s+controllers\.HealthController\.health\(\)/u, 'routes must expose GET /health on the Play adapter');
    assert.match(routes, /POST\s+\/api\/v1\/core\/quota-port\/submit\b/u, 'routes must expose POST submit route');
    // Single HTTP adapter: the retired onion router, Play bridge and onion bootstrap must not come back.
    assert.deepEqual(
      scalaFiles.filter(rel => /(?:^|\/)(?:HttpRouter|OnionBootstrap|PlayHttpBridge)\.scala$/u.test(rel) || /\/interfaces\/web\//u.test(rel)),
      [],
      'scala-cqrs-play-service-v2 must expose exactly one HTTP adapter (the Play controller family)'
    );
    assert.doesNotMatch(routes, /AggregateStateApiController|PlayHttpBridge|HttpRouter/u, 'routes must only reference the Play adapter');
    // The GetState API is opt-in: the starter truth does not declare stateApi, so nothing of it may exist.
    assertGetStateAbsent(scalaFiles, routes);
    assert.ok(fs.existsSync(path.join(scalaDir, 'controllers', 'HealthController.scala')), 'HealthController.scala must serve GET /health on the Play adapter');
    assert.ok(fs.existsSync(path.join(scalaDir, 'controllers', 'HttpContract.scala')), 'HttpContract.scala must bridge Play JSON and the framework-free HTTP core');
    assert.match(controller, /\.withRequest\s*\{/u, 'PlayController POST route must use AuthedWriteBuilder.withRequest');
    assert.match(endpointDsl, /EndpointAuthz\.decide\(/u, 'Endpoint DSL must apply the shared fail-closed EndpointAuthz.decide gate');
    assert.doesNotMatch(controller, /X-User-Id|\.roles\b/u, 'PlayController must not re-implement authn/authz: the Endpoint DSL owns the gate');
    assert.ok(!fs.existsSync(path.join(projDir, 'handwritten', 'scala', 'example', 'smoke', 'infrastructure', 'api', 'AuthorizationPortImpl.scala')), 'H-04: no external-pdp route declared, AuthorizationPortImpl fake stub must not be emitted');
    assert.equal(fs.existsSync(path.join(projDir, 'app')), false, 'No orphan app/ directory should be emitted');
    let businessRoutes = assertSingleAdapterWiring(scalaDir, scalaFiles, routes);
    // Verify generated Proto3 schemas parse cleanly with non-empty messages
    const protoDir = path.join(scaffoldDir, 'protobuf');
    if (fs.existsSync(protoDir)) {
      const protoFiles = fs.readdirSync(protoDir).filter(f => f.endsWith('.proto'));
      assert.ok(protoFiles.length > 0, 'Expected at least one generated .proto file');
      for (const pf of protoFiles) {
        const msgs = parseProtoSchema(fs.readFileSync(path.join(protoDir, pf), 'utf8'), pf);
        assert.ok(msgs.size > 0, `Expected parsed messages in ${pf}`);
      }
    }

    // 2b. Opt the same project into the GetState API through truth, regenerate, and prove the opt-in wiring.
    process.stdout.write('[e2e-play] 2b/4 Opting into the GetState API (truth stateApi) and verifying its wiring\n');
    fs.appendFileSync(
      path.join(projDir, 'truth', 'core', 'structures', 'core.yaml'),
      '\n# GetState API opted in: GET /api/v1/core/aggregates/quota-bucket/:id\nstateApi:\n  enabled: true\n'
    );
    const truthsrc = args => execFileSync(process.execPath, [BIN, ...args], { cwd: projDir, stdio: 'pipe', encoding: 'utf8' });
    truthsrc(['compile-v2', '--truth-root', 'truth', '--out', '.truthsrc/canonical-v2.json']);
    truthsrc(['generate-v2', '--in', '.truthsrc/canonical-v2.json', '--out', '.', '--target', 'scala-cqrs-play-service-v2', '--package', 'example.smoke', '--with-scaffold', '--sync-coverage-manifest']);
    truthsrc(['emit-tests-v2', '--in', '.truthsrc/canonical-v2.json', '--out', '.', '--target', 'scala-cqrs-play-service-v2', '--package', 'example.smoke']);
    const routesOn = fs.readFileSync(path.join(scaffoldDir, 'conf', 'routes'), 'utf8');
    const scalaFilesOn = fs.readdirSync(scalaDir, { recursive: true }).map(String);
    // The business routes keep their wiring once the GetState API joins the route table.
    businessRoutes = assertSingleAdapterWiring(scalaDir, scalaFilesOn, routesOn);
    const stateRoutes = assertGetStateWiring(scalaDir, scalaFilesOn, routesOn);
    assert.ok(stateRoutes > 0, 'truth stateApi.enabled must serve at least one GetState route');

    if (genOnly) {
      process.stdout.write('[e2e-play] --gen-only passed (generation, check-v2 --strict, GetState opt-in and Play scaffold invariants verified).\n');
      return;
    }

    if (!hasCommand('sbt')) {
      if (requireSbt) {
        throw new Error('sbt is required (--require-sbt) but was not found on PATH.');
      }
      process.stdout.write('[e2e-play] sbt not found on PATH; skipping JVM stage/boot phase (re-run locally or in CI with sbt installed, or pass --require-sbt to enforce).\n');
      return;
    }

    // Default GeneratedBindingsModule binds OutboundConnectorsPort to ConnectorBackedOutboundConnectors so business
    // writes dispatch to the real sharded aggregate out of the box (no handwritten DI override needed).
    const generatedBindingsModule = path.join(scaffoldDir, 'scala', 'example', 'smoke', 'modules', 'GeneratedBindingsModule.scala');
    const generatedBindingsSrc = fs.readFileSync(generatedBindingsModule, 'utf8');
    assert.match(
      generatedBindingsSrc,
      /bind\(classOf\[OutboundConnectorsPort\]\)\.to\(classOf\[ConnectorBackedOutboundConnectors\]\)/u,
      'GeneratedBindingsModule must bind OutboundConnectorsPort to ConnectorBackedOutboundConnectors by default',
    );
    const handwrittenModule = path.join(projDir, 'handwritten', 'scala', 'example', 'smoke', 'modules', 'HandwrittenBindingsModule.scala');
    const moduleSrc = fs.readFileSync(handwrittenModule, 'utf8');
    assert.match(moduleSrc, /install\(new GeneratedBindingsModule\(\)\)/u, 'the starter handwritten module must install GeneratedBindingsModule');
    process.stdout.write('[e2e-play] Running check-v2 --strict on the opted-in project\n');
    truthsrc(['check-v2', '--root', projDir, '--strict', '--format', 'json']);

    process.stdout.write('[e2e-play] 3/4 Running sbt -batch stage\n');
    execFileSync('sbt', ['-batch', 'stage'], { cwd: scaffoldDir, stdio: 'inherit' });

    const stageBinDir = path.join(scaffoldDir, 'target', 'universal', 'stage', 'bin');
    const bins = fs.readdirSync(stageBinDir).filter(f => !f.endsWith('.bat'));
    assert.ok(bins.length > 0, `No staged executable found in ${stageBinDir}`);
    const stageExe = path.join(stageBinDir, bins[0]);

    const httpPort = await findFreePort();
    const arteryPort = await findFreePort();
    const baseUrl = `http://127.0.0.1:${httpPort}`;

    process.stdout.write(`[e2e-play] 4/4 Booting staged Play service on ${baseUrl} (artery=${arteryPort})\n`);
    child = spawn(
      stageExe,
      [
        `-Dconfig.file=${path.join(projDir, 'handwritten', 'local', 'dev.conf')}`,
        `-Dhttp.port=${httpPort}`,
        '-Dhttp.address=127.0.0.1',
        `-Dakka.remote.artery.canonical.port=${arteryPort}`,
        `-Dakka.remote.artery.bind.port=${arteryPort}`,
        `-Dakka.cluster.seed-nodes.0=akka://application@127.0.0.1:${arteryPort}`,
      ],
      { cwd: scaffoldDir, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const pushLog = chunk => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) logBuf.push(line);
      }
      if (logBuf.length > 200) logBuf.splice(0, logBuf.length - 200);
    };
    child.stdout.on('data', pushLog);
    child.stderr.on('data', pushLog);

    const healthText = await waitForHealth(baseUrl, child, logBuf);
    const healthJson = JSON.parse(healthText);
    assert.equal(healthJson.status, 'ok', `GET /health must report status ok: ${healthText}`);
    assert.equal(healthJson.system, 'smoke-service', `GET /health must report the system: ${healthText}`);
    assert.equal(healthJson.context, 'core', `GET /health must report the context: ${healthText}`);
    assert.equal(healthJson.routes, businessRoutes + stateRoutes, `GET /health must count the business routes and the GetState routes (${businessRoutes}+${stateRoutes}): ${healthText}`);
    process.stdout.write('[e2e-play] GET /health -> 200 OK (liveness report of the single Play adapter)\n');
    const callerHeaders = { 'X-User-Id': 'smoke-user', 'X-Roles': 'user', 'X-Tenant-Id': 'smoke-tenant' };

    // Unauthenticated write must fail closed with 401.
    const unauthRes = await fetch(`${baseUrl}/api/v1/core/quota-port/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Csrf-Token': 'nocheck',
      },
      body: JSON.stringify({ actor: 'smoke-user', reqId: 'req-unauth', qty: 10 }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(unauthRes.status, 401, `Expected 401 for unauthenticated POST, got ${unauthRes.status}: ${await unauthRes.text()}`);
    process.stdout.write('[e2e-play] Unauthenticated POST -> 401 (fail-closed verified)\n');

    // Missing Csrf-Token header on mutating POST must be rejected by Play CSRFFilter (403).
    const noCsrfRes = await fetch(`${baseUrl}/api/v1/core/quota-port/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-User-Id': 'smoke-user',
        'X-Roles': 'user',
        'X-Tenant-Id': 'smoke-tenant',
      },
      body: JSON.stringify({ actor: 'smoke-user', reqId: 'req-nocsrf', qty: 10 }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(noCsrfRes.status, 403, `Expected 403 for POST without Csrf-Token, got ${noCsrfRes.status}: ${await noCsrfRes.text()}`);
    process.stdout.write('[e2e-play] POST without Csrf-Token -> 403 (CSRFFilter active)\n');

    // Malformed JSON payload must return 400 (never 500).
    const badJsonRes = await fetch(`${baseUrl}/api/v1/core/quota-port/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Csrf-Token': 'nocheck',
        'X-User-Id': 'smoke-user',
        'X-Roles': 'user',
        'X-Tenant-Id': 'smoke-tenant',
      },
      body: '{invalid-json',
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(badJsonRes.status, 400, `Expected 400 for malformed JSON POST, got ${badJsonRes.status}: ${await badJsonRes.text()}`);
    process.stdout.write('[e2e-play] Malformed JSON POST -> 400 (clean parser rejection)\n');

    // GetState API: the same gate as every business route comes first (legacy rule: an authenticated caller carrying the tenant).
    const stateUrl = `${baseUrl}/api/v1/core/aggregates/quota-bucket/smoke-user`;
    const stateUnauthRes = await fetch(stateUrl, { signal: AbortSignal.timeout(10_000) });
    assert.equal(stateUnauthRes.status, 401, `Expected 401 for an unauthenticated GetState, got ${stateUnauthRes.status}: ${await stateUnauthRes.text()}`);
    const stateNoTenantRes = await fetch(stateUrl, { headers: { 'X-User-Id': 'smoke-user', 'X-Roles': 'user' }, signal: AbortSignal.timeout(10_000) });
    assert.equal(stateNoTenantRes.status, 403, `Expected 403 for a GetState caller without tenant, got ${stateNoTenantRes.status}: ${await stateNoTenantRes.text()}`);
    const stateBeforeRes = await fetch(stateUrl, { headers: callerHeaders, signal: AbortSignal.timeout(15_000) });
    const stateBeforeText = await stateBeforeRes.text();
    assert.equal(stateBeforeRes.status, 200, `GetState must be wired through to the aggregate, got ${stateBeforeRes.status}: ${stateBeforeText}`);
    const stateBefore = JSON.parse(stateBeforeText);
    assert.equal(stateBefore.usedQty, 0, `a fresh bucket must report usedQty 0 through GetState: ${stateBeforeText}`);
    process.stdout.write(`[e2e-play] GetState -> 401 without a caller, 403 without the tenant, 200 with usedQty=${stateBefore.usedQty} before the write\n`);

    // Authenticated write must be wired end to end: Play router -> Endpoint DSL gate -> server snapshot -> HTTP core -> handler.
    // 404/501/503 would mean the route exists but is not wired; 401/403 would mean the gate mis-reads the caller; 5xx a broken hand-over.
    const authRes = await fetch(`${baseUrl}/api/v1/core/quota-port/submit?qty=10`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Csrf-Token': 'nocheck',
        'X-User-Id': 'smoke-user',
        'X-Roles': 'user',
        'X-Tenant-Id': 'smoke-tenant',
      },
      body: JSON.stringify({ actor: 'smoke-user', reqId: 'req-auth-1' }),
      signal: AbortSignal.timeout(15_000),
    });
    const authText = await authRes.text();
    assert.equal(authRes.status, 200, `Authenticated POST must be wired through to the application handler, got ${authRes.status}: ${authText}`);
    const authJson = JSON.parse(authText);
    assert.equal(authJson.ok, true, `Authenticated POST must return the success envelope: ${authText}`);
    assert.equal(typeof authJson.receipt?.ruleId, 'string', `Authenticated POST must carry the rule receipt: ${authText}`);
    process.stdout.write(`[e2e-play] Authenticated POST (query+body merge) -> HTTP ${authRes.status} JSON ok=true\n`);

    // The write above must be observable in the write-side state the GetState API answers
    // (Play router -> Endpoint DSL gate -> framework-free core -> typed QuotaBucketProtocol.GetState on the sharded aggregate).
    const stateAfterRes = await fetch(stateUrl, { headers: callerHeaders, signal: AbortSignal.timeout(15_000) });
    const stateAfterText = await stateAfterRes.text();
    assert.equal(stateAfterRes.status, 200, `GetState must still answer after the write, got ${stateAfterRes.status}: ${stateAfterText}`);
    const stateAfter = JSON.parse(stateAfterText);
    assert.equal(stateAfter.usedQty, 10, `GetState must report the state the write produced (usedQty 10), got: ${stateAfterText}`);
    process.stdout.write(`[e2e-play] GetState after the write -> HTTP 200, usedQty=${stateAfter.usedQty} (write-side state observable through the GetState API)\n`);

    // Unknown paths are rejected by the Play router itself: no hand-written router answers them any more.
    const notFoundRes = await fetch(`${baseUrl}/api/v1/core/__unknown__`, {
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(notFoundRes.status, 404, `Expected 404 for an unknown path, got ${notFoundRes.status}: ${await notFoundRes.text()}`);
    process.stdout.write('[e2e-play] GET unknown path -> 404\n');

    process.stdout.write('[e2e-play] ALL PLAY BLACK-BOX E2E SMOKE ASSERTIONS PASSED.\n');
  } catch (err) {
    if (logBuf.length > 0) {
      process.stderr.write(`[e2e-play] --- Play JVM log tail (${Math.min(logBuf.length, 80)} lines) ---\n${logBuf.slice(-80).join('\n')}\n[e2e-play] --- end Play JVM log ---\n`);
    }
    throw err;
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => setTimeout(r, 1500));
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    if (!keepTmp) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }
}

main().catch(err => {
  process.stderr.write(`[e2e-play] FAILED: ${err.stack || err.message}\n`);
  process.exit(1);
});
