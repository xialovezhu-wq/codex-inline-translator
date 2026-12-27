import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {CodexClient,DEFAULTS} from './codex.mjs';
import {translateWithCache} from './translation-request.mjs';

// No CLI, authentication, filesystem changes, or upstream calls in these tests.
function fakeClient({deferStart=false}={}){
  const client=new CodexClient({cwd:'/isolated-translation-test'});
  client.calls=[];client.started=[];client.waitingStarts=new Map();client.frames=[];
  client.ensure=async()=>client;
  client.models=async()=>[{model:DEFAULTS.model,supportedReasoningEfforts:[{reasoningEffort:'low'}],serviceTiers:[{id:'priority'}]}];
  client.proc={stdin:{writable:true,write:frame=>client.frames.push(JSON.parse(frame))}};
  let nextThread=0;
  client.request=async(method,params)=>{
    client.calls.push({method,params});
    if(method==='account/read')return {account:{type:'chatgpt',planType:'pro'}};
    if(method==='thread/start')return {thread:{id:`thread-${++nextThread}`,ephemeral:true},model:params.model,reasoningEffort:'low',serviceTier:'priority'};
    if(method==='turn/start'){
      const result={turn:{id:`turn-${params.threadId}`}};
      client.started.push(params);
      if(deferStart)return new Promise(resolve=>client.waitingStarts.set(params.threadId,()=>resolve(result)));
      return result;
    }
    return {};
  };
  return client;
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const source=(prefix='image')=>[{id:`${prefix}-a`,text:'First'},{id:`${prefix}-b`,text:'Second'}];
const json=(first='第一句',second='第二句')=>JSON.stringify({translations:[{id:'0',text:first},{id:'1',text:second}]});
function delta(client,threadId,text,itemId='answer',extra={}){
  client.receive({method:'item/agentMessage/delta',params:{threadId,turnId:`turn-${threadId}`,itemId,delta:text,...extra}});
}
function completed(client,threadId,{text,status='completed'}={}){
  if(text!==undefined)client.receive({method:'item/completed',params:{threadId,item:{id:'answer',type:'agentMessage',text,phase:'final_answer'}}});
  client.receive({method:'turn/completed',params:{threadId,turn:{id:`turn-${threadId}`,status}}});
}

test('closed bubbles stream before the turn completes and final result keeps the original contract',async()=>{
  const client=fakeClient(),seen=[],items=source();
  const task=client.translate(items,DEFAULTS,{onPartial:value=>seen.push(value)});
  await tick();
  const thread=client.started[0].threadId;
  delta(client,thread,'{"translations":[{"id":"0","text":"第一句"}');
  assert.deepEqual(seen,[{id:'image-a',text:'第一句'}]);
  assert.equal(client.turns.get(thread).settled,false);
  delta(client,thread,',{"id":"1","text":"第二句"}]}');
  completed(client,thread);
  assert.deepEqual(await task,[{id:'image-a',text:'第一句'},{id:'image-b',text:'第二句'}]);
  assert.equal(seen.length,2);
  assert.equal(client.calls.find(call=>call.method==='thread/start').params.ephemeral,true);
  const turn=client.started[0];
  assert.equal(turn.model,'gpt-5.6-luna');assert.equal(turn.effort,'low');assert.equal(turn.serviceTier,'priority');
  assert.deepEqual(JSON.parse(turn.input[0].text).items,[{id:'0',text:'First'},{id:'1',text:'Second'}]);
});

test('two concurrent turns cannot mix parsers, short IDs, or late foreign turn events',async()=>{
  const client=fakeClient(),first=[],second=[];
  const a=client.translate(source('page-one'),DEFAULTS,{onPartial:value=>first.push(value)});
  const b=client.translate(source('page-two'),DEFAULTS,{onPartial:value=>second.push(value)});
  await tick();
  const [one,two]=client.started.map(value=>value.threadId);
  delta(client,one,'{"translations":[{"id":"0","text":"甲');
  delta(client,two,'{"translations":[{"id":"0","text":"乙"}');
  delta(client,one,'干扰', 'answer',{turnId:'unrelated-turn'});
  delta(client,one,'"},{"id":"1","text":"甲二"}]}');
  delta(client,two,',{"id":"1","text":"乙二"}]}');
  completed(client,two);completed(client,one);
  assert.deepEqual(await a,[{id:'page-one-a',text:'甲'},{id:'page-one-b',text:'甲二'}]);
  assert.deepEqual(await b,[{id:'page-two-a',text:'乙'},{id:'page-two-b',text:'乙二'}]);
  assert.deepEqual(first,await a);assert.deepEqual(second,await b);
});

test('reasoning and commentary events are not emitted as translated bubbles',async()=>{
  const client=fakeClient(),seen=[];
  const task=client.translate(source(),DEFAULTS,{onPartial:value=>seen.push(value)});
  await tick();const thread=client.started[0].threadId;
  client.receive({method:'item/reasoning/textDelta',params:{threadId:thread,delta:json('推理','推理')}});
  client.receive({method:'item/reasoning/summaryTextDelta',params:{threadId:thread,delta:json('推理','推理')}});
  client.receive({method:'item/started',params:{threadId:thread,item:{id:'comment',type:'agentMessage',phase:'commentary'}}});
  delta(client,thread,json('说明','说明'),'comment');
  assert.deepEqual(seen,[]);
  client.receive({method:'item/started',params:{threadId:thread,item:{id:'answer',type:'agentMessage',phase:'final_answer'}}});
  delta(client,thread,json());completed(client,thread,{text:json()});
  assert.deepEqual(seen,await task);
});

test('RPC line decoding preserves UTF-8 split at every byte',async()=>{
  const client=fakeClient(),seen=[],pipe=new PassThrough(),reader=createInterface({input:pipe});
  reader.on('line',line=>client.receive(JSON.parse(line)));
  const task=client.translate(source(),DEFAULTS,{onPartial:value=>seen.push(value)});
  await tick();const thread=client.started[0].threadId;
  const text=json('日本語→中文🙂','한국어 "引号" 与 \\');
  const frame=Buffer.from(JSON.stringify({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'answer',delta:text}})+'\n');
  for(const byte of frame)pipe.write(Buffer.from([byte]));
  assert.deepEqual(seen,[{id:'image-a',text:'日本語→中文🙂'},{id:'image-b',text:'한국어 "引号" 与 \\'}]);
  pipe.end();completed(client,thread);
  assert.deepEqual(await task,seen);reader.close();
});

