import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startWorkbench} from '../../src/workbench/server.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import {localChromium} from '../../src/workbench/preview-chromium.ts';
import {tmpRoot} from '../helpers/platform.ts';

const root=mkdtempSync(join(tmpRoot,'html-workbench-'));
const project=join(root,'project'), privateDir=join(project,'private');
mkdirSync(privateDir,{recursive:true});
const fixture={id:'html-offline',title:'离线编程样例',mode:'build',project,origin:'user',updatedAt:new Date().toISOString()};
let connections=0;
const probe=createServer((_req,res)=>{connections++; res.end();});
await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
const sample=`<style>body{background:#ff0000}</style><body><script>document.body.style.background='blue'</script><img src="http://127.0.0.1:${probe.address().port}/image"><h1>Local sample</h1>`;
writeFileSync(join(project,'sample.html'),sample);
writeFileSync(join(project,'second.txt'),'second fixture');
writeFileSync(join(project,'large.htm'),'<!--large-->'.padEnd(2_000_001,' '));
writeFileSync(join(root,'outside.html'),'outside');
writeFileSync(join(privateDir,'hidden.html'),'hidden');
const chat={engine:{listConversations:()=>[fixture],getConversation(id){assert.equal(id,fixture.id);return {conversation:fixture,turns:[]};}},settings:{get:()=>({bot:{channels:[]},protectedRoots:[privateDir]})},models:{list:()=>[]},skills:{list:async()=>[]},bus:{since:()=>[],subscribe:()=>()=>{}}};
const board=await startWorkbench({}, {port:0,chat});
let browser;
try {
  const {chromium}=await import(pathToFileURL(join(requirePlaywrightRoot(),'playwright/node_modules/playwright/index.mjs')));
  browser=await chromium.launch({executablePath:localChromium()});
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const origin=new URL(board.url).origin;
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await page.goto(board.url);
  await page.getByText(fixture.title,{exact:true}).first().click();
  await page.waitForFunction(()=>H.state.currentId==='html-offline');
  if(!await page.evaluate(()=>H.layout.rightOpen()))await page.locator('#btn-toggle-right').click();
  await page.locator('.panel-tabs [data-tab="files"]').click();
  const html=page.locator('[data-file="sample.html"]'),other=page.locator('[data-file="second.txt"]'),panel=page.locator('#file-preview');
  await html.click();
  const image=panel.getByRole('img',{name:'sample.html · 静态预览'});
  await image.waitFor();
  const pixel=await image.evaluate(async img=>{await img.decode();const c=document.createElement('canvas');const g=c.getContext('2d');g.drawImage(img,-480,-320);return [...g.getImageData(0,0,1,1).data];});
  assert.ok(pixel[0]>245);assert.ok(pixel[1]<10);assert.ok(pixel[2]<10);
  assert.equal(connections,0);
  assert.equal(readFileSync(join(project,'sample.html'),'utf8'),sample);
  await other.click();await panel.getByText('second fixture',{exact:true}).waitFor();assert.equal(await panel.locator('img').count(),0);
  await page.locator('[data-file="large.htm"]').click();
  await panel.getByText('HTML 可视化预览上限为 2 MB，当前显示源码。').waitFor();
  assert.equal(await panel.locator('img').count(),0);
  for(const path of ['../outside.html',join(root,'outside.html'),'private/hidden.html']){
    const denied=await page.evaluate(async path=>{try{await H.api.explorer('html',{conversation:H.state.currentId,path});return false;}catch{return true;}},path);assert.ok(denied);
  }
  const unauth=await fetch(origin+'/api/explorer/html',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({conversation:fixture.id,path:'sample.html'})});assert.equal(unauth.status,401);
  // Hold a real renderer result until after the user closes the panel.
  let release,ready;const gate=new Promise(r=>release=r), captured=new Promise(r=>ready=r);
  await page.route('**/api/explorer/html',async route=>{const result=await route.fetch();ready();await gate;await route.fulfill({response:result});});
  await html.click();await captured;
  await panel.getByRole('button',{name:'关闭预览'}).click();
  const settled=page.waitForResponse(r=>r.url().endsWith('/api/explorer/html'));release();await (await settled).finished();
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.ok(await panel.isHidden());assert.equal(await panel.locator('*').count(),0);
  console.log('File entry, isolated rendering, session capability, path boundaries, file switch and delayed-close cleanup passed');
} finally {await browser?.close();await board.close();await new Promise(resolve=>probe.close(resolve));rmSync(root,{recursive:true,force:true});}
