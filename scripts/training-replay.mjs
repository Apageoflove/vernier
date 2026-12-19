// Historical archive reader and CLI. Training and verification use the same packaged backend as the ledger.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, readdirSync, lstatSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { compileCase } from '../src/chat/training-replay.ts';
import { runTraining, verifyReplay } from '../src/chat/training-sandbox.ts';
import { planDeliverables } from '../src/chat/expert-deliverables.ts';
export { runTraining, verifyReplay };

const sha = data => createHash('sha256').update(data).digest('hex');

/** Compare the current production planner with the legacy assignment on reconstructed, bounded permissions. */
export function classifyHistoricalCell(id, role, present) {
  const duties = new Map([['engine-timeout', 'test-writer'], ['guard-null', 'debug']]);
  if (!duties.has(id) || duties.get(id) !== role) throw Error('历史角色不符');
  const { request, spec, files } = JSON.parse(readFileSync(new URL('./route-eval-scenarios/' + id + '.json', import.meta.url)));
  const paths = [files[0], 'tests/chat/' + id + '.test.ts'];
  const plan = planDeliverables({ text: request, spec, project: process.cwd(), files, profiles: [],
    authority: { tools: ['read', 'write', 'edit'], leasedPaths: paths, dataPaths: paths, writePaths: paths } });
  assert.deepEqual(plan.deliverables.map(item => item.path), paths);
  assert.equal(plan.gaps.length, 0);
  const plannedWriters = plan.deliverables.filter(item => item.writer === 'main').length;
  const observed = compileCase({ expected: paths.length, present, pending: false, permission: 'unknown',
    validated: false, stop: 'done', allWritersCovered: false });
  return { observed, expectedProducts: paths.length, plannedWriters, childWrites: paths.length - plannedWriters,
    mode: 'offline-reconstruction' };
}

/** Extract the four verifiable misses and the locally capped dual-project incident, without executing their files. */
export function readIncidents(archive, sandboxes) {
  const verified = (name, hash) => {
    const bytes = readFileSync(join(archive, name));
    if (sha(bytes) !== hash) throw Error('历史归档指纹不符');
    return bytes.toString('utf8').replace(/^\uFEFF/, '');
  };
  const measured = JSON.parse(verified('root-eval-final-measurements.json',
    '79711fe10350ce952ca81a50415b000022620bb7f1524a9f3383a06d143f3ec1'));
  const dual = verified('root-dual-live-05.log',
    '19a35ee765eab94a2b68b3a24c5716e204f2d5d76a888a3992cf8d78375613d7').split(/\r?\n/);
  const base = realpathSync.native(sandboxes);
  /** Resolve the file under the verified archive root before reading it as data. */
  function read(file) {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return null;
    const real = realpathSync.native(file);
    const rel = relative(base, real);
    if (isAbsolute(rel) || rel.startsWith('..') || relative(real, file) || !info.isFile() || info.size > 65536) throw Error('历史文件边界不符');
    return readFileSync(real, 'utf8');
  }
  const failures = measured.rows.filter(row => row.cell.includes(':auto:') && !row.checked);
  assert.equal(failures.length, 4);
  const incidents = failures.map(row => {
    const id = row.cell.split(':')[0];
    const directories = readdirSync(base).filter(name => name.startsWith(row.cell.replaceAll(':', '_') + '-'));
    assert.equal(directories.length, 1);
    const root = join(base, directories[0]);
    const engine = id === 'engine-timeout';
    const source = read(join(root, 'src/chat', engine ? 'engine.ts' : 'guard.ts'));
    const test = read(join(root, 'tests/chat', id + '.test.ts'));
    assert.equal(source.trim().replaceAll('\r', ''), engine ? 'export const timeoutMs = 1000;' : 'export function guard(value) {\n  return value.name;\n}');
    if (engine) assert.match(test, /\b2500\b/); else assert.equal(test, null);
    const { observed, ...reconstruction } = classifyHistoricalCell(id, row.expert, Number(!!test));
    assert.equal(reconstruction.childWrites, 0);
    return { observed, source: { caseId: row.cell, tokens: row.tokens, artifactDigest: sha(JSON.stringify([source, test])), reconstruction } };
  });
  const receipt = JSON.parse(dual[30]), task = JSON.parse(dual[41]);
  // Project B had two read-only requests as well. Join by the actual writable request's session.
  const matches = dual.filter(line => line.startsWith('{"kind":"start"')).map(line => JSON.parse(line))
    .filter(event => event.which === task.i && event.writable === true && event.session === receipt.session);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].request, 18);
  assert.equal(receipt.output, 4800);
  assert.ok(task.i === 1 && task.status === 'done' && task.child === 'completed' && task.domain.writer === false);
  assert.deepEqual(task.files, ['base.mjs']);
  assert.ok(task.domain.files.includes('result.mjs') && task.domain.files.includes('result.test.mjs'));
  incidents.push({ observed: compileCase({ expected: 2, present: 0, validated: false, pending: false,
    allWritersCovered: false, permission: 'unknown', stop: 'length' }), source: {
    caseId: 'dual-05:output-limit', output: receipt.output, artifactDigest: sha(dual[41]), attribution: 'host-cap-inferred' } });
  return incidents;
}

if (import.meta.main) {
  const [, , archive, sandboxes] = process.argv;
  if (!archive || !sandboxes || process.argv.length !== 4) throw Error('需指定历史归档和沙箱目录');
  const incidents = readIncidents(archive, sandboxes);
  const bundle = await runTraining(incidents.map(item => item.observed));
  console.log(JSON.stringify({ sources: incidents.map(item => item.source), bundle }, null, 2));
}
