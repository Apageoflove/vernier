import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWorkbench } from '../../src/workbench/server.ts';
import { createPlugins } from '../../src/plugins/market.ts';
import { McpHost } from '../../src/chat/mcp-host.ts';
import { findPlaywrightRoot } from '../../src/platform.ts';

// Offline bootstrap dependencies. The workbench assets, HTTP routes, catalog, host and panel are real.
const root = mkdtempSync(join(process.env.HARNESS_DATA_ROOT, 'ui-market-'));
const plugins = createPlugins(root, root);
const board = await startWorkbench({}, {port:0,chat:{plugins,settings:{get:()=>({bot:{channels:[]}})},
  engine:{listConversations:()=>[]}, models:{list:()=>[]}, skills:{list:async()=>[]},bus:{since:()=>[],subscribe:()=>()=>{}}}});
const {chromium} = await import(pathToFileURL(join(findPlaywrightRoot(),'playwright/node_modules/playwright/index.mjs')));
const browser = await chromium.launch({executablePath:process.env.HARNESS_LOCAL_UI_CHROMIUM});
let observed;
const run = McpHost.prototype.run;
McpHost.prototype.run = function(id,endpoint,...args) { observed=endpoint; return run.call(this,id,endpoint,...args); };
try {
  const page=await browser.newPage();
  const messages=[];
  page.on('console',msg=>messages.push(msg.text()));
  const bodies=[];
  page.on('response', async r=>{if(r.url().includes('/api/chat/plugins')) bodies.push(await r.text().catch(()=>''));});
  page.setDefaultTimeout(12000);
  await page.route('**/*',route=>new URL(route.request().url()).origin===new URL(board.url).origin ? route.continue():route.abort());
  await page.goto(board.url);
  await page.getByRole('button',{name:'设置',exact:true}).click();
  await page.getByText('插件市场',{exact:true}).first().click();
  for(const [id,title] of [['browser','本地页面辅助'],['computer','选定窗口辅助']]) {
    const card=page.locator('details').filter({has:page.locator('summary',{hasText:title})});
    await card.locator('summary').click();
    await card.getByRole('button',{name:'信任并安装'}).click();
    await card.locator('summary',{hasText:'已信任并启用'}).click();
    await card.getByRole('button',{name:id==='browser'?'授权本地样页 5 分钟':'打开窗口授权面板'}).click();
    await card.getByRole('button',{name:'发现授权工具'}).click();
    await card.getByRole('status').filter({hasText:id==='browser'?'page_screenshot':'desktop_insert'}).waitFor();
    if(id==='browser') {
      await card.getByRole('button',{name:'读取授权页面'}).click();
      await card.getByRole('status').filter({hasText:'Reviewed'}).waitFor();
      await card.getByRole('button',{name:'查看授权页面截图'}).click();
      const screenshot=card.getByRole('img',{name:'授权页面截图'});
      await screenshot.waitFor();
      assert.ok(await screenshot.evaluate(async img=>{await img.decode(); return img.naturalWidth>0 && img.naturalHeight>0;}));
    }
    const old = observed;
    const {revision}=await plugins.panel(id,'panel-status',{conversation:''});
    assert.throws(()=>plugins.run(id,undefined,undefined,'different-conversation'));
    await card.getByRole('button',{name:'撤销本次授权'}).click();
    await card.getByRole('status').filter({hasText:'已撤销'}).waitFor();
    await assert.rejects(plugins.panel(id,'panel-tools',{conversation:'',revision}));
    if(id==='browser') {
      assert.equal(await card.getByRole('img',{name:'授权页面截图'}).count(),0);
      await assert.rejects(plugins.panel(id,'panel-screenshot',{conversation:'',revision}));
    }
    let refused=false;
    try { const res=await fetch(old.url,{method:'POST',headers:{...old.headers,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'}),signal:AbortSignal.timeout(2000)}); refused=res.status===403; } catch { refused=true; }
    assert.ok(refused,'old endpoint must be unusable');
    const secret=old.headers.Authorization.slice(7);
    const dom=await page.content();
    const storage=await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]));
    const persisted=readdirSync(root,{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).map(f=>readFileSync(join(f.parentPath,f.name),'utf8'));
    assert.ok(![dom,storage,...messages,...bodies,...persisted].some(s=>s.includes(secret)),'panel credential disclosure');
    console.log(id+' workbench grant, host call, revocation, old connection rejection and credential checks passed');
  }
} finally {
  McpHost.prototype.run=run;
  await browser.close(); await plugins.close(); await board.close();
  rmSync(root,{recursive:true,force:true,maxRetries:3});
}
