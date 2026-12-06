// Node 22 ESM loader hook that applies a single in-memory AST mutant patch
// without ever touching source files on disk.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

let activePatch = null;

export function initialize(data) {
  if (data && typeof data.targetUrl === 'string') {
    activePatch = data;
  }
}

export async function load(url, context, nextLoad) {
  if (!activePatch || url !== activePatch.targetUrl) {
    return nextLoad(url, context);
  }
  const source = fs.readFileSync(fileURLToPath(url), 'utf8');
  const mutated = source.slice(0, activePatch.start) + activePatch.replacement + source.slice(activePatch.end);
  return {
    format: 'module',
    shortCircuit: true,
    source: mutated,
  };
}
