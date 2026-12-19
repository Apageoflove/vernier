/** A6 characterization: locks current ownership semantics (Windows casefold, descendants, globs, hot files). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findOwnershipOverlap, ownsPath, parseOwnedPattern, parseOwnedPatterns, sharedHotPatterns } from '../../src/chat/ownership.ts';

const CWD = process.platform === 'win32' ? 'C:\\repo' : '/repo';
const join = (...parts: string[]) => (process.platform === 'win32' ? parts.join('\\') : parts.join('/'));

test('a plain directory claim owns the directory itself and every descendant', () => {
  const [pattern] = parseOwnedPatterns(['src/chat'], CWD);
  assert.equal(pattern!.glob, false);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat')), true);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'engine.ts')), true);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'deep', 'nested', 'file.ts')), true);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chatter.ts')), false);
  assert.equal(ownsPath([pattern!], join(CWD, 'src')), false);
  assert.equal(ownsPath([pattern!], join(CWD, 'other', 'engine.ts')), false);
});

test('a plain claim is a prefix: it also owns paths below a pattern that names a file', () => {
  const [pattern] = parseOwnedPatterns(['src/chat/engine.ts'], CWD);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'engine.ts')), true);
  // No file/directory distinction: a plain pattern owns everything below it, even below a file-shaped name.
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'engine.ts', 'child.ts')), true);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'engine-retry.ts')), false);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat')), false);
});

test('a trailing slash does not change a plain claim', () => {
  const [pattern] = parseOwnedPatterns(['src/chat/'], CWD);
  assert.equal(pattern!.glob, false);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'engine.ts')), true);
});

test('absolute and relative claims normalize to the same ownership', () => {
  const [relative] = parseOwnedPatterns(['src/chat'], CWD);
  const [absolute] = parseOwnedPatterns([join(CWD, 'src', 'chat')], CWD);
  assert.equal(relative!.normalized, absolute!.normalized);
  assert.equal(ownsPath([absolute!], join(CWD, 'src', 'chat', 'engine.ts')), true);
});

test('separators and redundant slashes normalize identically', () => {
  const [pattern] = parseOwnedPatterns(['src\\chat//engine.ts'], CWD);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'engine.ts')), true);
});

test('casefolding follows the platform: insensitive on Windows, sensitive elsewhere', () => {
  const [pattern] = parseOwnedPatterns(['src/chat'], CWD);
  const upper = ownsPath([pattern!], join(CWD, 'SRC', 'Chat', 'Engine.ts'));
  assert.equal(upper, process.platform === 'win32');
});

test('single star stays inside one segment, globstar crosses directory boundaries', () => {
  const [star] = parseOwnedPatterns(['src/*.ts'], CWD);
  assert.equal(ownsPath([star!], join(CWD, 'src', 'engine.ts')), true);
  assert.equal(ownsPath([star!], join(CWD, 'src', 'chat', 'engine.ts')), false);

  const [globstar] = parseOwnedPatterns(['src/**/*.ts'], CWD);
  assert.equal(ownsPath([globstar!], join(CWD, 'src', 'engine.ts')), true);
  assert.equal(ownsPath([globstar!], join(CWD, 'src', 'chat', 'engine.ts')), true);
  assert.equal(ownsPath([globstar!], join(CWD, 'src', 'chat', 'deep', 'engine.ts')), true);
  assert.equal(ownsPath([globstar!], join(CWD, 'src', 'chat', 'engine.js')), false);
});

test('question mark matches exactly one non-separator character', () => {
  const [pattern] = parseOwnedPatterns(['src/chat/engin?.ts'], CWD);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'engine.ts')), true);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'engines.ts')), false);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'chat', 'engin.ts')), false);
});

test('overlap detection: plain claims overlap only when one contains the other', () => {
  const a = parseOwnedPatterns(['src/chat'], CWD);
  const b = parseOwnedPatterns(['src/chat/engine.ts'], CWD);
  const c = parseOwnedPatterns(['src/phase2'], CWD);
  assert.deepEqual(findOwnershipOverlap(a, b), [['src/chat', 'src/chat/engine.ts']]);
  assert.deepEqual(findOwnershipOverlap(b, a), [['src/chat/engine.ts', 'src/chat']]);
  assert.deepEqual(findOwnershipOverlap(a, c), []);
  assert.deepEqual(findOwnershipOverlap(a, a), [['src/chat', 'src/chat']]);
});

