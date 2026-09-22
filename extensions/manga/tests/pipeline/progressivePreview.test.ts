import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createCanvas,loadImage} from 'canvas';
import type {PipelineCanvas} from '../../packages/image-pipeline/src/runtime/platform';
import type {TextRegion} from '../../packages/image-pipeline/src/types';
import {nodePipelinePlatform as platform} from '../../benchmark/nodePipelinePlatform';
const mocks=vi.hoisted(()=>({refine:vi.fn(),typeset:vi.fn()}));
vi.mock('../../packages/image-pipeline/src/pipeline/maskRefinement',()=>({refineTextMask:mocks.refine}));
vi.mock('../../packages/image-pipeline/src/pipeline/typeset',()=>({drawTypeset:mocks.typeset}));
import {createProgressivePreview} from '../../packages/image-pipeline/src/pipeline/progressivePreview';
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(yes=>{resolve=yes;});return {promise,resolve};}
const regions:TextRegion[]=[
  {id:'cn',box:{x:10,y:10,width:20,height:15},sourceText:'原中文',translatedText:''},
  {id:'a',box:{x:55,y:10,width:20,height:15},sourceText:'HELLO',translatedText:''},
  {id:'b',box:{x:100,y:10,width:20,height:15},sourceText:'次の台詞',translatedText:''},
];
const a={...regions[1],translatedText:'你好'},b={...regions[2],translatedText:'下一句'},cn={...regions[0],translatedText:'原中文'};
const pixel=(canvas:PipelineCanvas,x:number,y:number)=>[...canvas.getContext('2d')!.getImageData(x,y,1,1).data];
function fixture(overrides:Partial<Parameters<typeof createProgressivePreview>[0]>={}){
  const original=createCanvas(140,50),context=original.getContext('2d');context.fillStyle='#ddd';context.fillRect(0,0,140,50);
  context.clearRect(0,0,3,3);context.fillStyle='rgba(80,100,120,0.5)';context.fillRect(0,0,3,3);
  context.fillStyle='black';for(const region of regions)context.fillRect(region.box.x,region.box.y,region.box.width,region.box.height);
  const repaired=createCanvas(140,50);repaired.getContext('2d').drawImage(original,0,0);repaired.getContext('2d').fillStyle='white';
  for(const region of regions)repaired.getContext('2d').fillRect(region.box.x,region.box.y,region.box.width,region.box.height);
  const controller=new AbortController(),emit=vi.fn(),suppressed=vi.fn();
  const preview=createProgressivePreview({original,detectionMask:createCanvas(140,50),regions,platform,targetLang:'zh-CHS',signal:controller.signal,emit,onSuppressed:suppressed,...overrides});
  return {preview,original,repaired,controller,emit,suppressed};
}
beforeEach(()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});vi.clearAllMocks();
  mocks.refine.mockImplementation((_canvas:PipelineCanvas,selected:TextRegion[])=>{
    const canvas=createCanvas(140,50),context=canvas.getContext('2d');context.fillStyle='white';for(const r of selected)context.fillRect(r.box.x,r.box.y,r.box.width,r.box.height);
    return {refinedMaskCanvas:canvas};
  });
  mocks.typeset.mockImplementation(async(base:PipelineCanvas,selected:TextRegion[])=>{
    const canvas=createCanvas(140,50),context=canvas.getContext('2d');context.drawImage(base as any,0,0);context.fillStyle='rgb(0,180,0)';
    for(const r of selected)context.fillRect(r.box.x+2,r.box.y+2,3,3);return {canvas,debugLog:null};
  });
});
afterEach(()=>vi.useRealTimers());
describe('coalesced progressive image preview',()=>{
  it('waits for erasing, uses canonical geometry, and preserves unreturned/unchanged text and alpha',async()=>{
    const f=fixture();f.preview.offer([cn,{...a,box:{x:0,y:0,width:140,height:50}}]);
    await vi.advanceTimersByTimeAsync(1000);expect(mocks.typeset).not.toHaveBeenCalled();
    f.preview.ready(f.repaired);await vi.advanceTimersByTimeAsync(0);expect(f.emit).toHaveBeenCalledOnce();
    const frame=f.emit.mock.calls[0][0];expect(frame).toMatchObject({sequence:1,contentType:'image/png',translated:2,total:3});
    const loaded=await loadImage(Buffer.from(frame.image,'base64')),canvas=createCanvas(140,50);canvas.getContext('2d').drawImage(loaded,0,0);
    expect([loaded.width,loaded.height]).toEqual([140,50]);expect(pixel(canvas,57,12)).toEqual([0,180,0,255]);
    expect(pixel(canvas,15,15)).toEqual(pixel(f.original,15,15));expect(pixel(canvas,105,15)).toEqual(pixel(f.original,105,15));expect(pixel(canvas,1,1)).toEqual(pixel(f.original,1,1));
    expect(mocks.typeset.mock.calls[0][1][0].box).toEqual(regions[1].box);await f.preview.stopAndDrain();
  });
  it('does not emit unchanged-only frames and coalesces complete updates at 200ms',async()=>{
    const f=fixture();f.preview.ready(f.repaired);f.preview.offer([cn]);await vi.advanceTimersByTimeAsync(0);expect(f.emit).not.toHaveBeenCalled();
    f.preview.offer([cn,a]);await vi.advanceTimersByTimeAsync(0);expect(f.emit).toHaveBeenCalledOnce();
    f.preview.offer([cn,a]);f.preview.offer([cn,a,b]);f.preview.offer([cn,{...a,translatedText:'你好呀'},b]);
    await vi.advanceTimersByTimeAsync(199);expect(f.emit).toHaveBeenCalledOnce();await vi.advanceTimersByTimeAsync(1);
    expect(f.emit).toHaveBeenCalledTimes(2);expect(mocks.typeset).toHaveBeenCalledTimes(2);
    expect(mocks.typeset.mock.calls[1][1].map((r:TextRegion)=>r.translatedText)).toEqual(['你好呀','下一句']);await f.preview.stopAndDrain();
  });
  it('serializes rendering and drops a superseded encoding before rendering the latest cumulative state',async()=>{
    const old=deferred<Blob>(),encode=vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(new Blob(['png'],{type:'image/png'}));
    const f=fixture({encode});f.preview.ready(f.repaired);f.preview.offer([a]);await vi.advanceTimersByTimeAsync(0);
    expect(encode).toHaveBeenCalledOnce();f.preview.offer([a,b]);await vi.advanceTimersByTimeAsync(300);expect(mocks.typeset).toHaveBeenCalledOnce();
    old.resolve(new Blob(['old']));await vi.advanceTimersByTimeAsync(0);expect(f.emit).toHaveBeenCalledOnce();
    expect(f.emit.mock.calls[0][0].translated).toBe(2);expect(mocks.typeset).toHaveBeenCalledTimes(2);await f.preview.stopAndDrain();
  });
  it('invalidates emissions immediately and bounds drain when final output overtakes an encoding',async()=>{
    const encoding=deferred<Blob>(),f=fixture({encode:()=>encoding.promise});f.preview.ready(f.repaired);f.preview.offer([a]);await vi.advanceTimersByTimeAsync(0);
    let drained=false;const closing=f.preview.stopAndDrain().then(()=>{drained=true;});
    await vi.advanceTimersByTimeAsync(499);expect(drained).toBe(false);await vi.advanceTimersByTimeAsync(1);await closing;
    encoding.resolve(new Blob(['late']));await vi.advanceTimersByTimeAsync(0);f.preview.offer([a,b]);await vi.advanceTimersByTimeAsync(1000);
    expect(f.emit).not.toHaveBeenCalled();expect(mocks.typeset).toHaveBeenCalledOnce();expect(f.original.width).toBe(140);
  });
  it('does not emit after cancellation/OFF even when the encode result arrives late',async()=>{
    const encoding=deferred<Blob>(),f=fixture({encode:()=>encoding.promise});f.preview.ready(f.repaired);f.preview.offer([a]);await vi.advanceTimersByTimeAsync(0);
    f.controller.abort();encoding.resolve(new Blob(['late']));await vi.advanceTimersByTimeAsync(500);await f.preview.stopAndDrain();
    expect(f.emit).not.toHaveBeenCalled();
  });
  it('supports a 2.7MiB frame and suppresses an over-8MiB frame without truncating or resizing',async()=>{
    const normal=fixture({encode:()=>new Blob([new Uint8Array(Math.ceil(2.7*1024*1024))],{type:'image/png'})});normal.preview.ready(normal.repaired);normal.preview.offer([a]);
    await vi.advanceTimersByTimeAsync(0);expect(normal.emit).toHaveBeenCalledOnce();expect(normal.emit.mock.calls[0][0].image.length).toBeGreaterThan(3.5*1024*1024);await normal.preview.stopAndDrain();
    const large=fixture({encode:()=>new Blob([new Uint8Array(8*1024*1024+1)],{type:'image/png'})});large.preview.ready(large.repaired);large.preview.offer([a]);await vi.advanceTimersByTimeAsync(0);
    expect(large.emit).not.toHaveBeenCalled();expect(large.suppressed).toHaveBeenCalledWith('size-limit');large.preview.offer([a,b]);await vi.advanceTimersByTimeAsync(500);await large.preview.stopAndDrain();
    expect(large.original.width).toBe(140);
  });
  it('treats a preview renderer failure as final-only degradation, without an unhandled rejection',async()=>{
    const f=fixture();mocks.typeset.mockRejectedValue(new Error('preview failed'));f.preview.ready(f.repaired);f.preview.offer([a]);await vi.advanceTimersByTimeAsync(0);
    expect(f.suppressed).toHaveBeenCalledWith('render-error');expect(f.emit).not.toHaveBeenCalled();await f.preview.stopAndDrain();
  });
});
