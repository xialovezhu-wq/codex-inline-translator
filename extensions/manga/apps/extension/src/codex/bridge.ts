import type { createNativeAutoOcrProvider, PipelineConfig } from '@shinobu/image-pipeline';
import { getCallbackExtensionApi } from '../shared/extensionRuntime';
import { createTranslationSocketClient } from './translationSocket';
import { createRequestLimiter } from './requestLimiter';
/* Local-only connection. The token below is a localhost capability, never an OpenAI API key. */

type NativeConnection = { origin: string; token: string; dashboardUrl: string };
type NativeReply = (NativeConnection & { error?: undefined }) | { error: string };
type PageRule = { scope: 'page' | 'site'; url: string };
type SharedState = {
  enabled: boolean;
  globalEnabled?: boolean;
  pageBlocked?: boolean;
  excludedPages?: PageRule[];
  settings: {
    model: string;
    effort: string;
    serviceTier: string;
    readingDirection?: PipelineConfig['readingDirection'];
    excludedPages?: PageRule[];
  };
};
type QueueSummary = { available?: boolean; counts?: Partial<Record<'queued' | 'running' | 'completed' | 'failed', number>> };
type OcrResult = Awaited<ReturnType<Parameters<typeof createNativeAutoOcrProvider>[0]>>;
type MessageReply = { ok: true; data: Record<string, unknown> } | { ok: false; error: string };
type StatePath = 'state' | `state?${string}`;

const contextError = () => new Error('扩展连接已失效，请刷新页面。后台已登记的任务会保留。');
const extensionRuntime = () => {
  try { return getCallbackExtensionApi()?.runtime; } catch { return undefined; }
};
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';
const queryActiveTabs = () => {
  const tabs = getCallbackExtensionApi()?.tabs;
  if (!tabs?.query) throw contextError();
  return tabs.query({ active: true, currentWindow: true });
};
let connectionPromise: Promise<NativeConnection> | null = null;
const controllers = new Map<unknown, AbortController>();

const nativeConnect = () => {
  if (!connectionPromise) connectionPromise = new Promise<NativeConnection>((resolve, reject) => {
    const runtime=extensionRuntime();
    if(!runtime?.sendNativeMessage){reject(contextError());return;}
    const timer=setTimeout(()=>reject(new Error('本地连接初始化超时，将自动重试。')),5000);
    runtime.sendNativeMessage<NativeReply>('local.codex.inline_translator', {protocolVersion:1,type:'connect'}, data => {
      clearTimeout(timer);
      try {
        const error = runtime.lastError;
        if (error || data?.error !== undefined) reject(new Error(error?.message || data.error));
        else resolve(data);
      } catch (error) { reject(error); }
    });
  }).catch(error=>{connectionPromise=null;throw error;});
  return connectionPromise;
};
const translationSocket = createTranslationSocketClient(nativeConnect, { onDisconnected: () => { connectionPromise = null; } });
const ocrHttpQueue = createRequestLimiter(3);

export function localRequest(path: 'state', body?: undefined, signal?: AbortSignal): Promise<SharedState>;
export function localRequest(path: string, body?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>>;
export async function localRequest(path: string, body?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (path === 'translate') return translationSocket.translate(body, signal);
  if (path === 'ocr') return ocrHttpQueue(() => localHttpRequest(path, body, signal), signal);
  return localHttpRequest(path, body, signal);
}
async function localHttpRequest(path: string, body?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const connection=await nativeConnect();
  const response=await fetch(connection.origin+'/v1/'+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+connection.token},...(body===undefined?{}:{body:JSON.stringify(body)}),signal}).catch(error=>{if(!signal?.aborted)connectionPromise=null;throw error;});
  const data=await response.json();if(!response.ok)throw new Error(data.error||'本地翻译失败');return data;
}
export async function localTranslationStream(body: unknown, signal: AbortSignal, onPartial: (item: {id: string; text: string}) => void) {
  return translationSocket.translate(body, signal, onPartial);
}
export async function handleCodexMessage({path,body}: {path: string; body?: unknown}): Promise<MessageReply> {
  try {
    if(path==='active-page'){const tabs=await queryActiveTabs();return {ok:true,data:{url:tabs[0]?.url||''}};}
    if(path==='open-settings'){
      const c=await nativeConnect();
      const tabs=getCallbackExtensionApi()?.tabs;
      if(!tabs?.create)throw contextError();
      await tabs.create({url:c.dashboardUrl});
      return {ok:true,data:{opened:true}};
    }
    if(!['diagnostic','translate','status','state','exclusions','enabled','models','settings','cancel','transcribe','ocr','image-cache/get','image-cache/put','image-jobs/enqueue','image-jobs/status','image-jobs/retry'].includes(path.split('?')[0]))throw new Error('本地操作不受支持');
    const id = isRecord(body) ? body.id : undefined;
    if(path==='cancel'&&id)controllers.get(id)?.abort();
    const controller=new AbortController();if(id)controllers.set(id,controller);
    try{return {ok:true,data:await localRequest(path,body,controller.signal)};}finally{if(id)controllers.delete(id);}
  }catch(error){
    const message = isRecord(error) && 'message' in error ? error.message : error;
    return {ok:false,error:String(message)};
  }
}

