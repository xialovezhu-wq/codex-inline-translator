import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,renameSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ImageJobs} from './image-jobs.mjs';

function setup(overrides={}){
  const dir=mkdtempSync(join(tmpdir(),'reader-jobs-'));let now=1000,online=true;
  const files=new Set(),cache={available:async()=>online,has:async key=>online&&files.has(key)};
  const options={file:join(dir,'jobs.json'),cache,now:()=>now,leaseMs:100,...overrides};
  return {queue:new ImageJobs(options),options,files,advance:n=>{now+=n;},online:value=>{online=value;},close:()=>rmSync(dir,{recursive:true,force:true})};
}
const input=n=>({imageUrl:`https://images.example/${n}.png`,pageUrl:`https://reader.example/page/${n}`});

test('clear entire queue removes first attempts and failures, preserves finished cache, and rejects late work',async()=>{
  const h=setup({concurrency:30});try{
    await h.queue.enqueue({items:[input('finished'),input('running'),input('failed'),input('waiting')]},true);
    const finished=(await h.queue.claim({workerId:'a'},true)).job;
    h.files.add('kept-image');await h.queue.complete({...finished,outcome:'translated',cacheKey:'kept-image'},true);
    const running=(await h.queue.claim({workerId:'b'},true)).job;
    const failed=(await h.queue.claim({workerId:'c'},true)).job;
    await h.queue.fail({...failed,error:'invalid image',retryable:false},true);
    const result=await h.queue.clearQueue({},true);
    assert.deepEqual([result.cleared,result.pending,result.running,result.failed],[3,1,1,1]);
    assert.deepEqual(result.snapshot.counts,{queued:0,running:0,completed:1,failed:0});
    assert.equal(h.files.has('kept-image'),true);
    assert.equal((await h.queue.complete({...running,outcome:'no-text'},true)).accepted,false);
    assert.equal((await h.queue.heartbeat({...running},true)).accepted,false);
    assert.equal((await h.queue.fail({...running,error:'timeout'},true)).accepted,false);
    const restored=new ImageJobs(h.options);
    const retry=await restored.enqueue({items:[input('running'),input('failed'),input('waiting')]},true);
    assert.equal(retry.accepted,0);assert.equal(retry.suppressed,3);
    assert.equal((await restored.retry({},true)).counts.queued,0);
    assert.equal((await restored.enqueue({items:[input('new-page')]},true)).accepted,1);
  }finally{h.close();}
});

test('whole-queue clearing is filtered and atomically persisted even while OFF or T9 is absent',async()=>{
  const h=setup();try{
    const registered=await h.queue.enqueue({items:[input('one'),input('two')]},true);
    const save=h.queue.save;h.queue.save=()=>{throw new Error('simulated disk failure');};
    await assert.rejects(h.queue.clearQueue({},true),/disk failure/);
    assert.equal(h.queue.jobs.size,2);assert.equal(h.queue.cleared.size,0);
    h.queue.save=save;h.online(false);
    const result=await h.queue.clearQueue({ids:[registered.jobs[0].id]},false);
    assert.equal(result.cleared,1);assert.equal(result.snapshot.counts.queued,1);
    await assert.rejects(h.queue.clearQueue({ids:'not-an-array'},false));
    assert.equal(h.queue.jobs.size,1);
  }finally{h.close();}
});

