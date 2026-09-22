import {beforeEach,describe,expect,it,vi} from 'vitest';
import {createCanvas} from 'canvas';
import type {PipelineConfig,TextRegion} from '../../packages/image-pipeline/src/types';
import type {ModelRuntime} from '@shinobu/model-runtime';
import {nodePipelinePlatform as platform} from '../../benchmark/nodePipelinePlatform';
const mocks=vi.hoisted(()=>({image:vi.fn(),canvas:vi.fn(),detect:vi.fn(),ocr:vi.fn(),bubble:vi.fn()}));
vi.mock('../../packages/image-pipeline/src/pipeline/image',()=>({fileToImage:mocks.image,imageToCanvas:mocks.canvas}));
vi.mock('../../packages/image-pipeline/src/pipeline/detect',()=>({detectTextRegionsWithMask:mocks.detect}));
vi.mock('../../packages/image-pipeline/src/pipeline/ocr',()=>({runOcr:mocks.ocr}));
vi.mock('../../packages/image-pipeline/src/pipeline/bubbleDetect',()=>({detectBubbles:mocks.bubble,matchRegionsToBubbles:()=>({unmatchedCount:0,unmatchedRegionIds:[]})}));
vi.mock('../../packages/image-pipeline/src/pipeline/visualize',()=>({drawRegions:(canvas:unknown)=>canvas}));
vi.mock('../../packages/image-pipeline/src/pipeline/textlineMerge',()=>({mergeTextLines:(regions:unknown)=>regions}));
vi.mock('../../packages/image-pipeline/src/pipeline/readingOrder',()=>({sortRegionsForRender:(regions:unknown)=>regions}));
import {runPipeline} from '../../packages/image-pipeline/src/pipeline/orchestrator';
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
const detected:TextRegion[]=[{id:'h',box:{x:10,y:10,width:60,height:20},direction:'h',sourceText:'',translatedText:''},{id:'v',box:{x:100,y:10,width:20,height:80},direction:'v',sourceText:'',translatedText:''}];
const native=[{...detected[0],id:'native-h',sourceText:'HELLO'},{...detected[1],id:'native-v',sourceText:'wrong native column'}];
const vertical=[{...detected[1],sourceText:'縦書き'}];
const ocrResult=(regions:TextRegion[])=>({regions,actualProvider:'cpu',debug:null});
const config:PipelineConfig={sourceLang:'auto',targetLang:'zh-CHS',translator:'llm',llmProvider:'openai',llmAuthMode:'openai_oauth',llmBaseUrl:'',llmModel:'test',typesetDebug:false,eraseDebug:false,collectDebugLog:false,ocrEngine:'native_auto',ocrPostFilter:'off',processMode:'translate'};
const getSession=vi.fn(async()=>({provider:'cpu'}));
const start=(serialRecognition=false,signal?:AbortSignal)=>runPipeline(new File(['fixture'],'page.png'),config,()=>{},
  {platform,modelRuntime:{getSession} as unknown as ModelRuntime,detectionFallbackStrategy:{kind:'heuristic-only'},stopAfter:'order',serialRecognition,signal});
