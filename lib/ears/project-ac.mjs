// Projection 1 (Style E): Deterministic read-only PM-friendly plain-language AC (.md).
import { createHash } from 'node:crypto';

const formatCompactBinary = expr => `${formatExprCompact(expr.left)} ${expr.op} ${formatExprCompact(expr.right)}`;

const COMPACT_EXPR_FORMATTERS = {
  var: e => e.name,
  string: e => `"${e.value}"`,
  number: e => e.value,
  boolean: e => String(e.value),
  none: () => 'none',
  member: e => `${formatExprCompact(e.object)}.${e.field}`,
  index: e => `${formatExprCompact(e.collection)}[${formatExprCompact(e.index)}]`,
  call: e => `${e.name}(${e.args.map(formatExprCompact).join(', ')})`,
  host: e => `@host(${e.name})`,
  neg: e => `-${formatExprCompact(e.argument)}`,
  arith: formatCompactBinary,
  compare: formatCompactBinary,
  not: e => `not ${formatExprCompact(e.argument)}`,
  binary: formatCompactBinary,
  emptiness: e => `${formatExprCompact(e.target)} is ${e.check}`,
  in: e => `${formatExprCompact(e.element)} in ${formatMembershipTarget(e.target)}`,
  quantifier: e => `${e.quantifier} ${e.variable} in ${formatExprCompact(e.collection)} : ${formatExprCompact(e.body)}`,
};

function formatExprCompact(expr) {
  if (!expr) return '';
  return COMPACT_EXPR_FORMATTERS[expr.kind]?.(expr) ?? '';
}

function formatMembershipTarget(target) {
  if (target.kind === 'set') return `{${target.elements.map(formatExprCompact).join(', ')}}`;
  if (target.kind === 'interval') {
    const l = target.leftInclusive ? '[' : '(';
    const r = target.rightInclusive ? ']' : ')';
    return `${l}${formatExprCompact(target.min)}..${formatExprCompact(target.max)}${r}`;
  }
  return formatExprCompact(target);
}

function buildLabelMap(spec) {
  const map = new Map();
  for (const p of spec.where) {
    map.set(p.name, p.label || p.name);
  }
  for (const ext of spec.externs) {
    map.set(ext.name, ext.label || ext.name);
  }
  return map;
}

function renderQuotedPhrase(phrase, lang) {
  return lang === 'zh' ? `“${phrase}”` : `"${phrase}"`;
}

function renderBinaryCondition(expr, labelMap, lang) {
  const left = renderConditionNatural(expr.left, labelMap, lang);
  const right = renderConditionNatural(expr.right, labelMap, lang);
  if (lang === 'zh') return expr.op === 'and' ? `${left}且${right}` : `${left}或${right}`;
  return `${left} ${expr.op} ${right}`;
}

function renderEmptinessCondition(expr, lang) {
  const target = `\`${formatExprCompact(expr.target)}\``;
  if (lang === 'zh') return expr.check === 'empty' ? `${target}为空` : `${target}非空`;
  return `${target} is ${expr.check}`;
}

function renderConditionNatural(expr, labelMap, lang) {
  if (!expr) return '';
  if ((expr.kind === 'var' || expr.kind === 'call') && labelMap.has(expr.name)) {
    return renderQuotedPhrase(labelMap.get(expr.name), lang);
  }
  if (expr.kind === 'not') {
    const inner = renderConditionNatural(expr.argument, labelMap, lang);
    return lang === 'zh' ? `不满足${inner}` : `not (${inner})`;
  }
  if (expr.kind === 'binary') return renderBinaryCondition(expr, labelMap, lang);
  if (expr.kind === 'emptiness') return renderEmptinessCondition(expr, lang);
  return `\`${formatExprCompact(expr)}\``;
}

function getActionVerbPrefix(modality, lang) {
  const isProhibit = modality === 'SHALL_NOT';
  if (lang === 'zh') return isProhibit ? '禁止' : '必须';
  return isProhibit ? 'SHALL NOT ' : 'SHALL ';
}

