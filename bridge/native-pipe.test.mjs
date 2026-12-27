import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough, Writable} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {serveNativeMessages} from './native-host.mjs';

function frame(value) {
  const data=Buffer.from(JSON.stringify(value)), header=Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  return Buffer.concat([header,data]);
}
const request=frame({protocolVersion:1,type:'connect'});
const brokenPipe=()=>Object.assign(new Error('browser disconnected'),{code:'EPIPE'});

function host(t, {connect=async()=>({ok:true}), output=new PassThrough()}={}) {
  const input=new PassThrough(), fatal=[], replies=[];
  output.on('data',bytes=>replies.push(bytes));
  const stop=serveNativeMessages({input,output,connect,onFatal:error=>fatal.push(error)});
  t.after(()=>{stop();input.destroy();output.destroy();});
  return {input,output,stop,fatal,replies};
}

test('a live browser receives complete frames for fragmented and pipelined requests',async t=>{
  let count=0;
  const {input,replies,fatal}=host(t,{connect:async()=>({sequence:++count})});
  input.write(request.subarray(0,2));
  input.write(Buffer.concat([request.subarray(2),request]));
  await tick();
  assert.deepEqual(replies,[frame({sequence:1}),frame({sequence:2})]);
  assert.deepEqual(fatal,[]);
});

test('normal input EOF preserves pending success and error frames on a live output',async t=>{
  const success=Promise.withResolvers(), failure=Promise.withResolvers();
  let count=0;
  const {input,output,replies,fatal}=host(t,{connect:()=>++count===1?success.promise:failure.promise});
  input.end(Buffer.concat([request,request]));
  await tick();
  assert.equal(input.readableEnded,true);
  assert.equal(input.closed,true);
  assert.equal(output.writable,true);
  assert.equal(count,2);
  success.resolve({ok:true});
  await tick();
  failure.reject(new Error('unavailable'));
  await tick();
  assert.deepEqual(replies,[frame({ok:true}),frame({error:'unavailable'})]);
  assert.deepEqual(fatal,[]);
  assert.equal(output.listenerCount('error'),0);
});

for(const event of ['close','stop']){
  test('browser '+event+' suppresses late success and failure replies',async t=>{
    const success=Promise.withResolvers(), failure=Promise.withResolvers();
    let count=0;
    const {input,stop,replies,fatal}=host(t,{connect:()=>++count===1?success.promise:failure.promise});
    input.write(Buffer.concat([request,request]));
    assert.equal(count,2);
    if(event==='close')input.destroy();
    else stop();
    await tick();
    success.resolve({ok:true});failure.reject(new Error('late failure'));
    await tick();
    assert.deepEqual(replies,[]);
    assert.deepEqual(fatal,[]);
  });
}

test('a broken output after normal input EOF consumes EPIPE and suppresses later replies',async t=>{
  const first=Promise.withResolvers(), second=Promise.withResolvers();
  const output=new Writable({write(_chunk,_encoding,done){done(brokenPipe());}});
  const write=t.mock.method(output,'write');
  let count=0;
  const {input,fatal}=host(t,{output,connect:()=>++count===1?first.promise:second.promise});
  input.end(Buffer.concat([request,request]));
  await tick();
  first.resolve({ok:true});
  await tick();
  second.resolve({ok:true});
  await tick();
  assert.equal(write.mock.callCount(),1);
  assert.deepEqual(fatal,[]);
});

test('a failed write after input closes handles the asynchronous EPIPE',async t=>{
  const started=Promise.withResolvers();
  const output=new Writable({write(_chunk,_encoding,done){started.resolve(done);}});
  const {input,fatal}=host(t,{output});
  input.write(request);
  const finish=await started.promise;
  input.end();
  await tick();
  finish(brokenPipe());
  await tick();
  assert.deepEqual(fatal,[]);
  assert.equal(input.listenerCount('data'),0);
});

test('a synchronous EPIPE does not retry the write or process another request',async t=>{
  const output=new PassThrough();
  let writes=0, connects=0;
  output.write=()=>{writes++;throw brokenPipe();};
  const {input,fatal}=host(t,{output,connect:async()=>({sequence:++connects})});
  input.write(request);
  await tick();
  input.write(request);
  await tick();
  assert.equal(writes,1);
  assert.equal(connects,1);
  assert.deepEqual(fatal,[]);
});

test('an unexpected output failure remains fatal',async t=>{
  const fault=Object.assign(new Error('output failure'),{code:'EIO'});
  const output=new Writable({write(_chunk,_encoding,done){done(fault);}});
  const {input,fatal}=host(t,{output});
  input.write(request);
  await tick();
  assert.deepEqual(fatal,[fault]);
  assert.equal(input.listenerCount('data'),0);
});

test('a closed output stops new connects and drops a pending reply',async t=>{
  const pending=Promise.withResolvers();
  let connects=0;
  const {input,output,fatal}=host(t,{connect:()=>{connects++;return pending.promise;}});
  const write=t.mock.method(output,'write');
  input.write(request);
  output.destroy();
  await tick();
  input.write(request);
  pending.resolve({ok:true});
  await tick();
  assert.equal(connects,1);
  assert.equal(write.mock.callCount(),0);
  assert.deepEqual(fatal,[]);
});

test('stopping releases the pipe listeners after an in-flight write succeeds',async t=>{
  const started=Promise.withResolvers();
  const output=new Writable({write(_chunk,_encoding,done){started.resolve(done);}});
  const {input,stop}=host(t,{output});
  input.write(request);
  const finish=await started.promise;
  stop();stop();
  finish();
  await tick();
  assert.equal(output.listenerCount('error'),0);
  assert.equal(output.listenerCount('close'),0);
  assert.equal(input.listenerCount('data'),0);
});

test('an oversized frame still reports the protocol error and stops reading',t=>{
  const {input,replies,fatal}=host(t);
  const header=Buffer.alloc(4);header.writeUInt32LE(1048577);
  input.write(header);
  assert.deepEqual(replies,[frame({error:'Native message too large'})]);
  assert.equal(fatal.length,1);
  assert.equal(input.listenerCount('data'),0);
});

test('a queued output EPIPE cannot escape if stop runs before the error event',async t=>{
  const {output,stop,fatal}=host(t);
  output.destroy(brokenPipe());
  stop();
  await tick();
  assert.deepEqual(fatal,[]);
  assert.equal(output.listenerCount('error'),0);
});

test('a destroyed input suppresses a reply even before close is emitted',async t=>{
  const pending=Promise.withResolvers();
  const {input,replies}=host(t,{connect:()=>pending.promise});
  input.write(request);
  input.destroy();
  pending.resolve({ok:true});
  await tick();
  assert.deepEqual(replies,[]);
});

test('a failed connection still returns a framed error to a live browser',async t=>{
  const {input,replies,fatal}=host(t,{connect:async()=>{throw new Error('unavailable');}});
  input.write(request);
  await tick();
  assert.deepEqual(replies,[frame({error:'unavailable'})]);
  assert.deepEqual(fatal,[]);
});