test('cancel during an observer stops subsequent same-chunk and late partials',async()=>{
  const client=fakeClient(),seen=[],controller=new AbortController();
  const task=client.translate(source(),DEFAULTS,{signal:controller.signal,onPartial:value=>{seen.push(value);controller.abort();}});
  const rejected=assert.rejects(task,/取消/);
  await tick();const thread=client.started[0].threadId;
  delta(client,thread,json());delta(client,thread,json('迟到','迟到'));completed(client,thread);
  await rejected;
  assert.deepEqual(seen,[{id:'image-a',text:'第一句'}]);
  assert.ok(client.calls.some(call=>call.method==='turn/interrupt'));
});

test('cancellation while turn/start is pending suppresses previews and interrupts after the reply',async()=>{
  const client=fakeClient({deferStart:true}),seen=[],controller=new AbortController();
  const task=client.translate(source(),DEFAULTS,{signal:controller.signal,onPartial:value=>seen.push(value)});
  const rejected=assert.rejects(task,/取消/);
  await tick();const thread=client.started[0].threadId;
  controller.abort();delta(client,thread,json());
  client.waitingStarts.get(thread)();
  await rejected;assert.deepEqual(seen,[]);
  assert.ok(client.calls.some(call=>call.method==='turn/interrupt'&&call.params.turnId===`turn-${thread}`));
});

test('a failed terminal event or invalid final mapping rejects despite valid previews',async()=>{
  for(const outcome of ['failed','mapping']){
    const client=fakeClient(),seen=[];
    const task=client.translate(source(),DEFAULTS,{onPartial:value=>seen.push(value)});
    const rejected=assert.rejects(task,outcome==='failed'?/失败/:/未替换原文/);
    await tick();const thread=client.started[0].threadId;
    delta(client,thread,'{"translations":[{"id":"0","text":"临时预览"}');
    if(outcome==='failed')completed(client,thread,{status:'failed'});
    else completed(client,thread,{text:'{"translations":[{"id":"0","text":"临时预览"},{"id":"0","text":"重复"}]}'});
    delta(client,thread,',{"id":"1","text":"迟到"}]}');
    await rejected;assert.deepEqual(seen,[{id:'image-a',text:'临时预览'}]);
  }
});

