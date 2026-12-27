'use strict';
const {createHash} = require('node:crypto');
const {join} = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const model = 'paraformer-realtime-v2';
const defaults = {
  protocol:'dashscope', model,
  endpoint:'wss://dashscope.aliyuncs.com/api-ws/v1/inference', vocabulary:'',
  disfluency_removal_enabled:true, punctuation_prediction_enabled:true,
  semantic_punctuation_enabled:true, inverse_text_normalization_enabled:true, heartbeat:true,
  clean:true, autoSend:false, polish:false, shortcut:'Alt+V', hold:false,
  dictionary:['楚提娜=Trutina','维尼尔=VERNIER','扣得克斯=Codex','吉特=Git','沃克吹=Worktree','诶屁爱=API',
    '杰森格式=JSON 格式','道克尔=Docker','派森=Python','斯威尔特=Svelte','泰普斯克里普特=TypeScript',
    '萨布诶简特=SubAgent','奥卡=Orca','波特机器人=Bot','阿尔艾斯艾斯=RSS','特鲁蒂娜=Trutina','维尔尼尔=VERNIER','科德克斯=Codex','杰森文件=JSON 文件','吉特提交=Git 提交','沃克树=Worktree',
    '挨批爱=API','多克尔=Docker','派桑=Python','斯维尔特=Svelte','泰普思克里普特=TypeScript','欧卡=Orca','肉博特=Bot','阿尔艾斯艾斯订阅=RSS 订阅','code x=Codex','work tree=Worktree',
    'a p i=API','j s o n=JSON','type script=TypeScript','sub agent=SubAgent','r s s=RSS'].join('\n')
};
const quota = {monthly:false, price:0.00024, limit:0, offset:0, expires:'', warn:80, critical:95, stop:true};
const fingerprint = value => createHash('sha256').update(value).digest('hex').slice(0,12);
const validKey = value => typeof value==='string' && /^sk-[A-Za-z0-9_.-]{12,1024}$/.test(value);
function endpoint(url) {
  // A custom host must still be an Alibaba inference endpoint. Never forward credentials to arbitrary URLs.
  return /^wss:\/\/(?:dashscope(?:-intl|-us)?\.aliyuncs\.com|[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com)\/api-ws\/v1\/inference$/.test(url);
}
// Custom ASR credentials never fall back to the desktop's DashScope secret.
function transcriptionUrl(value){
  if(typeof value!=='string'||value.length>2048||!/^https?:\/\/[^\\\s?#@]+$/i.test(value))throw Error('请填写完整的语音转写地址，不含凭据、查询或片段');
  let url;
  try{url=new URL(value);}catch{throw Error('语音转写地址格式错误');}
  const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if(url.username||url.password||url.pathname==='/'||(!local&&url.protocol!=='https:'))
    throw Error('远程语音转写地址须用 HTTPS，本机回环地址可用 HTTP');
  return {url:url.href,local};
}
const customKey=value=>typeof value==='string'&&/^[\x21-\x7e]{1,2048}$/.test(value);
function validate(opts){
  if(!opts || typeof opts!=='object') throw Error('设置格式无效');
  const values={...defaults,...quota};
  for(const k of Object.keys(values)){
    if(!Object.hasOwn(opts,k))continue;
    const x=opts[k];
    if(typeof x!==typeof values[k] || (typeof x==='number'&&(!Number.isFinite(x)||x<0||x>1e10)) ||
       (typeof x==='string'&&(x.length>16384||/sk-[\w.-]{10,}/i.test(x))))throw Error('请核对语音设置，密钥只能填在密钥栏');
    values[k]=x;
  }
  if(!/^[a-zA-Z0-9][a-zA-Z0-9_.:/@+-]{0,199}$/.test(values.model))throw Error('请填写有效的语音识别模型 ID');
  if(values.protocol==='transcriptions')values.endpoint=transcriptionUrl(values.endpoint).url;
  else if(values.protocol!=='dashscope'||!endpoint(values.endpoint)||!/^[a-zA-Z0-9_-]{0,160}$/.test(values.vocabulary))throw Error('请使用百炼官方 WSS 推理端点和有效热词 ID');
  if(!/^(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?[A-Z0-9]$/.test(values.shortcut)||!/(?:Alt|Ctrl)\+/.test(values.shortcut)||
      /^Ctrl\+[ACVXZY]$/.test(values.shortcut))throw Error('请使用 Alt+字母 或 Ctrl+Shift+字母，避开编辑快捷键');
  if(values.expires&&(!/^\d{4}-\d\d-\d\d$/.test(values.expires)||!Number.isFinite(Date.parse(values.expires))||
      new Date(values.expires).toISOString().slice(0,10)!==values.expires))throw Error('请检查到期日');
  if(!(values.warn>0&&values.warn<values.critical&&values.critical<=100))throw Error('预警百分比须递增，范围 1–100');
  if(values.dictionary.split('\n').some(l=>l.trim()&&!/^[^=\n]{1,64}=[^=\n]{1,64}$/.test(l)))throw Error('热词每行填写 误识=正确写法');
  return values;
}
function store(root, safe, envKey, clock=Date.now) {
  if(!root || (process.platform==='win32'&&!/^[ef]:[\\/]/i.test(root)))throw Error('语音数据需存放在 E 或 F 盘');
  const db=new DatabaseSync(join(root,'voice.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS pref(name TEXT PRIMARY KEY,value TEXT NOT NULL);'+
    'CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, keyFingerprint TEXT, model TEXT, started INTEGER, ended INTEGER, bytes INTEGER, official REAL, firstMs INTEGER, state TEXT);'+
    'CREATE INDEX IF NOT EXISTS voice_by_key ON calls(keyFingerprint,model,started)');
  const pref=name=>db.prepare('SELECT value FROM pref WHERE name=?').get(name)?.value;
  const set=(name,value)=>db.prepare('INSERT OR REPLACE INTO pref VALUES (?,?)').run(name,value);
  const profile=()=>validate(JSON.parse(pref('settings')||'{}'));
  // Preserve the original DPAPI slot and usage history for existing real-time users.
  const slot=opts=>opts.protocol==='dashscope'?'encrypted':
    'voice-key:'+createHash('sha256').update(opts.endpoint).digest('hex');
  const credentials=(opts=profile())=>{
    const encrypted=pref(slot(opts));
    if(!encrypted)return opts.protocol==='dashscope'?envKey||'':'';
    try{return safe.decryptString(Buffer.from(encrypted,'base64'));}
    catch{throw Error('无法解密，请用当前 Windows 账户重新保存密钥');}
  };
  const scope=(opts=profile(),key=credentials(opts))=>[
    fingerprint(opts.protocol==='dashscope'?key:JSON.stringify([opts.protocol,opts.endpoint,key])),opts.model
  ];
  // Bailian renews at midnight in Beijing, even on a machine in another time zone.
  const period=()=>new Date(clock()+28800000).toISOString().slice(0,7);
  const settings=()=>{
    const opts=profile();
    const rates=JSON.parse(pref(scope(opts).join(':'))||'{}');
    return {...opts,...quota,...(opts.protocol==='transcriptions'?{price:0}:{}),...rates};
  };
  const group=(since=0)=>{
    const row=db.prepare("SELECT count(*) calls, coalesce(sum(bytes),0) bytes, coalesce(sum(coalesce(official,bytes/32000.0)),0) seconds, count(*)-count(official) estimated, count(*) filter(where state='ok') successes,count(*) filter(where state='timeout') timeouts,count(*) filter(where state='failed') failures FROM calls WHERE keyFingerprint=? AND model=? AND started>=?").get(...scope(),since);
    return row;
  };
  const rows=(limit=-1)=>db.prepare('SELECT *, bytes/32000.0 clientSeconds FROM calls WHERE keyFingerprint=? AND model=? ORDER BY started DESC LIMIT ?').all(...scope(),limit);
  const snapshot=()=>{
    const key=credentials(), opts=settings(), today=new Date(clock());
    today.setHours(0,0,0,0);
    const start=Date.parse(period()+'-01T00:00:00+08:00');
    const total=group(),month=group(start);
    if(opts.monthly && pref(scope().join(':')+':month')!==period())opts.offset=0;
    const used=(opts.monthly?month:total).seconds+opts.offset;
    const billable=Math.max(0,used-opts.limit);
    const expired=!!opts.expires && clock()>=new Date(opts.expires+'T00:00:00+08:00').getTime()+86400000;
    const custom=opts.protocol==='transcriptions';
    return {model:opts.model,settings:opts,mask:key?'••••'+(key.length>8?key.slice(-4):''):custom&&transcriptionUrl(opts.endpoint).local?'本机无密钥':'未配置',
      source:pref(slot(opts))?'DPAPI':key?'环境变量':'未配置',canImport:!custom&&validKey(envKey),fingerprint:key||custom?scope(opts,key)[0]:'',
      today:group(+today),week:group(new Date(today.getFullYear(),today.getMonth(),today.getDate()-6).getTime()),
      month,total,used,expired,billable,estimatedCny:custom&&!opts.price?null:billable*opts.price,period:period(),
      remaining:expired?0:Math.max(0,opts.limit-used),recent:rows(20)};
  };
  const save=(raw,mode,key)=>{
    if(!['connect','settings','save','import','forget'].includes(mode))throw Error('语音设置操作无效');
    const current=profile();
    const opts=mode==='connect'||mode==='settings'?validate({...current,...raw}):current;
    const next=mode==='import'?envKey:key;
    const custom=opts.protocol==='transcriptions';
    if(mode==='import'&&custom)throw Error('自定义服务不允许导入百炼凭证');
    let encrypted;
    if(mode==='import'||mode==='save'||(mode==='connect'&&next)){
      if(!(custom?customKey(next):validKey(next)))throw Error('请检查语音服务密钥格式');
      if(!safe.isEncryptionAvailable() || safe.getSelectedStorageBackend?.()==='basic_text')throw Error('系统加密不可用，未保存密钥');
      encrypted=safe.encryptString(next).toString('base64');
    }
    const pick=fields=>JSON.stringify(Object.fromEntries(Object.keys(fields).map(k=>[k,opts[k]])));
    const atomic=mode==='connect';
    if(atomic)db.exec('BEGIN IMMEDIATE');
    try{
      if(encrypted)set(slot(opts),encrypted);
      if(mode==='forget')db.prepare('DELETE FROM pref WHERE name=?').run(slot(opts));
      if(atomic||mode==='settings'){
        set('settings',pick(defaults));
        // A new endpoint or model starts with its own allowance. Do not copy a paid opt-in.
        if(!atomic && current.protocol===opts.protocol && current.endpoint===opts.endpoint && current.model===opts.model){
          set(scope().join(':'),pick(quota));
          set(scope().join(':')+':month',period());
        }
      }
      const view=snapshot();
      if(atomic)db.exec('COMMIT');
      return view;
    }catch(error){if(atomic)db.exec('ROLLBACK');throw error;}
  };
  function record(r){
    db.prepare('INSERT OR REPLACE INTO calls VALUES (?,?,?,?,?,?,?,?,?)').run(r.id,r.keyFingerprint,r.model??profile().model,r.started,r.ended,r.bytes,r.official ?? null,r.firstMs ?? null,r.state);
  }
  function clear(){
    const s=snapshot();
    db.exec('BEGIN IMMEDIATE');
    try{
      // Clearing history must never silently replenish the allowance.
      save({...s.settings,offset:s.used},'settings');
      db.prepare('DELETE FROM calls WHERE keyFingerprint=? AND model=?').run(...scope());
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    return snapshot();
  }
  function csv(){
    const headers=['keyFingerprint','model','started','ended','bytes','clientSeconds','official','firstMs','state'];
    return [headers.join(','),...rows().map(r=>headers.map(k=>r[k]).join(','))].join('\r\n');
  }
  return {credentials,save,snapshot,record,clear,csv,close:()=>db.close()};
}
module.exports={store,model,defaults,validate,validKey,endpoint,transcriptionUrl,customKey};
