import {registerFont} from '../extensions/manga/node_modules/canvas/index.js';
import {createImagePipeline,registerOcrProvider,createNativeAutoOcrProvider,type PipelineConfig} from '../extensions/manga/packages/image-pipeline/src/index.ts';
import {createNodeModelRuntime} from '../extensions/manga/packages/model-runtime/src/node.ts';
import {nodePipelinePlatform} from '../extensions/manga/benchmark/nodePipelinePlatform.ts';
import {readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {dirname,resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const input=process.argv[2];if(!input)throw new Error('Supply the user-provided image path');
(globalThis as any).FileReader=class{result:any;error:any;onload:any;onerror:any;readAsDataURL(blob:Blob){blob.arrayBuffer().then(data=>{this.result=`data:${blob.type};base64,${Buffer.from(data).toString('base64')}`;this.onload?.({target:this});},error=>{this.error=error;this.onerror?.(error);});}};
registerFont('/System/Library/Fonts/Supplemental/Arial Unicode.ttf',{family:'SourceHanSansCN'});
registerOcrProvider(createNativeAutoOcrProvider(async()=>JSON.parse(execFileSync(join(root,'bridge/bin/vision-ocr'),[input],{encoding:'utf8'}))));
const saved=JSON.parse(readFileSync(join(root,'proofs/vertical-luna-translations.json'),'utf8'));
const textBySource=new Map(saved.items.map((item:any)=>[item.text,item.translatedText]));
const modelRoot=join(root,'extensions/manga/public/models'),modelRuntime=createNodeModelRuntime({manifestRoot:modelRoot,modelRoot});
const pipeline=createImagePipeline({platform:{...nodePipelinePlatform,encodeCanvasToPng:(canvas:any)=>new Blob([canvas.toBuffer('image/png')],{type:'image/png'})},modelRuntime,detectionFallbackStrategy:{kind:'heuristic-only'}});
const config:PipelineConfig={sourceLang:'auto',targetLang:'zh-CHS',translator:'llm',llmProvider:'openai',llmAuthMode:'openai_oauth',llmBaseUrl:'',llmModel:'gpt-5.6-luna',typesetDebug:false,eraseDebug:false,collectDebugLog:false,ocrEngine:'native_auto',ocrPostFilter:'off',processMode:'translate',readingDirection:'auto'};
try{
 const start=Date.now();const task=pipeline.run({source:new Blob([readFileSync(input)],{type:'image/png'}),config,workingCopy:{strategy:'source-native'}},{textTranslator:{async translateRegions({regions}){return {regions:regions.map(region=>{const text=textBySource.get(region.sourceText);if(!text)throw new Error('Missing already-verified translation for a region');return {...region,translatedText:String(text)};}),translationDebug:null};}}});
 task.progress(event=>console.log(Date.now()-start,event.stage,event.detail||event.operation));
 const result=await task.result;writeFileSync(join(root,'proofs/real-page-local-after.png'),Buffer.from(await result.image.arrayBuffer()));
 writeFileSync(join(root,'proofs/real-page-local-render.json'),JSON.stringify({localElapsedMs:Date.now()-start,cloudTranslation:'reused previously verified Luna low output; excluded from this local timing',status:result.status,record:result.record,diagnostics:result.diagnostics},null,2));console.log('LOCAL_RENDER_DONE',Date.now()-start);
}finally{await pipeline.dispose();}
