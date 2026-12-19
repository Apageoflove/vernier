// Exercise offline Sculta boundaries; the external engine is enabled only by its explicit local test path.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeSource, safeDirectory, checkGeometry } from '../../src/plugins/sculta-checks.ts';

test('strict Pipe blocks even commented MCP preload, unit overrides and excessive inputs', () => {
  assert.equal(pipeSource('a=box(1,2,3)', 'mm'), 'units("mm")\na=box(1,2,3)');
  for (const source of ['# load (file="../other.obj")', 'a=IMPORT\n("file")', 'load("https://a")',
    '# Kload("inside.obj")', 'x=\ud800', 'reset()', 'checkpoint("t")', 'undo()', 'rollback("t")',
    'units("in")', 'unit("m")', 'a.blend', 'x=1\0', 'x'.repeat(65537), '  '])
    assert.throws(() => pipeSource(source, 'mm'), /unsafe_script/);
  assert.throws(() => pipeSource('a=box(1,2,3)', 'km' as 'm'), /invalid_unit/);
});

test('reject missing roots, traversal, UNC, drive paths and aliasing', () => {
  for (const root of ['', 'C:/test', 'E:/', 'E:/tmp/../other', '//host/project', 'F:/tmp', 'E:/tmp:x'])
    assert.throws(() => safeDirectory(root), /unsafe_root/);
});

test('reject non-manifold, stale, approximate, warning or unrecognized geometry diagnostics', () => {
  const ok = 'OK [0.00ms] parts=1 unit=mm\n- a: V=8 F=6 WT=ok NM=0 B=0 g=0 vol=1.000 size=[1,1,1]\nsync: rev=r2 render=r2(ok) export=r2(ok)';
  assert.equal(checkGeometry(ok, 'OK lint: 0 findings', 'mm', true), 2);
  for (const bad of ['bad', ok.replace('WT=ok', 'WT=BAD'), ok.replace('NM=0', 'NM=1'),
    ok.replace('r2(ok)', 'r1(stale)'), ok.replace('mm', 'cm'), ok + '\nSCULTA_BOOLEAN_APPROXIMATE',
    ok.replace('V=8', 'V=99999999'), ok.replace('1.000', 'NaN')])
    assert.throws(() => checkGeometry(bad, 'OK lint: 0 findings', 'mm', true));
  for (const lint of ['', 'LINT: 1 finding(s)', 'OK lint: 0 findings\nboolean_approximate=true'])
    assert.throws(() => checkGeometry(ok, lint, 'mm', true));
});

const external = process.env.TRUTINA_SCULTA_TEST_PACKAGE;
if (external) test('reject a linked scene directory before any access to the target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sculta-link-'));
  const target = mkdtempSync(join(tmpdir(), 'sculta-target-'));
  symlinkSync(target, join(dir, 'alias'), 'junction');
  assert.throws(() => safeDirectory(join(dir, 'alias')), /unsafe_root/);
});
