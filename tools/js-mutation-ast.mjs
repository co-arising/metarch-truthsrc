// Zero-new-dependency AST mutant generator for @madpolaris/truthsrc JS/MJS modules.
// Uses espree (bundled with ESLint) to emit high-signal, syntactically valid mutants.
import * as espree from 'espree';

export const DEFAULT_TIER1_FILES = [
  'lib/ears/smt-encoder.mjs',
  'lib/v2/first-hit-witness.mjs',
  'lib/v2/structure-loader.mjs',
  'lib/v2/codegen/onion-routes.mjs',
  'lib/v2/targets/scala-play/endpoint-authz-spec.mjs',
];

const RELATIONAL_FLIPS = {
  '<': '<=',
  '<=': '<',
  '>': '>=',
  '>=': '>',
};

const EQUALITY_FLIPS = {
  '===': '!==',
  '!==': '===',
  '==': '!=',
  '!=': '==',
};

const ARITHMETIC_FLIPS = {
  '+': '-',
  '-': '+',
  '*': '/',
  '/': '*',
};

const LOGICAL_FLIPS = {
  '&&': '||',
  '||': '&&',
};

const STRING_RETURNING_METHODS = new Set([
  'join',
  'slice',
  'substring',
  'substr',
  'trim',
  'trimStart',
  'trimEnd',
  'replace',
  'replaceAll',
  'toLowerCase',
  'toUpperCase',
  'padStart',
  'padEnd',
  'repeat',
  'toString',
  'stringify',
]);

function isStringishCall(node) {
  if (node.callee?.type === 'Identifier' && node.callee.name === 'String') {
    return true;
  }
  if (node.callee?.type === 'MemberExpression' && !node.callee.computed) {
    return STRING_RETURNING_METHODS.has(node.callee.property?.name);
  }
  return false;
}

function isStringishExpr(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'TemplateLiteral') return true;
  if (node.type === 'Literal') return typeof node.value === 'string';
  if (node.type === 'CallExpression') return isStringishCall(node);
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    return isStringishExpr(node.left) || isStringishExpr(node.right);
  }
  if (node.type === 'ConditionalExpression') {
    return isStringishExpr(node.consequent) || isStringishExpr(node.alternate);
  }
  return false;
}

function isNullishLiteral(node) {
  if (!node) return false;
  if (node.type === 'Literal' && node.value === null) return true;
  return node.type === 'Identifier' && node.name === 'undefined';
}

function findOperatorSpan(source, leftEnd, rightStart, operator) {
  const segment = source.slice(leftEnd, rightStart);
  const idx = segment.indexOf(operator);
  if (idx < 0) return null;
  const start = leftEnd + idx;
  return { start, end: start + operator.length };
}

function getLineSnippet(lines, line) {
  return String(lines[line - 1] ?? '').trim();
}

function isRedundantConditionTest(test) {
  if (!test) return true;
  if (test.type === 'UnaryExpression' && test.operator === '!') return true;
  if (test.type === 'Literal' && typeof test.value === 'boolean') return true;
  if (test.type === 'BinaryExpression' && EQUALITY_FLIPS[test.operator]) return true;
  return false;
}

function collectBinaryMutant(node, ctx) {
  const op = node.operator;
  let kind = null;
  let replacement = null;
  if (RELATIONAL_FLIPS[op]) {
    kind = 'relational';
    replacement = RELATIONAL_FLIPS[op];
  } else if (EQUALITY_FLIPS[op]) {
    kind = 'equality';
    replacement = EQUALITY_FLIPS[op];
  } else if (ARITHMETIC_FLIPS[op]) {
    if (op === '+' && (isStringishExpr(node.left) || isStringishExpr(node.right))) {
      return;
    }
    kind = 'arithmetic';
    replacement = ARITHMETIC_FLIPS[op];
  }
  if (!kind) return;
  const span = findOperatorSpan(ctx.source, node.left.range[1], node.right.range[0], op);
  if (!span) return;
  ctx.push({
    line: node.loc.start.line,
    column: node.loc.start.column + 1,
    kind,
    operator: `${op} -> ${replacement}`,
    start: span.start,
    end: span.end,
    replacement,
  });
}