test('a full preview cannot replace an incomplete final message',async()=>{
  const client=fakeClient(),seen=[];
  const task=client.translate(source(),DEFAULTS,{onPartial:item=>seen.push(item)});
  const rejected=assert.rejects(task,/未替换原文/);
  await tick();const thread=client.started[0].threadId;
  delta(client,thread,json());
  assert.deepEqual(seen.map(item=>item.id),['image-a','image-b']);
  completed(client,thread,{text:JSON.stringify({translations:[{id:'0',text:'定稿'}]})});
  await rejected;
});

test('an explicit final item with unusable text cannot fall back to valid deltas',async()=>{
  for(const item of [{text:''},{text:'  '},{text:null},{}]){
    const client=fakeClient();
    const task=client.translate(source(),DEFAULTS);
    const rejected=assert.rejects(task,/未替换原文/);
    await tick();const thread=client.started[0].threadId;
    delta(client,thread,json());
    client.receive({method:'item/completed',params:{threadId:thread,item:{id:'answer',type:'agentMessage',phase:'final_answer',...item}}});
    completed(client,thread);
    await rejected;
  }
});

test('a commentary item cannot replace the answer of a delta-only turn',async()=>{
  for(const phaseAt of ['start','delta','end']){
    const client=fakeClient();
    const task=client.translate(source(),DEFAULTS);
    await tick();const thread=client.started[0].threadId;
    const comment={id:'comment',type:'agentMessage'};
    if(phaseAt==='start')client.receive({method:'item/started',params:{threadId:thread,item:{...comment,phase:'commentary'}}});
    delta(client,thread,json('说明','说明'),comment.id,phaseAt==='delta'?{phase:'commentary'}:{});
    const item={...comment,text:json('说明','说明'),...(phaseAt==='end'?{phase:'commentary'}:{})};
    client.receive({method:'item/completed',params:{threadId:thread,item}});
    delta(client,thread,json());
    completed(client,thread);
    assert.deepEqual(await task,[{id:'image-a',text:'第一句'},{id:'image-b',text:'第二句'}]);
  }
});

test('late commentary cannot be previewed or cached as the only answer',async()=>{
  const client=fakeClient(),cache=new Map(),seen=[];let writes=0;
  const task=translateWithCache({items:source(),settings:DEFAULTS,cache,translate:client.translate.bind(client),
    persist:async()=>{writes++;},onPartial:item=>seen.push(item)});
  const rejected=assert.rejects(task,/未替换原文/);
  await tick();const thread=client.started[0].threadId;
  client.receive({method:'item/completed',params:{threadId:thread,item:{id:'note',type:'agentMessage',phase:'commentary',text:'说明'}}});
  delta(client,thread,json(),'note');
  completed(client,thread);
  await rejected;
  assert.deepEqual(seen,[]);
  assert.equal(cache.size,0);
  assert.equal(writes,0);
  assert.equal(client.started.length,1);
});

test('delta-only replies must come from one message, including on older clients without IDs',async()=>{
  const text=json(),left=text.slice(0,9),right=text.slice(9);
  async function reply(fragments){
    const client=fakeClient(),task=client.translate(source(),DEFAULTS);
    await tick();const threadId=client.started[0].threadId;
    for(const [itemId,part] of fragments){
      client.receive({method:'item/agentMessage/delta',params:{threadId,delta:part,...(itemId===null?{}:{itemId})}});
    }
    completed(client,threadId);
    return task;
  }
  for(const id of [null,'a']){
    const valid=await reply([[id,left],[id,right]]);
    assert.deepEqual(valid.map(item=>item.text),['第一句','第二句']);
  }
  // Concatenating unrelated buffers in insertion order would produce valid JSON.
  await assert.rejects(reply([['a',left],['b',right]]),/未替换原文/);
  await assert.rejects(reply([[null,left],['message',right]]),/未替换原文/);
  await assert.rejects(reply([['a',left.slice(0,4)],['b',right],['a',left.slice(4)]]),/未替换原文/);
});

