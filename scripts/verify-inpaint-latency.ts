import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createCanvas} from '../extensions/manga/node_modules/canvas/index.js';
import {runInpaint,planInpaintPatches} from '../extensions/manga/packages/image-pipeline/src/pipeline/inpaint.ts';
import {fillFlatTextBackgrounds} from '../extensions/manga/packages/image-pipeline/src/pipeline/localFlatFill.ts';
import {nodePipelinePlatform as platform} from '../extensions/manga/benchmark/nodePipelinePlatform.ts';
import type {TextRegion} from '../extensions/manga/packages/image-pipeline/src/types.ts';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const rgba=(canvas:any)=>canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data as Uint8ClampedArray;
const getMask=(canvas:any)=>{const pixels=rgba(canvas);return Float32Array.from({length:canvas.width*canvas.height},(_,i)=>pixels[i*4]>127?1:0);};
const region=(x:number,y:number,width:number,height:number):TextRegion=>({id:`${x}-${y}`,box:{x,y,width,height},sourceText:'text',translatedText:''});
let calls=0,sessions=0;let afterCall:(()=>void)|undefined;
const fake:any={readModel:async()=>({input:[32,32],normalize:'zero_to_one',maskInputName:'mask'}),getSession:async()=>{sessions++;return {sessionId:'test',provider:'cpu',inputNames:['image','mask']};},run:async()=>{calls++;afterCall?.();const data=new Float32Array(3*32*32);data.fill(1,0,32*32);data.fill(1,2*32*32);return {outputs:{image:{type:'float32',dims:[1,3,32,32],data}}};}};
function assertPixels(source:Uint8ClampedArray,actual:Uint8ClampedArray,mask:Float32Array,flat:ReturnType<typeof fillFlatTextBackgrounds>){
  for(let i=0;i<mask.length;i++)for(let c=0;c<4;c++){
    const expected=!mask[i]||c===3?source[i*4+c]:flat.residualMask[i]?(c===1?0:255):flat.rgba[i*4+c];
    assert.equal(actual[i*4+c],expected,`pixel ${i} channel ${c}`);
  }
}
const tall=createCanvas(1200,1800),tc=tall.getContext('2d'),mask=createCanvas(1200,1800),mc=mask.getContext('2d');
for(let x=0;x<tall.width;x++){tc.fillStyle=`rgb(${80+x%80},${80+x%80},${80+x%80})`;tc.fillRect(x,0,1,tall.height);}
mc.fillStyle='white';const regions=[region(498,500,28,24),region(1110,1620,35,25)];for(const r of regions)mc.fillRect(r.box.x,r.box.y,r.box.width,r.box.height);
const source=rgba(tall),maskData=getMask(mask),flat=fillFlatTextBackgrounds(source,maskData,tall.width,tall.height,regions);
await runInpaint(tall,mask,platform,fake);const oldCalls=calls;
calls=0;sessions=0;const result=await runInpaint(tall,mask,platform,fake,regions);
assert.equal(oldCalls,5);assert.equal(calls,1);assert.equal(result.modelPatchCount,1);assertPixels(source,rgba(result.canvas),maskData,flat);
const cancelMask=createCanvas(1200,1800),cancelContext=cancelMask.getContext('2d');cancelContext.fillStyle='white';cancelContext.fillRect(0,0,400,400);cancelContext.fillRect(700,1000,400,400);
const cancelRegions=[region(0,0,400,400),region(700,1000,400,400)];
const controller=new AbortController();calls=0;sessions=0;afterCall=()=>controller.abort('test cancellation');
await assert.rejects(runInpaint(tall,cancelMask,platform,fake,cancelRegions,controller.signal),error=>(error as Error).name==='AbortError');
assert.equal(calls,1);assert.equal(sessions,1);afterCall=undefined;
calls=0;await assert.rejects(runInpaint(tall,mask,platform,fake,regions,controller.signal),error=>(error as Error).name==='AbortError');assert.equal(calls,0);
// A wrongly masked segment of an outline must not be treated as white dialogue.
const edge=createCanvas(150,140),ec=edge.getContext('2d'),edgeMask=createCanvas(150,140),em=edgeMask.getContext('2d');
ec.fillStyle='white';ec.fillRect(0,0,150,140);ec.fillStyle='black';ec.fillRect(25,10,3,120);ec.fillRect(60,55,6,28);
em.fillStyle='white';em.fillRect(25,45,3,50);em.fillRect(58,53,10,32);
const edgeRegion={...region(22,35,75,70),sourceLineGeometries:[{text:'text',direction:'h' as const,box:{x:48,y:45,width:35,height:50},centerX:65,centerY:70,width:35,height:50}]};
const edgeResult=fillFlatTextBackgrounds(rgba(edge),getMask(edgeMask),150,140,[edgeRegion]);
assert.ok(edgeResult.filledPixels>0);assert.equal(edgeResult.residualMask[70*150+26],1);assert.equal(edgeResult.rgba[(70*150+26)*4],0);
const evidence:any={synthetic:{previousModelCalls:oldCalls,compactModelCalls:1,pixels:'all verified',cancellation:'stops before next patch, with no recovery retry',outline:'retained in neural residual'}};
const imagePath=process.argv.find(arg=>arg.startsWith('--image='))?.slice(8),outputPath=process.argv.find(arg=>arg.startsWith('--output='))?.slice(9);
if(imagePath){
  const {runPipeline}=await import('../extensions/manga/packages/image-pipeline/src/pipeline/orchestrator.ts');
  const {registerOcrProvider,createNativeAutoOcrProvider}=await import('../extensions/manga/packages/image-pipeline/src/index.ts');
  const {createNodeModelRuntime}=await import('../extensions/manga/packages/model-runtime/src/node.ts');
  const {refineTextMask}=await import('../extensions/manga/packages/image-pipeline/src/pipeline/maskRefinement/index.ts');
  (globalThis as any).FileReader=class {result:any;onload:any;onerror:any;readAsDataURL(blob:Blob){blob.arrayBuffer().then(data=>{this.result=`data:${blob.type};base64,${Buffer.from(data).toString('base64')}`;this.onload?.({target:this});},error=>this.onerror?.(error));}};
  registerOcrProvider(createNativeAutoOcrProvider(async()=>JSON.parse(execFileSync(join(root,'bridge/bin/vision-ocr'),[imagePath],{encoding:'utf8'}))));
  const modelRoot=join(root,'extensions/manga/public/models'),runtime=createNodeModelRuntime({modelRoot,manifestRoot:modelRoot});
  try{
    const config:any={sourceLang:'auto',targetLang:'zh-CHS',translator:'llm',llmProvider:'openai',llmAuthMode:'openai_oauth',llmBaseUrl:'',llmModel:'test',typesetDebug:false,eraseDebug:false,collectDebugLog:false,ocrEngine:'native_auto',ocrPostFilter:'off',processMode:'translate',readingDirection:'auto'};
    const artifacts=await runPipeline(new File([readFileSync(imagePath)],'page.png',{type:'image/png'}),config,()=>{},{platform,modelRuntime:runtime,detectionFallbackStrategy:{kind:'heuristic-only'},stopAfter:'order'});
    const width=artifacts.original.naturalWidth,height=artifacts.original.naturalHeight,original=createCanvas(width,height);original.getContext('2d').drawImage(artifacts.original as any,0,0);
    const ordered=artifacts.stageRegions.ordered,refined=refineTextMask(original,ordered,artifacts.segmentationCanvas!,platform).refinedMaskCanvas;
    const source=rgba(original),mask=getMask(refined),started=performance.now(),flat=fillFlatTextBackgrounds(source,mask,width,height,ordered),fillMs=performance.now()-started;
    let legacyResidualCalls=0;for(let y=0;y<height;y+=512)for(let x=0;x<width;x+=512){let occupied=false;for(let yy=y;yy<Math.min(height,y+512)&&!occupied;yy++)for(let xx=x;xx<Math.min(width,x+512);xx++)if(flat.residualMask[yy*width+xx]){occupied=true;break;}if(occupied)legacyResidualCalls++;}
    calls=0;sessions=0;const result=await runInpaint(original,refined,platform,fake,ordered);assertPixels(source,rgba(result.canvas),mask,flat);
    evidence.realPage={fillMs,maskedPixels:flat.maskedPixels,filledPixels:flat.filledPixels,residualPixels:flat.maskedPixels-flat.filledPixels,legacyGridCallsForNewResidual:legacyResidualCalls,compactModelCalls:calls,modelPatchCount:result.modelPatchCount,plannedCores:planInpaintPatches(flat.residualMask,width,height),model:'deterministic placeholder; no AOT inference',pixels:'all source/mask/residual pixels verified'};
    if(outputPath){mkdirSync(dirname(outputPath),{recursive:true});writeFileSync(join(dirname(outputPath),'latency-refined-mask.png'),Buffer.from(refined.toDataURL().split(',')[1],'base64'));writeFileSync(join(dirname(outputPath),'latency-regions.json'),JSON.stringify(ordered.map(({id,box,direction,sourceText,translatedText,sourceLineGeometries})=>({id,box,direction,sourceText,translatedText,sourceLineGeometries})),null,2));}
  }finally{await runtime.dispose();}
}
if(outputPath){mkdirSync(dirname(outputPath),{recursive:true});writeFileSync(outputPath,JSON.stringify(evidence,null,2));}
console.log(JSON.stringify(evidence,null,2));
