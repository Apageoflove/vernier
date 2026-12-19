#!/usr/bin/env node
/**
 * A1 lint: every child process this backend starts must take its environment from `src/chat/child-env.ts`.
 *
 * No TypeScript parser is available in this repository, so this is a self-contained scanner: it walks the source
 * with a small state machine that understands strings, template literals, comments and regular expressions, finds
 * the calls to the functions a module imports from `node:child_process` (including `promisify` aliases), and checks
 * the options of each call.
 *
 * It is deliberately conservative: anything it cannot understand is reported rather than ignored.
 *
 * Rules
 *  1. A module that imports `node:child_process` must also import `child-env`.
 *  2. Every child-process call must pass an `env` option (directly, or through an options object it spreads).
 *  3. An `env` value must be built by `childEnv` / `minimalChildEnv`. Passing `process.env` (directly, or through a
 *     variable bound to it) is refused.
 *
 * Usage: node scripts/lint-child-env.mjs [directory]   (default: src)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CALLS = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'];
const BUILDER = /\b(?:childEnv|minimalChildEnv)\s*\(/;

/**
 * Modules that start a child process without importing child-env, with the reason they are allowed to.
 * Keep this list short; an entry here is a reviewed decision, not a convenience.
 */
export const EXEMPTIONS = new Map([
  ['src/plugins/adapter.mjs',
    'MCP stdio server spawned by src/chat/mcp-host.ts with minimalChildEnv() and inheritEnv:false, so the process it '
    + 'starts already inherits a sanitized F-drive environment. Importing a .ts module here would need a type-stripping '
    + 'loader inside a plain Node child and can break the plugin at runtime.'],
]);

/** Index of the closing quote of the string starting at `index`. */
function skipString(text, index) {
  const quote = text[index];
  let i = index + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') { i += 2; continue; }
    if (c === quote) return i;
    if (quote === '`' && c === '$' && text[i + 1] === '{') {
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        const d = text[i];
        if (d === '"' || d === "'" || d === '`') { i = skipString(text, i); i++; continue; }
        if (d === '{') depth++;
        else if (d === '}') depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return text.length;
}

/** Index of the closing slash of the regular expression starting at `index`. */
function skipRegex(text, index) {
  let i = index + 1;
  let inClass = false;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '\n') return index;
    if (inClass) { if (c === ']') inClass = false; i++; continue; }
    if (c === '[') { inClass = true; i++; continue; }
    if (c === '/') return i;
    i++;
  }
  return text.length;
}

/** A `/` starts a regular expression (rather than a division) when the previous significant character says so. */
function isRegexStart(text, index) {
  let i = index - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  if (i < 0) return true;
  const c = text[i];
  if ('(,=:[!&|?{};+-*%<>~^'.includes(c)) return true;
  if (!/[\w$]/.test(c)) return false;
  let start = i;
  while (start >= 0 && /[\w$]/.test(text[start])) start--;
  return /^(?:return|typeof|instanceof|in|of|case|delete|void|yield|await)$/.test(text.slice(start + 1, i + 1));
}