export function callCodex(path: 'active-page', body?: undefined, signal?: AbortSignal): Promise<{url: string}>;
export function callCodex(path: StatePath, body?: undefined, signal?: AbortSignal): Promise<SharedState>;
export function callCodex(path: 'image-jobs/status' | 'image-jobs/retry', body?: unknown, signal?: AbortSignal): Promise<QueueSummary>;
export function callCodex(path: 'ocr', body: {image: string}, signal?: AbortSignal): Promise<OcrResult>;
export function callCodex(path: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
export async function callCodex<Body>(path: string, body?: Body, signal?: AbortSignal): Promise<unknown> {
  // Popup files can update while Chrome still runs the previous service worker.
  // Keep state requests on the stable query-free command.
  if (path === 'active-page') {
    try { const tabs = await queryActiveTabs(); return {url:tabs[0]?.url || ''}; }
    catch { throw new Error('无法读取当前网页，请关闭并重新打开漫画翻译弹窗。'); }
  }
  if (path.startsWith('state?')) {
    const pageUrl = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('pageUrl');
    const state = await callCodex('state', undefined, signal);
    let pageBlocked = false;
    try {
      const page = new URL(pageUrl ?? ''); page.hash = '';
      pageBlocked = (state.excludedPages || state.settings?.excludedPages || []).some(rule =>
        rule.scope === 'site' ? rule.url === page.origin : rule.url === page.href);
    } catch { /* No page selected: preserve global state. */ }
    const globalEnabled = state.globalEnabled ?? state.enabled;
    return {...state, globalEnabled, pageBlocked, enabled:globalEnabled === true && !pageBlocked};
  }
  const runtime=extensionRuntime();
  const id=(isRecord(body) && body.id)||(globalThis.crypto?.randomUUID?.()||`request-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const payload = body === undefined ? undefined : { ...body, id };
  return new Promise((resolve,reject)=>{
    if(!runtime?.sendMessage){reject(contextError());return;}
    if(signal?.aborted){reject(new DOMException('已取消','AbortError'));return;}
    let settled=false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish=(error: unknown,data?: unknown)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
      if(error)reject(error);else resolve(data);
    };
    const abort=()=>{
      try{runtime.sendMessage?.({action:'CODEX_LOCAL',args:{path:'cancel',body:{id}},path:'cancel',body:{id}},()=>{try{void runtime.lastError;}catch{}});}catch{}
      finish(new DOMException('已取消','AbortError'));
    };
    signal?.addEventListener('abort',abort,{once:true});
    // Bound discovery/control reads, but never cancel admitted work or time-limit translation here.
    if(['state','diagnostic','image-jobs/enqueue','image-jobs/status','image-cache/get'].includes(path.split('?')[0]))
      timer=setTimeout(()=>finish(new Error('本地连接响应超时，将自动重试。')),10000);
    try{runtime.sendMessage({action:'CODEX_LOCAL',type:'mt:codex-bridge',args:{path,body:payload},path,body:payload},raw=>{
      const response = isRecord(raw) ? raw : undefined;
      try {
        const error = runtime.lastError;
        if (error || !response?.ok) finish(new Error(String(error?.message || response?.error || '本地连接失败，请刷新页面')));
        else finish(null, response.data);
      } catch (error) { finish(error); }
    });}catch(error){finish(error);}
  });
}