test('visited pages are durable descriptors and completing them does not require an open page',async()=>{
  const h=setup();try{
    const registered=await h.queue.enqueue({items:[input(1),input(2)]},true);assert.equal(registered.counts.queued,2);
    const first=(await h.queue.claim({workerId:'background'},true)).job;assert.ok(first);
    assert.equal((await h.queue.claim({workerId:'other'},true)).job,null);
    h.files.add('translated-1');assert.equal((await h.queue.complete({id:first.id,leaseId:first.leaseId,cacheKey:'translated-1',outcome:'translated'},true)).accepted,true);
    const restored=new ImageJobs(h.options);const status=await restored.snapshot(true);
    assert.equal(status.counts.completed,1);assert.equal(status.counts.queued,1);
    assert.equal((await restored.enqueue({items:[input(1)]},true)).jobs[0].state,'completed');
    assert.equal((await restored.snapshot(true)).total,2);
  }finally{h.close();}
});
test('recovery skips page checks for completed jobs but a new visit still respects exclusions',async()=>{
  const h=setup();try{
    const done=input('done'),pending=input('pending'),checked=[];
    await h.queue.enqueue({items:[done,input('translated'),pending]},true);
    const job=(await h.queue.claim({workerId:'worker'},true)).job;
    await h.queue.complete({...job,outcome:'no-text'},true);
    const translated=(await h.queue.claim({workerId:'worker'},true)).job;
    h.files.add('translated-image');
    await h.queue.complete({...translated,outcome:'translated',cacheKey:'translated-image'},true);
    const restored=new ImageJobs({...h.options,pageAllowed:url=>{checked.push(url);return false;}});
    const status=await restored.snapshot(true);
    assert.deepEqual(checked,[pending.pageUrl]);
    assert.equal(status.jobs.find(j=>j.id===job.id).state,'completed');
    assert.equal(status.jobs.find(j=>j.id===translated.id).state,'completed');
    assert.equal(status.jobs.find(j=>j.pageUrl===pending.pageUrl).stage,'此网页已设为不翻译');
    assert.equal((await restored.enqueue({items:[done]},true)).suppressed,1);
  }finally{h.close();}
});
test('revisiting a completed cache hit updates memory without rewriting the durable job file',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('cached-revisit')]},true);
    const active=(await h.queue.claim({workerId:'worker'},true)).job;
    h.files.add('cached-image');await h.queue.complete({...active,cacheKey:'cached-image',outcome:'translated'},true);
    let saves=0;const save=h.queue.save.bind(h.queue);h.queue.save=(...args)=>{saves++;return save(...args);};
    const previousLastSeen=h.queue.jobs.get(active.id).lastSeenAt;h.advance(25);
    const revisited=await h.queue.enqueue({items:[input('cached-revisit')]},true);
    assert.equal(revisited.jobs[0].state,'completed');assert.equal(saves,0);
    assert.equal(h.queue.jobs.get(active.id).lastSeenAt,previousLastSeen+25);
    const moved={...input('cached-revisit'),pageUrl:'https://reader.example/another-page'};
    await h.queue.enqueue({items:[moved]},true);assert.equal(saves,1);
    assert.equal(new ImageJobs(h.options).jobs.get(active.id).pageUrl,moved.pageUrl);
    const policyOnly={...moved,referrerPolicy:'no-referrer'};
    await h.queue.enqueue({items:[policyOnly]},true);
    assert.equal(new ImageJobs(h.options).jobs.get(active.id).referrerPolicy,policyOnly.referrerPolicy);
  }finally{h.close();}
});
test('unchanged heartbeats renew the live lease without persistence while stage changes persist',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('heartbeat')]},true);
    const active=(await h.queue.claim({workerId:'worker'},true)).job;
    let saves=0;const save=h.queue.save.bind(h.queue);h.queue.save=(...args)=>{saves++;return save(...args);};
    h.advance(50);assert.equal((await h.queue.heartbeat(active,true)).accepted,true);assert.equal(saves,0);
    h.advance(75);assert.equal((await h.queue.claim({workerId:'other'},true)).job,null);
    assert.equal((await h.queue.heartbeat({...active,stage:'正在识别文字'},true)).accepted,true);assert.equal(saves,1);
    assert.equal(JSON.parse(readFileSync(h.options.file,'utf8')).jobs[0].stage,'正在识别文字');
  }finally{h.close();}
});
test('pause preserves the queue and rejects late completion from the previous lease',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input(1)]},true);const first=(await h.queue.claim({workerId:'worker'},true)).job;
    await h.queue.pause();h.files.add('key');
    assert.equal((await h.queue.complete({...first,cacheKey:'key',outcome:'translated'},false)).accepted,false);
    assert.equal((await h.queue.claim({workerId:'worker'},false)).job,null);
    const resumed=(await h.queue.claim({workerId:'worker'},true)).job;assert.notEqual(resumed.leaseId,first.leaseId);
    assert.equal((await h.queue.complete({...first,cacheKey:'key',outcome:'translated'},true)).accepted,false);
    assert.equal((await h.queue.complete({...resumed,cacheKey:'key',outcome:'translated'},true)).accepted,true);
  }finally{h.close();}
});
test('lost workers and a restarted service resume unfinished pages without duplicating jobs',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input(1)]},true);const first=(await h.queue.claim({workerId:'old'},true)).job;
    h.advance(101);const second=(await h.queue.claim({workerId:'new'},true)).job;assert.notEqual(first.leaseId,second.leaseId);
    assert.equal((await h.queue.heartbeat(first,true)).accepted,false);
    const restarted=new ImageJobs(h.options);const third=(await restarted.claim({workerId:'restarted'},true)).job;
    assert.equal(third.id,first.id);assert.notEqual(third.leaseId,second.leaseId);
    assert.equal((await restarted.snapshot(true)).total,1);
  }finally{h.close();}
});
test('missing T9 waits without consuming a job and completion requires a saved translated image',async()=>{
  const h=setup();try{
    h.online(false);await h.queue.enqueue({items:[input(1)]},true);
    assert.equal((await h.queue.claim({workerId:'worker'},true)).job,null);
    h.online(true);const job=(await h.queue.claim({workerId:'worker'},true)).job;
    assert.equal((await h.queue.complete({...job,cacheKey:'absent',outcome:'translated'},true)).accepted,false);
    assert.equal((await h.queue.snapshot(true)).counts.queued,1);
  }finally{h.close();}
});
test('revisiting a cleared cache requeues, and repeated ordinary failures stop automatic retry',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input(1)]},true);let job=(await h.queue.claim({workerId:'w'},true)).job;
    h.files.add('key');await h.queue.complete({...job,cacheKey:'key',outcome:'translated'},true);h.files.delete('key');
    assert.equal((await h.queue.enqueue({items:[input(1)]},true)).jobs[0].state,'queued');
    for(let i=0;i<3;i++){job=(await h.queue.claim({workerId:'w'},true)).job;await h.queue.fail({...job,error:'unknown processing failure',retryable:true},true);h.advance(10000);}
    assert.equal((await h.queue.snapshot(true)).counts.failed,1);
    await h.queue.retry({},true);assert.equal((await h.queue.snapshot(true)).counts.queued,1);
  }finally{h.close();}
});
test('OFF refuses new admissions and URL validation rejects executable or local-file sources',async()=>{
  const h=setup();try{
    assert.equal((await h.queue.enqueue({items:[input(1)]},false)).accepted,0);assert.equal((await h.queue.snapshot(false)).total,0);
    await assert.rejects(h.queue.enqueue({items:[{imageUrl:'file:///private/image.png'}]},true));
    await assert.rejects(h.queue.enqueue({items:[{imageUrl:'javascript:alert(1)'}]},true));
  }finally{h.close();}
});
test('a legacy T9 hit bypasses a busy translation queue and survives restart',async()=>{
  const h=setup();try{
    const registered=await h.queue.enqueue({items:[input(1),input(2)]},true);
    const active=(await h.queue.claim({workerId:'busy'},true)).job;
    const cached=registered.jobs.find(job=>job.imageUrl===input(2).imageUrl);
    h.files.add('legacy-key');
    const linked=await h.queue.cacheLink({id:cached.id,imageUrl:cached.imageUrl,cacheKey:'legacy-key'},true);
    assert.equal(linked.linked,true);assert.equal(linked.job.state,'completed');assert.equal(linked.job.attempts,0);
    assert.equal((await h.queue.snapshot(true,{ids:[active.id]})).jobs[0].state,'running');
    const restarted=new ImageJobs(h.options);
    const revisited=(await restarted.enqueue({items:[input(2)]},true)).jobs[0];
    assert.equal(revisited.state,'completed');assert.equal(revisited.cacheKey,'legacy-key');assert.equal(revisited.attempts,0);
  }finally{h.close();}
});
for(const state of ['queued','failed'])test(`a rejected cache link leaves concurrent readers and restart on the ${state} job until retry`,async()=>{
  const h=setup();try{
    const job=(await h.queue.enqueue({items:[input('link-retry')]},true)).jobs[0];
    if(state==='failed'){
      const active=(await h.queue.claim({workerId:'worker'},true)).job;
      await h.queue.fail({...active,error:'invalid image'},true);
    }
    const before=await h.queue.snapshot(true);
    assert.equal(before.jobs[0].state,state);
    const link={id:job.id,imageUrl:job.imageUrl,cacheKey:'recovered'};
    h.files.add(link.cacheKey);h.advance(25);
    const save=h.queue.save.bind(h.queue);let duringSave;
    h.queue.save=()=>{duringSave=h.queue.snapshotView(true,true);throw new Error('disk full');};
    const [,concurrent]=await Promise.all([assert.rejects(h.queue.cacheLink(link,true),/disk full/),h.queue.snapshot(true)]);
    h.queue.save=save;
    assert.deepEqual(concurrent,before);
    assert.deepEqual(duringSave,before);
    assert.deepEqual(await new ImageJobs(h.options).snapshot(true),before);

    const [result,after]=await Promise.all([h.queue.cacheLink(link,true),h.queue.snapshot(true)]);
    assert.equal(result.linked,true);assert.equal(result.job.cacheKey,link.cacheKey);
    assert.equal(result.job.state,'completed');
    if(state==='failed')assert.equal(result.job.recovery.status,'completed');
    assert.deepEqual(after.jobs,[result.job]);
    assert.deepEqual(await new ImageJobs(h.options).snapshot(true),after);
    h.advance(25);h.queue.save=()=>{throw new Error('same key must not write again');};
    assert.deepEqual(await h.queue.cacheLink(link,true),result);
  }finally{h.close();}
});
test('a failed cache-key replacement keeps the saved key available to rotated hosts',async()=>{
  const h=setup();try{
    const source={...input('link-replace'),imageUrl:'https://i3.nhentai.net/galleries/10000000/8.webp'};
    const job=(await h.queue.enqueue({items:[source]},true)).jobs[0];
    const link={id:job.id,imageUrl:job.imageUrl,cacheKey:'old-key'};
    h.files.add(link.cacheKey);h.files.add('new-key');
    const original=await h.queue.cacheLink(link,true);
    const replacement={...link,cacheKey:'new-key'};
    // A directory in place of the temporary file rejects the real write, even as root.
    const blocked=h.options.file+'.tmp';mkdirSync(blocked);
    await assert.rejects(h.queue.cacheLink(replacement,true),{code:'EISDIR'});
    renameSync(blocked,blocked+'.aside');
    assert.deepEqual((await new ImageJobs(h.options).snapshot(true)).jobs,[original.job]);
    const alias={...source,imageUrl:source.imageUrl.replace('i3.','i7.')};
    const reused=(await h.queue.enqueue({items:[alias]},true)).jobs[0];
    assert.equal(reused.cacheKey,link.cacheKey);
    assert.deepEqual((await h.queue.snapshot(true,{ids:[job.id]})).jobs,[original.job]);
    const replaced=await h.queue.cacheLink(replacement,true);
    assert.equal(replaced.job.cacheKey,replacement.cacheKey);
    assert.deepEqual((await new ImageJobs(h.options).snapshot(true,{ids:[job.id]})).jobs,[replaced.job]);
  }finally{h.close();}
});
test('cache lookup does not mark missing, mismatched, paused or running jobs complete',async()=>{
  const h=setup();try{
    const job=(await h.queue.enqueue({items:[input(1)]},true)).jobs[0];
    const link={id:job.id,imageUrl:job.imageUrl,cacheKey:'key'};
    assert.equal((await h.queue.cacheLink(link,true)).linked,false);h.files.add('key');
    assert.equal((await h.queue.cacheLink({...link,imageUrl:input(2).imageUrl},true)).linked,false);
    assert.equal((await h.queue.cacheLink(link,false)).linked,false);
    h.online(false);assert.equal((await h.queue.cacheLink(link,true)).linked,false);h.online(true);
    const active=(await h.queue.claim({workerId:'active'},true)).job;
    assert.equal((await h.queue.cacheLink(link,true)).linked,false);
    assert.equal((await h.queue.heartbeat(active,true)).accepted,true);
  }finally{h.close();}
});
test('a rotated full-size CDN host reuses the saved page but other pages and formats do not',async()=>{
  const h=setup();try{
    const image={imageUrl:'https://i3.nhentai.net/galleries/10000000/4.webp',pageUrl:'https://reader.example/synthetic-fixtures/4'};
    const job=(await h.queue.enqueue({items:[image]},true)).jobs[0];h.files.add('page-4');
    await h.queue.cacheLink({id:job.id,imageUrl:job.imageUrl,cacheKey:'page-4'},true);
    const restarted=new ImageJobs(h.options);
    const rotated=(await restarted.enqueue({items:[{...image,imageUrl:image.imageUrl.replace('i3.','i7.')}]},true)).jobs[0];
    assert.equal(rotated.state,'completed');assert.equal(rotated.cacheKey,'page-4');assert.equal(rotated.attempts,0);
    for(const source of [image.imageUrl.replace('/4.webp','/5.webp'),image.imageUrl.replace('.webp','.jpg'),image.imageUrl.replace('i3.','t3.'),image.imageUrl+'?resize=400']){
      assert.equal((await restarted.enqueue({items:[{...image,imageUrl:source}]},true)).jobs[0].state,'queued');
    }
    h.files.delete('page-4');
    assert.equal((await restarted.enqueue({items:[image]},true)).jobs[0].state,'queued');
  }finally{h.close();}
});

