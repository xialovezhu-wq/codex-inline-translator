import { getExtensionRuntime, extensionContextError, isExpectedTabDisconnect } from "./runtime";
/* global chrome */
/* Local-only connection. The token below is a localhost capability, never an OpenAI API key. */
let connectionPromise;
const controllers = new Map();
const nativeConnect = () => {
  if (!connectionPromise) connectionPromise = new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage('local.codex.inline_translator', {protocolVersion:1,type:'connect'}, data => {
      const error=chrome.runtime.lastError;
      if(error||data?.error)reject(new Error(error?.message||data.error));else resolve(data);
    });
  }).catch(error=>{connectionPromise=null;throw error;});
  return connectionPromise;
};
export async function localRequest(path, body, signal) {
  const connection=await nativeConnect();
  const response=await fetch(connection.origin+'/v1/'+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+connection.token},...(body===undefined?{}:{body:JSON.stringify(body)}),signal}).catch(error=>{if(!signal?.aborted)connectionPromise=null;throw error;});
  const data=await response.json();if(!response.ok)throw new Error(data.error||'本地翻译失败');return data;
}
export async function handleCodexMessage({path,body,enabledOnly}, sender = {}) {
  try {
    if(path==='open-settings'){const c=await nativeConnect();await chrome.tabs.create({url:c.dashboardUrl});return {ok:true,data:{opened:true}};}
    if(!['translate','state','enabled','status','models','settings','cancel','transcribe','exclusions'].includes(path))throw new Error('本地操作不受支持');
    if(path==='cancel'&&body?.id)controllers.get(body.id)?.abort();
    // The browser's top-level tab is authoritative, including requests from iframes.
    let tab = sender.tab;
    if (tab?.id !== undefined) tab = await chrome.tabs.get(tab.id);
    else if (['state', 'translate', 'exclusions'].includes(path)) [tab] = await chrome.tabs.query({active:true,currentWindow:true});
    const pageUrl = tab?.url || '';
    if (path === 'translate') body = {...body, pageUrl};
    if (path === 'exclusions') {
      if (!/^https?:\/\//i.test(pageUrl)) throw new Error('请在普通网页中设置排除。');
      body = {...body, url:pageUrl};
    }
    let requestPath = path === 'state' && pageUrl ? 'state?pageUrl=' + encodeURIComponent(pageUrl) : path;
    // Node counts the URL against its HTTP header limit. Leave long GETs unchanged.
    if (path === 'state' && body === undefined && enabledOnly === true && requestPath.length < 8 * 1024) {
      requestPath += (pageUrl ? '&' : '?') + 'fields=enabled';
    }
    const controller = new AbortController();
    if (body?.id) controllers.set(body.id, controller);
    try {
      const data = await localRequest(requestPath, body, controller.signal);
      if (path === 'enabled' || path === 'exclusions') {
        const tabs = await chrome.tabs.query({});
        // Never broadcast global enabled as page-effective enabled.
        await Promise.all(tabs.filter(tab => tab.id !== undefined).map(tab =>
          chrome.tabs.sendMessage(tab.id, {action:'CODEX_STATE_REFRESH'}).catch(error => {
            if (!isExpectedTabDisconnect(error)) console.error('[Codex] State refresh failed', error);
          })));
      }
      return {ok:true,data};
    } finally { if (body?.id) controllers.delete(body.id); }
  }catch(error){return {ok:false,error:error.message};}
}
export function callCodex(path, body, signal, { enabledOnly } = {}) {
  const runtime = getExtensionRuntime();
  const id=body?.id||crypto.randomUUID();const payload=body===undefined?undefined:{...body,id};
  return new Promise((resolve,reject)=>{
    if(!runtime?.sendMessage){reject(extensionContextError());return;}
    if(signal?.aborted){reject(new DOMException('已取消','AbortError'));return;}
    let settled=false;
    const finish=(fn,value)=>{if(settled)return;settled=true;signal?.removeEventListener('abort',abort);fn(value);};
    const abort=()=>{
      finish(reject,new DOMException('已取消','AbortError'));
      // The state GET never sends its local ID, so the bridge has no matching job to cancel.
      if (path === 'state' && body === undefined) return;
      try {
        runtime.sendMessage({action:'CODEX_LOCAL',type:'mt:codex-bridge',args:{path:'cancel',body:{id}},path:'cancel',body:{id}},()=>{void runtime.lastError;});
      } catch (error) {
        // After reload there is no live worker connection to cancel; the caller is already settled.
        if (!/Extension context invalidated/i.test(error?.message || '')) console.warn('[Codex] Request cancellation failed',error);
      }
    };
    signal?.addEventListener('abort',abort,{once:true});
    try {
      // Keep state a GET so an older background or bridge can return full state.
      const args = {path, body:payload};
      if (enabledOnly) args.enabledOnly = true;
      runtime.sendMessage({action:'CODEX_LOCAL',type:'mt:codex-bridge',args,path,body:payload},response=>{
        try {
          const error=runtime.lastError;
          if(error||!response?.ok)finish(reject,new Error(error?.message||response?.error||'本地连接失败，请重新加载页面'));
          else finish(resolve,response.data);
        } catch(error) {finish(reject,error);}
      });
    } catch(error) {finish(reject,error);}
  });
}

const MAX_PARAGRAPHS = 16;
const MAX_TEXT_UNITS = 28000; // bridge/server.mjs counts UTF-16 code units.
let pending = [], timer;

async function flush() {
  const all = pending;
  pending = [];
  timer = null;
  for (let offset = 0; offset < all.length; offset += MAX_PARAGRAPHS) {
    const group = all.slice(offset, offset + MAX_PARAGRAPHS).filter(item => !item.signal?.aborted);
    const format = group.some(item => item.format === 'html') ? 'html' : 'text';
    let cursor = 0;
    while (cursor < group.length) {
      const batch = [];
      let units = 0;
      for (; cursor < group.length; cursor++) {
        const item = group[cursor];
        if (item.signal?.aborted) continue;
        // Send an oversized paragraph alone so the bridge still reports its original error.
        if (batch.length && units + item.text.length > MAX_TEXT_UNITS) break;
        batch.push(item);
        units += item.text.length;
      }
      if (batch.length) await sendParagraphBatch(batch, format);
    }
  }
}

async function sendParagraphBatch(batch, format) {
  const controller = new AbortController();
  const cancel = () => {
    if (batch.every(item => item.signal?.aborted)) controller.abort();
  };
  batch.forEach(item => item.signal?.addEventListener('abort', cancel, {once: true}));
  try {
    const items = batch.map((item, i) => ({id: String(i), text: item.text}));
    const output = await callCodex('translate', {items, format}, controller.signal);
    const byId = new Map(output.translations.map(item => [item.id, item.text]));
    batch.forEach((item, i) => {
      if (item.signal?.aborted) item.reject(new DOMException('已取消', 'AbortError'));
      else item.resolve({trText: byId.get(String(i)), srLang: '', srCode: '', isSame: false});
    });
  } catch (error) {
    batch.forEach(item => item.reject(error));
  } finally {
    batch.forEach(item => item.signal?.removeEventListener('abort', cancel));
  }
}

export function translateParagraph({text,signal,textFormat='text'}){return new Promise((resolve,reject)=>{if(!text){resolve({trText:'',srLang:'',srCode:'',isSame:true});return;}const abort=()=>reject(new DOMException('已取消','AbortError'));signal?.addEventListener('abort',abort,{once:true});const finish=(fn,value)=>{signal?.removeEventListener('abort',abort);fn(value);};pending.push({text,signal,format:textFormat,resolve:value=>finish(resolve,value),reject:error=>finish(reject,error)});if(signal?.aborted)abort();if(!timer)timer=setTimeout(flush,280);});}
export async function translateSubtitle({events,signal,onSubtitleChunk}){
  const data=await callCodex('translate',{items:events.map((e,i)=>({id:String(i),text:e.text||''})),context:'Video subtitles. Preserve the meaning of each timed cue; concise spoken Chinese.'},signal);
  const result=events.map((event,i)=>({...event,text:event.text,translation:data.translations[i].text,trans:data.translations[i].text,trText:data.translations[i].text}));
  if(signal?.aborted)throw new DOMException('已取消','AbortError');
  if(onSubtitleChunk)result.forEach(onSubtitleChunk);return result;
}
