'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const root = process.cwd();
const dest = path.resolve(process.argv[2]);
const resources = path.join(dest, 'resources');
const config = require(path.join(root,'desktop/electron-builder.config.cjs'));
const asar = require(path.join(root,'desktop/node_modules/@electron/asar'));

async function stage() {
  assert.equal(process.platform,'linux');
  assert.equal(process.arch,'x64');
  assert.equal(require(path.join(root,'desktop/package.json')).devDependencies.electron, '45.5.0');
  const files = execFileSync('git', ['ls-files','-z'], {encoding:'utf8'}).split('\0').filter(Boolean);
  const shell = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'shell-'));
  const copy = (f,target) => {
    assert(fs.lstatSync(f).isFile());
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.copyFileSync(f,target);
  };
  // Only tracked application inputs may enter the bundle. CI and workspace files stay outside.
  for (const f of files) {
    if (/^(src\/|workbench\/|package\.json$)/.test(f)) copy(f,path.join(resources,'backend/harness',f));
    if (/^(licenses\/|LICENSE$|NOTICE$)/.test(f)) copy(f,path.join(dest,'notices/VERNIER',f));
    if (!f.startsWith('desktop/')) continue;
    const sub = f.slice(8);
    if (config.files.includes(sub) || sub.startsWith('pages/') || /^assets\/tray\/[^/]+\.png$/.test(sub)) {
      copy(f,path.join(shell,sub));
    }
  }
  require('./native.cjs')(shell,resources);
  const archive = path.join(resources,'app.asar');
  await asar.createPackage(shell,archive);
  for (const f of ['main.js','backend.js','preload.js','package.json','assets/icon.png','data-root.js','local-version.js']) {
    assert(asar.extractFile(archive,f).equals(fs.readFileSync(path.join(shell,f))), f);
  }
  await config.afterPack({electronPlatformName:'linux',arch:1,appOutDir:dest});
  const pi = path.join(resources,'backend/pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent');
  assert.equal(require(path.join(pi,'package.json')).version,'1.6.0');
  for(const f of ['@earendil-works/pi-ai','@earendil-works/pi-agent-core']) {
    assert(fs.existsSync(path.join(pi,'node_modules',f,'dist/index.js')),f);
  }
  fs.cpSync(path.join(__dirname,'licenses'),path.join(dest,'notices'),{recursive:true});
  const packages = require('./pi/package-lock.json').packages;
  const notices = Object.entries(packages).filter(([key])=>key).map(([key,obj])=>
    [key.split('node_modules/').at(-1),obj.version,obj.license||'see package files'].join('  '));
  fs.writeFileSync(path.join(dest,'notices/Dependencies.txt'),[
    'Electron 45.5.0: see LICENSE and LICENSES.chromium.html in the application directory.',
    'VERNIER: see notices/VERNIER. Pi, data-uri-to-buffer and proxy-agent-negotiate: see notices/*-MIT.txt.',
    'Additional licenses are included in resources/backend/pi-agent. Apache-2.0: see notices/VERNIER/LICENSE.',
    '',...notices.sort(),''
  ].join('\n'));
  for(const f of fs.readdirSync(dest,{recursive:true})) {
    assert(!/(^|\/)(\.git|\.npmrc|\.env|\.gitconfig)$|\.(exe|dll|pem|key|log|db|sqlite)$/i.test(f),f);
    assert(!fs.lstatSync(path.join(dest,f)).isSymbolicLink(),f);
  }
  console.log('Desktop shell entries',asar.listPackage(archive).length,'Pi packages',notices.length);
}
stage().catch(error=>{console.error(error); process.exitCode=1;});
