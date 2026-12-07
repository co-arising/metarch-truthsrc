import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * Non-destructively append any missing Scala `override def` stubs into an existing
 * handwritten isolation class without overwriting or altering existing user code.
 */
export function syncMissingScalaMethods(absPath, methodEntries) {
  if (!existsSync(absPath) || !Array.isArray(methodEntries) || methodEntries.length === 0) {
    return { synced: false, addedMethods: [] };
  }
  const existing = readFileSync(absPath, 'utf8');
  const stripped = existing.replace(/\/\/[^\n]*/gu, '');
  const missing = methodEntries.filter(m => {
    const escaped = String(m.name).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return !new RegExp(`\\bdef\\s+${escaped}\\b`, 'u').test(stripped);
  });
  if (missing.length === 0) {
    return { synced: false, addedMethods: [] };
  }
  const closeIdx = existing.lastIndexOf('}');
  if (closeIdx < 0) {
    return { synced: false, addedMethods: [] };
  }
  const before = existing.slice(0, closeIdx).replace(/\s*$/u, '');
  const after = existing.slice(closeIdx);
  const block = missing.map(m => m.snippet).join('\n\n');
  writeFileSync(absPath, `${before}\n\n${block}\n${after}`, 'utf8');
  return { synced: true, addedMethods: missing.map(m => m.name) };
}
