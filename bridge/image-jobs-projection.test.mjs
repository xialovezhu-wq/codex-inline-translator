import assert from 'node:assert/strict';
import test from 'node:test';
import {ImageJobs} from './image-jobs.mjs';

function setup(){
  let now=1000,available=true,excluded;
  const queue=new ImageJobs({
    file:null,cache:{available:async()=>available},now:()=>now,leaseMs:100,
    pageAllowed:url=>url!==excluded,
  });
  // Exercise the actual mutation and recovery paths without a durable queue.
  queue.save=()=>{};
  const enqueue=async(start,count)=>(await queue.enqueue({items:Array.from({length:count},(_,i)=>({
    imageUrl:'https://images.example/'+(start+i)+'.png',pageUrl:'https://reader.example/'+(start+i),
  }))},true)).jobs;
  return {queue,enqueue,advance:ms=>{now+=ms;},online:value=>{available=value;},exclude:url=>{excluded=url;}};
}

function guardPositionKey(queue,descriptor){
  // Hidden jobs still contribute to global ranks, but need no position key of their own.
  Object.defineProperty(queue.jobs.get(descriptor.id),'id',{get(){assert.fail('built a position key for an unreturned job');}});
}

test('the recent window ranks visible jobs without building position keys for older entries',async()=>{
  const h=setup();
  const [,hidden]=await h.enqueue(0,2);
  await h.queue.claim({workerId:'worker'},true);
  h.advance(1);
  const newer=await h.enqueue(2,53);
  guardPositionKey(h.queue,hidden);
  const result=await h.queue.snapshot(true);
  assert.deepEqual(result.counts,{queued:54,running:1,completed:0,failed:0});
  assert.deepEqual(result.jobs.map(j=>[j.id,j.position]),newer.slice(0,50).map((j,i)=>[j.id,i+2]));
  assert.equal(result.total,55);
});

test('URL polling ranks matches globally and does not build position keys for unrelated jobs',async()=>{
  const h=setup();
  const [first,hidden,last]=await h.enqueue(0,3);
  await h.queue.claim({workerId:'worker'},true);
  guardPositionKey(h.queue,hidden);
  const result=await h.queue.snapshot(true,{imageUrls:[last.imageUrl+'#a',first.imageUrl,last.imageUrl],summary:true});
  assert.deepEqual(result.jobs.map(j=>[j.id,j.position]),[[first.id,0],[last.id,2]]);
  assert.deepEqual(result.clearedImageUrls,[]);
  assert.ok(result.jobs.every(job=>!('leaseId' in job)&&!('workerId' in job)&&!('leaseUntil' in job)));
  const miss=await h.queue.snapshot(true,{imageUrls:['https://images.example/absent']});
  assert.deepEqual(miss.jobs,[]);
  assert.deepEqual(miss.counts,result.counts);
  await assert.rejects(h.queue.snapshot(true,{imageUrls:['file:///invalid']}),/地址无效/);
});

test('ID and URL filters intersect in registration order without truncating, even with summary requested',async()=>{
  const h=setup(),entries=await h.enqueue(0,57);
  const ids=[...entries.slice(1).reverse().map(j=>j.id),entries[2].id,'missing'];
  const imageUrls=entries.slice(0,-1).reverse().map(j=>j.imageUrl);
  const result=await h.queue.snapshot(true,{ids,imageUrls,summary:true});
  assert.deepEqual(result.jobs.map(j=>[j.id,j.position]),entries.slice(1,-1).map((j,i)=>[j.id,i+1]));
  assert.deepEqual((await h.queue.snapshot(true,{ids:[],imageUrls})).jobs,[]);
  await assert.rejects(h.queue.snapshot(true,{ids:[],imageUrls:['file:///invalid']}),/地址无效/);
});

test('clock reversals and ties preserve stable global positions independently of display order',async()=>{
  const h=setup();
  const [a,b]=await h.enqueue(0,2);
  h.advance(-20);
  const [c,d]=await h.enqueue(2,2);
  const order=async filter=>(await h.queue.snapshot(true,filter)).jobs.map(j=>[j.id,j.position]);
  assert.deepEqual(await order(),[[a.id,2],[b.id,3],[c.id,0],[d.id,1]]);
  assert.deepEqual(await order({ids:[d.id,a.id]}),[[a.id,2],[d.id,1]]);
  h.queue.jobs.get(a.id).createdAt='999';
  assert.deepEqual(await order({imageUrls:[b.imageUrl]}),[[b.id,3]]);
  h.queue.jobs.get(a.id).createdAt={toString:null};
  // Queue ordering errors still precede URL validation, even with no matching rows.
  await assert.rejects(order({imageUrls:['file:///invalid']}),TypeError);
  await assert.rejects(order({ids:['missing']}),TypeError);
});

test('recent and summary windows keep middle updates and the earliest ties at the cutoff',async()=>{
  const h=setup(),first=await h.enqueue(0,50);
  h.advance(7);
  const middle=await h.enqueue(50,3);
  h.advance(-7);
  const last=await h.enqueue(53,50);
  const result=await h.queue.snapshot(true);
  assert.deepEqual(result.jobs.map(j=>j.id),[...middle,...first.slice(0,47)].map(j=>j.id));
  assert.deepEqual(result.jobs.slice(0,3).map(j=>j.position),[100,101,102]);
  const active=(await h.queue.claim({workerId:'worker'},true)).job;
  assert.equal(active.id,first[0].id);
  assert.deepEqual((await h.queue.snapshot(true,{summary:true})).jobs,[{state:'running',stage:active.stage}]);
  // A non-numeric persisted update needs the original comparator, even outside the window.
  const old=h.queue.jobs.get(last.at(-1).id);
  old.updatedAt='1008';
  assert.equal((await h.queue.snapshot(true)).jobs[0].id,old.id);
  old.updatedAt={toString:null};
  await assert.rejects(h.queue.snapshot(true),TypeError);
  await assert.rejects(h.queue.snapshot(true,{summary:true}),TypeError);
  old.updatedAt=1000;
  h.queue.jobs.get(middle[1].id).updatedAt={toString:null};
  await assert.rejects(h.queue.snapshot(true),TypeError);
  assert.equal((await h.queue.snapshot(true,{ids:[active.id]})).jobs[0].state,'running');
});

test('repeated status reads reflect lease expiry, exclusions, availability and recovery immediately',async()=>{
  const h=setup(),[a,b]=await h.enqueue(0,2);
  const active=(await h.queue.claim({workerId:'worker'},true)).job;
  const filter={ids:[b.id,a.id]};
  const read=()=>h.queue.snapshot(true,filter);
  const first=await read();
  assert.equal(first.jobs[0].state,'running');
  await h.queue.heartbeat({...active,stage:'new stage'},true);
  assert.equal((await read()).jobs[0].stage,'new stage');
  h.advance(101);
  assert.deepEqual((await read()).jobs.map(j=>[j.state,j.position]),[['queued',0],['queued',1]]);
  assert.equal(first.jobs[0].state,'running');
  h.exclude(a.pageUrl);
  assert.equal((await read()).jobs[0].stage,'此网页已设为不翻译');
  h.online(false);
  const offline=await read();
  assert.equal(offline.paused,true);
  assert.equal(offline.jobs[1].stage,'等待 T9 数据盘连接');
  h.online(true);h.exclude(undefined);
  assert.equal((await read()).jobs[0].stage,'等待后台恢复');
  assert.equal((await h.queue.snapshot(false,filter)).jobs[0].stage,'自动翻译已暂停');
  assert.equal((await read()).paused,false);
});
