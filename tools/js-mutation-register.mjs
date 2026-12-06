// Preload script registered via NODE_OPTIONS="--import ..." during JS mutation runs.
// No-op unless TRUTHSRC_MUTANT_PATCH is set in the environment.
import { register } from 'node:module';

const rawPatch = process.env.TRUTHSRC_MUTANT_PATCH;
if (rawPatch) {
  const patch = JSON.parse(rawPatch);
  register('./js-mutation-hooks.mjs', import.meta.url, { data: patch });
}