const detection=()=>({regions:detected,rawMaskCanvas:createCanvas(150,100),actualProvider:'cpu',engine:'onnx'});
beforeEach(()=>{
  vi.clearAllMocks();getSession.mockResolvedValue({provider:'cpu'});
  mocks.image.mockResolvedValue({src:'fixture',naturalWidth:150,naturalHeight:100,onload:null,onerror:null});mocks.canvas.mockReturnValue(createCanvas(150,100));
  mocks.detect.mockImplementation(async()=>detection());mocks.bubble.mockResolvedValue({bubbles:[],actualProvider:'cpu'});
  mocks.ocr.mockImplementation(async(_image:unknown,_regions:unknown,provider:string)=>ocrResult(provider==='native_auto'?native:vertical));
});
describe('recognition branch concurrency',()=>{
  it('overlaps Vision with detector preparation/detection and starts vertical OCR before bubble completion',async()=>{
    const prepared=deferred<void>(),vision=deferred<ReturnType<typeof ocrResult>>(),detector=deferred<ReturnType<typeof detection>>(),bubble=deferred<{bubbles:never[]}>(),paddle=deferred<ReturnType<typeof ocrResult>>();
    const visionStarted=deferred<void>(),detectorStarted=deferred<void>(),paddleStarted=deferred<void>(),bubbleStarted=deferred<void>();
    getSession.mockImplementation(async()=>{await prepared.promise;return {provider:'cpu'};});
    mocks.detect.mockImplementation(()=>{detectorStarted.resolve();return detector.promise;});
    mocks.bubble.mockImplementation(()=>{bubbleStarted.resolve();return bubble.promise;});
    mocks.ocr.mockImplementation((_image:unknown,regions:TextRegion[],provider:string)=>{
      if(provider==='native_auto'){visionStarted.resolve();return vision.promise;}
      expect(regions).toEqual([detected[1]]);paddleStarted.resolve();return paddle.promise;
    });
    const task=start();await visionStarted.promise;expect(mocks.detect).not.toHaveBeenCalled();
    prepared.resolve();await detectorStarted.promise; // Vision remains unresolved here.
    detector.resolve(detection());await Promise.all([paddleStarted.promise,bubbleStarted.promise]);
    vision.resolve(ocrResult(native));paddle.resolve(ocrResult(vertical));
    let settled=false;void task.then(()=>{settled=true;});await Promise.resolve();await Promise.resolve();expect(settled).toBe(false);
    bubble.resolve({bubbles:[]});const result=await task;
    expect(result.stageRegions.ordered).toEqual([native[0],vertical[0]]);
    expect(result.stageRegions.detected.map(r=>r.box)).toEqual(detected.map(r=>r.box));
    expect(mocks.ocr.mock.calls.map(call=>call[2])).toEqual(['native_auto','paddleocr_v6_medium']);
  });
  it('keeps the serial A/B baseline geometrically identical and starts its vertical OCR only after bubbles',async()=>{
    const parallel=await start();const order:string[]=[];
    mocks.ocr.mockImplementation(async(_image:unknown,_regions:unknown,provider:string)=>{order.push(provider);return ocrResult(provider==='native_auto'?native:vertical);});
    mocks.detect.mockImplementation(async()=>{order.push('detect');return detection();});
    mocks.bubble.mockImplementation(async()=>{order.push('bubble');return {bubbles:[]};});
    const serial=await start(true);
    expect(order).toEqual(['native_auto','detect','bubble','paddleocr_v6_medium']);
    expect(serial.stageRegions).toEqual(parallel.stageRegions);
  });
  it('aborts and drains Vision if detection fails, without an unhandled branch rejection',async()=>{
    let aborted=false;
    mocks.ocr.mockImplementation((_a:unknown,_b:unknown,_c:unknown,_d:unknown,{signal}:{signal:AbortSignal})=>new Promise((_resolve,reject)=>{
      signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason);},{once:true});
    }));
    mocks.detect.mockRejectedValue(new Error('detector failed'));
    await expect(start()).rejects.toMatchObject({stage:'detect'});expect(aborted).toBe(true);expect(mocks.bubble).not.toHaveBeenCalled();
  });
  it('drains both OCR branches when the independent bubble branch fails',async()=>{
    const aborted:string[]=[];
    mocks.ocr.mockImplementation((_a:unknown,_b:unknown,provider:string,_d:unknown,{signal}:{signal:AbortSignal})=>new Promise((_resolve,reject)=>{
      signal.addEventListener('abort',()=>{aborted.push(provider);reject(signal.reason);},{once:true});
    }));
    mocks.bubble.mockRejectedValue(new Error('bubble failed'));
    await expect(start()).rejects.toMatchObject({stage:'bubble'});
    expect(aborted.sort()).toEqual(['native_auto','paddleocr_v6_medium']);
  });
  it('waits for an already-started detector to settle after cancellation and does not start successors',async()=>{
    const detector=deferred<ReturnType<typeof detection>>(),started=deferred<void>();
    mocks.detect.mockImplementation(()=>{started.resolve();return detector.promise;});
    const controller=new AbortController(),task=start(false,controller.signal),rejected=expect(task).rejects.toMatchObject({name:'AbortError'});
    await started.promise;controller.abort();detector.resolve(detection());await rejected;expect(mocks.bubble).not.toHaveBeenCalled();
  });
});