test('explicit transient errors remain queued beyond three failures and success stops retrying',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('transient')]},true);
    const delays=[2000,4000,8000,16000,32000,60000,60000];
    for(let index=0;index<delays.length;index++){
      const active=(await h.queue.claim({workerId:'worker'},true)).job;assert.ok(active);
      const failed=await h.queue.fail({...active,error:'PipelineStageError: Failed to fetch',retryable:false},true);
      assert.equal(failed.job.state,'queued');assert.equal(failed.job.failures,index+1);
      assert.equal(failed.job.recovery.policy,'automatic');assert.equal(failed.job.retryAt-active.updatedAt,delays[index]);
      assert.equal(failed.job.recovery.nextRetryAt,failed.job.retryAt);assert.match(failed.job.stage,/自动重试/);
      assert.equal((await h.queue.claim({workerId:'early'},true)).job,null);
      h.advance(delays[index]);
    }
    const successful=(await h.queue.claim({workerId:'success'},true)).job;
    h.files.add('saved-neutral-image');const result=await h.queue.complete({...successful,cacheKey:'saved-neutral-image',outcome:'translated'},true);
    assert.equal(result.job.state,'completed');assert.equal(result.job.retryAt,0);assert.equal(result.job.recovery.status,'completed');
    h.advance(600000);assert.equal((await h.queue.claim({workerId:'later'},true)).job,null);
  }finally{h.close();}
});

test('rate limiting respects a minimum wait and explicit Retry-After across restart',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('rate')]},true);
    const active=(await h.queue.claim({workerId:'worker'},true)).job;
    const failed=await h.queue.fail({...active,error:'HTTP 429 Too Many Requests',retryable:false,retryAfterMs:95000},true);
    assert.equal(failed.job.retryAt-active.updatedAt,95000);
    const restarted=new ImageJobs(h.options);assert.equal((await restarted.snapshot(true)).jobs[0].retryAt,failed.job.retryAt);
    h.advance(94999);assert.equal((await restarted.claim({workerId:'early'},true)).job,null);
    h.advance(1);assert.ok((await restarted.claim({workerId:'due'},true)).job);
  }finally{h.close();}
});

test('a waiting retry needs only its recovery check and excluded pages consume no clock tick',async()=>{
  const excluded=input('excluded'),waiting=input('waiting'),checks=[];let blocked=false;
  const h=setup({pageAllowed:url=>{checks.push(url);return !blocked||url!==excluded.pageUrl;}});try{
    await h.queue.enqueue({items:[excluded,waiting]},true);
    const claim=async()=>(await h.queue.claim({workerId:'retry'},true)).job;
    const first=await claim();await h.queue.fail({...first,error:'ECONNRESET',retryAfterMs:95000},true);
    const second=await claim();
    const {job:retry}=await h.queue.fail({...second,error:'ECONNRESET',retryAfterMs:90000},true);
    checks.length=0;
    assert.equal(await claim(),null);
    assert.deepEqual(checks,[excluded.pageUrl,waiting.pageUrl]);
    blocked=true;assert.equal(await claim(),null);
    let time=retry.retryAt-1;h.queue.now=()=>time++;
    assert.equal(await claim(),null);
    assert.equal((await claim()).pageUrl,waiting.pageUrl);
  }finally{h.close();}
});

