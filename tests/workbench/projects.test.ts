/** Pure project rules from workbench/projects.js: new-chat default, chips, sidebar groups and folder drops. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('../../workbench/projects.js', import.meta.url), 'utf8');
const window: { H?: { projectsLogic?: any } } = {};
new Function('window', source)(window);
const P = window.H!.projectsLogic;

test('defaultProject: explicit choice, then the open conversation, then the selected group, never the last used one', () => {
  assert.equal(P.defaultProject({ explicit: 'E:/a', current: { project: 'E:/b' }, selected: 'E:/c' }), 'E:/a');
  assert.equal(P.defaultProject({ current: { project: 'E:/b' }, selected: 'E:/c' }), 'E:/b');
  assert.equal(P.defaultProject({ current: null, selected: 'E:/c' }), 'E:/c');
  assert.equal(P.defaultProject({}), '', 'no selection means the user picks; the newest project is not silently reused');
  assert.equal(P.defaultProject({ explicit: '', current: { project: '' }, selected: '' }), '');
});

const projects = [
  { id: '1', name: 'old', path: 'E:\\old', pinned: false, lastUsedAt: '2025-01-01', createdAt: '2024-01-01' },
  { id: '2', name: 'pin', path: 'E:\\pin', pinned: true, lastUsedAt: null, createdAt: '2024-01-01' },
  { id: '3', name: 'new', path: 'E:\\new', pinned: false, lastUsedAt: '2025-06-01', createdAt: '2024-01-01' },
];

test('chips: pinned first, then recent; the active project is always shown and marked', () => {
  assert.deepEqual(P.chips(projects, '').map((c: any) => c.name), ['pin', 'new', 'old']);
  const limited = P.chips(projects, 'e:/old/', 2);
  assert.deepEqual(limited.map((c: any) => [c.name, c.active]), [['old', true], ['pin', false]], 'path comparison ignores case, slashes and trailing separators');
  assert.deepEqual(P.chips([], 'F:/x').map((c: any) => [c.name, c.active]), [['x', true]]);
});

test('sidebarGroups: listed projects appear without conversations; unlisted projects from conversations follow', () => {
  const convs = [{ id: 'c1', project: 'e:/new' }, { id: 'c2', project: 'D:\\elsewhere' }, { id: 'c3', project: '' }];
  const groups = P.sidebarGroups(projects, convs);
  assert.deepEqual(groups.map((g: any) => [g.name, g.items.length, !!g.project]), [['pin', 0, true], ['new', 1, true], ['old', 0, true], ['elsewhere', 1, false], ['未指定项目', 1, false]]);
});

test('classifyDrop separates folders, files and browser folders without a path', () => {
  const r = P.classifyDrop([{ isDirectory: true, path: 'E:/a' }, { isDirectory: false, file: 'f1' }, { isDirectory: true, path: null }]);
  assert.deepEqual(r, { folders: ['E:/a'], files: ['f1'], unknownFolders: 1 });
});
