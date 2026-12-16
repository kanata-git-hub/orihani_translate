// Temporary synthetic startup check. No external request parameters, no persistent data.
// Return numeric timings/status only, including when a request is rejected.
import { GoogleGenAI } from '@google/genai';
const service = 'orihani-translate';
const expire = Date.parse('2026-12-16T12:11:26.011Z');
const H='gemini-4-hydrogen', N='gemini-4-neon', T='gemini-3.8-flash-tts';
const results = [];
function need(b, reason='format'){ if(!b)throw Object.assign(new Error('check'), {reason}); }
function same(actual,id){
  need(typeof actual==='string' && (actual===id || (actual.startsWith(id+'-') && /^\d{3,4}(?:-\d\d-\d\d)?$/.test(actual.slice(id.length+1)))), 'model');
}
const api = () => new GoogleGenAI({apiKey:process.env.GEMINI_API_KEY, httpOptions:{retryOptions:{attempts:1},timeout:40000}});
const schema = keys=>({type:'OBJECT',properties:Object.fromEntries(keys.map(k=>[k,{type:'STRING'}])),required:keys});
const asJson = keys=>({responseMimeType:'application/json',responseSchema:schema(keys)});
const exact = (x,ks)=>ks.every(k=>typeof x[k]==='string'&&x[k].trim());
async function check(name, f, limit=40000) {
  const ti=Date.now(), ac=new AbortController();
  let timer;
  try {
    const x=await Promise.race([f(ac.signal),new Promise((_,reject)=>{timer=setTimeout(()=>{ac.abort();reject(Object.assign(Error(),{reason:'timeout'}))},limit)})]);
    results.push(name+':pass:'+String(Date.now()-ti)+(Number.isSafeInteger(x)?':'+x:''));
    return x;
  } catch(e){
    const status=Number(e?.status||e?.code);
    const code=Number.isInteger(status)&&status>=400&&status<600?'http'+status:['model','format','content','finish','timeout','timing','missing','config','stream','interrupted','noaudio'].includes(e?.reason)?e.reason:'error';
    results.push(name+':'+code+':'+String(Date.now()-ti));
  } finally{clearTimeout(timer)}
}
async function generate(model,parts,config,signal,thinking){
  const r=await api().models.generateContent({model,contents:[{role:'user',parts:typeof parts==='string'?[{text:parts}]:parts}],
    config:{...config,...(thinking?{thinkingConfig:{thinkingLevel:thinking}}:{}),abortSignal:signal}});
  same(r.modelVersion,model);
  need(r.candidates?.[0]?.finishReason==='STOP','finish');
  return r;
}
const textOf=r=>r.candidates[0].content.parts.filter(p=>!p.thought).map(p=>p.text||'').join('').trim();
async function tasks(){
  const audio=sample('두 명이 아니라 네 명입니다. 이 박 삼 일 동안 묵습니다.').then(async pcm=>{
    if(pcm) {const vals=await voiceProbe(pcm);results.push(...(vals.length?vals:['voice:missing']));}
  }).catch(()=>results.push('voice:error'));
  const tests=[
    ['typo','한국어 오타만 고치세요. 설명 없이 바로잡은 문장만 출력하세요. 안녕하세여.',null,t=>t.includes('안녕하세요')],
    ['smart','일본어로 도쿄역을 검색하는 키워드와 한국어 간단 설명을 JSON으로 작성하세요. keyword와 explanation 필드만 사용하세요.',{responseMimeType:'application/json'},t=>JSON.parse(t).keyword.includes('東京駅')&&/[가-힣]/.test(JSON.parse(t).explanation)],
    ['pron','こんにちは를 한글 발음으로 표기하세요. JSON의 pronunciation 필드만 출력하세요.',{responseMimeType:'application/json'},t=>/[가-힣]{3,}/.test(JSON.parse(t).pronunciation)],
    ['photo',[{text:'Read the number on this label. In original transcribe only the digits, and in translation spell it in Korean.'},{inlineData:{mimeType:'image/png',data:await labelPng()}}],asJson(['original','translation']),t=>JSON.parse(t).original.trim()==='42'&&/사십이|마흔두|마흔둘/.test(JSON.parse(t).translation.replace(/\s/g,''))]
  ];
  const seq=async(arr)=>{for(const [k,p,c,valid] of arr)await check(k,async signal=>{
    need(valid(textOf(await generate(H,p,c||{},signal,'LOW'))),'content');
  },18000)};
  async function trans(id,label){
    await check(label,async signal=>{
      const start=Date.now(); const response=await api().models.generateContentStream({model:id,contents:[{role:'user',parts:[{text:'예약은 2명이 아니라 4명입니다.'}]}],
       config:{abortSignal:signal,systemInstruction:'Translate Korean to natural Japanese. Keep both numbers as Arabic digits and preserve the correction. Return JSON with translation in Japanese and pronunciation in Hangul.',responseMimeType:'application/json',...(id===H?{thinkingConfig:{thinkingLevel:'LOW'}}:{})}});
      let text='',stop=false,actual,first;
      for await(const chunk of response){
        if(chunk.modelVersion){same(chunk.modelVersion,id);actual=true}
        if(chunk.text){first??=Date.now()-start;text+=chunk.text}
        if(chunk.candidates?.[0]?.finishReason==='STOP')stop=true;
      }
      need(actual,'model');need(stop,'finish');
      const o=JSON.parse(text);
      need(/2.*4/.test(o.translation)&&/なく|ない|ません/.test(o.translation)&&/[가-힣]/.test(o.pronunciation),'content');
      return first;
    },21000)
  }
  await Promise.all([audio,seq(tests.slice(0,2)),seq(tests.slice(2)),trans(H,'hydText'),trans('gemini-3.6-flash','oldText')]);
}
async function syntheticBoot() {
  if (process.env.K_SERVICE!==service || !process.env.K_REVISION || Date.now()>expire) return;
  let timer;
  try {
    await Promise.race([tasks(),new Promise(r=>{timer=setTimeout(()=>{results.push('deadline');r()},76000)})]);
  } catch {results.push('invalid')} finally {clearTimeout(timer)}
  const summary = results.sort().join(';')||'empty';
  if (!/^[A-Za-z0-9._:,;|+-]{1,900}$/.test(summary)) return;

  // Readiness metadata only. No URL, headers or request data collected or sent upstream.
  const { subscribe } = await import('node:diagnostics_channel');
  subscribe('http.server.request.start', ({request, response}) => {
    if (request.method==='HEAD' && request.url==='/' && !response.headersSent && Date.now()<expire+3600000)
      response.setHeader('X-Ori-Check-1216',summary);
  });
}
await syntheticBoot();
async function sample(phrase){
  return check('sample',async signal=>{
    const r=await generate(T,phrase,{responseModalities:['AUDIO'],speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName:'Kore'}}}},signal);
    const data=r.candidates[0].content.parts.find(p=>p.inlineData)?.inlineData;
    need(data?.mimeType?.startsWith('audio/') && data?.data,'noaudio');
    const b=Buffer.from(data.data,'base64');
    need(b.length>=9600&&b.length<=600000&&b.length%2===0,'noaudio');
    return b;
  },18000);
}
function wav(b){
  const frames=Math.floor(b.length/6);
  const w=Buffer.alloc(frames*4+44);
  w.write('RIFF');w.writeUInt32LE(w.length-8,4);w.write('WAVEfmt ',8);w.writeUInt32LE(16,16);
  w.writeUInt16LE(1,20);w.writeUInt16LE(1,22);w.writeUInt32LE(16000,24);w.writeUInt32LE(32000,28);
  w.writeUInt16LE(2,32);w.writeUInt16LE(16,34);w.write('data',36);w.writeUInt32LE(w.length-44,40);
  for(let i=0;i<frames;i++){
    const mid=b.readInt16LE(6*i+2);
    w.writeInt16LE(Math.round((2*b.readInt16LE(6*i)+mid)/3),44+4*i);
    w.writeInt16LE(Math.round((2*b.readInt16LE(6*i+4)+mid)/3),46+4*i);
  }
  return w.toString('base64');
}

