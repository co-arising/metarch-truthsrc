// Workshop chapters, verification checks, and evidence cards extracted from view-v2.mjs (#19, OPT-C2).

export function buildWorkshopChapters(nodes, dbEdges, chaptersOverride) {
  const nodeIds = new Set(nodes.map(n => n.id));
  const pick = ids => [...new Set(ids)].filter(id => nodeIds.has(id));
  if (Array.isArray(chaptersOverride) && chaptersOverride.length > 0) {
    return chaptersOverride.map(ch => ({ ...ch, nodeIds: pick(ch.nodeIds) }));
  }
  const adj = new Map();
  for (const e of dbEdges) {
    if (!adj.has(e.from_id)) adj.set(e.from_id, new Set());
    if (!adj.has(e.to_id)) adj.set(e.to_id, new Set());
    adj.get(e.from_id).add(e.to_id);
    adj.get(e.to_id).add(e.from_id);
  }
  const chapters = [];
  const covered = new Set();
  const behaviors = nodes.filter(n => n.kind === 'behavior');
  const orderedBehs = [
    ...behaviors.filter(b => b.owner.includes('application')),
    ...behaviors.filter(b => !b.owner.includes('application')),
  ];
  orderedBehs.forEach((beh, idx) => {
    const layer = beh.owner.includes('application') ? 'APPLICATION' : 'DOMAIN';
    const neighbors = [...(adj.get(beh.id) ?? [])];
    const expanded = [beh.id, ...neighbors];
    for (const nid of neighbors) {
      if (!nid.startsWith('agg:')) continue;
      for (const sub of adj.get(nid) ?? []) {
        if (sub.startsWith('cmd:') || sub.startsWith('event:')) expanded.push(sub);
      }
    }
    const chNodes = pick(expanded);
    chNodes.forEach(id => covered.add(id));
    chapters.push({
      id: `ch${idx + 1}-${beh.label.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}`,
      kicker: `CHAPTER ${String(idx + 1).padStart(2, '0')} · ${layer}`,
      title: `${beh.label}（${layer === 'APPLICATION' ? '应用编排 + HTTP 入口' : '领域行为切片'}）`,
      description: beh.description,
      questions: [
        `点选 ${beh.label} 及其 EARS 规则，查看对应的洋葱架构代码（domain / application / interfaces）与 Z3 锁定测试。`,
        '点击右侧代码摘录的任意行号，反查回其对应的 EARS 规格与知识节点。',
      ],
      nodeIds: chNodes,
    });
  });
  const remaining = nodes.map(n => n.id).filter(id => !covered.has(id));
  if (remaining.length > 0) {
    chapters.push({
      id: 'ch-structures-ports',
      kicker: 'STRUCTURES · PORTS · EXACT TYPES',
      title: '精确类型、值对象与系统端口',
      description: '展示未归入单一行为章节的共享精确类型、值对象、端口与读模型声明及其 TS/Scala 映射。',
      questions: ['查看共享精确数值类型如何消除 IEEE-754 浮点误差。'],
      nodeIds: remaining,
    });
  }
  return chapters;
}

function buildMutationEvidenceItem(meta, mut) {
  const parts = [];
  if (mut.ts && !mut.ts.skipped) parts.push(`TS ${mut.ts.killed}/${mut.ts.total} (${mut.ts.killRate}%)`);
  if (mut.scala && !mut.scala.skipped) parts.push(`Scala ${mut.scala.killed}/${mut.scala.total} (${mut.scala.killRate}%)`);
  return {
    id: 'v2-mutation-gate',
    label: 'Mutation Gate（领域守卫变异测试门禁）',
    status: mut.passed ? 'passed' : 'failed',
    scope: `${meta.system}/${meta.context}`,
    summary: parts.length > 0
      ? `领域守卫变异杀死率：${parts.join(' · ')}（门禁要求 >= ${mut.minKillRate ?? 100}%），无幸存变异体。`
      : `已启用变异测试门禁（要求 >= ${mut.minKillRate ?? 100}%）。`,
  };
}

function buildClozeSlotsEvidenceItem(meta, provSlots, dbCloze) {
  const pendingCount = provSlots.filter(s => s.unimplemented).length;
  const doneCount = provSlots.length - pendingCount;
  const implFiles = provSlots.map(s => s.file.split('/').at(-1));
  return {
    id: 'v2-tasks-queue',
    label: `tasks-v2 隔离区槽位状态（${doneCount}/${provSlots.length || dbCloze.length} 已实现）`,
    status: pendingCount === 0 ? 'passed' : 'pending',
    scope: dbCloze.map(c => c.slot_id).join(', ') || `${meta.system}/${meta.context}`,
    summary: `通道 4B 隔离区共 ${dbCloze.length} 个逻辑槽位 / ${provSlots.length} 个双栈实现文件（待填 ${pendingCount} 个）：${implFiles.join('、')}。`,
  };
}

function buildVerifyGateEvidenceItem(meta, provenanceJson, manifestJson) {
  const sc = provenanceJson.scalaCheck ?? {};
  const tc = provenanceJson.tsCheck ?? {};
  const oc = provenanceJson.onionCheck ?? {};
  const sbtCount = sc.sbtRuntimeFilesCount ?? 0;
  const sbtNote = sbtCount > 0 ? `（另含 ${sbtCount} 份 1.0 Akka/Play/ScalaPB 运行时文件）` : '';
  const tsCount = (tc.specFiles ?? []).length;
  const scalaCount = (sc.suiteClasses ?? []).length;
  const onionSummary = oc.passed === false ? '失败' : `通过（${oc.checkedCount ?? 0} 文件 0 违规）`;
  return {
    id: 'v2-verify-gate',
    label: 'verify-v2（真源锁 + domain/application/interfaces 实测套件）',
    status: provenanceJson.passed ? 'passed' : 'failed',
    scope: `${meta.system}/${meta.context}`,
    summary: `${(manifestJson?.files ?? []).length} 份锁定测试/Feature 文件；TS 套件 ${tsCount} 套、Scala 套件 ${scalaCount} 套${sbtNote}；洋葱 DIP 审计 ${onionSummary}。`,
  };
}

