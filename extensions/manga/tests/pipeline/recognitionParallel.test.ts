import {assert,beforeEach,describe,expect,it,vi} from 'vitest';
import {createCanvas} from 'canvas';
import { computeFullHorizontalTypeset } from '../../packages/image-pipeline/src/pipeline/typeset/horizontalLayout';
import type {PipelineConfig,TextRegion} from '../../packages/image-pipeline/src/types';
import type {ModelRuntime} from '@shinobu/model-runtime';
import {nodePipelinePlatform as platform} from '../../benchmark/nodePipelinePlatform';
const mocks=vi.hoisted(()=>({image:vi.fn(),canvas:vi.fn(),detect:vi.fn(),ocr:vi.fn(),bubble:vi.fn()}));
vi.mock('../../packages/image-pipeline/src/pipeline/image',()=>({fileToImage:mocks.image,imageToCanvas:mocks.canvas}));
vi.mock('../../packages/image-pipeline/src/pipeline/detect',()=>({detectTextRegionsWithMask:mocks.detect}));
vi.mock('../../packages/image-pipeline/src/pipeline/ocr',()=>({runOcr:mocks.ocr}));
vi.mock(import('../../packages/image-pipeline/src/pipeline/bubbleDetect'), async importOriginal => ({
  ...await importOriginal(),
  detectBubbles: mocks.bubble,
}));
vi.mock('../../packages/image-pipeline/src/pipeline/visualize',()=>({drawRegions:(canvas:unknown)=>canvas}));
vi.mock('../../packages/image-pipeline/src/pipeline/textlineMerge',()=>({mergeTextLines:(regions:unknown)=>regions}));
vi.mock('../../packages/image-pipeline/src/pipeline/readingOrder',()=>({sortRegionsForRender:(regions:unknown)=>regions}));
import {runPipeline} from '../../packages/image-pipeline/src/pipeline/orchestrator';
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
const detected:TextRegion[]=[{id:'h',box:{x:10,y:10,width:60,height:20},direction:'h',sourceText:'',translatedText:''},{id:'v',box:{x:100,y:10,width:20,height:80},direction:'v',sourceText:'',translatedText:''}];
const native = [
  { ...detected[0], id: 'native-h', sourceText: 'HELLO' },
  { ...detected[1], id: 'native-v', sourceText: 'wrong native column' },
  { ...detected[0], id: 'noise', sourceText: 'outside detection', box: { x: 10, y: 75, width: 40, height: 15 } },
];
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

describe('automatic dialogue geometry', () => {
  it('recovers a tall unlabelled column when Vision returns no text', async () => {
    const column = { ...detected[1], direction: undefined };
    mocks.detect.mockResolvedValueOnce({ ...detection(), regions: [column] });
    mocks.ocr.mockResolvedValueOnce(ocrResult([]));

    const page = await start();

    const supplemental = mocks.ocr.mock.calls.find(([, , engine]) => engine !== 'native_auto');
    expect(supplemental?.[1]).toMatchObject([{ box: column.box }]);
    expect(page.stageRegions.ordered).toMatchObject([{ box: column.box, sourceText: vertical[0].sourceText }]);
  });

  it('fits a Korean interjection with its dialogue without merging a neighboring bubble', async () => {
    const bubble = (x: number, width: number) => {
      const box = { x, y: 0, width, height: 100 };
      return { box, score: 1, mask: { ...box, data: new Uint8Array(width * box.height).fill(1) } };
    };
    const line = (id: string, sourceText: string, x: number, y: number, width: number): TextRegion =>
      ({ id, sourceText, translatedText: '', direction: 'h', box: { x, y, width, height: 20 } });
    const short = line('short', '아!', 38, 14, 20);
    const reply = line('reply', '기다려요', 6, 52, 96);
    const other = line('other', '왜?', 118, 42, 28);
    const upright: TextRegion = {
      id: 'column', sourceText: '縦', translatedText: '', direction: 'v',
      box: { x: 119, y: 66, width: 18, height: 32 },
    };
    const lines = [reply, other, short];
    mocks.detect.mockResolvedValueOnce({ ...detection(), regions: [...lines, upright] });
    mocks.bubble.mockResolvedValueOnce({ bubbles: [bubble(0, 110), bubble(114, 36)], actualProvider: 'cpu' });
    mocks.ocr.mockResolvedValueOnce(ocrResult(lines)).mockResolvedValueOnce(ocrResult([upright]));

    const { detectedRegions } = await start();

    expect(detectedRegions.map(r => r.sourceText).sort()).toEqual(['아!\n기다려요', '왜?', '縦'].sort());
    const dialogue = detectedRegions.find(r => r.sourceText.includes(short.sourceText));
    assert.isDefined(dialogue);
    expect(dialogue.box.width).toBeGreaterThanOrEqual(reply.box.width);
    expect(dialogue.box.height).toBeGreaterThanOrEqual(reply.box.y + reply.box.height - short.box.y);
    expect(dialogue.sourceLineGeometries?.map(g => g.box)).toEqual([short.box, reply.box]);
    const measureCtx = platform.createCanvas(1, 1).getContext('2d')!;
    // Fix the glyph metrics across machines, while using the production fitter.
    measureCtx.measureText = text => ({ width: [...text].length * Number(measureCtx.font.match(/([\d.]+)px/)?.[1]) });
    const shared = computeFullHorizontalTypeset({
      region: { ...dialogue, translatedText: '啊！\n等一下。' }, fontFamily: 'sans-serif', measureCtx,
    });
    assert.isNotNull(shared);
    // There is room for both lines without halving the interjection’s original height.
    expect(shared.fittedFontSize).toBeGreaterThan(short.box.height / 2);
    expect(shared.lines.every(row => row.width <= shared.contentWidth)).toBe(true);
    expect(shared.lines.map(row => row.text).join('')).toBe('啊！等一下。');
  });
});