test('OFF and missing T9 pause recovery without consuming failures or abandoning queued retry time',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('paused')]},true);
    const active=(await h.queue.claim({workerId:'worker'},true)).job;
    const failed=await h.queue.fail({...active,error:'ECONNRESET',retryable:false},true);
    const due=failed.job.retryAt;
    await h.queue.pause();const off=(await h.queue.snapshot(false)).jobs[0];
    assert.equal(off.failures,1);assert.equal(off.retryAt,due);assert.equal(off.recovery.status,'paused');
    h.advance(5000);assert.equal((await h.queue.claim({workerId:'off'},false)).job,null);
    h.online(false);assert.equal((await h.queue.claim({workerId:'disk-offline'},true)).job,null);
    assert.equal((await h.queue.snapshot(true)).jobs[0].failures,1);
    h.online(true);const resumed=(await h.queue.claim({workerId:'resumed'},true)).job;
    h.online(false);await h.queue.fail({...resumed,error:'Failed to fetch',retryable:false},true);
    assert.equal((await h.queue.snapshot(true)).jobs[0].failures,1);
    h.online(true);const afterDisk=(await h.queue.claim({workerId:'after-disk'},true)).job;
    await h.queue.fail({...afterDisk,error:'network error',retryable:false},false);
    assert.equal((await h.queue.snapshot(false)).jobs[0].failures,1);
  }finally{h.close();}
});

test('explicit user cancellation waits for manual recovery while a stopped background worker can retry',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('cancel')]},true);
    let active=(await h.queue.claim({workerId:'worker'},true)).job;
    const cancelled=await h.queue.fail({...active,error:'TASK_CANCELLED: 已取消',retryable:true},true);
    assert.equal(cancelled.job.failures,0);assert.equal(cancelled.job.state,'failed');assert.equal(cancelled.job.recovery.reason,'user-cancelled');
    const restarted=new ImageJobs(h.options);await restarted.snapshot(true);
    h.advance(60000);assert.equal((await restarted.claim({workerId:'no-auto'},true)).job,null);
    await restarted.retry({ids:[active.id]},true);active=(await restarted.claim({workerId:'manual'},true)).job;
    const stopped=await restarted.fail({...active,error:'后台图片执行已停止',retryable:false},true);
    assert.equal(stopped.job.state,'queued');assert.equal(stopped.job.recovery.policy,'automatic');
  }finally{h.close();}
});

test('legacy failed records migrate only with explicit recoverable evidence and when enabled with T9',async()=>{
  for(const operation of ['snapshot','claim','recover']){
    const h=setup();try{
      const jobs=[
        {id:'recoverable',error:'翻译失败：Failed to fetch'},
        {id:'generic',error:'PIPELINE_STAGE_FAILED，未返回具体原因'},
        {id:'refusal',error:'模型拒绝翻译，安全策略'},
        {id:'auth',error:'HTTP 401 network error'},
        {id:'invalid',error:'unsupported image format'},
        {id:'duplicate',error:'文本区域编号重复'},
        {id:'ocr-generic',error:'OCR 未返回有效识别结果'},
      ].map((job,index)=>({...job,imageUrl:input(`legacy-${index}`).imageUrl,pageUrl:'https://reader.example/neutral',state:'failed',stage:'后台处理失败',createdAt:1000,updatedAt:1000,failures:3,attempts:3,retryAt:0}));
      writeFileSync(h.options.file,JSON.stringify({version:1,jobs}));
      const restored=new ImageJobs(h.options);
      await restored.snapshot(false);assert.equal(restored.jobs.get('recoverable').state,'failed');
      h.online(false);await restored.snapshot(true);assert.equal(restored.jobs.get('recoverable').state,'failed');h.online(true);
      if(operation==='claim')assert.equal((await restored.claim({workerId:'migration'},true)).job,null);
      else await restored[operation](true);
      assert.equal(restored.jobs.get('recoverable').state,'queued');assert.equal(restored.jobs.get('recoverable').retryAt,9000);
      for(const id of ['generic','refusal','auth','invalid','duplicate','ocr-generic'])assert.equal(restored.jobs.get(id).state,'failed');
      const reloaded=new ImageJobs(h.options);assert.equal(reloaded.jobs.get('recoverable').recovery.policy,'automatic');
      h.advance(8000);assert.equal((await reloaded.claim({workerId:'retry-due'},true)).job.id,'recoverable');
    }finally{h.close();}
  }
});

test('a new permanent classification cannot be remigrated from an incidental network phrase',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('auth-network')]},true);
    const active=(await h.queue.claim({workerId:'worker'},true)).job;
    await h.queue.fail({...active,error:'network error',status:401,retryable:true},true);
    const reloaded=new ImageJobs(h.options);await reloaded.snapshot(true);
    h.advance(60000);assert.equal((await reloaded.claim({workerId:'later'},true)).job,null);
    assert.equal((await reloaded.snapshot(true)).jobs[0].recovery.reason,'authentication');
  }finally{h.close();}
});

test('duplicate region IDs stop permanently even when a worker marks them retryable',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('duplicate-ids')]},true);
    const active=(await h.queue.claim({workerId:'worker'},true)).job;
    const failure=await h.queue.fail({...active,error:'文本区域编号重复',retryable:true},true);
    assert.equal(failure.job.state,'failed');assert.equal(failure.job.failures,1);assert.equal(failure.job.recovery.reason,'invalid-input');
    const reloaded=new ImageJobs(h.options);await reloaded.snapshot(true);
    h.advance(600000);assert.equal((await reloaded.claim({workerId:'later'},true)).job,null);
  }finally{h.close();}
});

test('image concurrency defaults to one and rejects limits outside one to thirty',()=>{
  const h=setup();try{
    assert.equal(h.queue.concurrency,1);
    for(const concurrency of [0,-1,31,1.5,NaN,Infinity,'30',null])assert.throws(()=>new ImageJobs({...h.options,concurrency}),/1–30/);
    assert.equal(new ImageJobs({...h.options,concurrency:30}).concurrency,30);
  }finally{h.close();}
});

