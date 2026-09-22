import test from 'node:test';
import assert from 'node:assert/strict';
import {TranslationQueue} from './translation-queue.mjs';

const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('two independent translations overlap while a third waits for a free slot',async()=>{
  const queue=new TranslationQueue(2),started=[],a=deferred(),b=deferred(),c=deferred();
  const jobs=[a,b,c].map((item,index)=>queue.enqueue(String(index),()=>{started.push(index);return item.promise;}));
  assert.deepEqual(started,[0,1]);assert.equal(queue.activeIds.size,2);
  b.resolve('second');await tick();assert.deepEqual(started,[0,1,2]);assert.equal(queue.activeIds.size,2);
  a.resolve('first');c.resolve('third');assert.deepEqual(await Promise.all(jobs),['first','second','third']);
  assert.equal(queue.controllers.size,0);assert.equal(queue.activeIds.size,0);
});

test('queued cancellation settles immediately and never starts the cancelled request',async()=>{
  const queue=new TranslationQueue(1),hold=deferred(),cancel=new AbortController();let started=false;
  const first=queue.enqueue('first',()=>hold.promise);
  const waiting=queue.enqueue('waiting',()=>{started=true;},cancel.signal);
  const rejected=assert.rejects(waiting,/已取消/);cancel.abort();await rejected;
  assert.equal(started,false);assert.equal(queue.controllers.has('waiting'),false);
  hold.resolve();await first;assert.equal(started,false);
});

test('late output from an aborted active request is rejected without affecting another slot',async()=>{
  const queue=new TranslationQueue(2),late=deferred(),other=deferred(),cancel=new AbortController();
  const first=queue.enqueue('first',()=>late.promise,cancel.signal);
  const second=queue.enqueue('second',()=>other.promise);
  const rejected=assert.rejects(first,/已取消/);cancel.abort();late.resolve('stale');await rejected;
  other.resolve('valid');assert.equal(await second,'valid');assert.equal(queue.controllers.size,0);
});

test('translation concurrency accepts thirty but rejects invalid or excessive limits',()=>{
  for(const concurrency of [0,-1,31,1.5,NaN,Infinity,'30',null])assert.throws(()=>new TranslationQueue(concurrency),/Invalid concurrency/);
  assert.equal(new TranslationQueue(30).concurrency,30);
});

test('thirty cloud slots bound simultaneous work and isolate running and queued cancellation',async()=>{
  const queue=new TranslationQueue(30),gates=Array.from({length:33},deferred),started=[],controllers=Array.from({length:33},()=>new AbortController());
  let maximum=0;
  const tasks=gates.map((gate,index)=>queue.enqueue(`translation-${index}`,()=>{started.push(index);maximum=Math.max(maximum,queue.activeIds.size);return gate.promise;},controllers[index].signal));
  const settled=Promise.allSettled(tasks);
  assert.deepEqual(started,Array.from({length:30},(_,index)=>index));assert.equal(queue.activeIds.size,30);assert.equal(queue.pending.length,3);
  controllers[32].abort();controllers[0].abort();gates[0].resolve('stale');gates[1].reject(new Error('temporary failure'));
  await tick();
  assert.equal(queue.activeIds.size,30);assert.equal(queue.pending.length,0);assert.ok(started.includes(30));assert.ok(started.includes(31));assert.ok(!started.includes(32));
  for(let index=2;index<32;index++)gates[index].resolve(`result-${index}`);
  const results=await settled;
  assert.equal(maximum,30);assert.equal(results[0].status,'rejected');assert.equal(results[1].status,'rejected');assert.equal(results[32].status,'rejected');
  assert.ok(results.slice(2,32).every(result=>result.status==='fulfilled'));
  assert.equal(queue.controllers.size,0);assert.equal(queue.activeIds.size,0);
});
