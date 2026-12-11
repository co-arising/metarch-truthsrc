// Multi-Subdomain Single-Quadrant Package Isolation Emitter for scala-cqrs-play-service-v2 (Issue #27).
//
// Emits multiple subdomains into ONE set of four quadrants (`generated-scaffold/`,
// `generated-tests/`, `handwritten/scala/`, `handwritten/test/`), isolating each
// subdomain under `<basePackage>.<subdomain>.{domain,application,infrastructure,interfaces,modules}`
// with a single BC-level Play/Guice BootstrapModule, routes, serialization.conf, and optional rootBuild mode.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveRuntimeProfile } from '../../lib/runtime-profile.mjs';
import { scalaStrictCodegenPlugin, syncMissingScalaMethods } from '../../lib/v2/targets/scala-play/scala-domain.mjs';
import { emitV1BlockC, emitV1BlockD } from '../../lib/v2/targets/scala-play/block-cd.mjs';
import { emitV1OrchestrationSuite } from '../../lib/v2/targets/scala-play/orchestration.mjs';
import { renderGeneratedServiceCiWorkflow } from '../../lib/v2/targets/scala-play/static-quality-suite.mjs';
import {
  buildSubdomainIsolationMetadata,
  deriveDeterministicSerializerId,
  deriveSubdomainPackageName,
  slugifySubdomainPackageSegment,
} from '../../lib/v2/subdomain-isolation.mjs';

const ROOT_MANAGED_FILES = new Set([
  'conf/routes',
  'conf/service.conf',
  'conf/serialization.conf',
  'conf/application.conf',
  'conf/persistence.conf',
  'build.sbt',
  'project/build.properties',
  'project/plugins.sbt',
  '.scalafmt.conf',
  '.scalafix.conf',
  'app/controllers/HealthController.scala',
]);

const extKey = e => `${e.ownerPort ?? ''}:${e.name}`;
const pipeKey = p => p.id ?? p.name;
const slotKey = s => s.slotId ?? s.target;

function indexItemsBySubdomain(map, items, sub, keyFn) {
  if (!Array.isArray(items)) return;
  for (const item of items) map.set(keyFn(item), sub);
}

function buildSubdomainOwnershipMaps(selectedCanonicals) {
  const maps = {
    agg: new Map(),
    beh: new Map(),
    story: new Map(),
    rm: new Map(),
    ext: new Map(),
    pipe: new Map(),
    slot: new Map(),
  };
  for (const c of selectedCanonicals) {
    const sub = c.subdomain ?? c.context;
    const st = c.structures;
    indexItemsBySubdomain(maps.agg, st?.aggregates, sub, a => a.name);
    indexItemsBySubdomain(maps.beh, c.behaviors, sub, b => `${b.kind}:${b.target}`);
    indexItemsBySubdomain(maps.story, st?.stories, sub, s => s.name);
    indexItemsBySubdomain(maps.rm, st?.readModels, sub, r => r.name);
    indexItemsBySubdomain(maps.ext, st?.externContracts, sub, extKey);
    indexItemsBySubdomain(maps.pipe, st?.pipelines, sub, pipeKey);
    indexItemsBySubdomain(maps.slot, c.clozeSlots, sub, slotKey);
  }
  return maps;
}

function attachSubdomain(items, map, keyFn) {
  if (!Array.isArray(items)) return [];
  return items.map(item => {
    const sub = item.subdomain ?? map.get(keyFn(item));
    return sub ? { ...item, subdomain: sub } : item;
  });
}