test('thirty concurrent claims are unique and the thirty-first waits behind thirty running jobs',async()=>{
  const h=setup({concurrency:30});try{
    await h.queue.enqueue({items:Array.from({length:31},(_,index)=>input(`slots-${index}`))},true);
    const replies=await Promise.all(Array.from({length:31},(_,index)=>h.queue.claim({workerId:`worker-${index}`},true)));
    const issued=replies.flatMap(reply=>reply.job?[reply.job]:[]);
    assert.equal(issued.length,30);assert.equal(new Set(issued.map(job=>job.id)).size,30);assert.equal(new Set(issued.map(job=>job.leaseId)).size,30);
    const snapshot=await h.queue.snapshot(true);
    assert.equal(snapshot.concurrency,30);assert.equal(snapshot.counts.running,30);assert.equal(snapshot.counts.queued,1);
    assert.equal(snapshot.jobs.find(job=>job.state==='queued').position,30);
    assert.equal((await h.queue.claim({workerId:'excess'},true)).job,null);
    const all=await Promise.all(issued.map(job=>h.queue.complete({...job,outcome:'no-text'},true)));
    assert.ok(all.every(result=>result.accepted));
    const last=(await h.queue.claim({workerId:'last'},true)).job;assert.ok(last);assert.ok(!issued.some(job=>job.id===last.id));
  }finally{h.close();}
});

test('parallel complete, transient failure, and cancellation release only their own image slots',async()=>{
  const h=setup({concurrency:30,leaseMs:10000});try{
    await h.queue.enqueue({items:Array.from({length:32},(_,index)=>input(`isolated-${index}`))},true);
    const active=(await Promise.all(Array.from({length:30},(_,index)=>h.queue.claim({workerId:`worker-${index}`},true)))).map(reply=>reply.job);
    const outcomes=await Promise.all([
      h.queue.complete({...active[0],outcome:'no-text'},true),
      h.queue.fail({...active[1],error:'ECONNRESET',retryable:false},true),
      h.queue.fail({...active[2],error:'TASK_CANCELLED: 已取消',retryable:true},true),
      h.queue.heartbeat({...active[3],stage:'仍在处理自己的图片'},true),
    ]);
    assert.ok(outcomes.every(result=>result.accepted));
    const snapshot=await h.queue.snapshot(true);
    assert.deepEqual(snapshot.counts,{queued:3,running:27,completed:1,failed:1});
    assert.equal(snapshot.jobs.find(job=>job.id===active[2].id).failures,0);
    const next=(await Promise.all(Array.from({length:3},(_,index)=>h.queue.claim({workerId:`next-${index}`},true)))).flatMap(reply=>reply.job?[reply.job]:[]);
    assert.equal(next.length,2);assert.equal((await h.queue.snapshot(true)).counts.running,29);
    assert.equal((await h.queue.complete({...active[2],outcome:'no-text'},true)).accepted,false);
    assert.equal((await h.queue.fail({...active[3],leaseId:active[2].leaseId,error:'ECONNRESET'},true)).accepted,false);
    assert.equal((await h.queue.heartbeat(active[3],true)).accepted,true);
    h.advance(2000);const retried=(await h.queue.claim({workerId:'retry-due'},true)).job;
    assert.equal(retried.id,active[1].id);assert.notEqual(retried.leaseId,active[1].leaseId);
    assert.equal((await h.queue.snapshot(true)).counts.running,30);assert.equal((await h.queue.claim({workerId:'too-many'},true)).job,null);
  }finally{h.close();}
});

test('one expired lease is replaced without disturbing twenty-nine healthy image leases',async()=>{
  const h=setup({concurrency:30});try{
    await h.queue.enqueue({items:Array.from({length:31},(_,index)=>input(`leases-${index}`))},true);
    const active=(await Promise.all(Array.from({length:30},(_,index)=>h.queue.claim({workerId:`worker-${index}`},true)))).map(reply=>reply.job);
    h.advance(50);assert.ok((await Promise.all(active.slice(1).map(job=>h.queue.heartbeat(job,true)))).every(reply=>reply.accepted));
    h.advance(51);
    const claims=await Promise.all([h.queue.claim({workerId:'replacement'},true),h.queue.claim({workerId:'still-waiting'},true)]);
    assert.equal(claims[0].job.id,active[0].id);assert.notEqual(claims[0].job.leaseId,active[0].leaseId);assert.equal(claims[1].job,null);
    const stale=await Promise.all([
      h.queue.complete({...active[0],outcome:'no-text'},true),
      h.queue.fail({...active[0],error:'ECONNRESET'},true),
      h.queue.heartbeat(active[0],true),
    ]);
    assert.ok(stale.every(reply=>reply.accepted===false));
    assert.ok((await Promise.all(active.slice(1).map(job=>h.queue.heartbeat(job,true)))).every(reply=>reply.accepted));
    const snapshot=await h.queue.snapshot(true);assert.equal(snapshot.counts.running,30);assert.equal(snapshot.counts.queued,1);
  }finally{h.close();}
});

test('OFF and T9 loss pause all thirty slots, and restart reissues only fresh unique leases',async()=>{
  const h=setup({concurrency:30});try{
    await h.queue.enqueue({items:Array.from({length:31},(_,index)=>input(`pause-many-${index}`))},true);
    const active=(await Promise.all(Array.from({length:30},(_,index)=>h.queue.claim({workerId:`worker-${index}`},true)))).map(reply=>reply.job);
    await h.queue.pause();const off=await h.queue.snapshot(false);
    assert.equal(off.counts.running,0);assert.equal(off.counts.queued,31);assert.ok(off.jobs.every(job=>job.failures===0));
    assert.ok((await Promise.all(active.map(job=>h.queue.complete({...job,outcome:'no-text'},false)))).every(reply=>!reply.accepted));
    h.online(false);assert.equal((await h.queue.claim({workerId:'missing-disk'},true)).job,null);
    h.online(true);const running=(await Promise.all(Array.from({length:30},(_,index)=>h.queue.claim({workerId:`resumed-${index}`},true)))).map(reply=>reply.job);
    const restarted=new ImageJobs(h.options);
    const replacements=(await Promise.all(Array.from({length:31},(_,index)=>restarted.claim({workerId:`restarted-${index}`},true)))).flatMap(reply=>reply.job?[reply.job]:[]);
    assert.equal(replacements.length,30);assert.equal(new Set(replacements.map(job=>job.id)).size,30);
    assert.ok((await Promise.all(running.map(job=>restarted.complete({...job,outcome:'no-text'},true)))).every(reply=>!reply.accepted));
    assert.equal((await restarted.snapshot(true)).counts.running,30);
  }finally{h.close();}
});

async function mixedRetryQueue(h){
  await h.queue.enqueue({items:Array.from({length:5},(_,index)=>input(`clear-${index}`))},true);
  const active=(await Promise.all(Array.from({length:5},(_,index)=>h.queue.claim({workerId:`fixture-${index}`},true)))).map(reply=>reply.job);
  await h.queue.fail({...active[0],error:'文本区域编号重复',retryable:true},true);
  await h.queue.fail({...active[1],error:'ECONNRESET',retryAfterMs:95000,retryable:false},true);
  await h.queue.fail({...active[2],error:'ECONNRESET',retryable:false},true);
  await h.queue.complete({...active[4],outcome:'no-text'},true);
  const firstQueued=(await h.queue.enqueue({items:[input('clear-new')]},true)).jobs[0];
  h.advance(2000);const runningRetry=(await h.queue.claim({workerId:'retry'},true)).job;
  assert.equal(runningRetry.id,active[2].id);
  return {failed:active[0],queuedRetry:active[1],runningRetry,firstRunning:active[3],completed:active[4],firstQueued};
}