test('interleaved previews never override a validated final message',async()=>{
  const client=fakeClient(),seen=[];
  const task=client.translate(source(),DEFAULTS,{onPartial:item=>seen.push(item.text)});
  await tick();const thread=client.started[0].threadId;
  delta(client,thread,'{','a');delta(client,thread,'{','b');
  client.receive({method:'item/completed',params:{threadId:thread,item:{id:'answer',type:'agentMessage',phase:'final_answer',text:json()}}});
  delta(client,thread,json('过期','过期'));
  completed(client,thread);
  assert.deepEqual((await task).map(item=>item.text),['第一句','第二句']);
  assert.deepEqual(seen,['第一句','第二句']);
});

test('validated final text backfills only entries not previewed and ignores later deltas',async()=>{
  const client=fakeClient(),seen=[];
  const task=client.translate(source(),DEFAULTS,{onPartial:value=>seen.push(value)});
  await tick();const thread=client.started[0].threadId;
  delta(client,thread,'{"translations":[{"id":"0","text":"第一句"}');
  completed(client,thread,{text:'```json\n{"translations":[{"id":"1","text":"第二句"},{"id":"0","text":"第一句"}]}\n```'});
  delta(client,thread,',{"id":"1","text":"错误迟到"}]}');
  assert.deepEqual(await task,[{id:'image-a',text:'第一句'},{id:'image-b',text:'第二句'}]);
  assert.deepEqual(seen,await task);
});

test('a complete final message without deltas still emits all verified entries once',async()=>{
  const client=fakeClient(),seen=[];
  const task=client.translate(source(),DEFAULTS,{onPartial:value=>seen.push(value)});
  await tick();completed(client,client.started[0].threadId,{text:json()});
  assert.deepEqual(seen,[]);
  const result=await task;assert.deepEqual(seen,result);
});

test('observer errors leave future RPC messages and final completion intact',async()=>{
  const client=fakeClient(),seen=[];
  const task=client.translate(source(),DEFAULTS,{onPartial:value=>{
    seen.push(value);
    if(seen.length===1)throw new Error('sync observer');
    return Promise.reject(new Error('async observer'));
  }});
  await tick();const thread=client.started[0].threadId;
  assert.doesNotThrow(()=>delta(client,thread,json()));completed(client,thread);
  assert.deepEqual(await task,seen);await tick();
});

test('final backfill observers cannot mutate validated results or emit after cancellation',async()=>{
  const client=fakeClient();
  const task=client.translate(source(),DEFAULTS,{onPartial:value=>{value.id='changed';value.text='changed';}});
  await tick();completed(client,client.started[0].threadId,{text:json()});
  assert.deepEqual(await task,[{id:'image-a',text:'第一句'},{id:'image-b',text:'第二句'}]);
  const controller=new AbortController(),seen=[];
  const cancelled=client.translate(source(),DEFAULTS,{signal:controller.signal,onPartial:value=>{seen.push(value);controller.abort();}});
  const rejected=assert.rejects(cancelled,/取消/);
  await tick();completed(client,client.started[1].threadId,{text:json()});
  await rejected;assert.deepEqual(seen,[{id:'image-a',text:'第一句'}]);
});

test('non-streaming requests retain strict decoding and tools are still rejected',async()=>{
  const client=fakeClient();
  const task=client.translate(source(),DEFAULTS);
  await tick();const thread=client.started[0].threadId;
  client.receive({id:91,method:'item/commandExecution/requestApproval',params:{threadId:thread}});
  assert.equal(client.frames[0].error.code,-32601);
  completed(client,thread,{text:json()});
  assert.deepEqual(await task,[{id:'image-a',text:'第一句'},{id:'image-b',text:'第二句'}]);
  const toolTask=client.translate(source(),DEFAULTS,{onPartial:()=>assert.fail('tool run cannot preview')});
  const rejected=assert.rejects(toolTask,/操作工具/);
  await tick();const next=client.started[1].threadId;
  client.receive({method:'item/started',params:{threadId:next,item:{type:'mcpToolCall'}}});
  delta(client,next,json());await rejected;
});
