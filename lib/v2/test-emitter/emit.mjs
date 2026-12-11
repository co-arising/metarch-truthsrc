// Orchestrates emitting locked Gherkin .feature + executable target BDD oracles + SHA-256 manifest for Canonical Model v2.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { emitGherkinFeature } from '../../ears/emit-gherkin.mjs';
import { buildLockedManifest } from '../../ears/emitters/scala-scalatest.mjs';
import { emitExecutableTsApplicationSpec, emitExecutableTsDomainSpec } from './typescript-node-test.mjs';
import { emitExecutableScalaApplicationSpec, emitExecutableScalaDomainSpec } from './scala-scalatest.mjs';
import {
  emitExecutableScalaStrictApplicationSpec,
  emitExecutableScalaStrictDomainSpec,
} from './scala-strict-scalatest.mjs';
import {
  emitExecutableScalaInterfacesSpec,
  emitExecutableScalaStrictInterfacesSpec,
  emitExecutableTsInterfacesSpec,
} from './interfaces-http.mjs';
import { normalizeWitnessScalars } from './witness-materialize.mjs';
import { emitExecutableScalaConnectorProtocolTckSpecs } from './connector-protocol-tck.mjs';
import { emitExecutableScalaOuterAdapterWiringTckSpec } from './outer-adapter-wiring-tck.mjs';
import { emitExecutableScalaReadsideProjectionTckSpecs } from './readside-projection-tck.mjs';
import { emitExecutableScalaMonarchPersistenceTckSpecs } from './monarch-persistence-tck.mjs';
import { hasHttpApiDeclaration } from '../codegen/http-api-declaration.mjs';

function adaptV2TestIrForGherkin(testIr) {
  return {
    ...testIr,
    scenarios: testIr.scenarios.map(sc => ({
      ...sc,
      examples: (sc.examples ?? []).map(ex => ({
        ...ex,
        witness: normalizeWitnessScalars(ex.witness?.scalars ?? {}),
      })),
    })),
  };
}

function emitBehaviorSpecsForTargets(canonicalV2, beh, { targets, packageName, featurePrefix = '', writeLocked }) {
  const gherkin = emitGherkinFeature(adaptV2TestIrForGherkin(beh.testIr));
  writeLocked(`features/${featurePrefix}${gherkin.path}`, gherkin.content, 'gherkin', beh);

  if (targets.includes('typescript')) {
    const tsSpec = beh.layer === 'application'
      ? emitExecutableTsApplicationSpec(canonicalV2, beh)
      : emitExecutableTsDomainSpec(canonicalV2, beh);
    writeLocked(tsSpec.path, tsSpec.content, 'typescript-node-test', beh);
  }
  if (targets.includes('scala')) {
    const scSpec = beh.layer === 'application'
      ? emitExecutableScalaApplicationSpec(canonicalV2, beh, { packageName })
      : emitExecutableScalaDomainSpec(canonicalV2, beh, { packageName });
    writeLocked(scSpec.path, scSpec.content, 'scala-scalatest', beh);
  }
  if (targets.includes('scala-strict') || targets.includes('scala-cqrs-play-service-v2')) {
    const scStrictSpec = beh.layer === 'application'
      ? emitExecutableScalaStrictApplicationSpec(canonicalV2, beh, { packageName })
      : emitExecutableScalaStrictDomainSpec(canonicalV2, beh, { packageName });
    writeLocked(scStrictSpec.path, scStrictSpec.content, 'scala-strict-scalatest', beh);
  }
}

function emitPlayServiceTckSpecs(canonicalV2, { packageName, writeLocked, syntheticInterfacesSource }) {
  // Conditional emission (H-28 first slice): no HTTP declaration => no
  // api suite in production code, so no locked HTTP oracle either.
  if (hasHttpApiDeclaration(canonicalV2)) {
    const scStrictHttp = emitExecutableScalaStrictInterfacesSpec(canonicalV2, { packageName });
    writeLocked(scStrictHttp.path, scStrictHttp.content, 'scala-strict-interfaces-http', syntheticInterfacesSource);
  }

  const meta = { meta: { sourceSha256: canonicalV2.canonicalSha256 } };
  for (const rsTck of emitExecutableScalaReadsideProjectionTckSpecs(canonicalV2, { packageName })) {
    writeLocked(rsTck.path, rsTck.content, 'scala-readside-projection-tck', {
      target: `${rsTck.readsideName}Projector`,
      sourceFile: `readModels/${rsTck.readModelName}`,
      testIr: meta,
    });
  }
  for (const mTck of emitExecutableScalaMonarchPersistenceTckSpecs(canonicalV2, { packageName })) {
    writeLocked(mTck.path, mTck.content, 'scala-monarch-persistence-tck', {
      target: `${mTck.flowName}MonarchBootstrap`,
      sourceFile: `pipelines/${mTck.rawName}`,
      testIr: meta,
    });
  }
  const wiringTck = emitExecutableScalaOuterAdapterWiringTckSpec(canonicalV2, { packageName });
  if (wiringTck) {
    writeLocked(wiringTck.path, wiringTck.content, 'scala-outer-adapter-wiring-tck', {
      target: 'OuterAdapterWiringTckSpec',
      sourceFile: 'externContracts/outer-adapter-wiring',
      testIr: meta,
    });
  }
}

