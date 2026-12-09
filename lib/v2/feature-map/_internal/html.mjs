// Self-contained offline HTML renderer for Role x Stage Feature Map & Story Relays (#29).
import { readFileSync } from 'node:fs';

const FEATURE_MAP_HTML_TEMPLATE = readFileSync(
  new URL('./feature-map-template.html', import.meta.url),
  'utf8',
);

function escapeHtml(raw) {
  return String(raw)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function sanitizeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

export function renderFeatureMapHtmlV2(featureMap) {
  const title = escapeHtml(`Feature Map & Story Relays (${featureMap.system}/${featureMap.context})`);
  const embeddedJson = sanitizeJsonForScript(featureMap);
  return FEATURE_MAP_HTML_TEMPLATE
    .replaceAll('{{FEATURE_MAP_TITLE}}', () => title)
    .replace('{{FEATURE_MAP_JSON}}', () => embeddedJson);
}