function formatRespondExtra(constraint) {
  return constraint ? ` (\`${formatExprCompact(constraint)}\`)` : '';
}

const ZH_ACTION_BODY = {
  reject: action => `拒绝请求并返回 \`${action.code}\``,
  emit: action => `发射事件 \`${action.event}\``,
  transition: action => `将 \`${formatExprCompact(action.path)}\` 状态迁移至 \`${formatExprCompact(action.value)}\``,
  'succeed-empty': () => '幂等空成功（不产生新事件）',
  keep: action => `维持 \`${formatExprCompact(action.expr)}\``,
  pin: action => `依据 (${action.inputs.join(', ')}) 固定 \`${action.artifact}\``,
  dispatch: action => `派发 \`${action.target}\``,
  respond: action => `响应 \`${action.response}\`${formatRespondExtra(action.constraint)}`,
  expose: action => `在读模型 \`${action.view}\` 中展示 \`${formatExprCompact(action.constraint)}\``,
  supply: action => `由 \`${action.subject}\` 携带字段 ${action.fields.map(f => `\`${f}\``).join('、')}`,
};

const EN_ACTION_BODY = {
  reject: action => `reject request with \`${action.code}\``,
  emit: action => `emit \`${action.event}\``,
  transition: action => `transition \`${formatExprCompact(action.path)}\` to \`${formatExprCompact(action.value)}\``,
  'succeed-empty': () => 'succeed-empty (idempotent no-op)',
  keep: action => `keep \`${formatExprCompact(action.expr)}\``,
  pin: action => `pin \`${action.artifact}\` from (${action.inputs.join(', ')})`,
  dispatch: action => `dispatch \`${action.target}\``,
  respond: action => `respond \`${action.response}\`${formatRespondExtra(action.constraint)}`,
  expose: action => `expose \`${action.view}\` as \`${formatExprCompact(action.constraint)}\``,
  supply: action => `allow \`${action.subject}\` to supply ${action.fields.map(f => `\`${f}\``).join(', ')}`,
};

function renderActionNatural(action, lang) {
  const table = lang === 'zh' ? ZH_ACTION_BODY : EN_ACTION_BODY;
  if (!Object.hasOwn(table, action.kind)) return '';
  return `${getActionVerbPrefix(action.modality, lang)}${table[action.kind](action)}`;
}

function renderWhenClause(clauses, labelMap, lang) {
  let cond = '';
  if (clauses.whenCond) {
    const rendered = renderConditionNatural(clauses.whenCond, labelMap, lang);
    cond = lang === 'zh' ? `且${rendered}` : ` and ${rendered}`;
  }
  const isEvent = clauses.whenTriggerKind === 'event';
  if (lang === 'zh') {
    return `当收到${isEvent ? '事件 ' : ''}\`${clauses.whenEvent}\`${cond}`;
  }
  return `when ${isEvent ? 'event ' : ''}\`${clauses.whenEvent}\`${cond}`;
}

function renderRuleConditionParts(clauses, labelMap, lang) {
  const parts = [];
  if (clauses.whereOpt) {
    const txt = renderConditionNatural(clauses.whereOpt, labelMap, lang);
    parts.push(lang === 'zh' ? `当启用${txt}` : `where ${txt}`);
  }
  if (clauses.whileExpr) {
    const txt = renderConditionNatural(clauses.whileExpr, labelMap, lang);
    parts.push(lang === 'zh' ? `当处于${txt}` : `while ${txt}`);
  }
  if (clauses.ifExpr) {
    const txt = renderConditionNatural(clauses.ifExpr, labelMap, lang);
    parts.push(lang === 'zh' ? `如果${txt}` : `if ${txt}`);
  }
  if (clauses.whenEvent) {
    parts.push(renderWhenClause(clauses, labelMap, lang));
  }
  return parts;
}