function filterList(list, pred) {
  return Array.isArray(list) ? list.filter(pred) : [];
}

function sliceCanonicalForSubdomain(canonicalV2, subName) {
  const matchSub = item => item?.subdomain === subName;
  const st = canonicalV2.structures;
  const subAggs = filterList(st?.aggregates, matchSub);
  const subAggNames = new Set(subAggs.map(a => a.name));
  return {
    ...canonicalV2,
    context: subName,
    subdomain: subName,
    behaviors: filterList(canonicalV2.behaviors, matchSub),
    eventFolds: filterList(canonicalV2.eventFolds, f => subAggNames.has(f.aggregate)),
    clozeSlots: filterList(canonicalV2.clozeSlots, matchSub),
    structures: {
      ...st,
      aggregates: subAggs,
      stories: filterList(st?.stories, matchSub),
      readModels: filterList(st?.readModels, matchSub),
      externContracts: filterList(st?.externContracts, matchSub),
      pipelines: filterList(st?.pipelines, matchSub),
    },
  };
}

function emitCanonicalUnitTests(unitCanonical, { targets, packageName, featurePrefix = '', writeLocked }) {
  for (const beh of unitCanonical.behaviors) {
    emitBehaviorSpecsForTargets(unitCanonical, beh, { targets, packageName, featurePrefix, writeLocked });
  }

  const syntheticInterfacesSource = {
    target: `${unitCanonical.context}.interfaces.http`,
    sourceFile: 'interfaces/http',
    testIr: { meta: { sourceSha256: unitCanonical.canonicalSha256 } },
  };
  if (targets.includes('scala')) {
    const scHttp = emitExecutableScalaInterfacesSpec(unitCanonical, { packageName });
    writeLocked(scHttp.path, scHttp.content, 'scala-interfaces-http', syntheticInterfacesSource);
  }
  if (targets.includes('scala-cqrs-play-service-v2')) {
    emitPlayServiceTckSpecs(unitCanonical, { packageName, writeLocked, syntheticInterfacesSource });
  }
  if (targets.includes('scala-strict') || targets.includes('scala-cqrs-play-service-v2')) {
    for (const tck of emitExecutableScalaConnectorProtocolTckSpecs(unitCanonical, { packageName })) {
      writeLocked(tck.path, tck.content, 'scala-connector-protocol-tck', {
        target: `${tck.portName}ConnectorImpl`,
        sourceFile: `externContracts/${tck.portName}`,
        testIr: { meta: { sourceSha256: unitCanonical.canonicalSha256 } },
      });
    }
  }
}

export function emitV2ExecutableTests(canonicalV2, {
  outDir,
  targets = ['typescript'],
  packageName = 'example.v2',
} = {}) {
  const root = resolve(outDir);
  const testsRoot = join(root, 'generated-tests');
  const manifestEntries = [];
  const emitted = [];

  const writeLocked = (relUnderTests, content, kind, behavior) => {
    const dest = join(testsRoot, relUnderTests);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, 'utf8');
    const sha256 = createHash('sha256').update(content).digest('hex');
    manifestEntries.push({
      relativePath: relative(testsRoot, dest),
      sha256,
      sourceFile: behavior.sourceFile,
      sourceSha256: behavior.testIr.meta.sourceSha256,
    });
    emitted.push({ kind, target: behavior.target, file: dest, relativePath: relUnderTests, sha256 });
  };

  if (canonicalV2.subdomainIsolation?.enabled) {
    for (const sub of canonicalV2.subdomainIsolation.subdomains) {
      const subCanonical = sliceCanonicalForSubdomain(canonicalV2, sub.name);
      emitCanonicalUnitTests(subCanonical, {
        targets,
        packageName: sub.packageName,
        featurePrefix: `${sub.name}/`,
        writeLocked,
      });
    }
  } else {
    emitCanonicalUnitTests(canonicalV2, { targets, packageName, writeLocked });
  }
  if (targets.includes('typescript')) {
    const tsHttp = emitExecutableTsInterfacesSpec(canonicalV2);
    writeLocked(tsHttp.path, tsHttp.content, 'typescript-interfaces-http', {
      target: `${canonicalV2.context}.interfaces.http`,
      sourceFile: 'interfaces/http',
      testIr: { meta: { sourceSha256: canonicalV2.canonicalSha256 } },
    });
  }

  const manifestPath = join(testsRoot, 'manifest.sha256.json');
  const manifest = buildLockedManifest(manifestEntries, { generatorVersion: 'co-arising-v2/2.0' });
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  return {
    schemaVersion: 'co-arising.emit-tests-v2/v1',
    canonicalSha256: canonicalV2.canonicalSha256,
    targets,
    manifestFile: manifestPath,
    manifestCount: manifestEntries.length,
    emitted,
  };
}
