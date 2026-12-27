import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {basename,join} from 'node:path';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {createRecognizer,OCR_CONCURRENCY,createVisionRunner} from './ocr.mjs';
const data=i=>({image:Buffer.from('neutral-fixture-'+i).toString('base64')});
const tick=()=>new Promise(resolve=>setTimeout(resolve,5));

test('30 independent OCR requests use at most three subprocess slots and retain result identity',async()=>{
  const root=await mkdtemp(join(tmpdir(),'translator-ocr-test-'));let active=0,peak=0,calls=0;
  const recognize=createRecognizer({execute:async input=>{active++;peak=Math.max(peak,active);calls++;await tick();const text=await readFile(input,'utf8');active--;return {text};}});
  try{
    const result=await Promise.all(Array.from({length:30},(_,i)=>recognize(data(i),root)));
    assert.equal(peak,OCR_CONCURRENCY);assert.equal(calls,30);
    result.forEach((r,i)=>assert.equal(r.text,'neutral-fixture-'+i));
    assert.equal((await recognize(data(4),root)).cached,true);assert.equal(calls,30);
    assert.deepEqual(await readdir(join(root,'ocr-tmp')),[]);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('cancelling a queued OCR request never aborts another active request or fills its cache',async()=>{
  const root=await mkdtemp(join(tmpdir(),'translator-ocr-cancel-'));let release,start;
  const started=new Promise(resolve=>{start=resolve;});let calls=0;
  const recognize=createRecognizer({concurrency:1,execute:async(input,signal)=>{calls++;start();await new Promise(resolve=>{release=resolve;});assert.equal(signal.aborted,false);return {text:await readFile(input,'utf8')};}});
  try{
    const first=recognize(data(1),root);await started;
    const controller=new AbortController();const second=recognize(data(2),root,controller.signal);const rejected=assert.rejects(second,/取消/);controller.abort();await rejected;
    release();assert.equal((await first).text,'neutral-fixture-1');assert.equal(calls,1);
    assert.deepEqual(await readdir(join(root,'ocr-tmp')),[]);
  }finally{await rm(root,{recursive:true,force:true});}
});


test('OCR deadline reports timeout so durable image jobs automatically recover',async()=>{
  const {classifyImageFailure}=await import('./retry-policy.mjs');
  const run=createVisionRunner({execute:(_binary,_args,options,done)=>{
    assert.equal(options.killSignal,'SIGKILL');
    done(Object.assign(new Error('Command failed'),{killed:true,signal:'SIGKILL',code:null}),'','');
  }});
  await assert.rejects(run('fixture.png'),error=>error.code==='OCR_TIMEOUT'&&classifyImageFailure({error:error.message}).reason==='timeout');
});

test('native OCR failure labels and nonzero exits stay compatible with the bridge',async()=>{
  // Linux cannot run Vision. Lint the public wire vocabulary on the producer side
  // and exercise the actual JS consumer with both native error categories.
  const source=await readFile(new URL('./VisionOCR.swift',import.meta.url),'utf8');
  const errors={OCR_INVALID_IMAGE:'无法读取图片',OCR_FAILED:'识别服务不可用'};
  for(const field of ['error','code',...Object.keys(errors)]){
    assert.ok(source.includes(JSON.stringify(field)),`Vision OCR no longer declares ${field}`);
  }
  for(const [code,message] of Object.entries(errors)){
    const stdout=JSON.stringify({error:message,code});
    const run=createVisionRunner({execute:(_binary,_args,_options,done)=>done(Object.assign(new Error('Command failed'),{code:1}),stdout,'')});
    await assert.rejects(run('fixture.png'),error=>error.code===code&&error.message.includes(message)&&error.message.includes('退出码 1'));
  }
});

test('OCR cancellation stays cancellation and does not become retryable timeout',async()=>{
  const controller=new AbortController();controller.abort();
  const run=createVisionRunner({execute:(_binary,_args,_options,done)=>done(Object.assign(new Error('Command failed'),{killed:true,signal:'SIGKILL'}),'','')});
  await assert.rejects(run('fixture.png',controller.signal),error=>error.code==='OCR_CANCELLED');
});

test('malformed OCR replies never poison an empty-image cache entry',async()=>{
  const root=await mkdtemp(join(tmpdir(),'translator-ocr-retry-'));
  let stdout;
  const execute=createVisionRunner({execute:(_binary,_args,_options,done)=>done(null,stdout,'')});
  const recognize=createRecognizer({execute});
  const retry=()=>recognize(data('same-image'),root);
  try{
    for(stdout of ['{}','null','bad json','{"lines":"wrong type"}']){
      await assert.rejects(retry(),{code:'OCR_INVALID_RESULT',message:/结果无效/});
    }
    stdout='{"lines":[],"error":"invalid input","code":"OCR_INVALID_IMAGE"}';
    await assert.rejects(retry(),{code:'OCR_INVALID_IMAGE'});
    stdout='{"lines":[]}';
    assert.deepEqual(await retry(),{lines:[],cached:false});
    assert.deepEqual(await retry(),{lines:[],cached:true});
  }finally{await rm(root,{recursive:true,force:true});}
});

test('OCR output-buffer exhaustion is not mislabeled as a timeout',async()=>{
  const run=createVisionRunner({execute:(_binary,_args,_options,done)=>done(Object.assign(new Error('stdout maxBuffer exceeded'),{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',killed:true,signal:'SIGKILL'}),'','')});
  await assert.rejects(run('fixture.png'),error=>error.code==='OCR_FAILED'&&error.message.includes('maxBuffer'));
});

test('default OCR tolerates a cold start, then reports a timeout without switching engines',async t=>{
  const root=await mkdtemp(join(tmpdir(),'translator-ocr-default-'));
  const requests=[];
  const reply={engine:'Apple Vision',lines:[{text:'SATURDAY'},{text:'5:12 PM'},{text:"I'M"},{text:'HOME!'}]};
  const child=t.mock.method(childProcess,'execFile',(binary,_args,options,done)=>{
    requests.push(basename(binary));
    assert.ok(Number.isSafeInteger(options.timeout)&&options.timeout>0,'OCR must have a deadline');
    const elapsed=requests.length===2 ? Infinity : 39000;
    if(elapsed>options.timeout){
      done(Object.assign(new Error('Command failed'),{killed:true,signal:'SIGKILL'}),'','');
    }else done(null,JSON.stringify(reply),'');
  });
  try{
    // The exported recognizer captures execFile during module initialization.
    syncBuiltinESMExports();
    const {recognize}=await import('./ocr.mjs?default-runner');
    assert.deepEqual(await recognize(data('cold'),root),{...reply,cached:false});
    await assert.rejects(recognize(data('stalled'),root),{code:'OCR_TIMEOUT'});
    assert.equal((await recognize(data('next-page'),root)).engine,'Apple Vision');
    assert.deepEqual(requests,['vision-ocr','vision-ocr','vision-ocr']);
  }finally{
    child.mock.restore();
    syncBuiltinESMExports();
    await rm(root,{recursive:true,force:true});
  }
});