test('clear-retries removes only failed and retry work and revokes only the removed running lease',async()=>{
  const h=setup({concurrency:30,leaseMs:100000});try{
    const jobs=await mixedRetryQueue(h),normal=h.queue.jobs.get(jobs.firstRunning.id);
    const result=await h.queue.clearRetries({},true);
    assert.deepEqual({cleared:result.cleared,pending:result.pending,running:result.running,failed:result.failed},{cleared:3,pending:1,running:1,failed:1});
    assert.deepEqual(result.snapshot.counts,{queued:1,running:1,completed:1,failed:0});assert.equal(result.snapshot.clearedCount,3);
    assert.equal(h.queue.jobs.get(jobs.firstRunning.id),normal);assert.ok(h.queue.jobs.has(jobs.firstQueued.id));assert.ok(h.queue.jobs.has(jobs.completed.id));
    const stale=await Promise.all([
      h.queue.heartbeat(jobs.runningRetry,true),
      h.queue.complete({...jobs.runningRetry,outcome:'no-text'},true),
      h.queue.fail({...jobs.runningRetry,error:'ECONNRESET',retryable:false},true),
    ]);
    assert.ok(stale.every(reply=>reply.accepted===false));assert.equal((await h.queue.heartbeat(jobs.firstRunning,true)).accepted,true);
    const saved=JSON.parse(readFileSync(h.options.file,'utf8'));
    assert.equal(saved.jobs.length,3);assert.equal(saved.cleared.length,3);
    for(const descriptor of saved.cleared)assert.deepEqual(Object.keys(descriptor).sort(),['id','imageUrl','pageUrl','referrerPolicy','clearedAt'].sort());
  }finally{h.close();}
});

test('cleared URLs stay suppressed through enqueue, recovery, reload and default bulk retry',async()=>{
  const h=setup();try{
    const descriptor=input('suppressed'),registered=(await h.queue.enqueue({items:[descriptor]},true)).jobs[0];
    const active=(await h.queue.claim({workerId:'first'},true)).job;await h.queue.fail({...active,error:'ECONNRESET',retryable:false},true);
    assert.equal((await h.queue.clearRetries({},true)).cleared,1);
    const restarted=new ImageJobs(h.options);
    const suppressed=await restarted.enqueue({items:[descriptor,{...descriptor,imageUrl:descriptor.imageUrl+'#same-image'}]},true);
    assert.equal(suppressed.accepted,0);assert.equal(suppressed.suppressed,2);assert.deepEqual(suppressed.jobs,[]);
    await restarted.recover(true);await restarted.retry({},true);
    assert.equal((await restarted.snapshot(true)).total,0);assert.equal((await restarted.claim({workerId:'no-resurrection'},true)).job,null);
    const reloaded=new ImageJobs(h.options);assert.equal(reloaded.cleared.has(registered.id),true);assert.equal(reloaded.jobs.has(registered.id),false);
  }finally{h.close();}
});

test('only explicit manual retry restores the minimal cleared descriptor and creates a fresh lease',async()=>{
  const h=setup();try{
    const descriptor=input('manual-restore');await h.queue.enqueue({items:[descriptor]},true);
    const original=(await h.queue.claim({workerId:'original'},true)).job;await h.queue.fail({...original,error:'unsupported image',retryable:false},true);
    await h.queue.clearRetries({},true);const restored=new ImageJobs(h.options);
    const status=await restored.retry({ids:[original.id]},true);
    assert.equal(status.total,1);assert.equal(status.clearedCount,0);assert.equal(status.jobs[0].imageUrl,descriptor.imageUrl);assert.equal(status.jobs[0].pageUrl,descriptor.pageUrl);assert.equal(status.jobs[0].recovery.policy,'manual');
    const retry=(await restored.claim({workerId:'explicit-user-retry'},true)).job;
    assert.notEqual(retry.leaseId,original.leaseId);assert.equal((await restored.complete({...original,outcome:'no-text'},true)).accepted,false);
    const clearedAgain=await restored.clearRetries({},true);assert.equal(clearedAgain.running,1);assert.equal(clearedAgain.cleared,1);
  }finally{h.close();}
});

test('clearing is available while OFF or T9 is absent and never touches cached image data',async()=>{
  const h=setup({concurrency:30,leaseMs:100000});try{
    const jobs=await mixedRetryQueue(h);h.files.add('preserved-T9-key');h.online(false);
    h.queue.cache.has=async()=>{throw new Error('clearing must not inspect cached images');};
    h.queue.cache.clear=async()=>{throw new Error('clearing must not delete cached images');};
    const result=await h.queue.clearRetries({},false);
    assert.equal(result.cleared,3);assert.equal(result.snapshot.enabled,false);assert.equal(result.snapshot.available,false);assert.equal(result.snapshot.paused,true);
    assert.equal(h.queue.jobs.get(jobs.firstRunning.id).state,'running');assert.equal(h.queue.jobs.get(jobs.firstQueued.id).state,'queued');assert.equal(h.files.has('preserved-T9-key'),true);
  }finally{h.close();}
});

test('precise clear IDs cannot delete first attempts and invalid filters never become clear-all',async()=>{
  const h=setup({concurrency:30,leaseMs:100000});try{
    const jobs=await mixedRetryQueue(h);
    await assert.rejects(h.queue.clearRetries({ids:'not-an-array'},true),/编号列表无效/);
    assert.equal((await h.queue.clearRetries({ids:[]},true)).cleared,0);
    const result=await h.queue.clearRetries({ids:[jobs.failed.id,jobs.firstQueued.id,jobs.firstRunning.id,jobs.completed.id]},true);
    assert.equal(result.cleared,1);assert.equal(result.failed,1);assert.ok(h.queue.jobs.has(jobs.queuedRetry.id));assert.ok(h.queue.jobs.has(jobs.runningRetry.id));
    assert.ok(h.queue.jobs.has(jobs.firstRunning.id));assert.ok(h.queue.jobs.has(jobs.firstQueued.id));assert.ok(h.queue.jobs.has(jobs.completed.id));
  }finally{h.close();}
});

test('clear and manual restore publish tombstones and job changes only after durable save succeeds',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('save-failure')]},true);
    const original=(await h.queue.claim({workerId:'worker'},true)).job;await h.queue.fail({...original,error:'ECONNRESET'},true);
    const save=h.queue.save.bind(h.queue);h.queue.save=()=>{throw new Error('disk full');};
    await assert.rejects(h.queue.clearRetries({},true),/disk full/);
    assert.equal(h.queue.jobs.has(original.id),true);assert.equal(h.queue.cleared.size,0);
    h.queue.save=save;await h.queue.clearRetries({},true);
    h.queue.save=()=>{throw new Error('disk full');};
    await assert.rejects(h.queue.retry({ids:[original.id]},true),/disk full/);
    assert.equal(h.queue.jobs.has(original.id),false);assert.equal(h.queue.cleared.has(original.id),true);
    const restarted=new ImageJobs(h.options);assert.equal(restarted.cleared.has(original.id),true);assert.equal(restarted.jobs.has(original.id),false);
  }finally{h.close();}
});

