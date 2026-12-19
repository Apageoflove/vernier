'use strict';
const {randomUUID}=require('node:crypto');
const {model,validKey,validate}=require('./voice-store.cjs');
const errors={
  key:'请在设置中保存百炼密钥或导入环境变量',
  auth:'百炼认证失败，请核对密钥和业务空间地域',
  limit:'百炼限流或账户余额不足，请检查额度后重试',
  network:'语音连接中断，请检查网络后重试',
  timeout:'语音服务响应超时，请检查网络后重试',
  silence:'长时间未检测到声音，请检查麦克风输入',
  empty:'没有识别到语音，请靠近麦克风重试',
  quota:'免费额度未校准、已到期或已用尽，已停止上传',
  config:'百炼拒绝了请求，请核对端点、模型与热词 ID',
  disk:'无法写入本地语音统计，已停止上传'
};
function reason(detail){
  return /401|403|InvalidApiKey|unauth|forbidden|authentication/i.test(detail)?'auth':
    /429|thrott|quota|arrear|limit|balance|overdue/i.test(detail)?'limit':
    /timeout|timed.out/i.test(detail)?'timeout':/invalid|parameter|badrequest/i.test(detail)?'config':'network';
}
// Node's WebSocket hides the HTTP status on failed upgrades. Observe only requests
// created by this constructor, never the headers or unrelated traffic on the shared client.
function handshake(){
  const {channel}=require('node:diagnostics_channel');
  const create=channel('undici:request:create'),headers=channel('undici:request:headers');
  const owned=new WeakSet();
  let status=0;
  const capture=({request})=>{if(request?.upgrade==='websocket')owned.add(request);};
  const read=({request,response})=>{if(owned.has(request))status=response.statusCode;};
  return {
    connect(Socket,url,key){
      headers.subscribe(read);create.subscribe(capture);
      try{return new Socket(url,{headers:{Authorization:'Bearer '+key}});}
      finally{create.unsubscribe(capture);}
    },
    close:()=>headers.unsubscribe(read),
    get status(){return status;}
  };
}
function start(db,emit,{probe=false,Socket=WebSocket,clock=Date.now,wait=10000}={}){
  const key=db.credentials();
  if(!validKey(key))throw Error(errors.key);
  const view=db.snapshot(),opts=validate(view.settings);
  const expired=()=>opts.expires && clock()>=Date.parse(opts.expires+'T00:00:00+08:00')+86400000;
  const fits=bytes=>!opts.stop||(!expired()&&Math.max(Math.ceil(bytes/32000),1)<=view.remaining);
  if(!probe&&!fits(0))throw Error(errors.quota);
  const id=randomUUID(), started=clock(),row={id,started,keyFingerprint:view.fingerprint,ended:started,bytes:0,official:null,firstMs:null,state:'failed'};
  const notify=(type,fields={})=>emit({id,type,...fields});
  let socket,phase='connecting',timer,stopping=false,warning=0,stopReason='',lastVoice=started;
  const arm=(ms=wait)=>{clearTimeout(timer);timer=setTimeout(()=>end('timeout'),ms);};
  function end(code=''){
    if(phase==='closed')return;
    clearTimeout(timer);phase='closed';upgrade.close();
    try{socket?.close();}catch{}
    // If capture ended without a final receipt, an older sentence cannot account for the tail.
    if(code&&row.official!=null&&row.official<row.bytes/32000)row.official=null;
    row.ended=clock();
    row.state=code==='timeout'||code==='silence'?'timeout':code==='cancel'?'cancelled':code&&code!=='quota'?'failed':'ok';
    // The explicit connectivity check never uploads audio. Keep it out of dictation totals.
    if(!probe)try{db.record(row);}catch{code='disk';}
    notify(code&&code!=='cancel'?'error':'done',{code,message:errors[code]||'',official:row.official,bytes:row.bytes});
  }
  function control(action){
    const parameters={format:'pcm',sample_rate:16000};
    for(const k of ['disfluency_removal_enabled','punctuation_prediction_enabled','semantic_punctuation_enabled','inverse_text_normalization_enabled','heartbeat'])parameters[k]=opts[k];
    if(opts.vocabulary)parameters.vocabulary_id=opts.vocabulary;
    const payload=action==='run-task'?{task_group:'audio',task:'asr',function:'recognition',model,parameters,input:{}}:{input:{}};
    socket.send(JSON.stringify({header:{action,task_id:id,streaming:'duplex'},payload}));
  }
  function finish(code=''){
    if(phase==='closed'||phase==='finishing')return;
    stopping=true;stopReason=code;
    if(phase!=='recording')return;
    phase='finishing';notify('finishing');arm();
    try{control('finish-task');}catch{end('network');}
  }
  function pcm(frame){
    if(probe||phase!=='recording'||!(frame instanceof Uint8Array)||frame.byteLength>3200||!frame.byteLength||frame.byteLength%2)return;
    const bytes=row.bytes+frame.byteLength;
    if(!fits(bytes)){finish('quota');return;}
    if(socket.bufferedAmount>64000){end('network');return;}
    try{socket.send(frame);}catch{end('network');return;}
    row.bytes=bytes;
    const samples=new DataView(frame.buffer,frame.byteOffset,frame.byteLength);
    for(let i=0;i<frame.length;i+=2)if(Math.abs(samples.getInt16(i,true))>160){lastVoice=clock();break;}
    if(clock()-lastVoice>=15000){finish('silence');return;}
    const percent=100*(view.used+bytes/32000)/opts.limit;
    const level=!opts.limit?0:percent>=opts.critical?opts.critical:percent>=opts.warn?opts.warn:0;
    if(level>warning){warning=level;notify('warn',{message:'本地额度已使用 '+level+'%'});}
    // One conservative checkpoint per started second also covers unexpected application exit.
    try{
      if(Math.ceil(bytes/32000)!==Math.ceil((bytes-frame.length)/32000))
        db.record({...row,bytes:Math.ceil(bytes/32000)*32000,ended:clock(),state:'interrupted'});
    }catch{end('disk');return;}
    if(!fits(bytes+2))finish('quota');
  }
  const upgrade=handshake(),seen=new Set();
  function message(data){
    if(phase==='closed')return;
    let packet;
    try{packet=JSON.parse(data);}catch{end('network');return;}
    const {header:h,payload:p}=packet||{};
    if(!h||h.task_id!==id)return;
    if(h.event==='task-failed'){
      // Paraformer acknowledges the task, then rejects an intentionally empty stream on finish.
      // This confirms connectivity only after task-started. Never mask a real recording failure.
      if(h.error_code==='NO_VALID_AUDIO_ERROR'){
        end(probe&&phase==='finishing'&&row.bytes===0?'':'empty');
      }else end(reason(String(h.error_code)+' '+String(h.error_message)));
      return;
    }
    if(h.event==='task-started'&&phase==='starting'){
      phase='recording';lastVoice=clock();arm(22000);
      if(probe||stopping)finish(stopReason);else notify('ready');
      return;
    }
    if(!['recording','finishing'].includes(phase))return;
    const duration=p?.usage?.duration;
    // Sentence receipts are cumulative. A null final payload must not erase the last official receipt.
    if(Number.isFinite(duration)&&duration>=0)row.official=duration;
    if(h.event==='task-finished'){
      if(phase!=='finishing'){end('network');return;}
      end(stopReason||(!probe&&row.firstMs===null?'empty':''));return;
    }
    if(h.event!=='result-generated')return;
    if(phase==='recording')arm(22000);
    const s=p?.output?.sentence;
    if(!s||s.heartbeat||typeof s.text!=='string'||!s.text.trim())return;
    if(s.sentence_end&&s.begin_time!=null){
      if(seen.has(s.begin_time))return;
      seen.add(s.begin_time);
    }
    row.firstMs??=clock()-started;
    notify(s.sentence_end?'final':'partial',{text:s.text});
  }
  arm();
  try{
    socket=upgrade.connect(Socket,opts.endpoint,key);
    socket.onopen=()=>{upgrade.close();if(phase==='connecting'){phase='starting';try{control('run-task');}catch{end('network');}}};
    socket.onmessage=e=>message(e.data);
    socket.onerror=e=>end(reason([upgrade.status,e.message,e.error?.message,e.error?.cause?.message].join(' ')));
    socket.onclose=e=>end(reason(upgrade.status+' '+e.code+' '+e.reason));
  }catch{end('network');}
  return {id,pcm,finish:()=>finish(),cancel:()=>end('cancel'),get active(){return phase!=='closed';}};
}
module.exports={start,errors,reason};
