/** A4: a credential must not reach a file, a commit, or the transcript; a project can exempt a path, never a pattern. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { findGit } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';
import {
  commitRefusal, isAllowedPath, isEnvFile, maskEnvValues, scanForWrite, scanSecrets, scanStagedForCommit, secretScanConfig,
  SECRET_SCAN_CONFIG, stagedPathsFor, writeRefusal,
} from '../../src/security/secret-scan.ts';

const project = mkdtempSync(join(tmpRoot, 'secret-scan-'));
after(() => rmSync(project, { recursive: true, force: true }));

const OPENAI = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
const GITHUB = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE';
const SLACK = 'xoxb-' + '123456789012-abcdefghijklmnop';
const GOOGLE = 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q';
const STRIPE = 'sk_live_' + 'A1b2C3d4E5f6G7h8I9j0';
const NPM = 'npm_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const PRIVATE_KEY = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----';

test('every unambiguous credential format is detected', () => {
  const cases: Array<[string, string]> = [
    [OPENAI, 'openai-key'], [GITHUB, 'github-token'], [AWS, 'aws-access-key'], [SLACK, 'slack-token'],
    [GOOGLE, 'google-api-key'], [STRIPE, 'stripe-key'], [NPM, 'npm-token'], [JWT, 'jwt'], [PRIVATE_KEY, 'private-key'],
    ['https://user:sup3rsecretpw@example.com/x', 'basic-auth-url'],
  ];
  for (const [text, kind] of cases) {
    const findings = scanSecrets(`const value = "${text}";`);
    assert.ok(findings.length > 0, text.slice(0, 12));
    assert.ok(findings.some((finding) => finding.kind === kind), `${kind}: ${JSON.stringify(findings)}`);
  }
});

test('a finding reports the line and never reproduces the credential', () => {
  const findings = scanSecrets(`line one\nline two\nconst key = "${OPENAI}";`);
  assert.equal(findings[0]?.line, 3);
  const rendered = JSON.stringify(findings);
  assert.equal(rendered.includes(OPENAI), false, 'the secret must not appear in the report');
  assert.equal(rendered.includes('A1b2C3d4E5f6G7h8I9j0K1l2'), false, 'not even a long prefix of it');
});

test('an assigned credential with a real-looking value is detected', () => {
  assert.ok(scanSecrets('API_KEY=a1b2c3d4e5f6g7h8i9j0').length > 0);
  assert.ok(scanSecrets('database_password: "hunter2hunter2hunter2"').length > 0);
  assert.ok(scanSecrets('MY_SECRET_TOKEN = 9f8e7d6c5b4a39281706').length > 0);
});

test('ordinary code, placeholders and environment lookups are not secrets', () => {
  const safe = [
    'const apiKey = process.env.API_KEY;',
    'const token = config.token;',
    'API_KEY=${API_KEY}',
    'API_KEY=<your-api-key-here>',
    'API_KEY=your_api_key_here',
    'API_KEY=changeme',
    'SECRET_TOKEN=xxxxxxxxxxxx',
    'PASSWORD=**********',
    'const password = "hunter2";',
    'function getToken() { return tokenStore.get(); }',
    '// the token is rotated every 30 days',
    'API_KEY=""',
  ];
  for (const text of safe) assert.deepEqual(scanSecrets(text), [], text);
});

test('a write containing a credential is refused, and the refusal does not leak it', () => {
  const result = scanForWrite(project, join(project, 'src', 'config.ts'), `export const key = "${OPENAI}";`);
  assert.equal(result.allowed, false);
  assert.ok(result.findings.length > 0);
  const refusal = writeRefusal(join(project, 'src', 'config.ts'), result.findings);
  assert.match(refusal, /拒绝写入/);
  assert.match(refusal, /第 1 行/);
  assert.equal(refusal.includes(OPENAI), false);
});

test('a clean write is not refused', () => {
  const result = scanForWrite(project, join(project, 'src', 'clean.ts'), 'export const value = process.env.API_KEY;\n');
  assert.deepEqual(result.findings, []);
});

test('a project allowlist exempts a path, and only that path', () => {
  mkdirSync(join(project, '.harness'), { recursive: true });
  writeFileSync(join(project, SECRET_SCAN_CONFIG), JSON.stringify({ allow: ['fixtures/**', 'docs/secrets.md'] }));
  const config = secretScanConfig(project);
  assert.deepEqual(config.allow, ['fixtures/**', 'docs/secrets.md']);
  assert.equal(isAllowedPath(project, join(project, 'fixtures', 'keys', 'a.env')), true);
  assert.equal(isAllowedPath(project, join(project, 'docs', 'secrets.md')), true);
  assert.equal(isAllowedPath(project, join(project, 'src', 'config.ts')), false);
  const allowed = scanForWrite(project, join(project, 'fixtures', 'keys', 'a.env'), `KEY=${OPENAI}`);
  assert.equal(allowed.allowed, true);
  assert.deepEqual(allowed.findings, []);
});

test('the allowlist cannot escape the project or exempt everything by accident', () => {
  mkdirSync(join(project, '.harness'), { recursive: true });
  writeFileSync(join(project, SECRET_SCAN_CONFIG), JSON.stringify({ allow: ['../outside.env', '/etc/passwd', 'src/config.ts'] }));
  assert.equal(isAllowedPath(project, join(project, '..', 'outside.env')), false);
  assert.equal(isAllowedPath(project, '/etc/passwd'), false);
  assert.equal(isAllowedPath(project, join(project, 'src', 'config.ts')), true);
});

test('a malformed or absent config means no exceptions', () => {
  const empty = mkdtempSync(join(tmpRoot, 'secret-scan-empty-'));
  try {
    assert.deepEqual(secretScanConfig(empty).allow, []);
    mkdirSync(join(empty, '.harness'), { recursive: true });
    writeFileSync(join(empty, SECRET_SCAN_CONFIG), '{ not json');
    assert.deepEqual(secretScanConfig(empty).allow, []);
    writeFileSync(join(empty, SECRET_SCAN_CONFIG), JSON.stringify({ allow: 'everything' }));
    assert.deepEqual(secretScanConfig(empty).allow, []);
  } finally { rmSync(empty, { recursive: true, force: true }); }
});

test('environment files are recognized by name', () => {
  for (const name of ['.env', '.env.local', '.env.production', 'production.env']) assert.equal(isEnvFile(join(project, name)), true, name);
  for (const name of ['env.ts', 'environment.md', '.environment']) assert.equal(isEnvFile(join(project, name)), false, name);
});

test('reading an environment file shows the keys but never the values', () => {
  const masked = maskEnvValues(`# comment\nAPI_KEY=${OPENAI}\nDATABASE_URL=postgres://u:p@host/db\nEMPTY=\nTEMPLATE=\${API_KEY}\n`);
  assert.match(masked, /API_KEY=\[已隐藏/);
  assert.match(masked, /DATABASE_URL=\[已隐藏/);
  assert.equal(masked.includes(OPENAI), false);
  assert.equal(masked.includes('postgres://u:p@host/db'), false);
  assert.match(masked, /# comment/);
  assert.match(masked, /^EMPTY=$/m);
  assert.match(masked, /TEMPLATE=\$\{API_KEY\}/, 'an unexpanded reference stays visible');
});

test('only staging commands are inspected', () => {
  assert.deepEqual(stagedPathsFor('git add src/a.ts'), ['src/a.ts']);
  assert.deepEqual(stagedPathsFor('git add .'), ['.']);
  assert.deepEqual(stagedPathsFor('git commit -m "x"'), ['.']);
  assert.deepEqual(stagedPathsFor('git commit -a -m "x"'), []);
  assert.deepEqual(stagedPathsFor('git -C sub add a.ts'), ['a.ts']);
  assert.equal(stagedPathsFor('git status'), null);
  assert.equal(stagedPathsFor('npm run build'), null);
  assert.equal(stagedPathsFor('git log --oneline'), null);
});

test('a staged credential is found in the index and the commit is refused', () => {
  const repo = mkdtempSync(join(tmpRoot, 'secret-scan-repo-'));
  try {
    const git = (...args: string[]) => execFileSync(findGit()!, ['-C', repo, '-c', 'safe.directory=*', '-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore', windowsHide: true });
    git('init', '--quiet');
    writeFileSync(join(repo, 'config.ts'), `export const key = "${OPENAI}";\n`);
    writeFileSync(join(repo, 'clean.ts'), 'export const value = process.env.API_KEY;\n');
    git('add', 'config.ts', 'clean.ts');
    const report = scanStagedForCommit(repo, 'git commit -m "x"');
    assert.ok(report, 'a staging command is inspected');
    assert.deepEqual(report!.files.map((file) => file.path), ['config.ts']);
    const refusal = commitRefusal(report!);
    assert.match(refusal, /拒绝提交/);
    assert.match(refusal, /config\.ts/);
    assert.equal(refusal.includes(OPENAI), false, 'the refusal must not leak the key');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('a clean index is not refused', () => {
  const repo = mkdtempSync(join(tmpRoot, 'secret-scan-clean-'));
  try {
    const git = (...args: string[]) => execFileSync(findGit()!, ['-C', repo, '-c', 'safe.directory=*', '-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore', windowsHide: true });
    git('init', '--quiet');
    writeFileSync(join(repo, 'clean.ts'), 'export const value = process.env.API_KEY;\n');
    git('add', 'clean.ts');
    const report = scanStagedForCommit(repo, 'git commit -m "x"');
    assert.deepEqual(report?.files, []);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('an exempted path in the index is not reported', () => {
  const repo = mkdtempSync(join(tmpRoot, 'secret-scan-allow-'));
  try {
    const git = (...args: string[]) => execFileSync(findGit()!, ['-C', repo, '-c', 'safe.directory=*', '-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore', windowsHide: true });
    git('init', '--quiet');
    mkdirSync(join(repo, '.harness'), { recursive: true });
    writeFileSync(join(repo, SECRET_SCAN_CONFIG), JSON.stringify({ allow: ['fixtures/**'] }));
    mkdirSync(join(repo, 'fixtures'), { recursive: true });
    writeFileSync(join(repo, 'fixtures', 'keys.env'), `KEY=${OPENAI}\n`);
    git('add', '-A');
    const report = scanStagedForCommit(repo, 'git commit -m "x"');
    assert.deepEqual(report?.files, []);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
