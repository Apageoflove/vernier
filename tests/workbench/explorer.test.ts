/** Verify operator browsing, bounded file previews and Git changes in an isolated project. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {listFiles,previewFile,downloadFile,mediaFile,projectDiff} from '../../src/workbench/explorer.ts';
import {spawnSync} from 'node:child_process';
import { linksUnsupported, tmpRoot } from '../helpers/platform.ts';
import { findGit, gitDirectoryArgs, findPython } from '../../src/platform.ts';

const python=findPython(), git=findGit();
// The fixtures need Pillow and the PDF preview needs pypdfium2.
const noPreviewPython=python&&spawnSync(python,['-c','import PIL, pypdfium2'],{windowsHide:true}).status===0?false:'未找到带 Pillow 和 pypdfium2 的 Python（设置 HARNESS_PYTHON）';

const root=mkdtempSync(`${tmpRoot}/harness-explorer-`);
mkdirSync(join(root,'src'));
writeFileSync(join(root,'src','你好.ts'),Buffer.concat([Buffer.from([255,254]),Buffer.from('const 名字 = "执衡";','utf16le')]));
writeFileSync(join(root,'unknown.xyz'),Buffer.from([0,255,2,3,0]));
writeFileSync(join(root,'fake.png'),'not an image');
writeFileSync(join(root,'icon.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XkN8AAAAASUVORK5CYII=','base64'));
test('browse, read Unicode and safely fall back for unknown or mismatched media',async()=>{
  const tree=await listFiles(root,'');assert.equal(tree.entries[0].name,'src');
  assert.equal((await listFiles(root,'src')).entries[0].path,'src/你好.ts');
  assert.match((await previewFile(root,'src/你好.ts')).text!,/执衡/);
  assert.equal((await previewFile(root,'unknown.xyz')).kind,'binary');
  assert.match((await previewFile(root,'unknown.xyz')).text!,/00 ff 02 03 00/i);
  writeFileSync(join(root,'legacy.txt'),Buffer.from('d6d0cec4','hex'));
  assert.equal((await previewFile(root,'legacy.txt')).text,'中文');
  assert.equal((await previewFile(root,'icon.png')).inline,true);
  assert.ok((await mediaFile(root,'icon.png')).bytes.length>12);
  await assert.rejects(()=>mediaFile(root,'fake.png'));
  for(const name of ['../outside','C:/Windows','//server/share','foo:stream','NUL.txt'])await assert.rejects(()=>previewFile(root,name));
  if(!linksUnsupported){symlinkSync(tmpRoot,join(root,'link'),'junction');await assert.rejects(()=>listFiles(root,'link'));}
});
test('Office, PDF and archive fixtures have useful content previews',{skip:noPreviewPython},async()=>{
  const script=[
    "from pathlib import Path","from zipfile import ZipFile","from PIL import Image","import sys","p=Path(sys.argv[1])",
    "def make(n,items):"," with ZipFile(p/n,'w') as z:","  for k,v in items.items(): z.writestr(k,v)",
    "make('note.docx',{'word/document.xml':'<d xmlns:w=\"urn:w\"><w:p><w:r><w:t>Document text</w:t></w:r></w:p></d>'})",
    "make('slides.pptx',{'ppt/slides/slide1.xml':'<s><t>Slide text</t></s>'})",
    "make('sheet.xlsx',{'xl/workbook.xml':'<workbook xmlns:r=\"urn:r\"><sheets><sheet name=\"Numbers\" r:id=\"rId1\"/></sheets></workbook>','xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id=\"rId1\" Target=\"worksheets/sheet1.xml\"/></Relationships>','xl/worksheets/sheet1.xml':'<worksheet><sheetData><row><c r=\"A1\"><v>42</v></c></row></sheetData></worksheet>'})",
    "make('bundle.zip',{'hello.txt':'sample'})",
    "Image.new('RGB',(96,96),'white').save(p/'page.pdf',format='PDF')"
  ].join('\n');
  execFileSync(python!,['-I','-B','-c',script,root],{timeout:6000});
  for(const [name,match] of [['note.docx',/Document text/],['slides.pptx',/Slide text/],['sheet.xlsx',/42/],['bundle.zip',/hello.txt/]] as const){
    assert.match((await previewFile(root,name)).text!,match);
  }
  assert.equal((await previewFile(root,'page.pdf')).kind,'pdf');const page=await mediaFile(root,'page.pdf',1);assert.equal(page.mime,'image/png');assert.ok(page.bytes.length>32);
});
test('Git comparison separates staged, unstaged and untracked files',{skip:git?false:'未找到 Git'}, async()=>{
  const repo=mkdtempSync(`${tmpRoot}/harness-explorer-git-`);
  const run=(...args:string[])=>execFileSync(git!,[...gitDirectoryArgs(repo),...args],{cwd:repo,windowsHide:true});
  run('init','-q');writeFileSync(join(repo,'demo.txt'),'before\n');run('add','demo.txt');run('-c','user.name=fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','fixture');
  writeFileSync(join(repo,'demo.txt'),'middle\n');run('add','demo.txt');writeFileSync(join(repo,'demo.txt'),'after\n');writeFileSync(join(repo,'new.txt'),'new');
  mkdirSync(join(repo,'nested'));
  assert.equal((await projectDiff(join(repo,'nested'))).repository,false);
  const diff=await projectDiff(repo);assert.match(diff.staged,/\+middle/);assert.match(diff.unstaged,/\+after/);assert.deepEqual(diff.untracked,['new.txt']);
  assert.equal((await projectDiff(root)).repository,false);
});

test('operator exports exact bytes only within a selected project and respects protected paths',async()=>{
  const project=mkdtempSync(join(tmpRoot,'output-'));
  const name='项目 交付.zip',data=Buffer.from([80,75,0,1,2,255]);
  writeFileSync(join(project,name),data);
  assert.deepEqual(await downloadFile(project,name,[]),data);
  await assert.rejects(downloadFile(project,'../outside',[]));
  await assert.rejects(downloadFile(project,name,[project]));
  await assert.rejects(downloadFile(project,join(project,name),[]));
});
