// Configurable runtime stack profile for Scala/Play/Akka CQRS generation.
// Defaults are `net.imadz` saga-core `0.3.1` / common-core `0.2.2`
// (release prep 2026-12-12, publishLocal-verified, Central pending),
// while allowing projects or
// callers to override organization, package prefixes, artifact coordinates,
// versions, and pinned SHA-256 digests without modifying generator logic.

const SAFE_PKG_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/u;
const SAFE_ARTIFACT_RE = /^[a-z][a-z0-9-]*$/u;
const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export const DEFAULT_RUNTIME_PROFILE = Object.freeze({
  organization: 'net.imadz',
  packagePrefix: 'net.imadz',
  commonPackage: 'net.imadz.common',
  strictSagaPackage: 'net.imadz.infra.saga.strict',
  retrySagaPackage: 'net.imadz.infra.saga.retry',
  legacySagaPackage: 'net.imadz.infra.saga',
  monarchPackage: 'net.imadz.monarch',
  monarchPersistencePackage: 'net.imadz.monarch.persistence',
  commonCoreArtifact: 'common-core',
  // Wave 2 + saga completion: Decision/Disposition/CommandMeta/TxContext contract (common-core hardening/wave2-2026-12-11 d6a2014).
  // Release prep 2026-12-12: 0.2.2 publishLocal verified locally; version
  // suggested, pending Barry confirmation + tag for Maven Central.
  commonCoreVersion: '0.2.2',
  scalaBinaryVersion: '2.13',
  sagaArtifact: 'saga-core',
  // Strict DSL scheme C (Barry 2026-12-11): StrictSaga/StrictSagaStep/
  // StrictPhase builders + ReceiptHelper paradigm + preCheck slot;
  // phase-fixed StrictPhase.prepare/commit/compensate entries
  // (Barry 2026-12-12 slimming, saga-core 1da558e;
  // zone->reservation rename + zoneName removal, saga-core 8b2eb25);
  // idempotent-retry coordinator (Barry 2026-12-12 two recovery modes
  // step 1, saga-core 90d737a); suspended manual-fix + single-step
  // operator surfaces (Barry 2026-12-12, saga-core 113df50).
  // Release prep 2026-12-12: 0.3.1 (Barry's call) publishLocal verified
  // locally from saga-core e1ac554; Maven Central pending Barry pushing
  // the v0.3.1 tag (common-core 0.2.2 must land first). sagaSha256 pins
  // the local publishLocal jar; the Central jar will differ (CI build),
  // so re-pin after release. sagaSymbolicVersion is the binding-schema
  // identifier referenced by examples/bindings, not the jar version;
  // it stays strict-runtime-binding-v1-SNAPSHOT until the binding
  // contract itself is versioned for release.
  sagaVersion: '0.3.1',
  sagaSha256: 'ab0e7eb16363fd59824f5ed8cc310c8adcb3d37c29f12a26784952200c61bdfe',
  sagaSymbolicVersion: 'strict-runtime-binding-v1-SNAPSHOT',
  monarchVersion: '0.3.0',
  monarchArtifacts: Object.freeze([
    Object.freeze({
      name: 'monarch-core',
      version: '0.3.0',
      sha256: '0c7a25eecae28d6f4b14a36c887511ffca5d2a755a5a618b281a271a66310b3b',
    }),
    Object.freeze({
      name: 'monarch-persistence',
      version: '0.3.0',
      sha256: 'f42f1b9946be8f5a659ef067a731eee093e81b7c2df9b3e1ad8abefef4971c55',
    }),
  ]),
});

export function parseMavenCoordinate(coordinate) {
  if (typeof coordinate !== 'string') return null;
  const parts = coordinate.split(':');
  if (parts.length !== 3) return null;
  const [organization, rawArtifact, version] = parts;
  if (!SAFE_PKG_RE.test(organization) || !SAFE_VERSION_RE.test(version)) return null;
  const scalaMatch = /^([a-z][a-z0-9-]*)_(\d+\.\d+)$/u.exec(rawArtifact);
  if (scalaMatch) {
    return {
      organization,
      artifact: scalaMatch[1],
      scalaBinaryVersion: scalaMatch[2],
      version,
    };
  }
  if (!SAFE_ARTIFACT_RE.test(rawArtifact)) return null;
  return { organization, artifact: rawArtifact, scalaBinaryVersion: null, version };
}