function renderRulePostUpdates(post, lang) {
  if (post.length === 0) return '';
  const updates = post.map(p => {
    const idxStr = p.target.index ? `[${formatExprCompact(p.target.index)}]` : '';
    const lhs = `${p.target.segments.join('.')}${idxStr}`;
    return `\`${lhs}' = ${formatExprCompact(p.value)}\``;
  }).join(lang === 'zh' ? '、' : ', ');
  return lang === 'zh' ? `，并更新状态 ${updates}` : `, updating ${updates}`;
}

function renderRuleAc(rule, idx, labelMap, lang) {
  const parts = renderRuleConditionParts(rule.clauses, labelMap, lang);
  const sep = lang === 'zh' ? '，' : ', ';
  const actionsText = rule.actions
    .map(a => renderActionNatural(a, lang))
    .join(lang === 'zh' ? '，并' : ' and ');
  const postText = renderRulePostUpdates(rule.post, lang);

  let condClause;
  if (parts.length > 0) {
    condClause = `${parts.join(sep)}${lang === 'zh' ? '，系统' : ', the system '}`;
  } else {
    condClause = lang === 'zh' ? '系统恒' : 'The system always ';
  }
  const endPunct = lang === 'zh' ? '。' : '.';
  return `- **AC-${idx + 1} \`[${rule.id}]\`**：${condClause}${actionsText}${postText}${endPunct}`;
}

function renderStyleEHeader(spec, sourceFile, sourceSha256, lang) {
  const logic = spec.theory?.logic ?? 'QF_AUFLIA';
  return [
    `<!-- AUTO-GENERATED BY co-arising EARS 1.0 (READ-ONLY PROJECTION — DO NOT EDIT) | source: ${sourceFile} | sha256: ${sourceSha256} -->`,
    '',
    lang === 'zh'
      ? `# 功能规约：${spec.target}（只读投影，真源：\`${sourceFile}\`）`
      : `# Functional Specification: ${spec.target} (Read-Only Projection, Source: \`${sourceFile}\`)`,
    '',
    lang === 'zh'
      ? `> 层级：\`${spec.layer}\` ｜ 类型：\`${spec.kind}\` ｜ SMT 理论：\`${logic}\``
      : `> Layer: \`${spec.layer}\` | Kind: \`${spec.kind}\` | SMT Logic: \`${logic}\``,
    '',
  ];
}

function renderAxiomLine(ax, lang) {
  if (ax.kind === 'invariant') {
    return `- **\`[${ax.id}]\`**：${lang === 'zh' ? '恒成立 ' : 'ALWAYS '}\`${formatExprCompact(ax.expr)}\``;
  }
  const desc = ax.actions.map(a => renderActionNatural(a, lang)).join(lang === 'zh' ? '且' : ' and ');
  return `- **\`[${ax.id}]\`**：${lang === 'zh' ? '恒成立：' : 'ALWAYS: '}${desc}`;
}

function renderAxiomsSection(axioms, lang) {
  if (axioms.length === 0) return [];
  return [
    lang === 'zh' ? '## 全局公理（Axioms）' : '## Global Axioms',
    '',
    ...axioms.map(ax => renderAxiomLine(ax, lang)),
    '',
  ];
}

export function projectStyleE(spec, { sourceFile = '<input>', sourceText = '', lang = 'zh' } = {}) {
  const sourceSha256 = createHash('sha256').update(sourceText || JSON.stringify(spec.canonicalForm ?? spec)).digest('hex');
  const labelMap = buildLabelMap(spec);
  const lines = [
    ...renderStyleEHeader(spec, sourceFile, sourceSha256, lang),
    ...renderAxiomsSection(spec.axioms, lang),
    lang === 'zh' ? '## 验收标准（Acceptance Criteria）' : '## Acceptance Criteria',
    '',
    ...spec.rules.map((rule, idx) => renderRuleAc(rule, idx, labelMap, lang)),
    '',
  ];

  return {
    format: 'style-e-ac',
    lang,
    sourceFile,
    sourceSha256,
    content: lines.join('\n'),
  };
}
