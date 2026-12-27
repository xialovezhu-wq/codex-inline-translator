import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {translateWithCache} from './translation-request.mjs';

const items=[{id:'first-long-region',text:'Wait here.'},{id:'second-long-region',text:'The train leaves at noon.'}];
const setup=overrides=>({items,settings:{model:'gpt-5.6-luna',effort:'low',serviceTier:'fast'},context:'comic',format:'text',signal:new AbortController().signal,cache:new Map(),persist:async()=>{},...overrides});
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
test('partial arrives before final completion and is not cached until final validation',async()=>{
  let finish;const final=new Promise(resolve=>{finish=resolve;});const partials=[];let saved=0;
  const options=setup({onPartial:item=>partials.push(item),persist:async()=>{saved++;},translate:async(_items,_settings,{onPartial})=>{onPartial({id:items[0].id,text:'在这里等。'});return final;}});
  const task=translateWithCache(options);await Promise.resolve();
  assert.equal(partials.length,1);assert.equal(options.cache.size,0);assert.equal(saved,0);
  finish([{id:items[0].id,text:'在这里等。'},{id:items[1].id,text:'火车中午出发。'}]);
  assert.deepEqual(await task,[{id:items[0].id,text:'在这里等。'},{id:items[1].id,text:'火车中午出发。'}]);
  assert.equal(saved,1);assert.equal(options.cache.size,2);assert.equal(partials.length,2);
});
test('a late failure or cancellation never commits partial translations',async()=>{
  for(const cancel of [false,true]){
    const controller=new AbortController();let saved=0;
    const options=setup({signal:controller.signal,onPartial:()=>{},persist:async()=>{saved++;},translate:async(_items,_settings,{onPartial})=>{onPartial({id:items[0].id,text:'在这里等。'});if(cancel)controller.abort();else throw new Error('model failed');return [{id:items[0].id,text:'在这里等。'},{id:items[1].id,text:'中午出发。'}];}});
    await assert.rejects(translateWithCache(options));assert.equal(options.cache.size,0);assert.equal(saved,0);
  }
});
test('cached text is delivered immediately without another model call',async()=>{
  const options=setup({translate:async()=>[{id:items[0].id,text:'在这里等。'},{id:items[1].id,text:'火车中午出发。'}]});
  await translateWithCache(options);const partials=[];
  const result=await translateWithCache({...options,onPartial:item=>partials.push(item),translate:async()=>{throw new Error('must not invoke model');}});
  assert.deepEqual(partials,result);
});
test('a mixed batch reads and writes the original v3 JSON-array cache keys',async()=>{
  const stored={model:'test',excludedPages:[{scope:'page',url:'https://example.test/読書'}]};
  const context='a"]\n\\🙂',format='html';
  const first={id:'one',text:'<i>"A",]</i>'},second={id:'two',text:'行\n\\\ud800'};
  const key=item=>createHash('sha256').update(JSON.stringify([3,stored,context,format,item.text])).digest('hex');
  const cache=new Map([[key(first),'甲']]);
  const options=setup({items:[first,second],settings:{...stored,enabled:true},context,format,cache,translate:async missing=>{
    assert.deepEqual(missing,[second]);
    return [{id:second.id,text:'乙'}];
  }});
  assert.deepEqual(await translateWithCache(options),[{id:'one',text:'甲'},{id:'two',text:'乙'}]);
  assert.deepEqual([...cache],[[key(first),'甲'],[key(second),'乙']]);
});
test('a preview cannot fill in a missing final translation or publish it to the cache',async()=>{
  const previews=[];
  let writes=0;
  const draft=[{id:items[0].id,text:'在这里等。'},{id:items[1].id,text:'火车中午出发。'}];
  const options=setup({onPartial:item=>previews.push(item),persist:async()=>{writes++;},
    translate:async(_items,_settings,{onPartial})=>{
      draft.forEach(onPartial);
      return [draft[1]];
    }});
  await assert.rejects(translateWithCache(options));
  assert.deepEqual(previews,draft);
  assert.equal(writes,0);
  assert.equal(options.cache.size,0);
});
test('invalid final IDs do not poison cache, and observer errors cannot fail valid translations',async()=>{
  const bad=setup({translate:async()=>[{id:items[0].id,text:'一'},{id:items[0].id,text:'二'}]});
  await assert.rejects(translateWithCache(bad));assert.equal(bad.cache.size,0);
  const valid=setup({onPartial:()=>{throw new Error('observer');},translate:async()=>[{id:items[0].id,text:'在这里等。'},{id:items[1].id,text:'中午出发。'}]});
  assert.equal((await translateWithCache(valid)).length,2);
});

test('disk failure leaves shared cache unchanged and the next request retries model and persistence',async()=>{
  const cache=new Map([['previous','旧缓存']]);let modelCalls=0,persistCalls=0;
  const output=[{id:items[0].id,text:'在这里等。'},{id:items[1].id,text:'火车中午出发。'}];
  const options=setup({cache,translate:async()=>{modelCalls++;return output;},persist:async candidate=>{
    persistCalls++;assert.notEqual(candidate,cache);assert.equal(candidate.size,3);
    assert.deepEqual([...cache],[['previous','旧缓存']]);
    if(persistCalls===1)throw new Error('disk full');
  }});
  await assert.rejects(translateWithCache(options),/disk full/);
  assert.deepEqual([...cache],[['previous','旧缓存']]);
  assert.deepEqual(await translateWithCache(options),output);
  assert.equal(modelCalls,2);assert.equal(persistCalls,2);assert.equal(cache.size,3);
});