test('concurrent clear and automatic enqueue cannot resurrect a retry or claim its stale lease',async()=>{
  const h=setup();try{
    const descriptor=input('clear-race');await h.queue.enqueue({items:[descriptor]},true);
    const original=(await h.queue.claim({workerId:'worker'},true)).job;await h.queue.fail({...original,error:'ECONNRESET'},true);h.advance(2000);
    const [claimed,cleared,enqueued,secondClear]=await Promise.all([
      h.queue.claim({workerId:'retry'},true),h.queue.clearRetries({},true),h.queue.enqueue({items:[descriptor]},true),h.queue.clearRetries({},true),
    ]);
    assert.equal(claimed.job.id,original.id);assert.equal(cleared.running,1);assert.equal(enqueued.accepted,0);assert.equal(enqueued.suppressed,1);assert.equal(secondClear.cleared,0);
    assert.equal((await h.queue.heartbeat(claimed.job,true)).accepted,false);assert.equal((await h.queue.snapshot(true)).total,0);
  }finally{h.close();}
});

test('cleared source suppression follows only known CDN aliases and preserves page, format and query identity',async()=>{
  const h=setup();try{
    const original={imageUrl:'https://i1.nhentai.net/galleries/20000000/2.webp',pageUrl:'https://reader.example/synthetic-fixtures/2'};
    await h.queue.enqueue({items:[original]},true);const active=(await h.queue.claim({workerId:'fixture'},true)).job;
    await h.queue.fail({...active,error:'unsupported image',retryable:false},true);await h.queue.clearRetries({},true);
    const restarted=new ImageJobs(h.options);
    const alias={...original,imageUrl:original.imageUrl.replace('i1.','i9.')};
    const suppressed=await restarted.enqueue({items:[alias]},true);assert.equal(suppressed.accepted,0);assert.equal(suppressed.suppressed,1);
    for(const imageUrl of [original.imageUrl.replace('/2.webp','/3.webp'),original.imageUrl.replace('.webp','.jpg'),original.imageUrl+'?resize=400',original.imageUrl.replace('i1.','t1.')]){
      assert.equal((await restarted.enqueue({items:[{...original,imageUrl}]},true)).accepted,1,imageUrl);
    }
    await restarted.retry({ids:[active.id]},true);assert.equal(restarted.clearedSources.size,0);
    assert.equal((await restarted.enqueue({items:[alias]},true)).accepted,1);
  }finally{h.close();}
});

test('explicit retry releases all cleared aliases of that source without folding unknown hostnames',async()=>{
  const h=setup({concurrency:3});try{
    const descriptors=[
      {imageUrl:'https://i1.nhentai.net/galleries/20000001/1.webp',pageUrl:'https://reader.example/synthetic-fixtures/1'},
      {imageUrl:'https://i2.nhentai.net/galleries/20000001/1.webp',pageUrl:'https://reader.example/synthetic-fixtures/1'},
      {imageUrl:'https://i1.images.example/galleries/20000001/1.webp',pageUrl:'https://reader.example/synthetic-fixtures/unknown'},
    ];
    await h.queue.enqueue({items:descriptors},true);
    const active=(await Promise.all(descriptors.map((_,index)=>h.queue.claim({workerId:`fixture-${index}`},true)))).map(reply=>reply.job);
    await Promise.all(active.map(job=>h.queue.fail({...job,error:'unsupported image',retryable:false},true)));
    await h.queue.clearRetries({},true);assert.equal(h.queue.cleared.size,3);assert.equal(h.queue.clearedSources.size,2);
    const unknownAlias={...descriptors[2],imageUrl:descriptors[2].imageUrl.replace('i1.','i2.')};
    assert.equal((await h.queue.enqueue({items:[unknownAlias]},true)).accepted,1);
    await h.queue.retry({ids:[active[0].id]},true);
    assert.equal(h.queue.cleared.has(active[0].id),false);assert.equal(h.queue.cleared.has(active[1].id),false);assert.equal(h.queue.cleared.has(active[2].id),true);
    const restarted=new ImageJobs(h.options);assert.equal(restarted.clearedSources.size,1);
    assert.equal((await restarted.enqueue({items:[descriptors[1]]},true)).accepted,1);
    assert.equal((await restarted.enqueue({items:[descriptors[2]]},true)).accepted,0);
  }finally{h.close();}
});

test('URL-scoped snapshots disclose only requested cleared URLs and preserve caller URL identity',async()=>{
  const h=setup({concurrency:2});try{
    const descriptors=[input('visible-cleared'),input('unrelated-cleared')];
    await h.queue.enqueue({items:descriptors},true);
    const active=(await Promise.all(descriptors.map((_,index)=>h.queue.claim({workerId:`fixture-${index}`},true)))).map(reply=>reply.job);
    await Promise.all(active.map(job=>h.queue.fail({...job,error:'unsupported image'},true)));await h.queue.clearRetries({},true);
    const requested=descriptors[0].imageUrl+'#reader-position';
    const snapshot=await h.queue.snapshot(true,{imageUrls:[requested,input('never-cleared').imageUrl,requested]});
    assert.deepEqual(snapshot.clearedImageUrls,[requested]);assert.deepEqual(snapshot.jobs,[]);
    assert.equal((await h.queue.snapshot(true)).clearedImageUrls,undefined);
    assert.equal((await h.queue.snapshot(true,{ids:[active[0].id]})).clearedImageUrls,undefined);
    assert.deepEqual((await h.queue.snapshot(true,{imageUrls:[]})).clearedImageUrls,[]);
  }finally{h.close();}
});

test('enqueue and URL-scoped snapshots report suppressed known aliases without leaking unrelated tombstones',async()=>{
  const h=setup();try{
    const original={imageUrl:'https://i1.nhentai.net/galleries/20000002/1.webp',pageUrl:'https://reader.example/synthetic-fixtures/1'};
    await h.queue.enqueue({items:[original]},true);const active=(await h.queue.claim({workerId:'fixture'},true)).job;
    await h.queue.fail({...active,error:'unsupported image'},true);await h.queue.clearRetries({},true);
    const alias={...original,imageUrl:original.imageUrl.replace('i1.','i8.')};
    const differentQuery={...alias,imageUrl:alias.imageUrl+'?resize=400'};
    const snapshot=await h.queue.snapshot(true,{imageUrls:[alias.imageUrl,differentQuery.imageUrl]});
    assert.deepEqual(snapshot.clearedImageUrls,[alias.imageUrl]);
    const enqueued=await h.queue.enqueue({items:[alias,differentQuery]},true);
    assert.equal(enqueued.suppressed,1);assert.equal(enqueued.accepted,1);assert.deepEqual(enqueued.clearedImageUrls,[alias.imageUrl]);
    assert.deepEqual(enqueued.jobs.map(job=>job.imageUrl),[differentQuery.imageUrl]);
  }finally{h.close();}
});

