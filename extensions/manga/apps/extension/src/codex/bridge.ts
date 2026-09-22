// @ts-nocheck
import { createTranslationSocketClient } from './translationSocket';
import { createRequestLimiter } from './requestLimiter';
/* Local-only connection. The token below is a localhost capability, never an OpenAI API key. */
const extensionRuntime=()=>{try{return globalThis.chrome?.runtime;}catch{return undefined;}};
const contextError=()=>new Error('扩展连接已失效，请刷新页面。后台已登记的任务会保留。');
let connectionPromise;
const controllers = new Map();
const nativeConnect = () => {
  if (!connectionPromise) connectionPromise = new Promise((resolve, reject) => {
    const runtime=extensionRuntime();
    if(!runtime?.sendNativeMessage){reject(contextError());return;}
    const timer=setTimeout(()=>reject(new Error('本地连接初始化超时，将自动重试。')),5000);
    runtime.sendNativeMessage('local.codex.inline_translator', {protocolVersion:1,type:'connect'}, data => {
      clearTimeout(timer);
      try{const error=runtime.lastError;
      if(error||data?.error)reject(new Error(error?.message||data.error));else resolve(data);
      }catch(error){reject(error);}
    });
  }).catch(error=>{connectionPromise=null;throw error;});
  return connectionPromise;
};
const translationSocket = createTranslationSocketClient(nativeConnect, { onDisconnected: () => { connectionPromise = null; } });
const ocrHttpQueue = createRequestLimiter(3);
export async function localRequest(path: string, body?: any, signal?: AbortSignal): Promise<any> {
  if (path === 'translate') return translationSocket.translate(body, signal);
  if (path === 'ocr') return ocrHttpQueue(() => localHttpRequest(path, body, signal), signal);
  return localHttpRequest(path, body, signal);
}
async function localHttpRequest(path: string, body?: any, signal?: AbortSignal): Promise<any> {
  const connection=await nativeConnect();
  const response=await fetch(connection.origin+'/v1/'+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+connection.token},...(body===undefined?{}:{body:JSON.stringify(body)}),signal}).catch(error=>{if(!signal?.aborted)connectionPromise=null;throw error;});
  const data=await response.json();if(!response.ok)throw new Error(data.error||'本地翻译失败');return data;
}
export async function localTranslationStream(body: unknown, signal: AbortSignal, onPartial: (item: {id: string; text: string}) => void) {
  return translationSocket.translate(body, signal, onPartial);
}
export async function handleCodexMessage({path,body}: {path: string; body?: any}): Promise<any> {
  try {
    if(path==='active-page'){const tabs=await chrome.tabs.query({active:true,currentWindow:true});return {ok:true,data:{url:tabs[0]?.url||''}};}
    if(path==='open-settings'){const c=await nativeConnect();await chrome.tabs.create({url:c.dashboardUrl});return {ok:true,data:{opened:true}};}
    if(!['diagnostic','translate','status','state','exclusions','enabled','models','settings','cancel','transcribe','ocr','image-cache/get','image-cache/put','image-jobs/enqueue','image-jobs/status','image-jobs/retry'].includes(path.split('?')[0]))throw new Error('本地操作不受支持');
    if(path==='cancel'&&body?.id)controllers.get(body.id)?.abort();
    const controller=new AbortController();if(body?.id)controllers.set(body.id,controller);
    try{return {ok:true,data:await localRequest(path,body,controller.signal)};}finally{if(body?.id)controllers.delete(body.id);}
  }catch(error){return {ok:false,error:error.message};}
}
export async function callCodex(path: string, body?: any, signal?: AbortSignal): Promise<any> {
  // Popup files can update while Chrome still runs the previous service worker.
  // Keep state requests on the stable query-free command.
  if (path === 'active-page') {
    try { const tabs = await chrome.tabs.query({active:true,currentWindow:true}); return {url:tabs[0]?.url || ''}; }
    catch { throw new Error('无法读取当前网页，请关闭并重新打开漫画翻译弹窗。'); }
  }
  if (path.startsWith('state?')) {
    const pageUrl = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('pageUrl');
    const state = await callCodex('state', undefined, signal);
    let pageBlocked = false;
    try {
      const page = new URL(pageUrl); page.hash = '';
      pageBlocked = (state.excludedPages || state.settings?.excludedPages || []).some(rule =>
        rule.scope === 'site' ? rule.url === page.origin : rule.url === page.href);
    } catch { /* No page selected: preserve global state. */ }
    const globalEnabled = state.globalEnabled ?? state.enabled;
    return {...state, globalEnabled, pageBlocked, enabled:globalEnabled === true && !pageBlocked};
  }
  const runtime=extensionRuntime();
  const id=body?.id||(globalThis.crypto?.randomUUID?.()||`request-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const payload=body===undefined?undefined:{...body,id};
  return new Promise((resolve,reject)=>{
    if(!runtime?.sendMessage){reject(contextError());return;}
    if(signal?.aborted){reject(new DOMException('已取消','AbortError'));return;}
    let settled=false;
    let timer;
    const finish=(error,data)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
      if(error)reject(error);else resolve(data);
    };
    const abort=()=>{
      try{runtime.sendMessage({action:'CODEX_LOCAL',args:{path:'cancel',body:{id}},path:'cancel',body:{id}},()=>{try{void runtime.lastError;}catch{}});}catch{}
      finish(new DOMException('已取消','AbortError'));
    };
    signal?.addEventListener('abort',abort,{once:true});
    // Bound discovery/control reads, but never cancel admitted work or time-limit translation here.
    if(['state','diagnostic','image-jobs/enqueue','image-jobs/status','image-cache/get'].includes(path.split('?')[0]))
      timer=setTimeout(()=>finish(new Error('本地连接响应超时，将自动重试。')),10000);
    try{runtime.sendMessage({action:'CODEX_LOCAL',type:'mt:codex-bridge',args:{path,body:payload},path,body:payload},response=>{
      try{const error=runtime.lastError;
        if(error||!response?.ok)finish(new Error(error?.message||response?.error||'本地连接失败，请刷新页面'));else finish(null,response.data);
      }catch(error){finish(error);}
    });}catch(error){finish(error);}
  });
}
