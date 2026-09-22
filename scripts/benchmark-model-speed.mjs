import {readFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {CodexClient} from '../bridge/codex.mjs';
const root=dirname(dirname(fileURLToPath(import.meta.url)));
const output=join(root,'proofs/model-speed-benchmark.json');
const items=[
 {id:'en_news',text:'The museum will reopen on Friday after repairs. Tickets are free for children under six.'},
 {id:'en_negative',text:'Do not enter until the red light turns off.'},
 {id:'ja_dialogue',text:'今日から、TKG48の櫻井ルナが転校してくるんだってよ！'},
 {id:'ja_dialogue2',text:'悪いけど俺、リアルの女に興味ないから。'},
 {id:'ko_dialogue',text:'잠깐! 열쇠를 찾아야 해. 문이 잠겨 있어.'},
 {id:'zh_unchanged',text:'这里已经是简体中文，请保持这句话不变。'},
 {id:'mixed',text:'请先 sign in，再点击「設定」。저장은 자동으로 됩니다.'},
 {id:'html',text:'<i1>Read the visitor guide</i1> before your visit. Keep <a1>this ticket</a1>.'},
 {id:'numbers',text:'There are 12 panels, but only 3 need translation.'},
 {id:'ja_negative',text:'次のページはまだ読み込まれていません。'},
];
class MeasuredClient extends CodexClient{
 async request(method,params={},timeout=30000){const t=performance.now();try{return await super.request(method,params,timeout);}finally{if(this.trial)this.trial.rpcMs[method]=(this.trial.rpcMs[method]||0)+performance.now()-t;}}
 receive(message){if(this.trial&&message.method==='item/agentMessage/delta'){
   if(this.trial.firstOutputMs===null)this.trial.firstOutputMs=performance.now()-this.trial.started;
   if(this.trial.firstChineseMs===null&&/[\u3400-\u9fff]/.test(message.params?.delta||''))this.trial.firstChineseMs=performance.now()-this.trial.started;
 }super.receive(message);}
}
const client=new MeasuredClient({cwd:'/Users/your-user/Library/Application Support/CodexInlineTranslator/runtime/empty'});
const report={startedAt:new Date().toISOString(),auth:'ChatGPT subscription',scope:'Client translate() call through complete validated Chinese response; excludes browser download/OCR/inpainting and application result cache',excluded:['gpt-5.3-codex-spark'],rounds:3,items,initialConnectionMs:null,models:[],results:[]};
const save=()=>writeFileSync(output,JSON.stringify(report,null,2));
const checks=translations=>{const byId=Object.fromEntries(translations.map(t=>[t.id,t.text]));return {
 allIds:items.every(i=>typeof byId[i.id]==='string'&&byId[i.id].trim()),
 simplifiedChineseUnchanged:byId.zh_unchanged===items.find(i=>i.id==='zh_unchanged').text,
 htmlTags:['<i1>','</i1>','<a1>','</a1>'].every(t=>byId.html?.includes(t)),
 numbers:byId.numbers?.includes('12')&&byId.numbers?.includes('3'),
 foreignScriptsRemoved:translations.every(t=>!/[\u3040-\u30ff\uac00-\ud7af]/.test(t.text)),
 mixedEnglishTranslated:!/(sign in|visitor guide|this ticket)/i.test(byId.mixed+' '+byId.html),
};};
try{
 const init=performance.now();await client.ensure();report.initialConnectionMs=performance.now()-init;
 const catalog=(await client.models()).filter(m=>!m.model.includes('spark')&&m.supportedReasoningEfforts.some(e=>e.reasoningEffort==='low'));
 report.models=catalog.map(m=>({model:m.model,displayName:m.displayName,effort:'low',serviceTier:m.serviceTiers?.some(t=>['fast','priority'].includes(t.id))?'fast':'default'}));save();
 for(let round=0;round<3;round++){
  const order=report.models.slice(round).concat(report.models.slice(0,round));
  for(const selected of order){
   const trial={round:round+1,...selected,started:performance.now(),startedAt:new Date().toISOString(),firstOutputMs:null,firstChineseMs:null,rpcMs:{}};client.trial=trial;
   console.log('START',trial.round,selected.model,selected.serviceTier);
   try{const translated=await client.translate(items,{...selected,targetLanguage:'简体中文'},{format:'html',context:'Mixed-language webpage and comic dialogue. Translate each item into concise, natural Simplified Chinese. Preserve wrappers and IDs.'});
    const elapsedMs=performance.now()-trial.started;report.results.push({...trial,started:undefined,elapsedMs,effective:client.lastEffective,translations:translated,checks:checks(translated),status:'completed'});console.log('DONE',trial.round,selected.model,Math.round(elapsedMs),JSON.stringify(checks(translated)));
   }catch(error){const elapsedMs=performance.now()-trial.started;report.results.push({...trial,started:undefined,elapsedMs,status:'failed',error:error.message});console.log('FAILED',trial.round,selected.model,error.message);}
   finally{client.trial=null;save();}
  }
 }
 report.completedAt=new Date().toISOString();save();
}finally{client.close();}
