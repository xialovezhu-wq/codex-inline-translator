import {beforeEach,describe,expect,it,vi} from 'vitest';
import {createCanvas} from 'canvas';
import type {PipelineCanvas} from '../../packages/image-pipeline/src/runtime/platform';
import type {PipelineConfig,PipelineProgress,TextRegion} from '../../packages/image-pipeline/src/types';
import type {ModelRuntime} from '@shinobu/model-runtime';
import {nodePipelinePlatform as platform} from '../../benchmark/nodePipelinePlatform';

const mocks=vi.hoisted(()=>({image:vi.fn(),canvas:vi.fn(),detect:vi.fn(),ocr:vi.fn(),inpaint:vi.fn(),typeset:vi.fn(),refine:vi.fn(),translate:vi.fn()}));
vi.mock('../../packages/image-pipeline/src/pipeline/image',()=>({fileToImage:mocks.image,imageToCanvas:mocks.canvas}));
vi.mock('../../packages/image-pipeline/src/pipeline/detect',()=>({detectTextRegionsWithMask:mocks.detect}));
vi.mock('../../packages/image-pipeline/src/pipeline/ocr',()=>({runOcr:mocks.ocr}));
vi.mock('../../packages/image-pipeline/src/pipeline/inpaint',()=>({runInpaint:mocks.inpaint}));
vi.mock('../../packages/image-pipeline/src/pipeline/typeset',()=>({drawTypeset:mocks.typeset}));
vi.mock('../../packages/image-pipeline/src/pipeline/maskRefinement',()=>({refineTextMask:mocks.refine}));
vi.mock('../../packages/image-pipeline/src/pipeline/visualize',()=>({drawRegions:(canvas:unknown)=>canvas}));
vi.mock('../../packages/image-pipeline/src/pipeline/textlineMerge',()=>({mergeTextLines:(regions:unknown)=>regions}));
vi.mock('../../packages/image-pipeline/src/pipeline/readingOrder',()=>({sortRegionsForRender:(regions:unknown)=>regions}));
vi.mock('../../packages/image-pipeline/src/pipeline/bubbleDetect',()=>({detectBubbles:async()=>({bubbles:[]}),matchRegionsToBubbles:()=>({unmatchedCount:0,unmatchedRegionIds:[]})}));
const codex = vi.hoisted(() => ({ stream: vi.fn(), plain: vi.fn() }));
vi.mock('../../apps/extension/src/codex/translationStream', () => ({ callCodexStream: codex.stream }));
vi.mock('../../apps/extension/src/codex/bridge', () => ({ callCodex: codex.plain }));
import { createCodexTextTranslator } from '../../apps/extension/src/codex/textTranslator';
import {runPipeline} from '../../packages/image-pipeline/src/pipeline/orchestrator';

function deferred<T>(){
  let resolve!:(value:T)=>void,reject!:(reason:unknown)=>void;
  const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}
const regions:TextRegion[]=[
  {id:'unchanged',box:{x:10,y:10,width:20,height:16},direction:'h',sourceText:'这里是中文',translatedText:''},
  {id:'changed',box:{x:70,y:10,width:20,height:16},direction:'h',sourceText:'HELLO',translatedText:''},
];
const translated=regions.map(region=>({...region,translatedText:region.id==='changed'?'你好':region.sourceText}));
const config:PipelineConfig={sourceLang:'auto',targetLang:'zh-CHS',translator:'llm',llmProvider:'openai',llmAuthMode:'openai_oauth',llmBaseUrl:'',llmModel:'test',typesetDebug:false,eraseDebug:false,collectDebugLog:false,ocrEngine:'native_auto',ocrPostFilter:'off',processMode:'translate',readingDirection:'auto'};
const runtime={getSession:vi.fn(async()=>({provider:'cpu'}))} as unknown as ModelRuntime;
let original:ReturnType<typeof createCanvas>,erased:ReturnType<typeof createCanvas>&{dispose:ReturnType<typeof vi.fn>};
let erasedDone:ReturnType<typeof deferred<void>>;
const pixels=(canvas:PipelineCanvas)=>canvas.getContext('2d')!.getImageData(0,0,canvas.width,canvas.height).data;
const pixel=(canvas:PipelineCanvas,x:number,y:number)=>[...canvas.getContext('2d')!.getImageData(x,y,1,1).data];
const start=(signal?:AbortSignal,onProgress:(progress:PipelineProgress)=>void=()=>{})=>runPipeline(new File(['fixture'],'page.png',{type:'image/png'}),config,onProgress,
  {platform,modelRuntime:runtime,textTranslator:{translateRegions:mocks.translate},detectionFallbackStrategy:{kind:'heuristic-only'},signal});

