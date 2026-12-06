// SMT-LIB 2 solver bridge (Z3 default, cvc5 compatible) + S-Expression model & unsat-core parser.
import { spawnSync } from 'node:child_process';

function skipLineComment(input, start) {
  let j = start;
  while (j < input.length && input[j] !== '\n') j += 1;
  return j;
}

function readQuotedString(input, start) {
  let j = start + 1;
  let val = '';
  while (j < input.length) {
    if (input[j] === '"' && input[j + 1] === '"') {
      val += '"';
      j += 2;
    } else if (input[j] === '"') {
      break;
    } else {
      val += input[j];
      j += 1;
    }
  }
  return { token: val, nextIndex: j + 1 };
}

function readPipeSymbol(input, start) {
  const end = input.indexOf('|', start + 1);
  if (end > start) {
    return { token: input.slice(start + 1, end), nextIndex: end + 1 };
  }
  return { token: input.slice(start + 1), nextIndex: input.length };
}

function readBareAtom(input, start) {
  let j = start;
  while (j < input.length && !/[\s()]/u.test(input[j])) j += 1;
  return { token: input.slice(start, j), nextIndex: j };
}

function tokenizeSexp(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/u.test(ch)) {
      i += 1;
    } else if (ch === ';') {
      i = skipLineComment(input, i);
    } else if (ch === '(' || ch === ')') {
      tokens.push(ch);
      i += 1;
    } else if (ch === '"') {
      const res = readQuotedString(input, i);
      tokens.push(res.token);
      i = res.nextIndex;
    } else if (ch === '|') {
      const res = readPipeSymbol(input, i);
      tokens.push(res.token);
      i = res.nextIndex;
    } else {
      const res = readBareAtom(input, i);
      tokens.push(res.token);
      i = res.nextIndex;
    }
  }
  return tokens;
}

function parseSexpList(tokens) {
  let pos = 0;
  function readOne() {
    if (pos >= tokens.length) return null;
    const tok = tokens[pos];
    pos += 1;
    if (tok === '(') {
      const list = [];
      while (pos < tokens.length && tokens[pos] !== ')') {
        list.push(readOne());
      }
      if (tokens[pos] === ')') pos += 1;
      return list;
    }
    return tok;
  }
  const out = [];
  while (pos < tokens.length) {
    out.push(readOne());
  }
  return out;
}

function evalScalarSexp(node) {
  if (typeof node === 'string') {
    if (node === 'true') return true;
    if (node === 'false') return false;
    if (/^\d+$/u.test(node)) return BigInt(node);
    return node;
  }
  if (Array.isArray(node)) {
    if (node.length === 2 && node[0] === '-' && typeof node[1] === 'string' && /^\d+$/u.test(node[1])) {
      return -BigInt(node[1]);
    }
    return JSON.stringify(node);
  }
  return node;
}

function isModelBlock(entries) {
  return entries.length > 0 && Array.isArray(entries[0]) && entries[0][0] === 'define-fun';
}

function extractModelDefines(entries, model) {
  for (const def of entries) {
    if (!Array.isArray(def) || def[0] !== 'define-fun' || typeof def[1] !== 'string') continue;
    const params = def[2];
    if (Array.isArray(params) && params.length === 0) {
      model[def[1]] = evalScalarSexp(def[4]);
    }
  }
}

export function parseSolverOutput(stdout) {
  const sexps = parseSexpList(tokenizeSexp(stdout));
  let status = 'unknown';
  const model = {};
  let unsatCore = [];

  for (const item of sexps) {
    if (item === 'sat' || item === 'unsat' || item === 'unknown') {
      status = item;
      continue;
    }
    if (!Array.isArray(item) || item[0] === 'error') continue;
    // Model block: ( (define-fun ...) ... ) or (model (define-fun ...) ...)
    const entries = item[0] === 'model' ? item.slice(1) : item;
    if (isModelBlock(entries)) {
      extractModelDefines(entries, model);
      continue;
    }
    // Unsat core: (AX_1 RULE_2)
    if (item.every(x => typeof x === 'string')) {
      unsatCore = item;
    }
  }
  return { status, model, unsatCore };
}

export function getSolverInstallGuidance(solver = 'z3') {
  if (solver === 'cvc5') {
    return 'Install cvc5 (macOS: brew install cvc5/cvc5/cvc5; Linux/Windows: https://github.com/cvc5/cvc5/releases) or use default --solver z3.';
  }
  return 'Install Z3 SMT solver (macOS: brew install z3; Ubuntu/Debian: sudo apt-get install -y z3; Windows: winget install Microsoft.Z3 or choco install z3) and ensure `z3` is on PATH.';
}

export function checkSolverAvailable(solver = 'z3') {
  const proc = spawnSync(solver, ['--version'], { encoding: 'utf8', timeout: 5_000 });
  if (proc.error || proc.status !== 0) {
    return {
      available: false,
      solver,
      version: null,
      error: proc.error ? proc.error.message : (proc.stderr || proc.stdout || `exit ${proc.status}`).trim(),
      guidance: getSolverInstallGuidance(solver),
    };
  }
  return {
    available: true,
    solver,
    version: (proc.stdout || proc.stderr || '').trim().split('\n')[0] || 'unknown',
    guidance: null,
  };
}

export function runSmtJob(smt2, { solver = 'z3', timeoutSec = 5 } = {}) {
  const args = solver === 'cvc5'
    ? ['--lang', 'smt2', `--tlimit=${Math.max(1, timeoutSec) * 1000}`]
    : ['-in', '-smt2', `-T:${Math.max(1, timeoutSec)}`];

  const proc = spawnSync(solver, args, {
    input: smt2,
    encoding: 'utf8',
    timeout: (Math.max(1, timeoutSec) + 2) * 1000,
    maxBuffer: 8 * 1024 * 1024,
  });

  if (proc.error) {
    const missing = proc.error.code === 'ENOENT';
    return {
      status: 'error',
      missingBinary: missing,
      error: missing
        ? `${solver} binary not found on PATH. ${getSolverInstallGuidance(solver)}`
        : `${solver} invocation failed: ${proc.error.message}`,
      model: {},
      unsatCore: [],
      rawStdout: proc.stdout ?? '',
      rawStderr: proc.stderr ?? '',
    };
  }

  const parsed = parseSolverOutput(proc.stdout ?? '');
  if (parsed.status === 'unknown' && /timeout/iu.test(proc.stdout ?? '')) {
    return { ...parsed, status: 'timeout', rawStdout: proc.stdout ?? '', rawStderr: proc.stderr ?? '' };
  }
  return { ...parsed, rawStdout: proc.stdout ?? '', rawStderr: proc.stderr ?? '' };
}
