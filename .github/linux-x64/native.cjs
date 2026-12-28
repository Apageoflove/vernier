'use strict';
// Pin the Linux artifacts in the bundled desktop shell. No source checkout is modified.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

function stageNative(shell,resources) {
  const replace = (name, needle, value) => {
    const file = path.join(shell,name);
    const current = fs.readFileSync(file,'utf8');
    assert.equal(current.split(needle).length,2,needle);
    fs.writeFileSync(file,current.replace(needle,()=>value));
  };
  const pins={};
  for (const file of ['rust/target/vernier_node.node','rust/target/release/vernier-engine','rust/boot.mjs']) {
    const origin=file.endsWith('boot.mjs') ? path.join(__dirname,'boot.mjs') : file;
    const dest=path.join(resources,'backend/harness',file);
    assert(fs.lstatSync(origin).isFile());
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(origin,dest);
    pins[file]=crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
  }
  const launch="    return ['--disable-warning=ExperimentalWarning', ...preload, this.cliPath, '--runtime', this.runtime, 'workbench'];";
  replace('backend.js',launch,[
    "    if (!process.argv.includes('--vernier-typescript')) {",
    "      const root=path.dirname(path.dirname(this.cliPath));",
    "      const hashes="+JSON.stringify(pins)+";",
    "      for(const [file,sum] of Object.entries(hashes)) {",
    "        const bytes=fs.readFileSync(path.join(root,file));",
    "        if(require('node:crypto').createHash('sha256').update(bytes).digest('hex')!==sum) throw Error('Native build mismatch');",
    "      }",
    "      preload.unshift('--conditions=vernier-rust-fast','--import',require('node:url').pathToFileURL(path.join(root,'rust/boot.mjs')).href);",
    "    }", launch,
  ].join('\n'));
  // Keep the preview separate from the installed R2 profile, including location pointers.
  replace('main.js','const devDefault = app.isPackaged ? undefined :',
    "const devDefault = app.isPackaged ? path.join(os.homedir(),'.local','share','vernier-r18') :");
  replace('main.js','const location = startupLocation();',
    "const location = startupLocation();\nif (app.isPackaged && location.base !== devDefault) throw Error('R18 profile directory unavailable');");
  replace('main.js','if (dataRoot && app.isPackaged) {','if (dataRoot && app.isPackaged && !devDefault) {');
  const file=path.join(shell,'package.json');
  const info=JSON.parse(fs.readFileSync(file,'utf8'));
  fs.writeFileSync(file,JSON.stringify({...info,productName:'VERNIER',version:'0.1.17',desktopName:'vernier-r18.desktop'},null,2));
}
module.exports=stageNative;