export function annotateMergedCanonicalForIsolation(mergedCanonical, selectedCanonicals, isolationMeta) {
  const maps = buildSubdomainOwnershipMaps(selectedCanonicals);
  const st = mergedCanonical.structures;
  return {
    ...mergedCanonical,
    subdomainIsolation: isolationMeta,
    behaviors: attachSubdomain(mergedCanonical.behaviors, maps.beh, b => `${b.kind}:${b.target}`),
    clozeSlots: attachSubdomain(mergedCanonical.clozeSlots, maps.slot, slotKey),
    structures: {
      ...st,
      aggregates: attachSubdomain(st?.aggregates, maps.agg, a => a.name),
      stories: attachSubdomain(st?.stories, maps.story, s => s.name),
      readModels: attachSubdomain(st?.readModels, maps.rm, r => r.name),
      externContracts: attachSubdomain(st?.externContracts, maps.ext, extKey),
      pipelines: attachSubdomain(st?.pipelines, maps.pipe, pipeKey),
    },
  };
}

function scopeSubdomainController(rawPath, content, subSlug) {
  const fileName = rawPath.slice('app/controllers/'.length);
  const scopedPath = `app/controllers/${subSlug}/${fileName}`;
  const scopedContent = content.replace(/^package controllers\b/mu, `package controllers.${subSlug}`);
  return { scopedPath, scopedContent };
}

function scopeSubdomainRouteLine(rawLine, subSlug) {
  return rawLine.replace(/\bcontrollers\.(?!HealthController\b)([A-Za-z0-9_]+)/gu, `controllers.${subSlug}.$1`);
}

function convertBootstrapToSubdomainModule(sourceText) {
  let out = sourceText.replace(/\bfinal class BootstrapModule extends AbstractModule\b/u, 'final class SubdomainModule extends AbstractModule');
  out = out.replace(/\n\s*@Provides\s*\n\s*@Singleton\s*\n\s*def provideExtendedSystem[\s\S]*?(?=\n\s*@Provides|\n\})/gu, '');
  out = out.replace(/\n\s*@Provides\s*\n\s*@Singleton\s*\n\s*def provideClusterSharding[\s\S]*?(?=\n\})/gu, '');
  out = out.replace(/^import akka\.actor\.\{ActorSystem, ExtendedActorSystem\}\n/gmu, '');
  out = out.replace(/^import akka\.actor\.typed\.scaladsl\.adapter\._\n/gmu, '');
  out = out.replace(/^import akka\.cluster\.sharding\.typed\.scaladsl\.ClusterSharding\n/gmu, '');
  out = out.replace(/^import com\.google\.inject\.\{AbstractModule, Module, Provides\}\n/gmu, 'import com.google.inject.{AbstractModule, Module}\n');
  out = out.replace(/^import javax\.inject\.Singleton\n/gmu, '');
  return out;
}

function renderRootBootstrapModule(basePackage, subdomains, isPostgresOutbox) {
  const subInstalls = subdomains.map(s => `    install(new ${s.packageName}.modules.SubdomainModule())`);
  if (isPostgresOutbox) {
    return [
      `package ${basePackage}.modules`,
      '',
      'import com.google.inject.{AbstractModule, Module}',
      '',
      '/** Unified Bounded Context composition root installing isolated subdomain modules (postgres-outbox). */',
      'final class BootstrapModule extends AbstractModule {',
      '  override def configure(): Unit = {',
      ...subInstalls,
      `    installOptionalModule(${JSON.stringify(`${basePackage}.modules.HandwrittenBindingsModule`)})`,
      '  }',
      '',
      '  private def installOptionalModule(className: String): Unit =',
      '    try {',
      '      val cls = Class.forName(className)',
      '      install(cls.getDeclaredConstructor().newInstance().asInstanceOf[Module])',
      '    } catch {',
      '      case _: ClassNotFoundException => ()',
      '    }',
      '}',
      '',
    ].join('\n');
  }
  return [
    `package ${basePackage}.modules`,
    '',
    'import akka.actor.{ActorSystem, ExtendedActorSystem}',
    'import akka.actor.typed.scaladsl.adapter._',
    'import akka.cluster.sharding.typed.scaladsl.ClusterSharding',
    'import com.google.inject.{AbstractModule, Module, Provides}',
    'import javax.inject.Singleton',
    '',
    '/** Unified Bounded Context composition root providing shared Akka singletons once and installing each isolated SubdomainModule. */',
    'final class BootstrapModule extends AbstractModule {',
    '  override def configure(): Unit = {',
    ...subInstalls,
    `    installOptionalModule(${JSON.stringify(`${basePackage}.modules.HandwrittenBindingsModule`)})`,
    '  }',
    '',
    '  private def installOptionalModule(className: String): Unit =',
    '    try {',
    '      val cls = Class.forName(className)',
    '      install(cls.getDeclaredConstructor().newInstance().asInstanceOf[Module])',
    '    } catch {',
    '      case _: ClassNotFoundException => ()',
    '    }',
    '',
    '  @Provides',
    '  @Singleton',
    '  def provideExtendedSystem(system: ActorSystem): ExtendedActorSystem =',
    '    system.asInstanceOf[ExtendedActorSystem]',
    '',
    '  @Provides',
    '  @Singleton',
    '  def provideClusterSharding(system: ActorSystem): ClusterSharding =',
    '    ClusterSharding(system.toTyped)',
    '}',
    '',
  ].join('\n');
}

