import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {attachTranslationSocket} from './translation-socket.mjs';

const ORIGIN='chrome-extension://test-extension';
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
async function waitFor(predicate,timeout=2500){const start=Date.now();while(!predicate()){if(Date.now()-start>timeout)throw new Error('Timed out waiting for socket assertion');await delay(5);}}
async function harness(t,execute,authorize=token=>token==='test-token'){
  const server=http.createServer((_request,response)=>{response.writeHead(404);response.end();});
  let host;const sockets=new Set();
  const attached=attachTranslationSocket(server,{originAllowed:(origin,value)=>origin===ORIGIN&&value===host,authorize,execute});
  server.listen(0,'127.0.0.1');await once(server,'listening');host=`127.0.0.1:${server.address().port}`;
  t.after(async()=>{for(const socket of sockets)socket.terminate();await attached.close();await new Promise(resolve=>server.close(resolve));});
  return {server,attached,host,url:`ws://${host}/v1/translation-socket`,async client(auth=true){
    const ws=new WebSocket(`ws://${host}/v1/translation-socket`,{origin:ORIGIN});sockets.add(ws);
    const frames=[];ws.on('message',raw=>frames.push(JSON.parse(raw.toString())));ws.on('error',()=>{});
    const closed=new Promise(resolve=>ws.once('close',(code,reason)=>resolve({code,reason:reason.toString()})));
    await once(ws,'open');
    const client={ws,frames,closed,send:frame=>ws.send(JSON.stringify(frame)),async frame(type,id){await waitFor(()=>frames.some(frame=>frame.type===type&&(id===undefined||frame.id===id)));return frames.find(frame=>frame.type===type&&(id===undefined||frame.id===id));}};
    if(auth){client.send({type:'auth',token:'test-token'});await client.frame('ready');}
    return client;
  }};
}

test('30 IDs multiplex independently, complete out of order, and refuse a 31st active request',async t=>{
  const running=new Map();
  const h=await harness(t,(body,options)=>{const gate=deferred();running.set(body.tag,{...options,...gate});return gate.promise;});
  const client=await h.client();for(let i=0;i<30;i++)client.send({type:'start',id:`job-${i}`,body:{tag:`job-${i}`}});
  await waitFor(()=>running.size===30);client.send({type:'start',id:'overflow',body:{tag:'overflow'}});
  assert.equal((await client.frame('error','overflow')).error.code,'CAPACITY_EXCEEDED');assert.equal(running.size,30);
  for(let i=29;i>=0;i--){const job=running.get(`job-${i}`);job.onPartial({id:`region-${i}`,text:`neutral-${i}`});job.resolve({translations:[{id:`region-${i}`,text:`final-${i}`} ]});}
  await waitFor(()=>client.frames.filter(frame=>frame.type==='done').length===30);
  assert.deepEqual(client.frames.filter(frame=>frame.type==='done').map(frame=>frame.id),Array.from({length:30},(_,index)=>`job-${29-index}`));
  for(let i=0;i<30;i++){
    assert.equal((await client.frame('item',`job-${i}`)).item.id,`region-${i}`);
    assert.equal((await client.frame('done',`job-${i}`)).data.translations[0].text,`final-${i}`);
  }
});

test('cancel affects one ID, suppresses late items, and confirms its freed slot only after execution settles',async t=>{
  const running=new Map();const h=await harness(t,(body,options)=>{const gate=deferred();running.set(body.tag,{...options,...gate});return gate.promise;});
  const client=await h.client();for(let i=0;i<30;i++)client.send({type:'start',id:`job-${i}`,body:{tag:`job-${i}`}});await waitFor(()=>running.size===30);
  client.send({type:'cancel',id:'job-0'});await waitFor(()=>running.get('job-0').signal.aborted);
  assert.equal([...running.values()].filter(job=>job.signal.aborted).length,1);
  running.get('job-0').onPartial({id:'late',text:'must not be delivered'});await delay(10);
  assert.equal(client.frames.some(frame=>frame.id==='job-0'),false);
  client.send({type:'start',id:'still-full',body:{tag:'still-full'}});assert.equal((await client.frame('error','still-full')).error.code,'CAPACITY_EXCEEDED');
  running.get('job-0').resolve({late:true});const cancelled=await client.frame('error','job-0');assert.equal(cancelled.error.code,'TASK_CANCELLED');
  client.send({type:'start',id:'replacement',body:{tag:'replacement'}});await waitFor(()=>running.has('replacement'));
  for(const [id,job]of running)if(id!=='job-0')job.resolve({id});await waitFor(()=>client.frames.filter(frame=>frame.type==='done').length===30);
  assert.equal(client.frames.some(frame=>frame.type==='done'&&frame.id==='job-0'),false);
});

