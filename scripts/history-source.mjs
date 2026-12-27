// Load a single reviewed Git blob into an offline Node worker. The repository
// supplied to the CLI is a blob store only, never a checkout to run or import.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { strict as assert } from 'node:assert';

const root = resolve(import.meta.dirname, '..');
const directory = join(root, 'tests/eval');
const hash = b => createHash('sha256').update(b).digest('hex');
const control = JSON.parse(readFileSync(join(directory,'history-lock.json'),'utf8'));
const phases = ['before','after','current'];
export const sources = control.sources;
export const liveHash = id=>hash(readFileSync(join(root,sources[id].file)));
export function rulesHash(){
  const files=['tests/eval/history-lock.json','tests/eval/history-contracts.ts','tests/eval/history-scoring.ts',
    'tests/eval/history-blind.ts','scripts/history-source.mjs','scripts/verify-regressions.mjs'];
  return hash(JSON.stringify(files.map(f=>[f,hash(readFileSync(join(root,f)))])));
}

export function verifyLock() {
  assert.equal(control.version,1);
  const rules = readFileSync(join(directory,'history-blind.ts'),'utf8').replaceAll('\r\n','\n');
  assert.equal(hash(rules),control.probe,'frozen hypotheses changed');
  for (const [id, entry] of Object.entries(sources)) {
    assert.match(id,/^[a-z][a-z-]+$/);
    assert.equal(entry.file,`src/chat/${id}.ts`);
    assert.ok(['development','known','holdout'].includes(entry.group));
    assert.match(entry.before,/^[a-f0-9]{40}$/);
    assert.match(entry.after,/^[a-f0-9]{40}$/);
    assert.notEqual(entry.before,entry.after);
    assert.equal(entry.sha256.length,2);
    assert.notEqual(entry.sha256[0],entry.sha256[1]);
    for (const digest of entry.sha256) assert.match(digest,/^[a-f0-9]{64}$/);
  }
  assert.ok(Object.keys(sources).length);
  return control.probe;
}

// Git and Node inherit neither access tokens nor user-supplied preload scripts.
const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>
  /^(?:path|systemroot|windir|temp|tmp|tmpdir|lang|pathext)$/i.test(k)));
Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
  GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',NODE_DISABLE_COMPILE_CACHE:'1',
  PI_OFFLINE:'1',HARNESS_TRUTINA_OFFLINE:'1'});

function run(exe, args, cwd, input) {
  const p=spawnSync(exe,args,{cwd,env,input,windowsHide:true,timeout:6000,maxBuffer:512*1024,killSignal:'SIGKILL'});
  if(p.error || p.signal || p.status!==0 || p.stderr?.length) {
    throw Error(`invalid run (${p.error?.code??p.signal??p.status}): ${String(p.stderr??'').slice(0,240)}`);
  }
  return p.stdout;
}

export function inspectSource(repo,id,phase) {
  verifyLock();
  assert.ok(Object.hasOwn(sources,id) && phases.includes(phase));
  const target=sources[id], live=readFileSync(join(root,target.file));
  const bytes=phase==='current' ? live : run('git',
    ['--no-replace-objects','cat-file','blob',target[phase]+':'+target.file],realpathSync(repo));
  if(phase!=='current')assert.equal(hash(bytes),target.sha256[phases.indexOf(phase)],'unreviewed historical source');
  // Both verifier and row submitter changed together. Replay that boundary together.
  const paired=id==='checked-rows' && phase!=='current';
  const peer=sources['independent-check'];
  const partner=paired?run('git',['--no-replace-objects','cat-file','blob',peer[phase]+':'+peer.file],realpathSync(repo)):null;
  if(paired)assert.equal(hash(partner),peer.sha256[phases.indexOf(phase)]);
  const raw=run(process.execPath,['--permission','--allow-fs-read='+root,'--disable-warning=ExperimentalWarning',
    import.meta.filename,'--inspect-source',id,phase],root,JSON.stringify([bytes.toString('base64'),partner?.toString('base64')]));
  const result=JSON.parse(raw.toString('utf8'));
  assert.equal(result.loaded,hash(bytes));
  assert.equal(result.peer,partner?hash(partner):null);
  assert.equal(result.current,hash(live));
  assert.equal(result.id,id);
  assert.equal(result.phase,phase);
  assert.equal(result.loads,1);
  return result;
}

async function inspect(id,phase) {
  const probe=verifyLock();
  assert.ok(process.permission && phases.includes(phase) && Object.hasOwn(sources,id));
  const target=sources[id], url=pathToFileURL(join(root,target.file)).href;
  const [input,partner]=JSON.parse(readFileSync(0,'utf8'));
  const bytes=Buffer.from(input,'base64');
  const verifier=sources['independent-check'];
  const peerURL=pathToFileURL(join(root,verifier.file)).href;
  let peer=null;
  assert.equal(!!partner,id==='checked-rows' && phase!=='current');
  const loaded=hash(bytes);
  if(phase!=='current')assert.equal(loaded,target.sha256[phases.indexOf(phase)]);
  let loads=0,current;
  const hook=registerHooks({load(specifier,context,next){
    const original=next(specifier,context);
    if(partner && specifier===peerURL) {
      assert.equal(peer,null);
      const payload=Buffer.from(partner,'base64');
      peer=hash(payload);
      assert.equal(peer,verifier.sha256[phases.indexOf(phase)]);
      return {...original,source:payload};
    }
    if(specifier!==url)return original;
    assert.equal(++loads,1);
    current=hash(original.source);
    if(phase==='current')assert.equal(current,loaded);
    return {...original,source:bytes};
  }});
  try {
    const api=await import(url);
    assert.equal(loads,1);
    const {classifyProbe,relayProbe}=await import('../tests/eval/history-blind.ts');
    const observations=id==='errors'?classifyProbe(api.classifyModelError):
      id==='relay-policy'?relayProbe(api.relayDecision):[];
    const { checkModule }=await import('../tests/eval/history-contracts.ts');
    const result=await checkModule(id,api);
    return {id,phase,loaded,current,loads,probe,observations,result,peer,rules:rulesHash()};
  } finally {hook.deregister();}
}

if(import.meta.main){
  assert.equal(process.argv[2],'--inspect-source');
  process.stdout.write(JSON.stringify(await inspect(process.argv[3],process.argv[4])));
}