export function mergeSubdomainRoutes(bcLabel, subdomainRouteBlocks) {
  // Conditional emission (H-28 first slice): health route only when some
  // subdomain actually declares an HTTP surface; otherwise the merged
  // table is explicitly empty, matching per-subdomain conf/routes.
  const hasHttp = subdomainRouteBlocks.some(block =>
    String(block.content).split('\n').some(raw => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+\s+/u.test(raw.trim())));
  const lines = [
    `# Unified Play HTTP routes for ${bcLabel} (subdomain package isolation)`,
    ...(hasHttp ? [
      '# Single HTTP adapter: liveness -> controllers.HealthController; business routes grouped by isolated subdomain.',
      'GET     /health                                                     controllers.HealthController.health()',
    ] : ['# No HTTP surface declared in any subdomain truth: api/controller/snapshot suite not emitted (conditional emission, H-28).']),
  ];
  const seenRoutes = new Map();
  for (const block of subdomainRouteBlocks) {
    const subLines = [];
    for (const raw of String(block.content).split('\n')) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = trimmed.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)\s+(.+)$/u);
      if (m && m[1] === 'GET' && m[2] === '/health') continue;
      if (m) {
        const key = `${m[1]} ${m[2]}`;
        if (seenRoutes.has(key)) {
          throw new Error(
            `V2_SUBDOMAIN_ROUTE_COLLISION: duplicate HTTP route "${key}" across subdomains "${seenRoutes.get(key)}" and "${block.subdomain}"`,
          );
        }
        seenRoutes.set(key, block.subdomain);
      }
      subLines.push(scopeSubdomainRouteLine(raw, block.slug));
    }
    if (subLines.length > 0) {
      lines.push('', `# --- subdomain: ${block.subdomain} (${block.packageName}) ---`, ...subLines);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function renderMergedSerializationConf(rp, subSerializers, allHostSerializers, allEffectSerializers) {
  const q = JSON.stringify;
  const serDecls = [];
  const serBindings = [
    `  ${q(`${rp.commonPackage}.CborSerializable`)} = jackson-cbor`,
    '  "com.google.protobuf.Message" = proto',
  ];
  for (const sub of subSerializers) {
    serDecls.push(`  ${sub.key} = ${q(sub.className)}`);
    for (const poName of sub.poNames) {
      serBindings.push(`  ${q(`${sub.packageName}.infrastructure.proto.${poName}`)} = ${sub.key}`);
    }
  }
  serDecls.push(`  strict-saga = ${q(`${rp.strictSagaPackage}.StrictSagaSerializer`)}`);
  for (const h of allHostSerializers) {
    serDecls.push(`  ${h.key} = ${q(h.serializerClass)}`);
    serBindings.push(`  ${q(h.eventClass)} = ${h.key}`);
  }
  for (const e of allEffectSerializers) {
    serDecls.push(`  ${e.key} = ${q(e.serializerClass)}`);
    serBindings.push(`  ${q(e.eventClass)} = ${e.key}`);
  }
  serBindings.push(`  ${q(`${rp.strictSagaPackage}.StrictDurable`)} = strict-saga`);

  return [
    'akka.actor.allow-java-serialization = off',
    'akka.actor.warn-about-java-serializer-usage = on',
    '',
    'akka.actor.serializers {',
    '  proto = "akka.remote.serialization.ProtobufSerializer"',
    ...serDecls,
    '}',
    '',
    'akka.actor.serialization-bindings {',
    ...serBindings,
    '}',
    '',
  ].join('\n');
}

function renderMergedServiceConf(mergedCanonical, basePackage, bcLabel) {
  const keys = [...new Set(
    (mergedCanonical.structures?.externContracts ?? [])
      .map(ec => ec?.protocol?.endpoint?.urlKey)
      .filter(Boolean),
  )].sort();
  const extKeyLines = keys.length === 0
    ? []
    : [
        '',
        '# GL-27 external connector endpoints (config keys only; values injected by deployment environment)',
        ...keys.map(k => {
          const envVar = k.replace(/[^A-Za-z0-9]+/gu, '_').replace(/^_+|_+$/gu, '').toUpperCase();
          return `${k} = \${${envVar}}`;
        }),
      ];
  return [
    'include "persistence.conf"',
    `play.modules.enabled += ${JSON.stringify(`${basePackage}.modules.BootstrapModule`)}`,
    'play.filters.enabled += "play.filters.csrf.CSRFFilter"',
    'play.http.secret.key = ${PLAY_SECRET}',
    `service.connections.${JSON.stringify(`${bcLabel}-journal`)} = \${MONGO_URI}`,
    `service.connections.${JSON.stringify(`${bcLabel}-readside`)} = \${MYSQL_JDBC_URL}`,
    'db.default.driver = "com.mysql.cj.jdbc.Driver"',
    `db.default.url = \${service.connections.${JSON.stringify(`${bcLabel}-readside`)}}`,
    'db.default.username = ${MYSQL_USER}',
    'db.default.password = ${MYSQL_PASSWORD}',
    ...extKeyLines,
    '',
  ].join('\n');
}

function renderRootBuildShimSbt(bcLabel) {
  return [
    `// Compatibility shim for ${bcLabel} (buildSbtMode="shim").`,
    '// The authoritative sbt build entrypoint is the repository root build.sbt.',
    '// Do not run sbt from generated-scaffold/; run sbt from the project root instead.',
    '',
  ].join('\n');
}

function resolveSubdomainDescriptors(selectedCanonicals, basePackage, subdomainConfigs) {
  const cfgByName = new Map((subdomainConfigs ?? []).map(s => [s.name, s]));
  return selectedCanonicals.map(c => {
    const name = c.subdomain ?? c.context;
    const explicit = cfgByName.get(name);
    const slug = slugifySubdomainPackageSegment(name);
    const packageName = deriveSubdomainPackageName(basePackage, name, explicit?.packageName);
    return {
      name,
      slug,
      packageName,
      pkgDir: packageName.split('.').join('/'),
      serializerId: deriveDeterministicSerializerId(packageName),
      hasHandwrittenTests: explicit?.hasHandwrittenTests ?? null,
      canonical: c,
    };
  });
}

function recordStampedFile(root, rawPath, content, sha, ctx) {
  const relPath = ctx.io.mapV1PathToV2Scaffold(rawPath);
  ctx.writtenMap.set(
    relPath,
    ctx.io.writeArtifact(root, relPath, ctx.io.stampGeneratedHeader(relPath, content, sha)),
  );
}

function emitSubdomainOrchestrationAndBlockC(sub, subExtInts, ctx) {
  const { root, sha, runtimeProfile, writtenMap, allFamilies, io } = ctx;
  const orchestration = emitV1OrchestrationSuite(sub.canonical, {
    packageName: sub.packageName,
    runtimeProfile,
    externalIntegrations: subExtInts,
  });
  for (const [rawPath, content] of Object.entries(orchestration.files)) {
    recordStampedFile(root, rawPath, content, sha, ctx);
  }
  for (const [rawPath, content] of Object.entries(orchestration.handwrittenFiles)) {
    const relPath = rawPath.startsWith('app/') ? `handwritten/scala/${rawPath.slice('app/'.length)}` : rawPath;
    if (!writtenMap.has(relPath)) {
      writtenMap.set(relPath, io.writeArtifact(root, relPath, io.stampGeneratedHeader(relPath, content, sha), { overwrite: false }));
    }
  }

  const blockC = emitV1BlockC(sub.canonical, {
    packageName: sub.packageName,
    runtimeProfile,
    authorityAggs: orchestration.authorityAggs,
    externalProducersByAgg: orchestration.externalProducersByAgg,
    protoSubdir: sub.slug,
    serializerId: sub.serializerId,
  });
  for (const f of blockC.familiesUsed) allFamilies.add(f);
  for (const [rawPath, content] of Object.entries(blockC.files)) {
    const relPath = io.mapV1PathToV2Scaffold(rawPath);
    if (relPath.endsWith('Computations.scala') && writtenMap.has(relPath)) continue;
    recordStampedFile(root, rawPath, content, sha, ctx);
  }
  return { orchestration, blockC };
}

function inspectSubdomainHandwrittenBindings(root, sub, handwrittenDrift) {
  const hwBindingsRel = `handwritten/scala/${sub.pkgDir}/modules/HandwrittenBindingsModule.scala`;
  const hwBindingsAbs = join(root, hwBindingsRel);
  const existing = existsSync(hwBindingsAbs) ? readFileSync(hwBindingsAbs, 'utf8') : null;
  const hwAlreadyInstallsProjection = Boolean(
    existing && /install\s*\(\s*new\s+[A-Za-z0-9_]+ProjectionModule\s*\(\s*\)\s*\)/u.test(existing),
  );
  if (existing && !/\bGeneratedBindingsModule\b/u.test(existing)) {
    handwrittenDrift.push({
      path: hwBindingsRel,
      code: 'HANDWRITTEN_BINDINGS_MISSING_GENERATED_MODULE',
      message: 'existing HandwrittenBindingsModule does not install GeneratedBindingsModule; newly added bindings may not be wired at runtime',
    });
  }
  return { hwBindingsRel, hwAlreadyInstallsProjection };
}

function routeSubdomainBlockDFiles(sub, blockD, ctx) {
  const { root, sha } = ctx;
  const subBootstrapRaw = `app/${sub.pkgDir}/modules/BootstrapModule.scala`;
  for (const [rawPath, content] of Object.entries(blockD.files)) {
    if (rawPath === 'conf/routes') {
      ctx.routeBlocks.push({ subdomain: sub.name, slug: sub.slug, packageName: sub.packageName, content });
    } else if (ROOT_MANAGED_FILES.has(rawPath)) {
      if (!ctx.capturedRootFiles.has(rawPath)) ctx.capturedRootFiles.set(rawPath, content);
    } else if (rawPath.startsWith('app/controllers/') && rawPath !== 'app/controllers/HealthController.scala') {
      const { scopedPath, scopedContent } = scopeSubdomainController(rawPath, content, sub.slug);
      recordStampedFile(root, scopedPath, scopedContent, sha, ctx);
    } else if (rawPath === subBootstrapRaw) {
      recordStampedFile(root, `app/${sub.pkgDir}/modules/SubdomainModule.scala`, convertBootstrapToSubdomainModule(content), sha, ctx);
    } else {
      recordStampedFile(root, rawPath, content, sha, ctx);
    }
  }
}

function writeSubdomainBlockDHandwritten(sub, blockD, hwBindingsRel, ctx) {
  const { root, overwriteCloze, writtenMap, syncedHandwrittenMethods, io } = ctx;
  const methodSpecs = blockD.handwrittenMethodSpecs;
  for (const [hwPath, content] of Object.entries(blockD.handwrittenFiles)) {
    // H-08: dev.conf is root-managed local config (base BootstrapModule),
    // captured here and emitted once by emitRootCompositionFiles.
    if (hwPath === 'handwritten/local/dev.conf') {
      if (!ctx.capturedRootFiles.has(hwPath)) ctx.capturedRootFiles.set(hwPath, content);
      continue;
    }
    const hwRec = io.writeArtifact(root, hwPath, content, { overwrite: overwriteCloze });
    if (hwRec.skippedExisting && methodSpecs?.[hwPath]) {
      const syncRes = syncMissingScalaMethods(hwRec.absPath, methodSpecs[hwPath]);
      if (syncRes.synced) syncedHandwrittenMethods.push({ path: hwPath, addedMethods: syncRes.addedMethods });
    }
    writtenMap.set(hwPath, hwRec);
  }
  writtenMap.set(hwBindingsRel, io.writeArtifact(root, hwBindingsRel, io.renderStarterHandwrittenBindings(sub.packageName), { overwrite: overwriteCloze }));
}

function emitSingleSubdomainFrameworkLayers(sub, ctx) {
  const { root, runtimeProfile, externalIntegrations, allFamilies, handwrittenDrift, generatorDiagnostics } = ctx;
  const subAggNames = new Set((sub.canonical.structures?.aggregates ?? []).map(a => a.name));
  const subExtInts = externalIntegrations.filter(ei => !ei.targetAggregate || subAggNames.has(ei.targetAggregate));
  const { orchestration, blockC } = emitSubdomainOrchestrationAndBlockC(sub, subExtInts, ctx);
  const { hwBindingsRel, hwAlreadyInstallsProjection } = inspectSubdomainHandwrittenBindings(root, sub, handwrittenDrift);

  const blockD = emitV1BlockD(sub.canonical, {
    packageName: sub.packageName,
    runtimeProfile,
    protoPaths: blockC.protoPaths,
    orchestration,
    externalIntegrations: subExtInts,
    nonEmptyComputationsAggs: ctx.nonEmptyComputationsAggs,
    installProjectionInGeneratedBindings: !hwAlreadyInstallsProjection,
  });
  for (const f of blockD.familiesUsed) allFamilies.add(f);
  for (const d of blockD.diagnostics) generatorDiagnostics.push(d);

  routeSubdomainBlockDFiles(sub, blockD, ctx);
  writeSubdomainBlockDHandwritten(sub, blockD, hwBindingsRel, ctx);

  if (blockC.serializerPoNames.length > 0) {
    ctx.subSerializers.push({
      key: `domainProto_${sub.slug}`,
      className: `${sub.packageName}.infrastructure.persistence.DomainProtoSerializer`,
      packageName: sub.packageName,
      poNames: blockC.serializerPoNames,
    });
  }
  ctx.hostSerializers.push(...orchestration.hostSerializers);
  ctx.effectSerializers.push(...orchestration.effectSerializers);
}

function emitRootCompositionFiles({ root, sha, basePackage, bcLabel, mergedCanonical, subdomains, rp, buildSbtMode, ctx }) {
  const { io, writtenMap, capturedRootFiles, routeBlocks, subSerializers, hostSerializers, effectSerializers } = ctx;
  const basePkgDir = basePackage.split('.').join('/');
  const isPostgresOutbox = mergedCanonical.structures?.writeAuthority === 'postgres-outbox';

  const emitRoot = (rawPath, content) => {
    const relPath = io.mapV1PathToV2Scaffold(rawPath);
    writtenMap.set(relPath, io.writeArtifact(root, relPath, io.stampGeneratedHeader(relPath, content, sha), { overwrite: true }));
  };

  emitRoot(`app/${basePkgDir}/modules/BootstrapModule.scala`, renderRootBootstrapModule(basePackage, subdomains, isPostgresOutbox));
  emitRoot('conf/routes', mergeSubdomainRoutes(bcLabel, routeBlocks));
  emitRoot('conf/service.conf', renderMergedServiceConf(mergedCanonical, basePackage, bcLabel));

  if ([subSerializers, hostSerializers, effectSerializers].some(list => list.length > 0)) {
    emitRoot('conf/serialization.conf', renderMergedSerializationConf(rp, subSerializers, hostSerializers, effectSerializers));
  } else if (capturedRootFiles.has('conf/serialization.conf')) {
    emitRoot('conf/serialization.conf', capturedRootFiles.get('conf/serialization.conf'));
  }

  for (const passthrough of ['app/controllers/HealthController.scala', 'conf/persistence.conf', '.scalafmt.conf', '.scalafix.conf', 'project/plugins.sbt']) {
    if (capturedRootFiles.has(passthrough)) emitRoot(passthrough, capturedRootFiles.get(passthrough));
  }

  if (capturedRootFiles.has('conf/application.conf')) {
    const appConf = capturedRootFiles.get('conf/application.conf')
      .replace(/play\.modules\.enabled\s*\+=\s*"[^"]+\.modules\.BootstrapModule"/gu, `play.modules.enabled += "${basePackage}.modules.BootstrapModule"`);
    emitRoot('conf/application.conf', appConf);
  }
  if (capturedRootFiles.has('handwritten/local/dev.conf')) {
    const devConf = capturedRootFiles.get('handwritten/local/dev.conf')
      .replace(/play\.modules\.enabled\s*\+=\s*"[^"]+\.modules\.BootstrapModule"/gu, `play.modules.enabled += "${basePackage}.modules.BootstrapModule"`);
    // Local-only config: written once, never overwritten, never in prod conf.
    writtenMap.set('handwritten/local/dev.conf',
      io.writeArtifact(root, 'handwritten/local/dev.conf', devConf, { overwrite: false }));
  }

  if (buildSbtMode === 'shim') {
    emitRoot('build.sbt', renderRootBuildShimSbt(bcLabel));
  } else if (buildSbtMode !== 'omit') {
    if (capturedRootFiles.has('build.sbt')) emitRoot('build.sbt', capturedRootFiles.get('build.sbt'));
    if (capturedRootFiles.has('project/build.properties')) emitRoot('project/build.properties', capturedRootFiles.get('project/build.properties'));
  }

  writtenMap.set('.github/workflows/ci.yml', io.writeArtifact(root, '.github/workflows/ci.yml', renderGeneratedServiceCiWorkflow(`${mergedCanonical.system ?? 'service'}-${bcLabel}`)));
}

function emitSingleSubdomainBlockA(sub, emitCommonKernel, ctx) {
  const { root, sha, runtimeProfile, overwriteCloze, writtenMap, allFamilies, syncedHandwrittenMethods, io } = ctx;
  const blockARes = scalaStrictCodegenPlugin.generate(sub.canonical, {
    outDir: root,
    packageName: sub.packageName,
    overwriteCloze,
    runtimeProfile,
    includeCommonKernel: emitCommonKernel,
  });
  for (const f of blockARes.familiesUsed) allFamilies.add(f);
  for (const m of blockARes.syncedHandwrittenMethods) syncedHandwrittenMethods.push(m);
  for (const rec of blockARes.files) {
    if (rec.path.startsWith('generated-scaffold/') && existsSync(rec.absPath)) {
      const stamped = io.stampGeneratedHeader(rec.path, readFileSync(rec.absPath, 'utf8'), sha);
      writtenMap.set(rec.path, io.writeArtifact(root, rec.path, stamped));
    } else {
      writtenMap.set(rec.path, rec);
    }
  }
  ctx.nonEmptyComputationsAggs = new Set(blockARes.nonEmptyComputationsAggs);
  if (sub.hasHandwrittenTests !== false) {
    const testKeepRel = `handwritten/test/${sub.pkgDir}/.gitkeep`;
    if (!existsSync(join(root, testKeepRel))) {
      writtenMap.set(testKeepRel, io.writeArtifact(root, testKeepRel, ''));
    }
  }
}

export function generateSubdomainIsolatedBc({
  selectedCanonicals,
  mergedCanonical,
  externalIntegrations,
  basePackage,
  bcLabel,
  outDir,
  domainMap = null,
  subdomainConfigs = null,
  overwriteCloze,
  runtimeProfile = null,
  includeCommonKernel = true,
  includeFrameworkLayers = true,
  syncCoverageManifest,
  buildSbtMode = 'standard',
  io,
}) {
  const root = resolve(outDir);
  const sha = mergedCanonical.canonicalSha256 || 'unsigned';
  const emitCommonKernel = !includeFrameworkLayers && includeCommonKernel;
  const rp = resolveRuntimeProfile({ runtimeProfile });
  const commonPkgDir = rp.commonPackage.split('.').join('/');

  const subdomains = resolveSubdomainDescriptors(selectedCanonicals, basePackage, subdomainConfigs);
  const isolationMeta = buildSubdomainIsolationMetadata({
    basePackage,
    subdomains,
    domainMap,
    buildSbtMode,
  });
  const annotatedCanonical = annotateMergedCanonicalForIsolation(mergedCanonical, selectedCanonicals, isolationMeta);

  const writtenMap = new Map();
  const allFamilies = new Set();
  const syncedHandwrittenMethods = [];
  const handwrittenDrift = [];
  const generatorDiagnostics = [];

  const ctx = {
    root,
    sha,
    runtimeProfile,
    overwriteCloze,
    externalIntegrations,
    writtenMap,
    allFamilies,
    syncedHandwrittenMethods,
    handwrittenDrift,
    generatorDiagnostics,
    capturedRootFiles: new Map(),
    routeBlocks: [],
    subSerializers: [],
    hostSerializers: [],
    effectSerializers: [],
    currentSubdomain: null,
    nonEmptyComputationsAggs: new Set(),
    io,
  };

  for (const sub of subdomains) {
    ctx.currentSubdomain = sub.name;
    emitSingleSubdomainBlockA(sub, emitCommonKernel, ctx);
    if (includeFrameworkLayers) emitSingleSubdomainFrameworkLayers(sub, ctx);
  }

  if (includeFrameworkLayers) {
    emitRootCompositionFiles({
      root, sha, basePackage, bcLabel, mergedCanonical: annotatedCanonical, subdomains, rp, buildSbtMode, ctx,
    });
  }

  const written = [...writtenMap.values()];
  const { currentScaffoldPaths, prunedHandwrittenFiles, staleHandwrittenFiles } = io.updateGeneratedScalaManifest(
    root,
    writtenMap,
    { packageName: basePackage, emitCommonKernel, commonPkgDir },
  );
  const { coverageManifestDrift, coverageManifestSync } = io.auditOrSyncCoverageManifest(
    root,
    annotatedCanonical,
    currentScaffoldPaths,
    syncCoverageManifest,
  );

  return {
    annotatedCanonical,
    result: {
      schemaVersion: 'co-arising.generate-v2/v1',
      generator: `${io.generatorManifest.name}:${io.generatorManifest.version}`,
      generatorSchemaVersion: io.generatorManifest.schemaVersion,
      target: 'scala-cqrs-play-service-v2',
      architecture: '1.0-strict-governance-subdomain-isolated',
      generatedHeader: io.generatedHeaderScala,
      familiesUsed: [...allFamilies],
      packagedSubdomains: annotatedCanonical.packagedSubdomains,
      subdomainIsolation: isolationMeta,
      packageName: basePackage,
      canonicalSha256: sha,
      outDir: root,
      files: written,
      syncedHandwrittenMethods,
      prunedHandwrittenFiles,
      staleHandwrittenFiles,
      handwrittenDrift,
      coverageManifestDrift,
      coverageManifestSync,
      diagnostics: generatorDiagnostics,
    },
  };
}
