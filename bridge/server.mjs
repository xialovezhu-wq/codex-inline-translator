import http from 'node:http';
import {normalizePageRule,isPageExcluded,updatePageRules} from './page-exclusions.mjs';
import {readFileSync,writeFileSync,mkdirSync,existsSync,renameSync} from 'node:fs';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {dirname,join,resolve} from 'node:path';
import {CodexClient,DEFAULTS} from './codex.mjs';
import {ImageCache} from './image-cache.mjs';
import {ImageJobs} from './image-jobs.mjs';
import {TranslationQueue} from './translation-queue.mjs';
import {translateWithCache} from './translation-request.mjs';
import {attachTranslationSocket} from './translation-socket.mjs';
import {OCR_CONCURRENCY} from './ocr.mjs';
const DEFAULT_ROOT=dirname(dirname(fileURLToPath(import.meta.url)));

// Importing the bridge does not start a process, read credentials, or touch runtime files.
export function createTranslationBridge({root=DEFAULT_ROOT,client:providedClient,imageCache:providedImageCache,port=43187}={}){
const ROOT=root;
const imageCache=providedImageCache||new ImageCache();
const diagnostics=new Map();
const RUNTIME=join(ROOT,'runtime');mkdirSync(join(RUNTIME,'empty'),{recursive:true});
const CONCURRENCY=30;
const imageJobs=new ImageJobs({file:join(RUNTIME,'image-jobs.json'),cache:imageCache,concurrency:CONCURRENCY,pageAllowed:url=>!isPageExcluded(settings.excludedPages,url)});
const HOST='127.0.0.1';let PORT=port,ORIGIN=`http://${HOST}:${PORT}`;
const readJson=(path,fallback)=>{try{return JSON.parse(readFileSync(path,'utf8'));}catch{return fallback;}};
function saveJson(path,value){const temp=path+'.tmp';writeFileSync(temp,JSON.stringify(value,null,2),{mode:0o600});renameSync(temp,path);}
const tokenPath=join(RUNTIME,'local-token');
const token=existsSync(tokenPath)?readFileSync(tokenPath,'utf8').trim():randomBytes(32).toString('hex');
if(!existsSync(tokenPath))writeFileSync(tokenPath,token,{mode:0o600});
let settings={...DEFAULTS,enabled:false,readingDirection:'auto',...readJson(join(RUNTIME,'settings.json'),{}),sourceLanguage:'auto',targetLanguage:'简体中文'};
settings.enabled=settings.enabled===true;
settings.excludedPages=(Array.isArray(settings.excludedPages)?settings.excludedPages:[]).flatMap(rule=>{try{return [normalizePageRule(rule.scope,rule.url)];}catch{return [];}});
let revision=Date.now();
const state=(pageUrl,enabledOnly=false)=>{
  const pageBlocked=isPageExcluded(settings.excludedPages,pageUrl);
  const enabled=settings.enabled&&!pageBlocked;
  if(enabledOnly)return {enabled};
  return {enabled,globalEnabled:settings.enabled,pageBlocked,excludedPages:settings.excludedPages,settings,revision,concurrency:translationQueue.concurrency,imageConcurrency:imageJobs.concurrency,ocrConcurrency:OCR_CONCURRENCY,activeCount:translationQueue.activeIds.size,pending:translationQueue.pending.length};
};
const client=providedClient||new CodexClient({cwd:join(RUNTIME,'empty')});
const cache=new Map(Object.entries(readJson(join(RUNTIME,'translations.json'),{})));
const translationQueue=new TranslationQueue(CONCURRENCY);
const jobs=translationQueue.controllers,localJobs=new Map();let completed=0,cacheHits=0,lastError=null;
const origins=()=>new Set([ORIGIN,...readJson(join(ROOT,'extension-ids.json'),[]).map(id=>`chrome-extension://${id}`)]);
const equal=(a,b)=>{const x=Buffer.from(a||''),y=Buffer.from(b||'');return x.length===y.length&&timingSafeEqual(x,y);};
function json(res,status,value){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));}
async function body(req,limit=300000){let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>limit)throw new Error('内容过大，请缩小选区。');chunks.push(chunk);}return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');}
function queue(task,signal,id){return translationQueue.enqueue(id,task,signal);}
const jobPages=new Map();
function requireAllowedPage(url){if(isPageExcluded(settings.excludedPages,url))throw new Error('此网页已设为不翻译。');}
function stopAll(){for(const c of [...jobs.values(),...localJobs.values()])c.abort();}

