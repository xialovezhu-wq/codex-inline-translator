import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {runPipeline} from '../extensions/manga/packages/image-pipeline/src/pipeline/orchestrator.ts';
import {registerOcrProvider,createNativeAutoOcrProvider,type PipelineConfig} from '../extensions/manga/packages/image-pipeline/src/index.ts';
import {nodePipelinePlatform as platform} from '../extensions/manga/benchmark/nodePipelinePlatform.ts';
import {createNodeModelRuntime} from '../extensions/manga/packages/model-runtime/src/node.ts';
import {refineTextMask} from '../extensions/manga/packages/image-pipeline/src/pipeline/maskRefinement/index.ts';
import {connectedComponents} from '../extensions/manga/packages/image-pipeline/src/pipeline/maskRefinement/algorithms.ts';
import {fillFlatTextBackgrounds} from '../extensions/manga/packages/image-pipeline/src/pipeline/localFlatFill.ts';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),imagePath=process.argv[2],outputPath=process.argv[3];
if(!imagePath||!outputPath)throw new Error('Usage: tsx scripts/analyze-page-fast-inpaint.ts IMAGE OUTPUT_JSON');
(globalThis as any).FileReader=class {result:any;error:any;onload:any;onerror:any;readAsDataURL(blob:Blob){blob.arrayBuffer().then(data=>{this.result=`data:${blob.type};base64,${Buffer.from(data).toString('base64')}`;this.onload?.({target:this});},error=>{this.error=error;this.onerror?.(error);});}};
registerOcrProvider(createNativeAutoOcrProvider(async()=>JSON.parse(execFileSync(join(root,'bridge/bin/vision-ocr'),[imagePath],{encoding:'utf8'}))));
const modelRoot=join(root,'extensions/manga/public/models'),runtime=createNodeModelRuntime({modelRoot,manifestRoot:modelRoot});
const config:PipelineConfig={sourceLang:'auto',targetLang:'zh-CHS',translator:'llm',llmProvider:'openai',llmAuthMode:'openai_oauth',llmBaseUrl:'',llmModel:'test',typesetDebug:false,eraseDebug:false,collectDebugLog:false,ocrEngine:'native_auto',ocrPostFilter:'off',processMode:'translate',readingDirection:'auto'};
try{
  const artifacts=await runPipeline(new File([readFileSync(imagePath)],'page.png',{type:'image/png'}),config,()=>{},{platform,modelRuntime:runtime,detectionFallbackStrategy:{kind:'heuristic-only'},stopAfter:'order',textTranslator:{translateRegions:async()=>{throw new Error('Cloud forbidden');}}});
  const regions=artifacts.stageRegions.ordered,width=artifacts.original.naturalWidth,height=artifacts.original.naturalHeight;
  const original=platform.createCanvas(width,height);original.getContext('2d')!.drawImage(artifacts.original,0,0);
  const refined=refineTextMask(original,regions,artifacts.segmentationCanvas!,platform).refinedMaskCanvas;
  const source=original.getContext('2d')!.getImageData(0,0,width,height).data,maskRgba=refined.getContext('2d')!.getImageData(0,0,width,height).data;
  const mask=Float32Array.from({length:width*height},(_,i)=>maskRgba[i*4]>127?1:0);
  const started=performance.now(),flat=fillFlatTextBackgrounds(source,mask,width,height,regions),fillMs=performance.now()-started;
  const components=connectedComponents(Uint8Array.from(flat.residualMask),width,height).map(({area,rect})=>({area,box:rect}));
  const lineDiagnostics=regions.flatMap(region=>(region.sourceLineGeometries?.length?region.sourceLineGeometries:[{box:region.box,text:region.sourceText}]).map(line=>{
    const {x,y,width:w,height:h}=line.box,pad=Math.max(4,Math.min(12,Math.ceil(Math.min(w,h)*.15)));
    const left=Math.max(0,Math.floor(x-pad)),top=Math.max(0,Math.floor(y-pad)),right=Math.min(width,Math.ceil(x+w+pad)),bottom=Math.min(height,Math.ceil(y+h+pad));
    const hist=[new Uint32Array(256),new Uint32Array(256),new Uint32Array(256)];let samples=0,masked=0,residual=0;
    for(let yy=top;yy<bottom;yy++)for(let xx=left;xx<right;xx++){
      const i=yy*width+xx,p=i*4;if(mask[i]){masked++;if(flat.residualMask[i])residual++;continue;}if(source[p+3]!==255)continue;
      samples++;for(let c=0;c<3;c++)hist[c][source[p+c]]++;
    }
    const color=hist.map(hist=>{let sum=0;for(let value=0;value<256;value++){sum+=hist[value];if(sum>=samples/2)return value;}return 255;});
    const counts=new Uint32Array(9),matches=new Uint32Array(9);let totalMatches=0,deviation=0;
    const firstOutliers:number[][]=[];
    for(let yy=top;yy<bottom;yy++)for(let xx=left;xx<right;xx++){
      const i=yy*width+xx,p=i*4;if(mask[i]||source[p+3]!==255)continue;
      const cell=Math.min(2,Math.floor((yy-top)*3/(bottom-top)))*3+Math.min(2,Math.floor((xx-left)*3/(right-left)));
      counts[cell]++;const difference=Math.max(...color.map((value,c)=>Math.abs(source[p+c]-value)));deviation+=Math.min(20,difference);
      if(difference<=5){matches[cell]++;totalMatches++;}else if(firstOutliers.length<6)firstOutliers.push([xx,yy,source[p]]);
    }
    const reasons:string[]=[];
    if(samples<32||samples<(right-left)*(bottom-top)*.25)reasons.push('insufficient background samples');
    if(totalMatches/samples<.985)reasons.push('overall color mismatch');
    if(deviation/samples>1.25)reasons.push('excessive mean deviation');
    if(counts.some((n,i)=>n<8||matches[i]/n<.97))reasons.push('local grid mismatch');
    return {text:line.text,box:line.box,sampleBox:{x:left,y:top,width:right-left,height:bottom-top},masked,residual,color,samples,matchingRatio:totalMatches/samples,meanDeviation:deviation/samples,gridMatchRatios:[...counts].map((n,i)=>matches[i]/n),reasons,firstOutliers};
  }));
  const result={imagePath,width,height,fillMs,maskedPixels:flat.maskedPixels,filledPixels:flat.filledPixels,residualPixels:flat.maskedPixels-flat.filledPixels,residualComponents:components,lineDiagnostics};
  mkdirSync(dirname(outputPath),{recursive:true});writeFileSync(outputPath,JSON.stringify(result,null,2));
  console.log(JSON.stringify({...result,lineDiagnostics:lineDiagnostics.map(({text,box,masked,residual,matchingRatio,reasons})=>({text,box,masked,residual,matchingRatio,reasons}))},null,2));
}finally{await runtime.dispose();}
