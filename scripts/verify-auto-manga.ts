import {createCanvas,registerFont} from '../extensions/manga/node_modules/canvas/index.js';
import {createImagePipeline, registerOcrProvider, createNativeAutoOcrProvider, type PipelineConfig} from '../extensions/manga/packages/image-pipeline/src/index.ts';
import {createNodeModelRuntime} from '../extensions/manga/packages/model-runtime/src/node.ts';
import {nodePipelinePlatform} from '../extensions/manga/benchmark/nodePipelinePlatform.ts';
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {dirname,resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const out=join(root,'proofs');mkdirSync(out,{recursive:true});
// Test-only browser FileReader adapter; production uses Chrome's native API.
(globalThis as any).FileReader=class {result:any;error:any;onload:any;onerror:any;readAsDataURL(blob:Blob){blob.arrayBuffer().then(data=>{this.result=`data:${blob.type};base64,${Buffer.from(data).toString('base64')}`;this.onload?.({target:this});},error=>{this.error=error;this.onerror?.(error);});}};
registerFont('/System/Library/Fonts/Supplemental/Arial Unicode.ttf',{family:'SourceHanSansCN'});
registerFont('/System/Library/Fonts/AppleSDGothicNeo.ttc',{family:'TestKorean'});
registerFont('/System/Library/Fonts/Hiragino Sans GB.ttc',{family:'TestJapanese'});
const activeRuntime=JSON.parse(readFileSync(join(root,'runtime-directory.json'),'utf8')).directory;
const token=readFileSync(join(activeRuntime,'local-token'),'utf8').trim();
registerOcrProvider(createNativeAutoOcrProvider(async(image,signal)=>{const r=await fetch('http://127.0.0.1:43187/v1/ocr',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Connection:'close'},body:JSON.stringify({image}),signal});const data=await r.json();if(!r.ok)throw new Error(data.error);return data;}));
const control=await (await fetch('http://127.0.0.1:43187/v1/status',{headers:{Authorization:'Bearer '+token}})).json();
const modelRoot=join(root,'extensions/manga/public/models');
const modelRuntime=createNodeModelRuntime({manifestRoot:modelRoot,modelRoot});
const pipeline=createImagePipeline({platform:{...nodePipelinePlatform,encodeCanvasToPng:(canvas:any)=>new Blob([canvas.toBuffer('image/png')],{type:'image/png'})},modelRuntime,detectionFallbackStrategy:{kind:'heuristic-only'}});
const samples=[
  {lang:'mixed',font:'SourceHanSansCN',lines:[['WAIT! 鍵を探そう。','열쇠를 찾아야 해!'],['这里已经是中文。','The door is locked.']]},
  {lang:'en',font:'SourceHanSansCN',lines:[['WAIT!','WE NEED','THE KEY!'],['The door','is locked.']]},
  {lang:'ja',font:'TestJapanese',lines:[['待って！','鍵を探そう。'],['この扉は','開かない。']]},
  {lang:'ko',font:'TestKorean',lines:[['잠깐!','열쇠를 찾아야 해!'],['문이 잠겨 있어.']]},
];
const chosen=process.argv.find(a=>a.startsWith('--language='))?.split('=')[1];
const resultFile=join(out,'manga-auto-verification.json');
const results=chosen&&existsSync(resultFile)?JSON.parse(readFileSync(resultFile,'utf8')).filter((r:any)=>!chosen.split(',').includes(r.language)):[];
try{for(const sample of samples.filter(s=>!chosen||chosen.split(',').includes(s.lang))){
  const canvas=createCanvas(760,800),ctx=canvas.getContext('2d');ctx.fillStyle='#c5ced0';ctx.fillRect(0,0,760,800);
  for(let x=0;x<760;x+=24){ctx.strokeStyle=x%48===0?'#9dadae':'#b6c1c2';ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x+160,800);ctx.stroke();}
  ctx.fillStyle='#70858b';ctx.fillRect(120,520,110,240);ctx.fillStyle='#51636b';ctx.fillRect(440,560,140,230);
  for(let index=0;index<sample.lines.length;index++){const cx=index===0?210:565,cy=index===0?190:410;ctx.fillStyle='white';ctx.strokeStyle='#222';ctx.lineWidth=3;ctx.beginPath();ctx.ellipse(cx,cy,170,130,0,0,Math.PI*2);ctx.fill();ctx.stroke();ctx.fillStyle='#111';ctx.font=`32px ${sample.font}`;ctx.textAlign='center';const lines=sample.lines[index];lines.forEach((line,i)=>ctx.fillText(line,cx,cy-(lines.length-1)*21+i*42));}
  const input=canvas.toBuffer('image/png');writeFileSync(join(out,`manga-auto-${sample.lang}-before.png`),input);
  if(process.argv.includes('--ocr-only')){
    const response=await fetch('http://127.0.0.1:43187/v1/ocr',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({image:input.toString('base64')})});
    const result=await response.json();writeFileSync(join(out,`ocr-auto-${sample.lang}.json`),JSON.stringify(result,null,2));console.log(sample.lang,result);continue;
  }
  const config:PipelineConfig={sourceLang:'auto',targetLang:'zh-CHS',translator:'llm',llmProvider:'openai',llmAuthMode:'openai_oauth',llmBaseUrl:'',llmModel:control.settings.model,typesetDebug:false,eraseDebug:false,collectDebugLog:false,ocrEngine:'native_auto',ocrPostFilter:'off',processMode:'translate',readingDirection:'auto'};
  const started=Date.now();console.log('START',sample.lang);
  const task=pipeline.run({source:new Blob([new Uint8Array(input)],{type:'image/png'}),config,workingCopy:{strategy:'source-native'}},{textTranslator:{async translateRegions({regions,signal}){const response=await fetch('http://127.0.0.1:43187/v1/translate',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Connection:'close'},body:JSON.stringify({items:regions.filter(r=>r.sourceText.trim()).map(r=>({id:r.id,text:r.sourceText})),context:'Mixed-language comic. Automatically recognize each line and translate all languages into Simplified Chinese.'}),signal});const data=await response.json();if(!response.ok){console.error('TRANSLATION_RESPONSE_ERROR',data.error);throw new Error(data.error);}const map=new Map(data.translations.map((x:{id:string;text:string})=>[x.id,x.text]));return {regions:regions.map(r=>({...r,translatedText:String(map.get(r.id)||'')})),translationDebug:null};}}});
  task.progress(event=>console.log(sample.lang,event.stage,event.operation));
  let result;try{result=await task.result;}catch(error){console.error("PIPELINE_TEST_ERROR",sample.lang,error);throw error;}writeFileSync(join(out,`manga-auto-${sample.lang}-after.png`),Buffer.from(await result.image.arrayBuffer()));
  const evidence={language:sample.lang,status:result.status,elapsedMs:Date.now()-started,translations:result.record.translations,diagnostics:result.diagnostics};results.push(evidence);writeFileSync(join(out,'manga-auto-verification.json'),JSON.stringify(results,null,2));console.log('DONE',sample.lang,result.status,Date.now()-started);
}}finally{await pipeline.dispose();}
