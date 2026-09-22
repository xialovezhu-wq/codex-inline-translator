import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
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

test('OCR preserves structured image errors written to stdout on nonzero exit',async()=>{
  const run=createVisionRunner({execute:(_binary,_args,_options,done)=>done(Object.assign(new Error('Command failed'),{code:1}),JSON.stringify({error:'无法读取图片',code:'OCR_INVALID_IMAGE'}),'')});
  await assert.rejects(run('fixture.png'),error=>error.code==='OCR_INVALID_IMAGE'&&error.message.includes('无法读取图片')&&error.message.includes('退出码 1'));
});

test('OCR cancellation stays cancellation and does not become retryable timeout',async()=>{
  const controller=new AbortController();controller.abort();
  const run=createVisionRunner({execute:(_binary,_args,_options,done)=>done(Object.assign(new Error('Command failed'),{killed:true,signal:'SIGKILL'}),'','')});
  await assert.rejects(run('fixture.png',controller.signal),error=>error.code==='OCR_CANCELLED');
});

test('OCR rejects invalid payloads and keeps valid empty-image results',async()=>{
  const runner=stdout=>createVisionRunner({execute:(_binary,_args,_options,done)=>done(null,stdout,'')});
  await assert.rejects(runner('{}')('fixture.png'),/结果无效/);
  await assert.rejects(runner('bad json')('fixture.png'),/结果无效/);
  assert.deepEqual(await runner('{"lines":[]}')('fixture.png'),{lines:[]});
});

test('OCR output-buffer exhaustion is not mislabeled as a timeout',async()=>{
  const run=createVisionRunner({execute:(_binary,_args,_options,done)=>done(Object.assign(new Error('stdout maxBuffer exceeded'),{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',killed:true,signal:'SIGKILL'}),'','')});
  await assert.rejects(run('fixture.png'),error=>error.code==='OCR_FAILED'&&error.message.includes('maxBuffer'));
});

test('a 39-second Vision cold start is allowed instead of forcing a lower-quality engine',async()=>{
  const run=createVisionRunner({execute:(_binary,_args,options,done)=>{
    if(options.timeout<39000)done(Object.assign(new Error('cold start interrupted'),{killed:true,signal:'SIGKILL'}),'','');
    else done(null,JSON.stringify({engine:'Apple Vision',lines:[{text:'SATURDAY'},{text:'5:12 PM'},{text:"I\'M"},{text:'HOME!'}]}),'');
  }});
  const result=await run('comic.png');assert.equal(result.engine,'Apple Vision');assert.equal(result.lines.length,4);
});