beforeEach(()=>{
  vi.clearAllMocks();erasedDone=deferred<void>();
  original=createCanvas(110,45);const context=original.getContext('2d');context.fillStyle='rgb(230,240,250)';context.fillRect(0,0,110,45);
  context.clearRect(0,0,3,3);context.fillStyle='rgba(80,100,120,0.5)';context.fillRect(0,0,3,3);
  context.fillStyle='black';for(const region of regions)context.fillRect(region.box.x,region.box.y,region.box.width,region.box.height);
  erased=Object.assign(createCanvas(110,45),{dispose:vi.fn()});erased.getContext('2d').drawImage(original,0,0);
  erased.getContext('2d').fillStyle='white';for(const region of regions)erased.getContext('2d').fillRect(region.box.x,region.box.y,region.box.width,region.box.height);
  mocks.image.mockResolvedValue({src:'fixture',naturalWidth:110,naturalHeight:45,onload:null,onerror:null});mocks.canvas.mockReturnValue(original);
  mocks.detect.mockResolvedValue({regions:regions.map(r=>({...r,sourceText:''})),rawMaskCanvas:createCanvas(110,45),engine:'onnx',actualProvider:'cpu'});
  mocks.ocr.mockResolvedValue({regions,actualProvider:'cpu',debug:null});
  mocks.refine.mockImplementation((_canvas:unknown,selected:TextRegion[])=>{
    const mask=createCanvas(110,45),context=mask.getContext('2d');context.fillStyle='white';
    for(const region of selected)context.fillRect(region.box.x,region.box.y,region.box.width,region.box.height);
    return {refinedMaskCanvas:mask};
  });
  mocks.inpaint.mockImplementation(async()=>{erasedDone.resolve();return {canvas:erased,actualProvider:'cpu',method:'local-fill'};});
  mocks.typeset.mockImplementation(async(canvas:PipelineCanvas,selected:TextRegion[])=>{
    const output=createCanvas(110,45);output.getContext('2d').drawImage(canvas as any,0,0);output.getContext('2d').fillStyle='rgb(0,180,0)';
    for(const region of selected)output.getContext('2d').fillRect(region.box.x+2,region.box.y+2,3,3);
    return {canvas:output,debugLog:null};
  });
});