async function labelPng(){
  const {crc32,deflateSync}=await import('node:zlib');
  function num(n){const b=Buffer.alloc(4);b.writeUInt32BE(n>>>0);return b}
  function chunk(name,data){const p=Buffer.concat([Buffer.from(name),data]);return Buffer.concat([num(data.length),p,num(crc32(p))])}
  const rows=['00100 01110','01100 10001','10100 00001','10100 00010','11111 00100','00100 01000','00100 11111'];
  const w=288,h=176,pixels=Buffer.alloc((w+1)*h,255);
  for(let y=0;y<h;y++){pixels[(w+1)*y]=0;for(let x=0;x<w;x++)if(rows[(y>>4)-2]?.[(x>>4)-3]==='1')pixels[(w+1)*y+x+1]=0}
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',Buffer.concat([num(w),num(h),Buffer.from([8,0,0,0,0])])),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]).toString('base64');
}
async function voiceProbe(pcm){
 const key=process.env.OPENAI_API_KEY;
 if(!key||!Buffer.isBuffer(pcm)||pcm.length<24000||pcm.length>480000||pcm.length%2)return [];
 const {WebSocket:WS}=await import('ws');
 const {productionVoiceSession}=await import('./voiceEngine.ts');
 const {liveComparisonSession}=await import('./voiceComparison.ts');
 const base='gpt-realtime-2.1',models=[base,base+'-mini','gpt-live-1.1','gpt-realtime-translate'];
 function loud(b){
  for(let j=0;j+480<=b.length;j+=480){
   let s=0;
   for(let k=j;k<j+480;k+=2)s+=b.readInt16LE(k)**2;
   if(s>240*250**2)return true;
  }
  return false;
 }
 return Promise.all(models.map((m,i)=>new Promise(resolve=>{
  const rt=i<2,live=i===2,path=live?'live/sessions':(rt?'realtime':'realtime/translations')+'?model='+m;
  const cfg=rt?productionVoiceSession({role:'user',foreignerLang:'ja',ttsEnabled:true,opponentText:''}):live?liveComparisonSession('ko'):{audio:{output:{language:'ja'}}};
  if(rt||live)cfg.model=m;
  if(rt)cfg.max_output_tokens=1024;
  let w,interval,end,first,got,ready,finished,done,stt,closed,out='',pos=0;
  const deadline=setTimeout(()=>finish('timeout'),20000+pcm.length/48);
  function finish(code){
   if(finished)return;
   finished=true;clearTimeout(deadline);clearInterval(interval);
   w?.terminate();
   out=String(out).normalize('NFKC').replace(/[\s、。,.！!]/g,'');
   const four=/(?<![0-9十百])[4四](?:人|名)|よにん/.test(out);
   const two=/(?<![0-9十百])[2二]泊|にはく/.test(out);
   const three=/(?<![0-9十百])[3三]日|みっか/.test(out);
   const neg=/(?<![0-9十百])(?:[2二](?:人|名)|ふたり)(?:様|さま)?(?:では?|じゃ|と)?(?:な[くい]|無[くい]|ありません|ございません|違)/.test(out);
   const ms=first!==undefined&&end!==undefined?Math.round(first-end):null;
   resolve([['current','mini','live11','interp'][i],code||(ms!==null&&four&&two&&three&&neg?'pass':'check'),ms??'NA',+four,+two,+three,+neg].join(':'));
  }
  function send(type,fields){if(w.readyState===1)w.send(JSON.stringify({type,...fields}))}
  function pump(){
   try{
    const b=pos<pcm.length?pcm.subarray(pos,pos+2400):Buffer.alloc(2400);
    if(pos<pcm.length&&loud(b))end=performance.now();
    send(live?'session.input_audio.append':rt?'input_audio_buffer.append':'session.input_audio_buffer.append',{audio:b.toString('base64')});
    pos+=2400;
    if(pos>=pcm.length+(live?384000:0)){
     clearInterval(interval);closed=true;send(rt?'input_audio_buffer.commit':'session.close');
    }
   }catch{finish('send')}
  }
  try{
   w=new WS('wss://api.openai.com/v1/'+path,{headers:{Authorization:'Bearer '+key},handshakeTimeout:6000,maxPayload:2e6});
   w.on('error',()=>finish('ws')).on('close',()=>finish('closed'));
   w.on('unexpected-response',(_,r)=>{r.resume();finish(Number.isInteger(r.statusCode)?'http'+r.statusCode:'http')});
   w.on('open',()=>{try{send(live?'session.start':'session.update',{session:cfg})}catch{finish('send')}});
   w.on('message',raw=>{try{
    if(finished)return;
    const e=JSON.parse(raw),t=e.type,s=e.session;
    if(t==='error'||t==='session.delegation.created'||t==='response.event')return finish(['rate_limit_exceeded','model_not_found','insufficient_quota','permission_denied'].includes(e.error?.code)?e.error.code:'api');
    if(s?.model)got=s.model;
    if(t===(live?'session.started':'session.updated')){
     const fmt=f=>f?.type==='audio/pcm'&&f.rate===24000;
     if(ready||got!==m||rt&&(s.type!=='realtime'||s.instructions!==cfg.instructions||s.output_modalities?.[0]!=='audio'||s.tool_choice!=='none'||!fmt(s.audio?.input?.format)||!fmt(s.audio?.output?.format)||s.audio.output.voice!=='marin'||s.audio.input.transcription?.model!=='gpt-transcribe'||s.audio.input.turn_detection!==null||s.reasoning?.effort!=='low'||s.audio.input.transcription.languages?.[0]!=='ko'||s.audio.input.transcription.languages.length!==1)||live&&(s.store===true||s.audio?.format&&!fmt(s.audio.format)||s.delegation?.type&&s.delegation.type!=='client'||s.audio?.output?.voice&&s.audio.output.voice!=='marin')||i===3&&s.audio.output.language!=='ja')return finish('config');
     ready=true;interval=setInterval(pump,50);
    }
    if(rt&&t==='input_audio_buffer.committed'){if(!closed||done!==undefined)return finish('order');done=false;send('response.create')}
    if(rt&&t.startsWith('response.output_audio')&&done!==false)return finish('order');
    if(!first&&t.endsWith('.output_audio.delta')&&loud(Buffer.from(e.delta,'base64')))first=performance.now();
    if(t==='session.output_transcript.delta'||t==='response.output_audio_transcript.delta')out+=e.delta;
    if(t==='response.output_audio_transcript.done')out=e.transcript;
    if(out.length>3000)return finish('limit');
    if(t.endsWith('.input_audio_transcription.completed'))stt=!!e.transcript;
    if(t.endsWith('.input_audio_transcription.failed'))return finish('stt');
    if(t==='response.done'){if(done!==false||e.response.status!=='completed')return finish('incomplete');done=true}
    if(closed&&(rt?done&&stt:t==='session.closed'))finish();
   }catch{finish('format')}});
  }catch{finish('connect')}
 })));
}
