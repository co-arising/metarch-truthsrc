// Markdown renderer extracted from system-lineage.mjs (#19, OPT-C2).

export function renderSystemLineageMarkdown(report) {
  const lines = [
    `# System Multi-Subdomain Field Lineage & Compliance Report (${report.system})`,
    '',
    `- **Status**: \`${report.passed ? 'PASS' : 'BLOCKED'}\``,
    `- **Subdomains**: ${report.subdomains.join(', ')}`,
    `- **Integrations**: ${report.integrations.length} (${report.integrations.filter(i => i.boundaryKind === 'cross-bc').length} cross-BC, ${report.integrations.filter(i => i.boundaryKind === 'same-bc').length} same-BC)`,
    `- **PII Taint Leaks**: ${report.piiLeaks.length}`,
    `- **Cycles**: ${report.cycles.length}`,
    '',
    '## 1. Subdomain Topology & Bounded Context Deployment Map',
    '',
    '```mermaid',
    'flowchart LR',
  ];

  const bcList = report.boundedContexts ?? [];
  const hosted = new Set();
  for (const bc of bcList) {
    const bcId = bc.name.replace(/[^A-Za-z0-9_]/gu, '_');
    lines.push(`  subgraph ${bcId}["BC: ${bc.name}"]`);
    for (const s of bc.subdomains) {
      hosted.add(s);
      const sId = s.replace(/[^A-Za-z0-9_]/gu, '_');
      lines.push(`    sub_${sId}["Subdomain: ${s}"]`);
    }
    lines.push('  end');
  }
  for (const s of report.subdomains) {
    if (!hosted.has(s)) {
      const sId = s.replace(/[^A-Za-z0-9_]/gu, '_');
      lines.push(`  sub_${sId}["Subdomain: ${s}"]`);
    }
  }
  for (const integ of report.integrations) {
    const fromId = `sub_${integ.upstreamSubdomain.replace(/[^A-Za-z0-9_]/gu, '_')}`;
    const toId = `sub_${integ.downstreamSubdomain.replace(/[^A-Za-z0-9_]/gu, '_')}`;
    const label = `${integ.upstreamEvent} -> ${integ.downstreamTarget} (${integ.boundaryKind})`;
    lines.push(`  ${fromId} -->|"${label}"| ${toId}`);
  }
  lines.push('```', '');

  if (report.integrations.length > 0) {
    lines.push('## 2. Cross-Subdomain ACL Field Mappings', '');
    lines.push('| Integration | Upstream Event | Downstream Target | Boundary | Field Mappings |');
    lines.push('| :--- | :--- | :--- | :---: | :--- |');
    for (const integ of report.integrations) {
      const mapStr = (integ.fieldMappings ?? []).map(m => `${m.from} -> ${m.to}`).join(', ') || '—';
      lines.push(`| \`${integ.id}\` | \`${integ.upstreamSubdomain}.${integ.upstreamEvent}\` | \`${integ.downstreamSubdomain}.${integ.downstreamTarget}\` | \`${integ.boundaryKind}\` | ${mapStr} |`);
    }
    lines.push('');
  }

  if (report.piiLeaks.length > 0) {
    lines.push('## 3. Multi-Hop PII / Secret Taint Leaks (BLOCKED)', '');
    for (const leak of report.piiLeaks) {
      lines.push(`- **[${leak.reason}]** \`${leak.path}\``);
    }
    lines.push('');
  }

  if (report.diagnostics.length > 0) {
    lines.push('## 4. Diagnostics', '');
    for (const d of report.diagnostics) {
      lines.push(`- **[${d.severity.toUpperCase()}] \`${d.code}\`**: ${d.message}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
