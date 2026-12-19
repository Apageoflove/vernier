import { githubSkill } from './github-skill.ts';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { agentDeniedRoots, assertHarnessLocation, findPython, inWorkZone, withProtectedFloor } from '../platform.ts';
import { scanForThreats, withLock } from './memory.ts';
import { childEnv } from './child-env.ts';
import { allSkills, assertNoRedirect, MAX_SKILL_FILE_BYTES, parseFrontmatter, skillsRoot, validateName, validateSkillContent } from './skills.ts';

const unzip = `import base64,json,sys,zipfile,stat
with zipfile.ZipFile(sys.argv[1]) as z:
 entries=z.infolist()
 if len(entries)>256 or sum(x.file_size for x in entries)>8388608: raise ValueError('ZIP too large')
 out=[]
 for x in entries:
  if stat.S_ISLNK(x.external_attr>>16) or x.file_size>1048576: raise ValueError('invalid ZIP member')
  if not x.is_dir(): out.append([x.filename,base64.b64encode(z.read(x)).decode('ascii')])
 print(json.dumps(out))`;
function validPath(name: string) {
  return name.split('/').every(p => p.length && p !== '.' && p !== '..' && !/[\\:*?"<>|\x00-\x1f]|[ .]$/.test(p) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p));
}
export async function importSkill(runtime: string, source: string, protectedRoots: readonly string[]) {
  const roots = [...withProtectedFloor(protectedRoots), ...agentDeniedRoots(runtime).write];
  const checked = async (path: string) => {
    if (!inWorkZone(path, roots) || !inWorkZone(await realpath(path), roots) || (await lstat(path)).isSymbolicLink()) throw Error('导入路径受保护或包含链接');
  };
  const files: [string, Buffer][] = [];
  if (/^https?:/i.test(source.trim())) {
    files.push(...await githubSkill(source));
  } else {
    const path = assertHarnessLocation(source);
    await checked(path);
    if ((await lstat(path)).isDirectory()) {
      let count = 0, bytes = 0;
      async function walk(dir: string, prefix: string) {
        for (const item of await readdir(dir, {withFileTypes:true})) {
          if (++count > 256) throw Error('目录超过 256 项');
          const name = prefix + item.name, full = join(dir, item.name);
          if (!validPath(name)) throw Error('文件名无效');
          await checked(full);
          if (item.isDirectory()) await walk(full, name + '/');
          else {
            const stat = await lstat(full);
            if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES || (bytes += stat.size) > 8388608) throw Error('导入大小或文件类型超限');
            files.push([name, await readFile(full)]);
          }
        }
      }
      await walk(path, '');
    } else {
      const python = findPython();
      if (!python || !/\.zip$/i.test(path) || (await lstat(path)).size > 16777216) throw Error('请选择技能目录或不超过 16 MiB 的 ZIP，需要 Python 读取 ZIP');
      const {stdout} = await promisify(execFile)(python, ['-I', '-B', '-c', unzip, path], {maxBuffer: 12582912, timeout:15000, windowsHide:true, env: childEnv(process.env)});
      for (const [name, encoded] of JSON.parse(stdout)) files.push([name, Buffer.from(encoded,'base64')]);
    }
  }
  const manifests = files.filter(([p]) => /(^|\/)SKILL\.md$/.test(p));
  if (manifests.length !== 1) throw Error('导入需要唯一的 SKILL.md');
  const [manifest, data] = manifests[0]!;
  const prefix = manifest.slice(0,-8), content = data.toString('utf8');
  const name = parseFrontmatter(content)?.data.name || '';
  const error = validateName(name) ?? validateSkillContent(content,name);
  if (error) throw Error(error);
  const names = new Set<string>();
  for (const [p, bytes] of files) {
    if (p.split('/').some(part=>/^\.git$/i.test(part)) || !validPath(p) || !p.startsWith(prefix) || names.has(p.toLowerCase())) throw Error('导入文件路径无效或重复');
    names.add(p.toLowerCase());
    const threat = scanForThreats(bytes.toString('utf8'));
    if (threat) throw Error(`导入文件 ${p} 包含${threat}`);
  }
  const root = resolve(skillsRoot(runtime)), target = join(root,name);
  return withLock(`skill:${target}`, async () => {
    if (allSkills(runtime).some(s => s.name === name && s.source !== 'bundled') || existsSync(target)) throw Error('技能已存在');
    await mkdir(root,{recursive:true});
    const staging = join(root,'.archive');
    const unsafe = await assertNoRedirect(root,staging);
    if (unsafe) throw Error(unsafe);
    await mkdir(staging,{recursive:true});
    const temp = await mkdtemp(join(staging,'.import-'));
    try {
      for (const [p,bytes] of files) {
        const dest = join(temp,p.slice(prefix.length));
        await mkdir(dirname(dest),{recursive:true});
        await writeFile(dest,bytes,{flag:'wx'});
      }
      await rename(temp,target);
      return {name};
    } finally { await rm(temp,{recursive:true,force:true}); }
  });
}