/** Index of the bracket matching the one at `index`, or -1. */
function matchBracket(text, index) {
  const open = text[index];
  const close = { '(': ')', '[': ']', '{': '}' }[open];
  let depth = 0;
  for (let i = index; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') { i = skipString(text, i); continue; }
    if (c === '/' && text[i + 1] === '/') { const n = text.indexOf('\n', i); i = n < 0 ? text.length : n; continue; }
    if (c === '/' && text[i + 1] === '*') { const n = text.indexOf('*/', i + 2); i = n < 0 ? text.length : n + 1; continue; }
    if (c === '/' && isRegexStart(text, i)) { i = skipRegex(text, i); continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** End of a property value: the next top-level `,` or closing bracket. */
function valueEnd(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') { i = skipString(text, i); continue; }
    if (c === '/' && text[i + 1] === '/') { const n = text.indexOf('\n', i); i = n < 0 ? text.length : n; continue; }
    if (c === '/' && text[i + 1] === '*') { const n = text.indexOf('*/', i + 2); i = n < 0 ? text.length : n + 1; continue; }
    if (c === '/' && isRegexStart(text, i)) { i = skipRegex(text, i); continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { if (depth === 0) return i; depth--; }
    else if (c === ',' && depth === 0) return i;
  }
  return text.length;
}

/** Walk code positions only; `visit` sees every identifier that is not inside a string, comment or regex. */
function walkCode(text, visit) {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') { i = skipString(text, i); continue; }
    if (c === '/' && text[i + 1] === '/') { const n = text.indexOf('\n', i); i = n < 0 ? text.length : n; continue; }
    if (c === '/' && text[i + 1] === '*') { const n = text.indexOf('*/', i + 2); i = n < 0 ? text.length : n + 1; continue; }
    if (c === '/' && isRegexStart(text, i)) { i = skipRegex(text, i); continue; }
    if (/[A-Za-z_$]/.test(c)) {
      let end = i;
      while (end < text.length && /[\w$]/.test(text[end])) end++;
      visit(i, end, text.slice(i, end));
      i = end - 1;
    }
  }
}

const significantBefore = (text, index) => {
  let i = index - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  return i < 0 ? '' : text[i];
};
const significantAfter = (text, index) => {
  let i = index;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i < text.length ? text[i] : '';
};

/** Names a module imports from node:child_process, plus the aliases it binds them to. */
function childProcessNames(text) {
  const direct = new Set();
  const namespaces = new Set();
  for (const match of text.matchAll(/import\s+([\s\S]*?)\s+from\s*['"]node:child_process['"]/g)) {
    const clause = match[1];
    const braces = clause.match(/\{([\s\S]*)\}/);
    if (braces) {
      for (const part of braces[1].split(',')) {
        const specifier = part.trim();
        if (!specifier || /^type\s/.test(specifier)) continue;
        const alias = specifier.split(/\s+as\s+/);
        direct.add((alias[1] ?? alias[0]).trim());
      }
    }
    const namespace = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (namespace) namespaces.add(namespace[1]);
    const bare = clause.trim().match(/^([A-Za-z_$][\w$]*)$/);
    if (bare) namespaces.add(bare[1]);
  }
  const names = new Set([...direct].filter((name) => CALLS.includes(name)));
  for (const match of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*promisify\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
    if (names.has(match[2])) names.add(match[1]);
  }
  return { names, namespaces };
}

/** Identifiers declared as an object literal that carries an `env` property. */
function optionObjectsWithEnv(text) {
  const found = new Set();
  for (const match of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*\{/g)) {
    const open = text.indexOf('{', match.index + match[0].length - 1);
    const close = matchBracket(text, open);
    if (close < 0) continue;
    const body = text.slice(open, close + 1);
    if (/(?:^|[{,])\s*env\s*(?::|[,}])/.test(body)) found.add(match[1]);
  }
  return found;
}

/** The `env` property of a call's options, as raw text, or null when the call passes none. */
function envValue(argumentText) {
  let best = null;
  walkCode(argumentText, (start, end, name) => {
    if (name !== 'env') return;
    const before = significantBefore(argumentText, start);
    if (before !== '{' && before !== ',') return;
    const after = significantAfter(argumentText, end);
    let value = null;
    if (after === ':') {
      const from = argumentText.indexOf(':', end) + 1;
      value = argumentText.slice(from, valueEnd(argumentText, from)).trim();
    } else if (after === ',' || after === '}') value = 'env';
    if (value === null) return;
    const depth = [...argumentText.slice(0, start)].reduce((n, c) => n + (c === '{' || c === '(' || c === '[' ? 1 : 0) - (c === '}' || c === ')' || c === ']' ? 1 : 0), 0);
    if (!best || depth < best.depth) best = { value, depth, start };
  });
  return best;
}

/** Spreads of an options object in a call's arguments. */
function spreads(argumentText) {
  return [...argumentText.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)/g)].map((match) => match[1]);
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

/** Every violation in one source file. */
export function scanSource(text, file) {
  const problems = [];
  if (!/from\s*['"]node:child_process['"]/.test(text)) return problems;
  const exempt = EXEMPTIONS.get(file.split(/[\\/]/).join('/'));
  if (exempt) return problems;

  if (!/from\s*['"][^'"]*child-env\.ts['"]/.test(text)) {
    problems.push({ file, line: 1, rule: 'child-env-import', message: '导入 node:child_process 的模块必须同时从 child-env.ts 生成子进程环境' });
  }

  const { names, namespaces } = childProcessNames(text);
  const optionObjects = optionObjectsWithEnv(text);
  const seen = new Set();

  const check = (name, argumentStart, argumentEnd, index) => {
    if (seen.has(argumentStart)) return;
    seen.add(argumentStart);
    const line = lineOf(text, index);
    const argumentText = text.slice(argumentStart, argumentEnd);
    const env = envValue(argumentText);
    if (!env) {
      const via = spreads(argumentText).filter((identifier) => optionObjects.has(identifier));
      if (via.length) return;
      problems.push({ file, line, rule: 'missing-env', message: `${name}() 没有传 env 选项` });
      return;
    }
    const value = env.value;
    if (BUILDER.test(value)) return;
    if (/process\.env/.test(value)) {
      problems.push({ file, line, rule: 'raw-parent-env', message: `${name}() 把父进程环境直接传给了子进程：env: ${value.slice(0, 60)}` });
      return;
    }
    const identifier = value.match(/^([A-Za-z_$][\w$]*)$/)?.[1];
    if (identifier && new RegExp(`\\b${identifier}\\s*=\\s*process\\.env\\b`).test(text)) {
      problems.push({ file, line, rule: 'raw-parent-env', message: `${name}() 的 env 变量 ${identifier} 绑定自 process.env` });
      return;
    }
    if (identifier || /^[A-Za-z_$][\w$]*\s*\(/.test(value) || /^\{[\s\S]*\.\.\./.test(value)) {
      // An identifier, a call to a local factory, or an object spreading one: trusted only because the module
      // imports child-env (rule 1) and nothing binds it to process.env (rule 3).
      if (/from\s*['"][^'"]*child-env\.ts['"]/.test(text)) return;
    }
    problems.push({ file, line, rule: 'untrusted-env', message: `${name}() 的 env 不是由 childEnv / minimalChildEnv 生成的：${value.slice(0, 60)}` });
  };

  walkCode(text, (start, end, name) => {
    const after = significantAfter(text, end);
    if (after !== '(') return;
    const before = significantBefore(text, start);
    if (before === '.') {
      const owner = text.slice(0, start).match(/([A-Za-z_$][\w$]*)\s*\.\s*$/)?.[1];
      if (!owner || !namespaces.has(owner) || !CALLS.includes(name)) return;
    } else if (!names.has(name)) return;
    if (text.slice(0, start).match(/promisify\s*\(\s*$/)) return;
    const open = text.indexOf('(', end);
    const close = matchBracket(text, open);
    if (close < 0) { problems.push({ file, line: lineOf(text, start), rule: 'unparsed-call', message: `${name}( 的参数无法解析` }); return; }
    if (significantAfter(text, close + 1) === '{') return; // a function or method definition, not a call
    check(name, open + 1, close, start);
    // promisify(execFile)(...) passes its arguments to the second call.
    const outer = text.slice(close + 1).match(/^\s*\(/);
    if (outer) {
      const outerOpen = text.indexOf('(', close + 1);
      const outerClose = matchBracket(text, outerOpen);
      if (outerClose > 0) check(name, outerOpen + 1, outerClose, start);
    }
  });

  return problems;
}

function sources(directory) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) { if (entry !== 'node_modules' && !entry.startsWith('.')) walk(full); continue; }
      if (/\.(?:ts|mts|mjs|js)$/.test(entry)) files.push(full);
    }
  };
  walk(directory);
  return files;
}

/** Every violation under `directory`. */
export function scanTree(directory) {
  return sources(directory).flatMap((full) => scanSource(readFileSync(full, 'utf8'), relative(repository, full).split(/[\\/]/).join('/')));
}

const main = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (main) {
  const target = resolve(process.argv[2] ?? join(repository, 'src'));
  const problems = scanTree(target);
  for (const problem of problems) console.error(`${problem.file}:${problem.line}  [${problem.rule}] ${problem.message}`);
  if (problems.length) { console.error(`\n${problems.length} 处子进程环境违规。`); process.exitCode = 1; }
  else console.log('子进程环境检查通过：所有 spawn / exec 调用都由 child-env 生成环境。');
}
