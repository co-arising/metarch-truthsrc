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

function emitBehaviorSpecsForTargets(canonicalV2, beh, { targets, packageName, writeLocked }) {
  const gherkin = emitGherkinFeature(adaptV2TestIrForGherkin(beh.testIr));
  writeLocked(`features/${gherkin.path}`, gherkin.content, 'gherkin', beh);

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
  const scStrictHttp = emitExecutableScalaStrictInterfacesSpec(canonicalV2, { packageName });
  writeLocked(scStrictHttp.path, scStrictHttp.content, 'scala-strict-interfaces-http', syntheticInterfacesSource);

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

  for (const beh of canonicalV2.behaviors) {
    emitBehaviorSpecsForTargets(canonicalV2, beh, { targets, packageName, writeLocked });
  }

  const syntheticInterfacesSource = {
    target: `${canonicalV2.context}.interfaces.http`,
    sourceFile: 'interfaces/http',
    testIr: { meta: { sourceSha256: canonicalV2.canonicalSha256 } },
  };
  if (targets.includes('typescript')) {
    const tsHttp = emitExecutableTsInterfacesSpec(canonicalV2);
    writeLocked(tsHttp.path, tsHttp.content, 'typescript-interfaces-http', syntheticInterfacesSource);
  }
  if (targets.includes('scala')) {
    const scHttp = emitExecutableScalaInterfacesSpec(canonicalV2, { packageName });
    writeLocked(scHttp.path, scHttp.content, 'scala-interfaces-http', syntheticInterfacesSource);
  }
  if (targets.includes('scala-cqrs-play-service-v2')) {
    emitPlayServiceTckSpecs(canonicalV2, { packageName, writeLocked, syntheticInterfacesSource });
  }
  if (targets.includes('scala-strict') || targets.includes('scala-cqrs-play-service-v2')) {
    for (const tck of emitExecutableScalaConnectorProtocolTckSpecs(canonicalV2, { packageName })) {
      writeLocked(tck.path, tck.content, 'scala-connector-protocol-tck', {
        target: `${tck.portName}ConnectorImpl`,
        sourceFile: `externContracts/${tck.portName}`,
        testIr: { meta: { sourceSha256: canonicalV2.canonicalSha256 } },
      });
    }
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
