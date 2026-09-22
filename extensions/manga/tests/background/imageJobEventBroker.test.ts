import { describe, expect, it, vi } from 'vitest';
import { ImageJobEventBroker } from '../../apps/extension/src/background/imageJobs/imageJobEventBroker';
import { createLocalExtensionPortPair } from '../../apps/extension/src/shared/localExtensionPort';
import { IMAGE_JOB_UPDATES_PORT } from '../../apps/extension/src/shared/imageJobEvents';

const imageUrl='https://images.test/1.png';
const generation={jobId:'image-1',imageUrl,generation:'generation-1'};
const frame=(sequence=1)=>({...generation,preview:{sequence,image:'iVBORw0KGgo=',contentType:'image/png' as const,translated:1,total:3}});
const done={id:generation.jobId,imageUrl,state:'completed' as const,cacheKey:'saved-cache',leaseId:'private-lease',workerId:'private-worker'};
const tick=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();};
function subscriber(broker:ImageJobEventBroker,url=imageUrl){
  const [page,background]=createLocalExtensionPortPair(IMAGE_JOB_UPDATES_PORT);const received:any[]=[];
  page.onMessage.addListener(message=>received.push(message));broker.attach(background);page.postMessage({type:'subscribe',imageUrls:[url]});return {page,received};
}

describe('image result notification broker',()=>{
  it('bounds all cached preview strings and retains visible frames before background frames',async()=>{
    const broker=new ImageJobEventBroker({previewByteLimit:48});subscriber(broker);await tick();
    broker.started(generation);broker.preview(frame(2));
    for(let i=0;i<30;i++){
      const other={jobId:'background-'+i,imageUrl:'https://images.test/'+i+'/page.png',generation:'g'};
      broker.started(other);broker.preview({...frame(),...other});
      expect(broker.getPreviewSnapshot().retainedBytes).toBeLessThanOrEqual(48);
    }
    const again=subscriber(broker);await tick();
    expect(again.received.some(x=>x.type==='image-preview'&&x.preview.sequence===2)).toBe(true);
    expect(broker.getPreviewSnapshot().count).toBe(2);
    broker.dispose();expect(broker.getPreviewSnapshot().retainedBytes).toBe(0);
  });
  it('does not replay out-of-order frames after their cached image is evicted',async()=>{
    const broker=new ImageJobEventBroker({previewByteLimit:0});const page=subscriber(broker);await tick();
    broker.started(generation);broker.preview(frame(5));broker.preview(frame(4));await tick();
    expect(page.received.filter(x=>x.type==='image-preview').map(x=>x.preview.sequence)).toEqual([5]);
    expect(broker.getPreviewSnapshot().count).toBe(0);broker.completed(done);await tick();
    expect(page.received.at(-1).type).toBe('job-completed');broker.dispose();
  });
  it('sends completed results immediately only to subscribers, without private lease fields',async()=>{
    const broker=new ImageJobEventBroker();const a=subscriber(broker),b=subscriber(broker,'https://images.test/other.png');await tick();
    broker.completed(done);await tick();
    expect(a.received).toEqual([{type:'job-completed',job:{id:done.id,imageUrl,state:'completed',cacheKey:done.cacheKey}}]);expect(b.received).toEqual([]);broker.dispose();
  });
  it('replays current start and preview after reconnect without giving the page job ownership',async()=>{
    const prioritize=vi.fn();const broker=new ImageJobEventBroker({onPrioritize:prioritize});const first=subscriber(broker);await tick();broker.started(generation);broker.preview(frame());first.page.disconnect();await tick();
    const second=subscriber(broker);await tick();expect(second.received.map(x=>x.type)).toEqual(['job-started','image-preview']);
    broker.completed(done);await tick();expect(second.received.at(-1).type).toBe('job-completed');expect(prioritize).toHaveBeenCalledWith([imageUrl]);broker.dispose();
  });
  it('rejects old generations, old frame sequences and frames after completion',async()=>{
    const broker=new ImageJobEventBroker();const a=subscriber(broker);await tick();broker.started(generation);broker.preview(frame(2));broker.preview(frame(1));
    broker.invalidated(generation);await tick();broker.started({...generation,generation:'generation-2'});broker.preview(frame(3));broker.preview({...frame(),generation:'generation-2'});broker.completed(done);broker.preview({...frame(4),generation:'generation-2'});await tick();
    expect(a.received.filter(x=>x.type==='image-preview').map(x=>[x.generation,x.preview.sequence])).toEqual([['generation-1',2],['generation-2',1]]);expect(a.received.at(-1).type).toBe('job-completed');broker.dispose();
  });
  it('keeps a successful preview until final handoff, but invalidates failures and OFF',async()=>{
    const broker=new ImageJobEventBroker();const a=subscriber(broker);await tick();broker.started(generation);broker.preview(frame());broker.invalidated(generation);broker.completed(done);await tick();
    expect(a.received.some(x=>x.type==='preview-invalidated')).toBe(false);
    broker.started({...generation,generation:'next'});broker.preview({...frame(),generation:'next'});broker.clearPreviews();await tick();
    expect(a.received.at(-1)).toEqual({type:'preview-invalidated',...generation,generation:'next'});broker.dispose();
  });
});
