import assert from 'node:assert/strict';
import test from 'node:test';
import {ImageJobs} from './image-jobs.mjs';

function makeQueue(size){
  const queue=new ImageJobs({file:null,cache:{available:async()=>true},now:()=>20_000});
  queue.save=()=>assert.fail('a fresh snapshot must not write the queue');
  for(let i=0;i<size;i++){
    // Both ends are old. The same 50 middle entries win, even when an equal
    // timestamp appears later and thousands of newer-than-the-ends rows are added.
    const hot=(i>=50&&i<100)||i===size-51;
    const updatedAt=hot?19_000:i<50||i>=size-50?10_000:10_001+(i*37)%8000;
    const state=i===50?'running':i===51?'failed':i%4?'queued':'completed';
    const id='entry-'+i;
    queue.jobs.set(id,{
      id,imageUrl:'https://images.example/'+i+'.png',pageUrl:'https://reader.example/'+i,
      createdAt:Math.floor(i/3),updatedAt,state,stage:'stage '+i,
      ...(state==='running'?{leaseUntil:21_000,workerId:'private',leaseId:'private'}:{}),
      ...(state==='failed'?{error:'invalid image',recovery:{policy:'manual'}}:{}),
    });
  }
  return queue;
}

function measureWindow(queue,filter){
  // Measure only the synchronous production view. No timing assumption or
  // particular selection algorithm is required. A streaming implementation
  // can avoid native sorts altogether.
  let widest=0;
  const {sort,toSorted}=Array.prototype;
  const observe=original=>function(...args){
    widest=Math.max(widest,this.length);
    return Reflect.apply(original,this,args);
  };
  try{
    Array.prototype.sort=observe(sort);
    Array.prototype.toSorted=observe(toSorted);
    const value=queue.snapshotView(true,true,filter);
    return {value,widest};
  }finally{
    Array.prototype.sort=sort;
    Array.prototype.toSorted=toSorted;
  }
}

for(const [label,filter] of [
  ['recent jobs',{}],
  ['summary',{summary:true}],
  ['ID filter',{ids:['entry-57','entry-53']}],
  ['URL filter',{imageUrls:['https://images.example/57.png','https://images.example/53.png']}],
]){
  test(label+': extending the hidden backlog does not enlarge ordered sorts',async()=>{
    const small=makeQueue(2_000),large=makeQueue(20_000);
    const before=measureWindow(small,filter),after=measureWindow(large,filter);
    // The public read path must return exactly the measured view.
    assert.deepEqual(await large.snapshot(true,filter),after.value);
    assert.deepEqual(after.value.jobs,before.value.jobs);
    assert.ok(after.value.counts.queued>before.value.counts.queued);
    if(filter.summary){
      assert.deepEqual(after.value.jobs,[{state:'running',stage:'stage 50'}]);
    }else{
      const expected=filter.ids||filter.imageUrls?[53,57]:Array.from({length:50},(_,i)=>50+i);
      assert.deepEqual(after.value.jobs.map(job=>job.id),expected.map(i=>'entry-'+i));
    }
    assert.ok(after.widest<=before.widest,
      'sorting grew with hidden history ('+before.widest+' -> '+after.widest+') despite the same visible result');
  });
}