export function mavenJarRelPath(organization, artifact, scalaBinaryVersion, version) {
  const fullArtifact = scalaBinaryVersion ? `${artifact}_${scalaBinaryVersion}` : artifact;
  return `${organization.replaceAll('.', '/')}/${fullArtifact}/${version}/${fullArtifact}-${version}.jar`;
}

function firstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function resolveRuntimePackages(raw, packagePrefix) {
  const packages = {
    commonPackage: firstDefined(raw.commonPackage, `${packagePrefix}.common`),
    strictSagaPackage: firstDefined(raw.strictSagaPackage, `${packagePrefix}.infra.saga.strict`),
    retrySagaPackage: firstDefined(raw.retrySagaPackage, `${packagePrefix}.infra.saga.retry`),
    legacySagaPackage: firstDefined(raw.legacySagaPackage, `${packagePrefix}.infra.saga`),
    monarchPackage: firstDefined(raw.monarchPackage, `${packagePrefix}.monarch`),
  };
  packages.monarchPersistencePackage = firstDefined(raw.monarchPersistencePackage, `${packages.monarchPackage}.persistence`);
  for (const [label, pkg] of Object.entries(packages)) {
    if (!SAFE_PKG_RE.test(pkg)) throw new TypeError(`invalid runtime ${label}: ${pkg}`);
  }
  return packages;
}

function resolveMonarchArtifacts(raw, options, { organization, scalaBinaryVersion, monarchVersion }) {
  const monarchSource = firstDefined(raw.monarchArtifacts, options?.runtimeArtifact?.monarchArtifacts, DEFAULT_RUNTIME_PROFILE.monarchArtifacts);
  return Object.freeze(monarchSource.map(item => Object.freeze({
    organization: firstDefined(item.organization, organization),
    name: item.name,
    scalaBinaryVersion: firstDefined(item.scalaBinaryVersion, scalaBinaryVersion),
    version: firstDefined(item.version, monarchVersion),
    sha256: item.sha256,
  })));
}

export function resolveRuntimeProfile(options = {}) {
  const raw = firstDefined(options?.runtimeProfile, options?.runtimeArtifact?.profile, {});
  const parsedCoord = parseMavenCoordinate(options?.runtimeArtifact?.coordinate);

  const organization = firstDefined(raw.organization, parsedCoord?.organization, DEFAULT_RUNTIME_PROFILE.organization);
  const packagePrefix = firstDefined(raw.packagePrefix, raw.organization, parsedCoord?.organization, DEFAULT_RUNTIME_PROFILE.packagePrefix);
  if (!SAFE_PKG_RE.test(organization)) throw new TypeError('invalid runtime organization: ' + organization);
  if (!SAFE_PKG_RE.test(packagePrefix)) throw new TypeError('invalid runtime packagePrefix: ' + packagePrefix);

  const packages = resolveRuntimePackages(raw, packagePrefix);
  const scalaBinaryVersion = firstDefined(raw.scalaBinaryVersion, parsedCoord?.scalaBinaryVersion, DEFAULT_RUNTIME_PROFILE.scalaBinaryVersion);
  const monarchVersion = firstDefined(raw.monarchVersion, DEFAULT_RUNTIME_PROFILE.monarchVersion);

  return Object.freeze({
    organization,
    packagePrefix,
    ...packages,
    commonCoreArtifact: firstDefined(raw.commonCoreArtifact, DEFAULT_RUNTIME_PROFILE.commonCoreArtifact),
    commonCoreVersion: firstDefined(raw.commonCoreVersion, DEFAULT_RUNTIME_PROFILE.commonCoreVersion),
    scalaBinaryVersion,
    sagaArtifact: firstDefined(raw.sagaArtifact, parsedCoord?.artifact, DEFAULT_RUNTIME_PROFILE.sagaArtifact),
    sagaVersion: firstDefined(raw.sagaVersion, parsedCoord?.version, DEFAULT_RUNTIME_PROFILE.sagaVersion),
    sagaSha256: firstDefined(raw.sagaSha256, options?.runtimeArtifact?.sha256, DEFAULT_RUNTIME_PROFILE.sagaSha256),
    sagaSymbolicVersion: firstDefined(raw.sagaSymbolicVersion, DEFAULT_RUNTIME_PROFILE.sagaSymbolicVersion),
    monarchVersion,
    monarchArtifacts: resolveMonarchArtifacts(raw, options, { organization, scalaBinaryVersion, monarchVersion }),
  });
}

export function runtimeFromContract(input) {
  return input?.runtimeProfile ? resolveRuntimeProfile({ runtimeProfile: input.runtimeProfile }) : DEFAULT_RUNTIME_PROFILE;
}