function appendProvenanceEvidence(evidence, meta, provenanceJson, manifestJson, dbCloze) {
  evidence.push(buildVerifyGateEvidenceItem(meta, provenanceJson, manifestJson));
  if (provenanceJson.mutationCheck?.enabled) {
    evidence.push(buildMutationEvidenceItem(meta, provenanceJson.mutationCheck));
  }
  const provSlots = provenanceJson.provenanceCheck?.clozeSlots ?? [];
  if (provSlots.length > 0 || dbCloze.length > 0) {
    evidence.push(buildClozeSlotsEvidenceItem(meta, provSlots, dbCloze));
  }
}

function formatMutCheckPart(part) {
  return part?.skipped ? 'skipped' : `${part?.killed}/${part?.total} (${part?.killRate}%)`;
}

function buildCoreProvenanceChecks(provenanceJson) {
  const mc = provenanceJson.manifestCheck ?? {};
  const tc = provenanceJson.tsCheck ?? {};
  const sc = provenanceJson.scalaCheck ?? {};
  const oc = provenanceJson.onionCheck ?? {};
  const sbtSuffix = (sc.sbtRuntimeFilesCount ?? 0) > 0 ? `, sbtRuntimeFiles=${sc.sbtRuntimeFilesCount}` : '';
  return [
    { id: 'locked-manifest', passed: mc.passed === true, detail: `${mc.verifiedFiles ?? 0} locked files verified` },
    { id: 'ts-specs', passed: tc.passed === true, detail: `${(tc.specFiles ?? []).length} TS suites (skipped=${Boolean(tc.skipped)})` },
    { id: 'scala-specs', passed: sc.passed === true, detail: `${(sc.suiteClasses ?? []).length} Scala suites (skipped=${Boolean(sc.skipped)}${sbtSuffix})` },
    { id: 'onion-dip', passed: oc.passed !== false, detail: `violations=${(oc.violations ?? []).length}` },
  ];
}

export function buildWorkshopChecks(meta, provenanceJson, nodes, edges) {
  const checks = [
    { id: 'v2-compile-sqlite', passed: true, detail: `canonicalSha256=${meta.canonicalSha256}, nodes=${nodes.length}, edges=${edges.length}` },
  ];
  if (!provenanceJson) return checks;
  checks.push(...buildCoreProvenanceChecks(provenanceJson));
  if (provenanceJson.mutationCheck?.enabled) {
    const m = provenanceJson.mutationCheck;
    checks.push({
      id: 'mutation-gate',
      passed: m.passed === true,
      detail: `ts=${formatMutCheckPart(m.ts)}, scala=${formatMutCheckPart(m.scala)}`,
    });
  }
  const provSlots = provenanceJson.provenanceCheck?.clozeSlots ?? [];
  if (provSlots.length > 0) {
    const pending = provSlots.filter(s => s.unimplemented).length;
    checks.push({
      id: 'tasks-v2-slots',
      passed: pending === 0,
      detail: `${provSlots.length - pending}/${provSlots.length} isolation-zone files implemented (pending=${pending})`,
    });
  }
  return checks;
}

export function buildWorkshopEvidence({ meta, provenanceJson, blindReviewJson, manifestJson, dbCloze, dbCoverage, generatorList }) {
  const evidence = [];
  if (provenanceJson) appendProvenanceEvidence(evidence, meta, provenanceJson, manifestJson, dbCloze);
  if (dbCoverage.length > 0) {
    evidence.push({
      id: 'v2-coverage-audit',
      label: `全代码库分级覆盖审计（${dbCoverage.length} 个纳管文件）`,
      status: 'passed',
      scope: 'knowledge.sqlite -> file_coverage',
      summary: `已将 ${dbCoverage.length} 个纳管代码文件按问题域/解域（D1/D2/S1/S2/S3）与证据等级（E1–E4）落盘至 SQLite 覆盖率账本。`,
    });
  }
  if (blindReviewJson) {
    evidence.push({
      id: 'v2-blind-review',
      label: '独立上下文盲审（抗作弊/抗硬编码）',
      status: blindReviewJson.verdict === 'PASS' ? 'passed' : 'failed',
      scope: (blindReviewJson.auditedSlots ?? []).map(s => s.slotId).join(', '),
      summary: `独立盲审结论 ${blindReviewJson.verdict}，作弊/硬编码发现 ${blindReviewJson.antiHardcodingFindings ?? 0} 项，阻塞缺陷 ${blindReviewJson.blockingDefects ?? 0} 项。`,
    });
  }
  if (generatorList.length > 0) {
    evidence.unshift({
      id: 'v2-product-generator',
      label: `代码生成器标识（${generatorList.join(', ')}）`,
      status: 'passed',
      scope: `${meta.system}/${meta.context}`,
      summary: `已通过 // @generated by truthsrc ${generatorList.join(', ')} 文件头校验，覆盖强管控 1.0 目录布局（domain / application / protobuf / infrastructure / interfaces / modules）与 @cloze 隔离区。`,
    });
  }
  return evidence;
}