describe('parallel translation with selective inpaint publication',()=>{
  it('publishes a cumulative partial only through progress, records first-preview latency, and ignores callbacks after final',async()=>{
    const translation=deferred<{regions:TextRegion[];translationDebug:null}>(),firstFrame=deferred<void>();
    const progress:PipelineProgress[]=[];let partial:((regions:TextRegion[])=>void)|undefined;
    mocks.translate.mockImplementation(({onPartial}:{onPartial?:(regions:TextRegion[])=>void})=>{partial=onPartial;return translation.promise;});
    const task=start(undefined,event=>{progress.push(event);if(event.preview)firstFrame.resolve();});
    await erasedDone.promise;partial?.(translated);await firstFrame.promise;
    expect(progress.filter(event=>event.preview)).toHaveLength(1);expect(progress.some(event=>event.stage==='done')).toBe(false);
    translation.resolve({regions:translated,translationDebug:null});const result=await task;
    expect(result.stageTimings.filter(timing=>timing.stage==='first_preview')).toHaveLength(1);
    expect(result.stageTimings.some(timing=>timing.stage==='parallel')).toBe(true);expect(result.detectedRegions).toEqual([translated[1]]);
    const finalProgressCount=progress.length;partial?.([{...translated[1],translatedText:'late result'}]);await Promise.resolve();
    expect(progress).toHaveLength(finalProgressCount);expect(progress.at(-1)?.stage).toBe('done');
    expect(pixel(result.resultCanvas,15,15)).toEqual(pixel(original,15,15));
  });

  it('finishes erasing before deferred translation, then preserves every unchanged pixel and renders only changed text',async()=>{
    const translation=deferred<{regions:TextRegion[];translationDebug:null}>();mocks.translate.mockReturnValue(translation.promise);
    const task=start();await erasedDone.promise;
    expect(mocks.typeset).not.toHaveBeenCalled();expect(mocks.refine.mock.calls[0][1]).toHaveLength(2);
    translation.resolve({regions:translated,translationDebug:null});const result=await task;
    expect(mocks.refine.mock.calls[1][1].map((r:TextRegion)=>r.id)).toEqual(['changed']);
    expect(mocks.typeset.mock.calls[0][1]).toEqual([translated[1]]);expect(result.detectedRegions).toEqual([translated[1]]);
    expect(pixel(result.cleanedCanvas,75,15)).toEqual([255,255,255,255]);expect(pixel(result.resultCanvas,72,12)).toEqual([0,180,0,255]);
    const before=pixels(original),after=pixels(result.resultCanvas);
    for(let y=0;y<45;y++)for(let x=0;x<110;x++)if(x<70||x>=90||y<10||y>=26){
      const offset=(y*110+x)*4;expect([...after.slice(offset,offset+4)]).toEqual([...before.slice(offset,offset+4)]);
    }
    expect(erased.dispose).toHaveBeenCalledOnce();
  });

  it('returns the original canvas without typesetting when translation changes no regions',async()=>{
    mocks.translate.mockResolvedValue({regions:regions.map(r=>({...r,translatedText:r.sourceText})),translationDebug:null});
    const result=await start();expect(result.cleanedCanvas).toBe(original);expect(result.resultCanvas).toBe(original);
    expect(result.detectedRegions).toEqual([]);expect(mocks.typeset).not.toHaveBeenCalled();expect(erased.dispose).toHaveBeenCalledOnce();
  });

  it('does not apply a late translation after cancellation and discards speculative erasing',async()=>{
    const translation=deferred<{regions:TextRegion[];translationDebug:null}>();mocks.translate.mockReturnValue(translation.promise);
    const controller=new AbortController(),task=start(controller.signal),rejected=expect(task).rejects.toMatchObject({name:'AbortError'});
    await erasedDone.promise;controller.abort('cancelled by test');translation.resolve({regions:translated,translationDebug:null});await rejected;
    expect(mocks.typeset).not.toHaveBeenCalled();expect(mocks.refine).toHaveBeenCalledOnce();expect(erased.dispose).toHaveBeenCalledOnce();
    expect(mocks.translate.mock.calls[0][0].signal.aborted).toBe(true);
  });

  it('aborts and drains local work if translation fails',async()=>{
    const translation=deferred<never>(),localStarted=deferred<void>();mocks.translate.mockReturnValue(translation.promise);
    let localAborted=false;
    mocks.inpaint.mockImplementation((_a:unknown,_b:unknown,_c:unknown,_d:unknown,_e:unknown,signal:AbortSignal)=>new Promise((_resolve,reject)=>{
      signal.addEventListener('abort',()=>{localAborted=true;reject(signal.reason);},{once:true});localStarted.resolve();
    }));
    const task=start(),rejected=expect(task).rejects.toMatchObject({stage:'translate'});await localStarted.promise;
    translation.reject(new Error('controlled translation failure'));await rejected;
    expect(localAborted).toBe(true);expect(mocks.typeset).not.toHaveBeenCalled();
  });

  it('aborts and drains translation if local erasing fails',async()=>{
    let translationAborted=false;
    mocks.translate.mockImplementation(({signal}:{signal:AbortSignal})=>new Promise((_resolve,reject)=>{
      signal.addEventListener('abort',()=>{translationAborted=true;reject(signal.reason);},{once:true});
    }));
    mocks.inpaint.mockRejectedValue(new Error('controlled inpaint failure'));
    await expect(start()).rejects.toMatchObject({stage:'inpaint'});
    expect(translationAborted).toBe(true);expect(mocks.typeset).not.toHaveBeenCalled();
  });

  it('keeps source pixels when Codex returns only punctuation for one bubble and translates its neighbour', async () => {
    codex.stream.mockResolvedValue({
      translations: [{ id: 'changed', text: '你好' }, { id: 'unchanged', text: '……？！' }],
    });
    mocks.translate.mockImplementation(createCodexTextTranslator().translateRegions);
    const result = await start();

    expect(pixel(result.resultCanvas, 15, 15)).toEqual(pixel(original, 15, 15));
    expect(pixel(result.resultCanvas, 72, 12)).toEqual([0, 180, 0, 255]);
    expect(result.detectedRegions.map(r => r.id)).toEqual(['changed']);
    expect(codex.stream).toHaveBeenCalledOnce();
    expect(codex.plain).not.toHaveBeenCalled();
  });
});
