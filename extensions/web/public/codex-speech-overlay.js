/* global chrome */
(()=>{
  const runtime=globalThis.chrome?.runtime;
  const messageEvent=runtime?.onMessage;
  if(!messageEvent?.addListener){console.warn('[Codex] 听译字幕需要扩展隔离环境，请刷新页面后重试。');return;}
  if(globalThis.__codexSpeechOverlayRuntime===runtime)return;
  document.getElementById('codex-live-caption')?.remove();
  const element=document.createElement('div');element.id='codex-live-caption';element.style.cssText='position:fixed;left:10%;right:10%;bottom:7%;z-index:2147483647;text-align:center;pointer-events:none;font:600 clamp(18px,2vw,30px)/1.5 sans-serif;color:white;text-shadow:0 1px 3px black;padding:9px 14px;background:rgba(0,0,0,.7);border-radius:6px;display:none;';
  document.documentElement.append(element);let timer;
  function place(){const video=[...document.querySelectorAll('video')].sort((a,b)=>b.clientWidth*b.clientHeight-a.clientWidth*a.clientHeight)[0];if(video){const box=video.getBoundingClientRect();element.style.left=Math.max(0,box.left+box.width*.08)+'px';element.style.right='auto';element.style.width=box.width*.84+'px';element.style.bottom=Math.max(8,innerHeight-box.bottom+box.height*.06)+'px';}const host=document.fullscreenElement;if(host&&!host.contains(element))host.append(element);else if(!host&&element.parentElement!==document.documentElement)document.documentElement.append(element);}
  messageEvent.addListener(message=>{if(message.action!=='CODEX_SPEECH_CAPTION')return;clearTimeout(timer);if(message.stop){element.style.display='none';return;}place();element.textContent=message.text;element.style.display='block';timer=setTimeout(()=>{element.style.display='none';},14000);});
  globalThis.__codexSpeechOverlayRuntime=runtime;
  window.addEventListener('resize',place);window.addEventListener('scroll',place,{passive:true});document.addEventListener('fullscreenchange',place);
})();