async function executeTranslation(data,{signal,onPartial}={}){
  if(!settings.enabled)throw new Error('自动翻译已关闭。');
  requireAllowedPage(data?.pageUrl);
  if(!data||typeof data!=='object'||Array.isArray(data)||Buffer.byteLength(JSON.stringify(data))>300000)throw new Error('翻译请求无效或过大。');
  if(!Array.isArray(data.items)||data.items.length<1||data.items.length>80)throw new Error('单批需要 1–80 个文本区域。');
  const items=data.items.map((x,i)=>({id:String(x.id??i),text:String(x.text??'')}));
  if(new Set(items.map(x=>x.id)).size!==items.length)throw new Error('文本区域编号重复。');
  if(items.reduce((n,x)=>n+x.text.length,0)>28000)throw new Error('单批文字过长，请分段翻译。');
  const chosen={...settings},context=String(data.context||'').slice(0,3000),format=data.format==='html'?'html':'text';
  const id=String(data.id||randomBytes(12).toString('hex'));
  if(jobs.has(id))throw new Error('任务编号重复。');
  jobPages.set(id,data.pageUrl);
  try{
    const translations=await queue(async(activeSignal)=>{
      requireAllowedPage(data.pageUrl);
      const output=await translateWithCache({items,settings:chosen,context,format,signal:activeSignal,cache,translate:(...args)=>client.translate(...args),skipUnchangedWrites:true,persist:next=>saveJson(join(RUNTIME,'translations.json'),Object.fromEntries(next)),onCacheHit:()=>{cacheHits++;},...(onPartial?{onPartial}:{})});
      completed++;lastError=null;return output;
    },signal,id);
    return {id,translations,model:chosen.model,effort:chosen.effort,serviceTier:chosen.serviceTier};
  }catch(error){lastError=error.message;throw error;}finally{jobPages.delete(id);}
}

