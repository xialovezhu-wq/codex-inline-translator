import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {registerOcrProvider,createNativeAutoOcrProvider,type PipelineConfig} from '../extensions/manga/packages/image-pipeline/src/index.ts';
import {runPipeline} from '../extensions/manga/packages/image-pipeline/src/pipeline/orchestrator.ts';
import {refineTextMask} from '../extensions/manga/packages/image-pipeline/src/pipeline/maskRefinement/index.ts';
import {fillFlatTextBackgrounds} from '../extensions/manga/packages/image-pipeline/src/pipeline/localFlatFill.ts';
import {runInpaint} from '../extensions/manga/packages/image-pipeline/src/pipeline/inpaint.ts';
import {nodePipelinePlatform as platform} from '../extensions/manga/benchmark/nodePipelinePlatform.ts';
import {createNodeModelRuntime} from '../extensions/manga/packages/model-runtime/src/node.ts';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const debugDir=process.argv.find(arg=>arg.startsWith('--debug-dir='))?.slice(12);
(globalThis as any).FileReader=class {result:any;error:any;onload:any;onerror:any;readAsDataURL(blob:Blob){blob.arrayBuffer().then(data=>{this.result=`data:${blob.type};base64,${Buffer.from(data).toString('base64')}`;this.onload?.({target:this});},error=>{this.error=error;this.onerror?.(error);});}};
registerOcrProvider(createNativeAutoOcrProvider(async()=>JSON.parse(readFileSync(join(root,'proofs/ocr-auto-mixed.json'),'utf8'))));
const modelRoot=join(root,'extensions/manga/public/models');
const runtime=createNodeModelRuntime({modelRoot,manifestRoot:modelRoot});
const config:PipelineConfig={sourceLang:'auto',targetLang:'zh-CHS',translator:'llm',llmProvider:'openai',llmAuthMode:'openai_oauth',llmBaseUrl:'',llmModel:'test',typesetDebug:false,eraseDebug:false,collectDebugLog:false,ocrEngine:'native_auto',ocrPostFilter:'off',processMode:'translate',readingDirection:'auto'};
try{
  const artifacts=await runPipeline(new File([readFileSync(join(root,'proofs/manga-auto-mixed-before.png'))],'mixed.png',{type:'image/png'}),config,()=>{},{platform,modelRuntime:runtime,detectionFallbackStrategy:{kind:'heuristic-only'},stopAfter:'order'});
  const regions=artifacts.stageRegions.ordered;
  const width=artifacts.original.naturalWidth,height=artifacts.original.naturalHeight;
  const original=platform.createCanvas(width,height);original.getContext('2d')!.drawImage(artifacts.original,0,0);
  const refined=refineTextMask(original,regions,artifacts.segmentationCanvas!,platform).refinedMaskCanvas;
  const source=original.getContext('2d')!.getImageData(0,0,width,height).data,maskRgba=refined.getContext('2d')!.getImageData(0,0,width,height).data;
  const mask=Float32Array.from({length:width*height},(_,i)=>maskRgba[i*4]>127?1:0);
  const started=performance.now(),flat=fillFlatTextBackgrounds(source,mask,width,height,regions);
  const stats=regions.map(region=>{
    const {x,y,width:w,height:h}=region.box,pad=Math.max(4,Math.min(12,Math.ceil(Math.min(w,h)*.15)));
    let count=0,dark=0,masked=0;const points:number[][]=[];
    for(let yy=Math.max(0,Math.floor(y-pad));yy<Math.min(height,Math.ceil(y+h+pad));yy++)for(let xx=Math.max(0,Math.floor(x-pad));xx<Math.min(width,Math.ceil(x+w+pad));xx++){
      const i=yy*width+xx;if(mask[i]){masked++;continue;}count++;if(source[i*4]<250){dark++;if(points.length<20)points.push([xx,yy,source[i*4]]);}
    }
    return {text:region.sourceText,box:region.box,sourceLineGeometries:region.sourceLineGeometries,masked,samples:count,nonWhite:dark,nonWhiteRatio:dark/count,firstNonWhite:points};
  });
  if(debugDir){mkdirSync(debugDir,{recursive:true});writeFileSync(join(debugDir,'mask.png'),Buffer.from(refined.toDataURL().split(',')[1],'base64'));writeFileSync(join(debugDir,'source.png'),Buffer.from(original.toDataURL().split(',')[1],'base64'));writeFileSync(join(debugDir,'regions.json'),JSON.stringify(stats,null,2));}
  console.log(JSON.stringify({filled:flat.filledPixels,total:flat.maskedPixels,elapsedMs:performance.now()-started,mergedBoxDiagnostics:stats.map(({text,box,masked,samples,nonWhiteRatio})=>({text,box,masked,samples,nonWhiteRatio}))},null,2));
  if(process.argv.includes('--assert-fast')){
    const unavailable=new Proxy({},{get:()=>()=>{throw new Error('Unexpected AOT call');}}) as any;
    const result=await runInpaint(original,refined,platform,unavailable,regions);
    if(result.method!=='local-fill'||result.modelInpaintedPixels!==0)throw new Error('Incomplete fast fill');
    const pixels=result.canvas.getContext('2d')!.getImageData(0,0,width,height).data;
    for(let p=0;p<pixels.length;p+=4)for(let c=0;c<4;c++)if(pixels[p+c] !== (mask[p/4]&&c<3?255:source[p+c]))throw new Error(`Incorrect pixel ${p+c}`);
    console.log('Actual native OCR + pipeline grouping + refined mask: all pixels verified, zero AOT calls.');
  }
}finally{await runtime.dispose();}