test('concurrent model work remains parallel while serialized commits retain both updates',async()=>{
  const cache=new Map(),entered=deferred(),release=deferred(),secondTranslated=deferred(),snapshots=[],partials=[];
  let persisting=0,maxPersisting=0;
  const persist=async candidate=>{
    persisting++;maxPersisting=Math.max(maxPersisting,persisting);snapshots.push(new Map(candidate));
    if(snapshots.length===1){entered.resolve();await release.promise;}
    persisting--;
  };
  const makeOptions=(id,text)=>setup({cache,items:[{id,text:`Source ${id}`}],persist,onPartial:item=>partials.push(item),translate:async(_items,_settings,{onPartial})=>{
    onPartial({id,text});if(id==='b')secondTranslated.resolve();return [{id,text}];
  }});
  const first=translateWithCache(makeOptions('a','甲'));
  await entered.promise;
  const second=translateWithCache(makeOptions('b','乙'));
  await secondTranslated.promise;
  assert.deepEqual(partials,[{id:'a',text:'甲'},{id:'b',text:'乙'}]);
  assert.equal(cache.size,0);assert.equal(snapshots.length,1);
  release.resolve();await Promise.all([first,second]);
  assert.equal(maxPersisting,1);assert.deepEqual(snapshots.map(value=>value.size),[1,2]);
  assert.deepEqual([...snapshots[1].values()].sort(),['乙','甲'].sort());
  assert.deepEqual([...cache],[...snapshots[1]]);
});

test('a failed cache commit does not prevent an already queued translation from being saved',async()=>{
  const cache=new Map(),entered=deferred(),release=deferred(),translated=deferred();
  const first=translateWithCache(setup({cache,items:[items[0]],
    translate:async()=>[{id:items[0].id,text:'甲'}],
    persist:async()=>{entered.resolve();await release.promise;throw new Error('disk full');}
  }));
  const failed=assert.rejects(first,/disk full/);
  await entered.promise;
  let stored=new Map();
  const second=translateWithCache(setup({cache,items:[items[1]],
    translate:async()=>[{id:items[1].id,text:'乙'}],onPartial:translated.resolve,
    persist:async candidate=>{stored=new Map(candidate);}
  }));
  await translated.promise;
  release.resolve();
  await Promise.all([failed,second]);
  assert.deepEqual([...stored.values()],['乙']);
  assert.deepEqual([...cache],[...stored]);
});

test('a request cancelled while waiting for another commit never persists its candidate',async()=>{
  const cache=new Map(),entered=deferred(),release=deferred(),controller=new AbortController();let saves=0;
  const persist=async()=>{saves++;entered.resolve();await release.promise;};
  const makeOptions=(id,signal)=>setup({cache,items:[{id,text:`Source ${id}`}],signal,persist,translate:async()=>[{id,text:id==='a'?'甲':'乙'}]});
  const first=translateWithCache(makeOptions('a',undefined));await entered.promise;
  const second=translateWithCache(makeOptions('b',controller.signal));const rejected=assert.rejects(second,/取消/);
  await Promise.resolve();controller.abort();release.resolve();
  await first;await rejected;
  assert.equal(saves,1);assert.deepEqual([...cache.values()],['甲']);
});

test('a slow commit does not block a different cache instance',async()=>{
  const entered=deferred(),release=deferred();
  const first=setup({items:[items[0]],translate:async()=>[{id:items[0].id,text:'第一份'}],persist:async()=>{entered.resolve();await release.promise;}});
  const task=translateWithCache(first);await entered.promise;
  const second=setup({items:[items[1]],translate:async()=>[{id:items[1].id,text:'第二份'}]});
  assert.deepEqual(await translateWithCache(second),[{id:items[1].id,text:'第二份'}]);
  assert.equal(first.cache.size,0);assert.equal(second.cache.size,1);
  release.resolve();await task;
});

test('duplicate concurrent misses reuse only successful content writes when explicitly enabled',async()=>{
  for(const allowReuse of [false,true]){
    const cache=new Map(),writes=[];
    const request=(id,text)=>translateWithCache(setup({
      cache,items:[{id,text:'same source'}],...(allowReuse?{skipUnchangedWrites:true}:{}),
      translate:async()=>[{id,text}],
      persist:next=>{writes.push([...next.values()]);if(writes.length===1)throw new Error('disk full');},
    }));
    const tasks=['甲','甲','甲','乙'].map((text,i)=>request(String(i),text));
    await assert.rejects(tasks[0],/disk full/);
    assert.deepEqual(await Promise.all(tasks.slice(1)),[[{id:'1',text:'甲'}],[{id:'2',text:'甲'}],[{id:'3',text:'乙'}]]);
    assert.deepEqual(writes,allowReuse?[['甲'],['甲'],['乙']]:[['甲'],['甲'],['甲'],['乙']]);
    assert.deepEqual([...cache.values()],['乙']);
  }
});
