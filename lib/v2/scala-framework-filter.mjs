// Single source of truth for offline standalone scalac framework-import filtering (T04).
// Shared by verify-gate.mjs and mutation-gate.mjs so framework-coupled Play/Akka/ScalaPB/ScalikeJDBC
// files are filtered identically across offline verification and mutation testing.
import { readFileSync } from 'node:fs';

export const SBT_FRAMEWORK_IMPORT_RE_WITH_JAVAX = /^\s*import\s+(?:akka\.|play\.|javax\.inject\.|com\.google\.inject\.|com\.google\.protobuf\.|scalapb\.|scalikejdbc\.|[^\s]+\.monarch\.|[^\s]+\.(?:application\.aggregates|application\.process\.[^\s]+(?:SagaModule|MonarchExecution)|infrastructure\.\{?proto|infrastructure\.persistence\.converters|infrastructure\.bootstrap|infrastructure\.readside|infrastructure\.api)\b|[^\s]+\.(?:common\.(?:application|serialization|auth)|infra\.saga)\.)/mu;

export const SBT_FRAMEWORK_IMPORT_RE_NO_JAVAX = /^\s*import\s+(?:akka\.|play\.|com\.google\.inject\.|com\.google\.protobuf\.|scalapb\.|scalikejdbc\.|[^\s]+\.monarch\.|[^\s]+\.(?:application\.aggregates|application\.process\.[^\s]+(?:SagaModule|MonarchExecution)|infrastructure\.\{?proto|infrastructure\.persistence\.converters|infrastructure\.bootstrap|infrastructure\.readside|infrastructure\.api)\b|[^\s]+\.(?:common\.(?:application|serialization|auth)|infra\.saga)\.)/mu;

export function hasSbtFrameworkImport(text, { allowJavaxInject = false } = {}) {
  const rx = allowJavaxInject ? SBT_FRAMEWORK_IMPORT_RE_NO_JAVAX : SBT_FRAMEWORK_IMPORT_RE_WITH_JAVAX;
  return rx.test(text);
}

// Converter files are framework-coupled by location: the facade object
// imports nothing (same-package traits), so import scanning alone would
// pull it into the standalone set while its traits stay excluded.
export function isConverterPath(file) {
  return /[/\\]infrastructure[/\\]persistence[/\\]converters[/\\]/u.test(file);
}

export function filterStandaloneScalaFiles(files, { allowJavaxInject = false } = {}) {
  return files.filter(f => !isConverterPath(f) && !hasSbtFrameworkImport(readFileSync(f, 'utf8'), { allowJavaxInject }));
}