const server=http.createServer(async(req,res)=>{
  const origin=req.headers.origin;
  const allowed=!origin||origins().has(origin);
  if(!allowed){json(res,403,{error:'禁止来自其他网页的本地请求。'});return;}
  if(origin){res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');}
  if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
  const url=new URL(req.url,ORIGIN);
  if(req.headers.host!==`${HOST}:${PORT}`&&req.headers.host!==`localhost:${PORT}`){json(res,403,{error:'Invalid host'});return;}
  if(req.method==='GET'&&url.pathname==='/health'){json(res,200,{program:'codex-inline-translator',protocolVersion:1,translationSocketProtocol:'multiplex-v1'});return;}
  const assets={'/':'index.html','/app.js':'app.js','/style.css':'style.css'};
  if(req.method==='GET'&&assets[url.pathname]){
    const file=assets[url.pathname],mime=file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html';
    res.writeHead(200,{'Content-Type':`${mime}; charset=utf-8`,'Content-Security-Policy':"default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",'Cache-Control':'no-store'});res.end(readFileSync(join(ROOT,'bridge','ui',file)));return;
  }
  if(!equal(req.headers.authorization,`Bearer ${token}`)){json(res,401,{error:'请从翻译扩展打开设置，或使用本地启动程序打开。'});return;}
  const controller=new AbortController();res.on('close',()=>{if(!res.writableFinished)controller.abort();});
  try{
    if(req.method==='GET'&&url.pathname==='/v1/diagnostics'){json(res,200,{pages:Object.fromEntries(diagnostics)});return;}
    if(req.method==='POST'&&url.pathname==='/v1/diagnostic'){
      const data=await body(req,20000),page=String(data.page||'').slice(0,1000),kind=String(data.kind||'').slice(0,30);
      diagnostics.set(page,{...diagnostics.get(page),[kind]:{...data,at:Date.now()}});while(diagnostics.size>12)diagnostics.delete(diagnostics.keys().next().value);json(res,200,{received:true});return;
    }
    if(req.method==='GET'&&url.pathname==='/v1/state'){json(res,200,state(url.searchParams.get('pageUrl'),url.searchParams.get('fields')==='enabled'));return;}
    if(req.method==='POST'&&url.pathname==='/v1/exclusions'){
      const input=await body(req);
      const next={...settings,excludedPages:updatePageRules(settings.excludedPages,input)};
      saveJson(join(RUNTIME,'settings.json'),next);settings=next;revision=Date.now();
      for(const [id,page] of jobPages)if(isPageExcluded(settings.excludedPages,page))(jobs.get(id)||localJobs.get(id))?.abort();
      await imageJobs.recover(settings.enabled);
      json(res,200,state());return;
    }
    if(req.method==='POST'&&url.pathname==='/v1/enabled'){
      const input=await body(req);if(typeof input.enabled!=='boolean')throw new Error('开关状态无效。');
      settings={...settings,enabled:input.enabled};revision=Date.now();
      if(!settings.enabled){await imageJobs.pause();stopAll();}
      saveJson(join(RUNTIME,'settings.json'),settings);json(res,200,state());return;
    }
    if(req.method==='GET'&&url.pathname==='/v1/status'){
      let state;try{state=await client.status();}catch(e){state={authenticated:false,error:e.message};}
      json(res,200,{...state,settings,queue:jobs.size,pending:translationQueue.pending.length,active:translationQueue.activeIds.size>0,activeCount:translationQueue.activeIds.size,concurrency:translationQueue.concurrency,imageConcurrency:imageJobs.concurrency,ocrConcurrency:OCR_CONCURRENCY,completed,cacheHits,cachedEntries:cache.size,lastError,lastEffective:client.lastEffective||null});return;
    }
    if(req.method==='GET'&&url.pathname==='/v1/models'){json(res,200,{models:await client.models()});return;}
    if(req.method==='GET'&&url.pathname==='/v1/installation'){json(res,200,readJson(join(ROOT,'extension-installation.json'),{}));return;}
    if(req.method==='POST'&&url.pathname==='/v1/settings'){
      const input=await body(req),models=await client.models();const selected=models.find(m=>m.model===input.model);
      if(!selected)throw new Error('请选择当前 Codex 订阅实际提供的模型。');
      if(!selected.supportedReasoningEfforts.some(e=>e.reasoningEffort===input.effort))throw new Error('该模型不支持所选推理强度。');
      if(!['fast','default'].includes(input.serviceTier))throw new Error('速度档位无效。');
      if(input.serviceTier==='fast'&&!selected.serviceTiers?.some(t=>['fast','priority'].includes(t.id)))throw new Error('该模型没有额外 Fast 档位，请使用其原生速度。');
      settings={...settings,model:input.model,effort:input.effort,serviceTier:input.serviceTier,targetLanguage:'简体中文',sourceLanguage:'auto',readingDirection:['auto','rtl','ltr','ttb'].includes(input.readingDirection)?input.readingDirection:'auto'};revision=Date.now();
      saveJson(join(RUNTIME,'settings.json'),settings);json(res,200,{settings});return;
    }
    if(req.method==='POST'&&url.pathname==='/v1/cancel'){const {id}=await body(req);if(id){jobs.get(id)?.abort();localJobs.get(id)?.abort();}else stopAll();json(res,200,{cancelled:true});return;}
    if(req.method==='POST'&&url.pathname==='/v1/cache/clear'){cache.clear();saveJson(join(RUNTIME,'translations.json'),{});json(res,200,{cleared:true});return;}
    if(req.method==='GET'&&url.pathname==='/v1/image-cache/stats'){json(res,200,await imageCache.stats({refresh:url.searchParams.get('refresh')==='true'}));return;}
    if(req.method==='POST'&&url.pathname==='/v1/image-cache/get'){
      const data=await body(req);json(res,200,await imageCache.get(data.key));return;
    }
    if(req.method==='POST'&&url.pathname==='/v1/image-cache/put'){
      const data=await body(req,50000000);json(res,200,await imageCache.put(data));return;
    }
    if(req.method==='POST'&&url.pathname==='/v1/image-cache/clear'){json(res,200,await imageCache.clear());return;}
    if(url.pathname.startsWith('/v1/image-jobs/')){
      const operation=url.pathname.slice('/v1/image-jobs/'.length);
      const data=req.method==='POST'?await body(req,800000):{};
      if(operation==='status'&&['GET','POST'].includes(req.method)){json(res,200,await imageJobs.snapshot(settings.enabled,data));return;}
      if(req.method==='POST'){
        const handlers={enqueue:()=>imageJobs.enqueue(data,settings.enabled),claim:()=>imageJobs.claim(data,settings.enabled),heartbeat:()=>imageJobs.heartbeat(data,settings.enabled),complete:()=>imageJobs.complete(data,settings.enabled),fail:()=>imageJobs.fail(data,settings.enabled),retry:()=>imageJobs.retry(data,settings.enabled),'clear-retries':()=>imageJobs.clearRetries(data,settings.enabled),'clear-queue':()=>imageJobs.clearQueue(data,settings.enabled),'cache-link':()=>imageJobs.cacheLink(data,settings.enabled)};
        if(handlers[operation]){json(res,200,await handlers[operation]());return;}
      }
    }
    if(req.method==='POST'&&['/v1/translate','/v1/translate-stream'].includes(url.pathname)){
      const data=await body(req),id=String(data?.id||randomBytes(12).toString('hex'));
      const streaming=url.pathname==='/v1/translate-stream';
      const send=event=>{
        if(res.destroyed||res.writableEnded)return;
        if(res.writableLength>1048576){controller.abort();return;}
        res.write(JSON.stringify(event)+'\n');
      };
      if(streaming){res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.flushHeaders();send({type:'started',id});}
      try{
        const result=await executeTranslation({...data,id},{signal:controller.signal,...(streaming?{onPartial:item=>send({type:'item',item})}:{})});
        if(streaming){send({type:'done',data:result});if(!res.destroyed&&!res.writableEnded)res.end();}else json(res,200,result);
      }catch(error){
        lastError=error.message;
        if(streaming){send({type:'error',error:error.message});if(!res.destroyed&&!res.writableEnded)res.end();}else throw error;
      }
      return;
    }
    if(req.method==='POST'&&url.pathname==='/v1/transcribe'){
      if(!settings.enabled)throw new Error('自动翻译已关闭。');
      const {transcribe}=await import('./speech.mjs');const data=await body(req,24000000);
      if(!settings.enabled)throw new Error('自动翻译已关闭。');
      requireAllowedPage(data.pageUrl);
      const id=String(data.id||randomBytes(12).toString('hex'));localJobs.set(id,controller);jobPages.set(id,data.pageUrl);
      try{const result=await transcribe(data,RUNTIME,controller.signal);if(controller.signal.aborted)throw new Error('听译已取消');json(res,200,result);}finally{localJobs.delete(id);jobPages.delete(id);}
      return;
    }
    if(req.method==='POST'&&url.pathname==='/v1/ocr'){
      if(!settings.enabled)throw new Error('自动翻译已关闭。');
      const {recognize}=await import('./ocr.mjs'),data=await body(req,24000000);
      if(!settings.enabled)throw new Error('自动翻译已关闭。');
      const id=String(data.id||randomBytes(12).toString('hex'));if(localJobs.has(id))throw new Error('任务编号重复。');
      requireAllowedPage(data.pageUrl);
      localJobs.set(id,controller);jobPages.set(id,data.pageUrl);
      try{const result=await recognize(data,RUNTIME,controller.signal);if(controller.signal.aborted)throw new Error('识别已取消');json(res,200,result);}finally{localJobs.delete(id);jobPages.delete(id);}
      return;
    }
    json(res,404,{error:'Unknown endpoint'});
  }catch(e){lastError=e.message;if(!res.destroyed)json(res,400,{error:e.message});}
});
const translationSocket=attachTranslationSocket(server,{
  originAllowed:(origin,host)=>Boolean(origin&&origins().has(origin)&&[`${HOST}:${PORT}`,`localhost:${PORT}`].includes(host)),
  authorize:provided=>equal(provided,token),
  execute:executeTranslation,
});
const start=()=>new Promise((resolveStart,reject)=>{
  const failed=error=>{server.off('listening',ready);reject(error);};
  const ready=()=>{
    server.off('error',failed);PORT=server.address().port;ORIGIN=`http://${HOST}:${PORT}`;
    try{saveJson(join(RUNTIME,'connection.json'),{protocolVersion:1,origin:ORIGIN,pid:process.pid});resolveStart({origin:ORIGIN,port:PORT});}catch(error){reject(error);}
  };
  server.once('error',failed);server.once('listening',ready);server.listen(PORT,HOST);
});
const close=async()=>{
  stopAll();await translationSocket.close();await client.close();
  if(server.listening)await new Promise((resolveClose,reject)=>server.close(error=>error?reject(error):resolveClose()));
};
return {server,start,close};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const bridge=createTranslationBridge();
  bridge.start().then(()=>console.log('Codex 原位翻译连接程序已启动。')).catch(error=>{
    console.error(error.code==='EADDRINUSE'?'本地翻译程序已运行或端口被占用。':error.message);process.exitCode=1;void bridge.close();
  });
  const shutdown=()=>{void bridge.close();setTimeout(()=>process.exit(),500).unref();};
  process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
}