test('snapshot queue positions are global and remain stable when result filters change',async()=>{
  const h=setup({concurrency:2});try{
    await h.queue.enqueue({items:[input('first'),input('second'),input('third'),input('fourth')]},true);
    await h.queue.claim({workerId:'a'},true);await h.queue.claim({workerId:'b'},true);
    const all=await h.queue.snapshot(true);
    assert.deepEqual(all.counts,{queued:2,running:2,completed:0,failed:0});
    const third=all.jobs.find(job=>job.imageUrl===input('third').imageUrl),fourth=all.jobs.find(job=>job.imageUrl===input('fourth').imageUrl);
    assert.equal(third.position,2);assert.equal(fourth.position,3);
    const filtered=await h.queue.snapshot(true,{ids:[fourth.id]});
    assert.deepEqual(filtered.counts,all.counts);assert.deepEqual(filtered.jobs,[fourth]);
    assert.ok(all.jobs.every(job=>!('leaseId' in job)&&!('workerId' in job)&&!('leaseUntil' in job)));
  }finally{h.close();}
});

test('invalidated no-text OCR is rechecked only when revisited, and survives restart',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input('missed'),input('truly-empty')]},true);
    for(let i=0;i<2;i++){const job=(await h.queue.claim({workerId:'w'},true)).job;await h.queue.complete({...job,outcome:'no-text'},true);}
    const missed=[...h.queue.jobs.values()].find(j=>j.imageUrl===input('missed').imageUrl);
    missed.needsOcrRecheck=true;h.queue.save();
    const restored=new ImageJobs(h.options);
    assert.equal((await restored.snapshot(true)).counts.queued,0);
    assert.equal((await restored.enqueue({items:[input('truly-empty')]},true)).jobs[0].state,'completed');
    const result=await restored.enqueue({items:[input('missed')]},true);
    assert.equal(result.jobs[0].state,'queued');assert.equal(result.jobs[0].needsOcrRecheck,undefined);
    assert.match(result.jobs[0].stage,/重新识别/);
    const claimed=(await restored.claim({workerId:'fresh'},true)).job;
    h.files.add('accurate-result');await restored.complete({...claimed,outcome:'translated',cacheKey:'accurate-result'},true);
    assert.equal((await restored.enqueue({items:[input('missed')]},true)).jobs[0].outcome,'translated');
  }finally{h.close();}
});

test('settings summary keeps queue-wide counts and only the visible stage or error',async()=>{
  const h=setup({concurrency:3});try{
    const summary=(enabled=true)=>h.queue.snapshot(enabled,{summary:true});
    assert.deepEqual(await summary(),{enabled:true,available:true,counts:{queued:0,running:0,completed:0,failed:0},jobs:[]});
    await h.queue.enqueue({items:[input(1),input(2),input(3),input(4)]},true);
    const first=(await h.queue.claim({workerId:'a'},true)).job;
    const second=(await h.queue.claim({workerId:'b'},true)).job;
    const bad=(await h.queue.claim({workerId:'c'},true)).job;
    await h.queue.heartbeat({...first,stage:'first'},true);
    await h.queue.heartbeat({...second,stage:'second'},true);
    h.advance(1);
    await h.queue.fail({...bad,error:'invalid image'},true);
    // A newer failure does not take precedence over a running job. Tied jobs retain registration order.
    assert.deepEqual(await summary(),{
      enabled:true,available:true,counts:{queued:1,running:2,completed:0,failed:1},jobs:[{state:'running',stage:'first'}],
    });
    h.online(false);
    const offline=await summary();
    assert.deepEqual(offline,{enabled:true,available:false,counts:{queued:3,running:0,completed:0,failed:1},jobs:[{state:'failed',error:'invalid image'}]});
    assert.deepEqual(await summary(false),{...offline,enabled:false});
  }finally{h.close();}
});

test('settings summary only considers the newest 50 and never trims filtered status replies',async()=>{
  const h=setup();try{
    await h.queue.enqueue({items:[input(0)]},true);
    const active=(await h.queue.claim({workerId:'active'},true)).job;
    h.advance(1);
    await h.queue.enqueue({items:Array.from({length:50},(_,i)=>input(i+1))},true);
    const summary=await h.queue.snapshot(true,{summary:true});
    assert.equal(summary.counts.running,1);
    assert.deepEqual(summary.jobs,[]);
    assert.equal((await h.queue.snapshot(true)).jobs.length,50);
    for(const filter of [{ids:[active.id]},{imageUrls:[active.imageUrl]}]){
      const full=await h.queue.snapshot(true,filter);
      assert.equal(full.jobs[0].imageUrl,active.imageUrl);
      assert.deepEqual(await h.queue.snapshot(true,{...filter,summary:true}),full);
    }
    h.advance(1);
    await h.queue.heartbeat({...active,stage:'visible again'},true);
    assert.deepEqual((await h.queue.snapshot(true,{summary:true})).jobs,[{state:'running',stage:'visible again'}]);
  }finally{h.close();}
});

test('counts and summary snapshots skip position keys but preserve full filtered replies',async()=>{
  const h=setup({concurrency:2});try{
    await h.queue.enqueue({items:[input(1),input(2),input(3)]},true);
    const active=(await h.queue.claim({workerId:'a'},true)).job;
    const [,first,last]=h.queue.jobs.values();
    let keyReads=0;
    const key=first.id;
    Object.defineProperty(first,'id',{get(){keyReads++;return key;}});
    const counts={queued:2,running:1,completed:0,failed:0};
    assert.deepEqual(await h.queue.snapshot(true,{ids:[]}),{
      enabled:true,available:true,paused:false,concurrency:2,counts,total:3,clearedCount:0,jobs:[],
    });
    assert.deepEqual(await h.queue.snapshot(true,{summary:true}),{
      enabled:true,available:true,counts,jobs:[{state:'running',stage:active.stage}],
    });
    assert.equal(keyReads,0);
    const filtered=await h.queue.snapshot(true,{ids:[last.id],summary:true});
    assert.equal(filtered.jobs[0].position,2);
    assert.ok(keyReads>0);
    await assert.rejects(h.queue.snapshot(true,{ids:[],imageUrls:['file:///private'],summary:true}),/地址无效/);
    h.advance(101);
    assert.equal((await h.queue.snapshot(true,{ids:[]})).counts.queued,3);
    // A malformed persisted timestamp still fails the original queue ordering.
    first.createdAt={toString:null};
    await assert.rejects(h.queue.snapshot(true,{ids:[]}),TypeError);
    await assert.rejects(h.queue.snapshot(true,{summary:true}),TypeError);
  }finally{h.close();}
});
