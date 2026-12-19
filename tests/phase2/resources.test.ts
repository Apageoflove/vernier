/** Test human-approved read-only SKILL.md resources. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { linksUnsupported, tmpRoot } from '../helpers/platform.ts';

import { loadSkillResource } from '../../src/phase2/resources.ts';

const markdown = '# 只读技能\n\n返回文本。';
const markdownHash = 'f52dee492f25d0c82fa0e73d6fecb6f051cddfee70020eeffa2b6164d759e213';

let root: string;

test.before(async () => {
  root = await mkdtemp(`${tmpRoot}/harness-mcp-resources-`);
  await mkdir(join(root, 'brainstorming'), { recursive: true });
  await writeFile(join(root, 'brainstorming', 'SKILL.md'), markdown, 'utf8');
});

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test('loadSkillResource returns only an approved SKILL.md text and its byte sha256', async () => {
  const resource = await loadSkillResource(root, { names: ['brainstorming'] }, 'brainstorming');
  assert.deepEqual(resource, {
    kind: 'skill',
    name: 'brainstorming',
    path: 'brainstorming/SKILL.md',
    sha256: markdownHash,
    text: markdown,
  });
});

test('loadSkillResource accepts an explicit manifest allowlist and validates its shape', async () => {
  await writeFile(join(root, 'skill-manifest.json'), JSON.stringify({ names: ['brainstorming'] }), 'utf8');
  assert.equal((await loadSkillResource(root, { manifest: 'skill-manifest.json' }, 'brainstorming')).name, 'brainstorming');
  await writeFile(join(root, 'bad-manifest.json'), '[]', 'utf8');
  await assert.rejects(
    () => loadSkillResource(root, { manifest: 'bad-manifest.json' }, 'brainstorming'),
    /manifest must be an object/i,
  );
});

test('loadSkillResource validates every manifest path component before reading', async () => {
  await mkdir(join(root, 'manifests'), { recursive: true });
  await writeFile(join(root, 'manifests', 'names.json'), JSON.stringify({ names: ['brainstorming'] }));
  await assert.rejects(
    () => loadSkillResource(root, { manifest: 'manifests/names.json' }, 'brainstorming'),
    /manifest must be a simple JSON filename/,
  );
  await assert.rejects(
    () => loadSkillResource(root, { manifest: '..\\manifest.json' }, 'brainstorming'),
    /manifest must be a simple JSON filename/,
  );
});

test('loadSkillResource rejects unapproved names and malformed paths before filesystem access', async () => {
  for (const name of ['', 'other-skill', 'brainstorming/extra', 'a:b', 1, null]) {
    await assert.rejects(
      () => loadSkillResource(root, { names: ['brainstorming'] }, name as string),
      /approved name allowlist|skill name/i,
    );
  }
  await assert.rejects(
    () => loadSkillResource(root, { names: ['brainstorming'] }, '../brainstorming'),
    /outside the authorized root|skill name/i,
  );
  await assert.rejects(
    () => loadSkillResource(root, { names: [] }, 'brainstorming'),
    /approved name allowlist/i,
  );
});

test('loadSkillResource enforces size and UTF-8 rules', async () => {
  await mkdir(join(root, 'binary'), { recursive: true });
  await writeFile(join(root, 'binary', 'SKILL.md'), Buffer.from([0xef, 0xbb, 0xbf, 0xff]));
  await mkdir(join(root, 'large'), { recursive: true });
  await writeFile(join(root, 'large', 'SKILL.md'), 'x'.repeat(1_048_577));

  await assert.rejects(() => loadSkillResource(root, { names: ['binary'] }, 'binary', { maxBytes: 256 }), /valid UTF-8/i);
  await assert.rejects(
    () => loadSkillResource(root, { names: ['large'] }, 'large', { maxBytes: 256 }),
    /exceeds the maximum size/i,
  );

});

test('loadSkillResource rejects linked skill files', { skip: linksUnsupported }, async (t) => {
  await mkdir(join(root, 'linked'), { recursive: true });
  const outside = await mkdtemp(`${tmpRoot}/harness-mcp-outside-`);
  try {
    const target = join(outside, 'secret.md');
    await writeFile(target, 'secret', 'utf8');
    let madeLink = false;
    try {
      await symlink(target, join(root, 'linked', 'SKILL.md'), 'file');
      madeLink = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('symlink privilege unavailable');
      throw error;
    }
    if (madeLink) {
      await assert.rejects(() => loadSkillResource(root, { names: ['linked'] }, 'linked'), /regular file|reparse point/i);
    }
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
