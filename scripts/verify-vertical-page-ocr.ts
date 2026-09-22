import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runPipeline} from '../extensions/manga/packages/image-pipeline/src/pipeline/orchestrator.ts';
import {registerOcrProvider,createNativeAutoOcrProvider} from '../extensions/manga/packages/image-pipeline/src/index.ts';
import {execFileSync} from 'node:child_process';
import type {PipelineConfig} from '../extensions/manga/packages/image-pipeline/src/index.ts';
import {nodePipelinePlatform as platform} from '../extensions/manga/benchmark/nodePipelinePlatform.ts';
import {createNodeModelRuntime} from '../extensions/manga/packages/model-runtime/src/node.ts';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const imagePath=process.argv[2],outputPath=process.argv[3];
if(!imagePath||!outputPath)throw new Error('Usage: tsx scripts/verify-vertical-page-ocr.ts IMAGE OUTPUT_JSON');
(globalThis as any).FileReader=class {result:any;error:any;onload:any;onerror:any;readAsDataURL(blob:Blob){blob.arrayBuffer().then(data=>{this.result=`data:${blob.type};base64,${Buffer.from(data).toString('base64')}`;this.onload?.({target:this});},error=>{this.error=error;this.onerror?.(error);});}};
const modelRoot=join(root,'extensions/manga/public/models');
const runtime=createNodeModelRuntime({modelRoot,manifestRoot:modelRoot});
const config:PipelineConfig={sourceLang:'ja',targetLang:'zh-CHS',translator:'llm',llmProvider:'openai',llmAuthMode:'openai_oauth',llmBaseUrl:'',llmModel:'test',typesetDebug:false,eraseDebug:false,collectDebugLog:false,ocrEngine:'paddleocr_v6_medium',ocrPostFilter:'off',processMode:'translate',readingDirection:'rtl'};
if(process.argv.includes('--auto')){
  config.sourceLang='auto';config.ocrEngine='native_auto';config.readingDirection='auto';
  registerOcrProvider(createNativeAutoOcrProvider(async()=>JSON.parse(execFileSync(join(root,'bridge/bin/vision-ocr'),[imagePath],{encoding:'utf8'}))));
}
const started=performance.now();
try{
  const artifacts=await runPipeline(new File([readFileSync(imagePath)],'vertical-page.png',{type:'image/png'}),config,event=>console.log(event.stage),{platform,modelRuntime:runtime,detectionFallbackStrategy:{kind:'heuristic-only'},stopAfter:'order',textTranslator:{translateRegions:async()=>{throw new Error('Cloud translation forbidden in OCR experiment');}}});
  const elapsedMs=performance.now()-started;
  const result={imagePath,width:artifacts.original.naturalWidth,height:artifacts.original.naturalHeight,elapsedMs,stageTimings:artifacts.stageTimings,runtimeStages:artifacts.runtimeStages,regions:artifacts.stageRegions,ocrDebug:artifacts.ocrDebug};
  mkdirSync(dirname(outputPath),{recursive:true});writeFileSync(outputPath,JSON.stringify(result,null,2));
  console.log(JSON.stringify({elapsedMs,stageTimings:artifacts.stageTimings,detected:artifacts.stageRegions.detected.length,ocr:artifacts.stageRegions.ocr.map(r=>({text:r.sourceText,box:r.box,direction:r.direction,confidence:r.prob})),ordered:artifacts.stageRegions.ordered.map(r=>({text:r.sourceText,box:r.box,direction:r.direction}))},null,2));
}finally{await runtime.dispose();}
