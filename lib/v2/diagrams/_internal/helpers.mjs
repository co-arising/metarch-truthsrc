export function sanitizeId(raw) {
  return String(raw ?? 'N').replace(/[^A-Za-z0-9_]/gu, '_');
}

export function escapeMermaidLabel(raw) {
  return String(raw ?? '').replace(/"/gu, '\'').replace(/\r?\n/gu, ' ');
}

export function csvCell(val) {
  const s = String(val ?? '');
  if (/[,"\r\n]/u.test(s)) return `"${s.replace(/"/gu, '""')}"`;
  return s;
}

export function firstNonNull(...vals) {
  for (const v of vals) {
    if (v !== null && v !== undefined) return v;
  }
  return '';
}

function normalizeLineageIntegration(it, dm) {
  return {
    ...it,
    id: it.id,
    fromSubdomain: firstNonNull(it.fromSubdomain, it.upstreamSubdomain, dm?.from?.subdomain),
    fromEvent: firstNonNull(it.fromEvent, it.upstreamEvent, dm?.from?.event),
    toSubdomain: firstNonNull(it.toSubdomain, it.downstreamSubdomain, dm?.to?.subdomain),
    toTarget: firstNonNull(it.toTarget, it.downstreamTarget, dm?.to?.command, dm?.to?.port),
    relation: firstNonNull(it.relation, dm?.relation, 'U/D-ACL'),
    boundary: firstNonNull(it.boundary, it.boundaryKind, 'cross-subdomain'),
  };
}

export function normalizeSystemLineageForDiagrams(systemLineage, canonicals = [], domainMap = null) {
  if (!systemLineage) return null;
  const canonicalBySub = new Map(canonicals.map(c => [c.subdomain || c.context, c]));
  const rawSubs = Array.isArray(systemLineage.subdomains) ? systemLineage.subdomains : [];
  const subdomains = rawSubs.map(s => {
    if (typeof s === 'string') {
      const c = canonicalBySub.get(s);
      return {
        system: systemLineage.system || c?.system || 'System',
        subdomain: s,
        subdomainType: c?.subdomainType || 'core',
        boundedContext: c?.context || s,
      };
    }
    return {
      system: s.system || systemLineage.system || 'System',
      subdomain: s.subdomain || s.name || 'default',
      subdomainType: s.subdomainType || 'core',
      boundedContext: s.boundedContext || s.subdomain || 'default',
    };
  });
  const dmById = new Map((domainMap?.integrations ?? []).map(i => [i.id, i]));
  const integrations = (systemLineage.integrations ?? []).map(it => normalizeLineageIntegration(it, dmById.get(it.id)));
  const summary = systemLineage.summary ?? {
    subdomainCount: subdomains.length,
    integrationEdgeCount: integrations.length,
    piiLeakCount: (systemLineage.piiLeaks ?? []).length,
    cycleCount: (systemLineage.cycles ?? []).length,
  };
  return {
    ...systemLineage,
    subdomains,
    integrations,
    summary,
  };
}