function collectLogicalMutant(node, ctx) {
  const op = node.operator;
  if (LOGICAL_FLIPS[op]) {
    const replacement = LOGICAL_FLIPS[op];
    const span = findOperatorSpan(ctx.source, node.left.range[1], node.right.range[0], op);
    if (!span) return;
    ctx.push({
      line: node.loc.start.line,
      column: node.loc.start.column + 1,
      kind: 'logical',
      operator: `${op} -> ${replacement}`,
      start: span.start,
      end: span.end,
      replacement,
    });
    return;
  }
  if (op === '??' && !isNullishLiteral(node.right)) {
    const leftSrc = ctx.source.slice(node.left.range[0], node.left.range[1]);
    ctx.push({
      line: node.loc.start.line,
      column: node.loc.start.column + 1,
      kind: 'nullish',
      operator: 'a ?? b -> (a)',
      start: node.range[0],
      end: node.range[1],
      replacement: `(${leftSrc})`,
    });
  }
}

function collectConditionMutant(node, ctx) {
  const test = node.test;
  if (isRedundantConditionTest(test)) return;
  const testSrc = ctx.source.slice(test.range[0], test.range[1]);
  const label = node.type === 'IfStatement' ? 'if(cond) -> if(!(cond))' : 'cond ? a : b -> !(cond) ? a : b';
  ctx.push({
    line: test.loc.start.line,
    column: test.loc.start.column + 1,
    kind: 'conditional',
    operator: label,
    start: test.range[0],
    end: test.range[1],
    replacement: `!(${testSrc})`,
  });
}

function collectUnaryMutant(node, parent, ctx) {
  if (node.operator !== '!') return;
  if (parent?.type === 'UnaryExpression' && parent.operator === '!') return;
  const argSrc = ctx.source.slice(node.argument.range[0], node.argument.range[1]);
  ctx.push({
    line: node.loc.start.line,
    column: node.loc.start.column + 1,
    kind: 'unary',
    operator: '!x -> (x)',
    start: node.range[0],
    end: node.range[1],
    replacement: `(${argSrc})`,
  });
}

function collectBooleanLiteralMutant(node, ctx) {
  if (typeof node.value !== 'boolean') return;
  const replacement = node.value ? 'false' : 'true';
  ctx.push({
    line: node.loc.start.line,
    column: node.loc.start.column + 1,
    kind: 'boolean',
    operator: `${String(node.value)} -> ${replacement}`,
    start: node.range[0],
    end: node.range[1],
    replacement,
  });
}

function visitAstNode(node, parent, ctx) {
  switch (node.type) {
    case 'BinaryExpression':
      collectBinaryMutant(node, ctx);
      break;
    case 'LogicalExpression':
      collectLogicalMutant(node, ctx);
      break;
    case 'IfStatement':
    case 'ConditionalExpression':
      collectConditionMutant(node, ctx);
      break;
    case 'UnaryExpression':
      collectUnaryMutant(node, parent, ctx);
      break;
    case 'Literal':
      collectBooleanLiteralMutant(node, ctx);
      break;
    default:
      break;
  }
}

function walkAst(node, parent, ctx) {
  if (!node || typeof node !== 'object') return;
  visitAstNode(node, parent, ctx);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item.type === 'string') {
          walkAst(item, node, ctx);
        }
      }
    } else if (child && typeof child.type === 'string') {
      walkAst(child, node, ctx);
    }
  }
}

export function extractMutantsFromSource(source, relPath, { allowedLines = null } = {}) {
  const ast = espree.parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    range: true,
    loc: true,
  });
  const lines = source.split('\n');
  const raw = [];
  const ctx = {
    source,
    push(entry) {
      if (allowedLines && !allowedLines.has(entry.line)) return;
      raw.push(entry);
    },
  };
  walkAst(ast, null, ctx);
  return raw.map((entry, idx) => ({
    id: `${relPath}:L${entry.line}:${idx + 1}`,
    file: relPath,
    ...entry,
    snippet: getLineSnippet(lines, entry.line),
  }));
}

export function applyMutantPatch(source, mutant) {
  return source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end);
}