test('overlap detection: a glob overlaps a directory that can be on the way to a match', () => {
  const glob = parseOwnedPatterns(['src/**/*.ts'], CWD);
  assert.deepEqual(findOwnershipOverlap(glob, parseOwnedPatterns(['src/chat'], CWD)), [['src/**/*.ts', 'src/chat']]);
  assert.deepEqual(findOwnershipOverlap(glob, parseOwnedPatterns(['src'], CWD)), [['src/**/*.ts', 'src']]);
  assert.deepEqual(findOwnershipOverlap(glob, parseOwnedPatterns(['other'], CWD)), []);
});

test('overlap detection: two globs overlap when one static prefix contains the other', () => {
  const wide = parseOwnedPatterns(['src/**/*.ts'], CWD);
  const narrow = parseOwnedPatterns(['src/chat/*.ts'], CWD);
  const elsewhere = parseOwnedPatterns(['docs/**/*.md'], CWD);
  assert.deepEqual(findOwnershipOverlap(wide, narrow), [['src/**/*.ts', 'src/chat/*.ts']]);
  assert.deepEqual(findOwnershipOverlap(wide, elsewhere), []);
});

test('shared hot files: a manifest is flagged by exact basename at any depth', () => {
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['package.json'], CWD)), ['package.json']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['pnpm-lock.yaml'], CWD)), ['pnpm-lock.yaml']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['tsconfig.json'], CWD)), ['tsconfig.json']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['packages/core/package.json'], CWD)), ['packages/core/package.json']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['src/tsconfig.json'], CWD)), ['src/tsconfig.json']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['src/chat/engine.ts'], CWD)), []);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['src/package.json.bak'], CWD)), []);
});

test('shared hot files: a plain directory is not flagged just because it may contain a manifest', () => {
  // Only the pattern\'s own basename is tested; a directory claim stays unflagged.
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['.'], CWD)), []);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['packages/core'], CWD)), []);
});

test('shared hot files: migrations directories are flagged, unrelated directories are not', () => {
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['db/migrations'], CWD)), ['db/migrations']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['src/db/migrate'], CWD)), ['src/db/migrate']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['src/db'], CWD)), []);
});

test('shared hot files: globs that can match a manifest are flagged, pure globstars are not', () => {
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['src/*.json'], CWD)), ['src/*.json']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['src/**/*.json'], CWD)), ['src/**/*.json']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['**/package.json'], CWD)), ['**/package.json']);
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['src/**/*.ts'], CWD)), []);
  // A trailing /** is treated as "everything below", so it is not narrowed to hot names.
  assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(['src/**'], CWD)), []);
});

test('a bracket or brace class is a glob marker but is not expanded into alternatives', () => {
  const [brackets] = parseOwnedPatterns(['src/[ab].ts'], CWD);
  assert.equal(brackets!.glob, true);
  // The class is escaped into a literal, so only the literal name matches.
  assert.equal(ownsPath([brackets!], join(CWD, 'src', '[ab].ts')), true);
  assert.equal(ownsPath([brackets!], join(CWD, 'src', 'a.ts')), false);
  const [braces] = parseOwnedPatterns(['src/{a,b}.ts'], CWD);
  assert.equal(braces!.glob, true);
  assert.equal(ownsPath([braces!], join(CWD, 'src', '{a,b}.ts')), true);
  assert.equal(ownsPath([braces!], join(CWD, 'src', 'a.ts')), false);
});

test('a globstar in the middle of a pattern crosses any number of directories', () => {
  const [pattern] = parseOwnedPatterns(['src/**/deep/*.ts'], CWD);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'deep', 'a.ts')), true);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'x', 'deep', 'a.ts')), true);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'x', 'y', 'deep', 'a.ts')), true);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'x', 'a.ts')), false);
});

test('a root-level star stays in the root directory', () => {
  const [pattern] = parseOwnedPatterns(['*.ts'], CWD);
  const root = CWD.replace(/\\/gu, '/');
  assert.equal(pattern!.prefix, process.platform === 'win32' ? root.toLowerCase() : root);
  assert.equal(ownsPath([pattern!], join(CWD, 'engine.ts')), true);
  assert.equal(ownsPath([pattern!], join(CWD, 'src', 'engine.ts')), false);
});

test('overlap detection is conservative: same-prefix globs overlap even when they cannot match the same file', () => {
  const ts = parseOwnedPatterns(['src/*.ts'], CWD);
  const js = parseOwnedPatterns(['src/*.js'], CWD);
  assert.deepEqual(findOwnershipOverlap(ts, js), [['src/*.ts', 'src/*.js']]);
});

test('parseOwnedPattern trims and drops blank claims', () => {
  assert.equal(parseOwnedPatterns(['  src/chat  '], CWD).length, 1);
  assert.equal(parseOwnedPatterns(['', '   '], CWD).length, 0);
  const pattern = parseOwnedPattern('  src/chat  ', CWD);
  assert.equal(pattern.raw, 'src/chat');
});
