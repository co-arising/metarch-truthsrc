// Pure Scala version, Maven/Coursier/Ivy classpath discovery, and standalone file partitioning (#19).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, relative, sep } from 'node:path';
import { hasSbtFrameworkImport, isConverterPath } from '../../scala-framework-filter.mjs';
import { collectFiles } from './files.mjs';

export function readExpectedScalaVersion(rootDir) {
  const candidates = [
    join(rootDir, 'generated-scaffold/build.sbt'),
    join(rootDir, 'build.sbt'),
  ];
  for (const sbtPath of candidates) {
    if (!existsSync(sbtPath)) continue;
    const text = readFileSync(sbtPath, 'utf8');
    const m = text.match(/scalaVersion\s*:=\s*"((\d+\.\d+)(?:\.\d+)?)"/u);
    if (m) {
      return {
        fullVersion: m[1],
        binaryVersion: m[2],
        sourceFile: relative(rootDir, sbtPath).split(sep).join('/'),
      };
    }
  }
  return null;
}

export function candidateMavenRoots(env = process.env, homeDir = homedir()) {
  const roots = [];
  const push = p => {
    if (p && !roots.includes(p)) roots.push(p);
  };
  const home = homeDir || env.HOME || env.USERPROFILE || '';
  if (env.COURSIER_CACHE) {
    push(join(env.COURSIER_CACHE, 'https/repo1.maven.org/maven2'));
    push(env.COURSIER_CACHE);
  }
  if (home) {
    push(join(home, 'Library/Caches/Coursier/v1/https/repo1.maven.org/maven2'));
    const xdgCache = env.XDG_CACHE_HOME || join(home, '.cache');
    push(join(xdgCache, 'coursier/v1/https/repo1.maven.org/maven2'));
    push(join(home, '.m2/repository'));
    push(join(home, '.ivy2/cache'));
  }
  if (env.LOCALAPPDATA) {
    push(join(env.LOCALAPPDATA, 'Coursier/cache/v1/https/repo1.maven.org/maven2'));
  }
  return roots;
}

function compareVersionSegments(a, b) {
  const pa = String(a).split(/[.-]/u).map(x => Number.parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/u).map(x => Number.parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return String(a).localeCompare(String(b));
}

export function findScalaTestJarsInRoot(baseDir, scalaBinaryVersion) {
  if (!existsSync(baseDir)) return [];
  const v = scalaBinaryVersion || '2.12';
  const mavenDirs = [
    `org/scalatest/scalatest-funsuite_${v}`,
    `org/scalatest/scalatest-core_${v}`,
    'org/scalatest/scalatest-compatible',
    `org/scalactic/scalactic_${v}`,
    `org/scala-lang/modules/scala-xml_${v}`,
    'org/apache/sshd/sshd-core',
    'org/apache/sshd/sshd-common',
    'org/apache/sshd/sshd-sftp',
    'org/slf4j/slf4j-api',
    'javax/inject/javax.inject',
  ];
  const ivyDirs = [
    `org.scalatest/scalatest-funsuite_${v}/jars`,
    `org.scalatest/scalatest-core_${v}/jars`,
    'org.scalatest/scalatest-compatible/jars',
    `org.scalactic/scalactic_${v}/jars`,
    `org.scala-lang.modules/scala-xml_${v}/jars`,
    'org.apache.sshd/sshd-core/jars',
    'org.apache.sshd/sshd-common/jars',
    'org.apache.sshd/sshd-sftp/jars',
    'org.slf4j/slf4j-api/jars',
    'javax.inject/javax.inject/jars',
  ];

  const jars = [];
  for (let idx = 0; idx < mavenDirs.length; idx += 1) {
    const dir = join(baseDir, mavenDirs[idx]);
    if (existsSync(dir)) {
      const versions = readdirSync(dir).sort(compareVersionSegments);
      for (let i = versions.length - 1; i >= 0; i -= 1) {
        const vDir = join(dir, versions[i]);
        if (!statSync(vDir).isDirectory()) continue;
        const found = collectFiles(vDir, '.jar').filter(j => !j.endsWith('-sources.jar') && !j.endsWith('-javadoc.jar'));
        if (found.length > 0) {
          jars.push(found[0]);
          break;
        }
      }
      continue;
    }
    const ivyDir = join(baseDir, ivyDirs[idx]);
    if (existsSync(ivyDir)) {
      const found = collectFiles(ivyDir, '.jar').filter(j => !j.endsWith('-sources.jar') && !j.endsWith('-javadoc.jar'));
      if (found.length > 0) jars.push(found[found.length - 1]);
    }
  }
  return jars;
}

export function resolveScalaTestClasspath({
  scalaClasspath = null,
  scalaBinaryVersion = null,
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const explicit = scalaClasspath || env.COARISING_SCALA_CP || '';
  if (explicit) {
    const entries = explicit
      .split(delimiter)
      .flatMap(part => (delimiter === ':' ? [part] : part.split(':')))
      .map(s => s.trim())
      .filter(Boolean)
      .filter(p => existsSync(p));
    if (entries.length > 0) {
      return { jars: entries, source: scalaClasspath ? 'flag' : 'env', searchedRoots: [] };
    }
    return { jars: [], source: 'explicit-missing', searchedRoots: [explicit] };
  }

  const roots = candidateMavenRoots(env, homeDir);
  const versionsToTry = scalaBinaryVersion
    ? [scalaBinaryVersion, scalaBinaryVersion === '2.13' ? '2.12' : '2.13']
    : ['2.12', '2.13'];

  for (const binVer of versionsToTry) {
    for (const root of roots) {
      const jars = findScalaTestJarsInRoot(root, binVer);
      if (jars.length >= 3) {
        return { jars, source: `cache:${root}`, binaryVersion: binVer, searchedRoots: roots };
      }
    }
  }
  return { jars: [], source: 'not-found', searchedRoots: roots };
}

export function partitionStandaloneScalaFiles(files, { allowJavaxInject = false } = {}) {
  const standalone = [];
  const sbtFramework = [];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    if (isConverterPath(f) || hasSbtFrameworkImport(src, { allowJavaxInject }) || /\bAggregateCommandDispatcher\b/u.test(src)) sbtFramework.push(f);
    else standalone.push(f);
  }
  return { standalone, sbtFramework };
}