test('upgrade rejects unexpected path, Origin, missing Origin and Host before auth or execute',async t=>{
  let executed=0,authorized=0;const h=await harness(t,async()=>{executed++;return {};},()=>{authorized++;return true;});
  const rejected=(url,options)=>new Promise(resolve=>{
    const ws=new WebSocket(url,options);ws.on('error',()=>{});
    ws.on('unexpected-response',(_request,response)=>{response.resume();resolve(response.statusCode);ws.terminate();});
    ws.on('open',()=>{ws.terminate();resolve('unexpected-open');});
  });
  assert.equal(await rejected(`ws://${h.host}/wrong`,{origin:ORIGIN}),404);
  assert.equal(await rejected(h.url,{origin:'https://untrusted.example'}),403);
  assert.equal(await rejected(h.url,{}),403);
  assert.equal(await rejected(h.url,{origin:ORIGIN,headers:{Host:'untrusted.example'}}),403);
  assert.equal(executed,0);assert.equal(authorized,0);
});

test('auth failures and early starts never execute', {timeout:8000},async t=>{
  let executed=0;const authorization=deferred();let authorizing=false;
  const h=await harness(t,async()=>{executed++;return {};},token=>{if(token==='pending'){authorizing=true;return authorization.promise;}return token==='test-token';});
  const invalid=await h.client(false);invalid.send({type:'auth',token:'wrong'});assert.equal((await invalid.closed).code,1008);
  const early=await h.client(false);early.send({type:'start',id:'no-auth',body:{}});assert.equal((await early.closed).code,1008);
  const pending=await h.client(false);pending.send({type:'auth',token:'pending'});await waitFor(()=>authorizing);pending.send({type:'start',id:'too-early',body:{}});assert.equal((await pending.closed).code,1008);authorization.resolve(true);
  assert.equal(executed,0);assert.equal(pending.frames.some(frame=>frame.type==='ready'),false);
});

test('missing auth never executes; the first-frame deadline is 5 seconds', {timeout:8000},async t=>{
  let executed=0;
  const h=await harness(t,async()=>{executed++;return {};});
  const close=t.mock.method(WebSocket.prototype,'close');
  t.mock.timers.enable({apis:['Date','setTimeout']});
  try{
    const upgrade=once(h.server,'upgrade');
    const idle=await h.client(false);
    const [,peer]=await upgrade;
    const peerClosed=once(peer,'close');
    // Observe this peer synchronously. The client receives the close on a later I/O turn.
    const closeRequests=()=>close.mock.calls.filter(call=>call.this._socket===peer);
    t.mock.timers.tick(4999);
    assert.equal(closeRequests().length,0);
    t.mock.timers.tick(1);
    assert.deepEqual(closeRequests().map(call=>call.arguments),[[1008,'Authentication timeout']]);
    assert.deepEqual(await idle.closed,{code:1008,reason:'Authentication timeout'});
    await peerClosed;
    assert.equal(idle.frames.some(frame=>frame.type==='ready'),false);
    assert.equal(executed,0);
  }finally{
    close.mock.restore();
    t.mock.timers.reset();
  }
});

test('disconnect aborts all requests owned by that socket and leaves another socket intact',async t=>{
  const running=new Map();const h=await harness(t,(body,options)=>new Promise((resolve,reject)=>{
    running.set(body.tag,{...options,resolve});options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true});
  }));
  const a=await h.client(),b=await h.client();a.send({type:'start',id:'same-id',body:{tag:'a-1'}});a.send({type:'start',id:'a-2',body:{tag:'a-2'}});b.send({type:'start',id:'same-id',body:{tag:'b-1'}});
  await waitFor(()=>running.size===3);a.ws.close();await a.closed;await waitFor(()=>running.get('a-1').signal.aborted&&running.get('a-2').signal.aborted);
  assert.equal(running.get('b-1').signal.aborted,false);running.get('b-1').resolve({owner:'b'});assert.equal((await b.frame('done','same-id')).data.owner,'b');
});

test('payload limits and slow-client backpressure stay bounded, with no oversized request execution',async t=>{
  let executed=0,slowSignal;
  const h=await harness(t,(body,{signal,onPartial})=>{
    executed++;
    if(body.mode==='large-output'){onPartial({id:'region',text:'x'.repeat(1024*1024)});return Promise.resolve({ignored:true});}
    if(body.mode==='slow'){
      slowSignal=signal;const text='x'.repeat(256*1024);
      for(let i=0;i<128&&!signal.aborted;i++)onPartial({id:String(i),text});
      return new Promise((_resolve,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
    }
    return Promise.resolve({ok:true});
  });
  const oversized=await h.client();oversized.send({type:'start',id:'too-big',body:{text:'x'.repeat(1024*1024)}});assert.equal((await oversized.closed).code,1009);assert.equal(executed,0);
  const normal=await h.client();normal.send({type:'start',id:'large-output',body:{mode:'large-output'}});assert.equal((await normal.frame('error','large-output')).error.code,'RESPONSE_TOO_LARGE');
  normal.send({type:'start',id:'after-large',body:{}});assert.equal((await normal.frame('done','after-large')).data.ok,true);
  const slow=await h.client();slow.ws._socket.pause();slow.send({type:'start',id:'slow',body:{mode:'slow'}});await waitFor(()=>slowSignal?.aborted);
  slow.ws._socket.resume();const ended=await slow.closed;assert.ok([1013,1006].includes(ended.code));
  await h.attached.dispose();await h.attached.close();
});
