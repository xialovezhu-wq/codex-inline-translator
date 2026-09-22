/* global chrome */
import {localRequest} from './bridge';
let active=null;let stateTimer;const inflight=new Set();
async function pageState(tabId, signal) {
  const tab = await chrome.tabs.get(tabId);
  return localRequest('state?pageUrl=' + encodeURIComponent(tab.url || ''), undefined, signal);
}
export async function stopSpeech(){clearTimeout(stateTimer);const previous=active;active=null;for(const controller of inflight)controller.abort();inflight.clear();if(previous){await chrome.runtime.sendMessage({target:'codex-speech-offscreen',type:'stop'}).catch(()=>{});await chrome.tabs.sendMessage(previous.tabId,{action:'CODEX_SPEECH_CAPTION',stop:true}).catch(()=>{});}}
function scheduleStateCheck(){
  clearTimeout(stateTimer);
  if(!active)return;
  stateTimer=setTimeout(async()=>{
    const session=active?.session;
    const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),3000);
    try{const state=await pageState(active.tabId,controller.signal);if(active?.session===session&&!state.enabled)await stopSpeech();}
    catch{if(active?.session===session)await stopSpeech();}
    finally{clearTimeout(timeout);if(active?.session===session)scheduleStateCheck();}
  },1000);
}
export async function toggleSpeech(tabId){
  if(active?.tabId===tabId){await stopSpeech();return {ok:true,active:false};}
  await stopSpeech();const state=await pageState(tabId);if(!state.enabled)throw new Error('请先开启自动翻译总开关，并移除此网页或网站的排除，再点击本地听译。');
  const tab=await chrome.tabs.get(tabId);if(!/^https?:/.test(tab.url||''))throw new Error('请在要观看的视频网页上开启听译。');
  await chrome.scripting.executeScript({target:{tabId},world:'ISOLATED',files:['codex-speech-overlay.js']});
  const contexts=await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']});
  if(contexts.length&&!contexts.some(c=>c.documentUrl===chrome.runtime.getURL('codex-speech.html')))throw new Error('扩展后台音频页正忙，请重启扩展后再试。');
  if(!contexts.length)await chrome.offscreen.createDocument({url:'codex-speech.html',reasons:['USER_MEDIA'],justification:'用户选择的当前标签页音频在本机转写并翻译为中文字幕'});
  const streamId=await chrome.tabCapture.getMediaStreamId({targetTabId:tabId});
  active={tabId,session:crypto.randomUUID()};
  const response=await chrome.runtime.sendMessage({target:'codex-speech-offscreen',type:'start',streamId,session:active.session});
  if(response?.error){await stopSpeech();throw new Error(response.error);}
  try{if(!(await pageState(tabId)).enabled)throw new Error('自动翻译总开关已关闭或当前网页已排除。');}catch(error){await stopSpeech();throw error;}
  scheduleStateCheck();
  await chrome.tabs.sendMessage(tabId,{action:'CODEX_SPEECH_CAPTION',text:'本地听译已开启，正在收听当前标签页…'});return {ok:true,active:true};
}
export async function speechSegment({session,audioBase64}){
  const current=active;if(!current||current.session!==session)return {ok:true,skipped:true};
  const controller=new AbortController();inflight.add(controller);
  try{const tab=await chrome.tabs.get(current.tabId);const pageUrl=tab.url||'';if(!(await pageState(current.tabId,controller.signal)).enabled){await stopSpeech();return {ok:true,skipped:true};}const transcript=await localRequest('transcribe',{audioBase64,pageUrl},controller.signal);if(!transcript.text||active?.session!==session)return {ok:true};const result=await localRequest('translate',{id:crypto.randomUUID(),pageUrl,items:[{id:'caption',text:transcript.text}],context:'Spoken English from a video. Translate naturally into concise Chinese subtitles.'},controller.signal);if(active?.session===session)await chrome.tabs.sendMessage(current.tabId,{action:'CODEX_SPEECH_CAPTION',text:result.translations[0].text});return {ok:true};}
  catch(error){if(!controller.signal.aborted&&active?.session===session){await stopSpeech();await chrome.tabs.sendMessage(current.tabId,{action:'CODEX_SPEECH_CAPTION',text:error.message,error:true}).catch(()=>{});}return {ok:false,error:error.message};}
  finally{inflight.delete(controller);}
}
chrome.tabs.onRemoved.addListener(id=>{if(active?.tabId===id)void stopSpeech();});
chrome.tabs.onUpdated.addListener((id,change)=>{if(active?.tabId===id&&change.url)void stopSpeech();});
