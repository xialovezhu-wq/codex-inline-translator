import {execFile} from 'node:child_process';
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {TranslationQueue} from './translation-queue.mjs';

const binary=fileURLToPath(new URL('./bin/vision-ocr',import.meta.url));
export const OCR_CONCURRENCY=3;
export function createVisionRunner({execute=execFile,timeoutMs=90000}={}){
  return (input,signal)=>new Promise((resolve,reject)=>execute(binary,[input],{signal,timeout:timeoutMs,killSignal:'SIGKILL',maxBuffer:4000000},(error,stdout,stderr)=>{
    let result;try{result=JSON.parse(stdout);}catch{}
    const fail=(code,message)=>reject(Object.assign(new Error(message),{code}));
    if(signal?.aborted){fail('OCR_CANCELLED','识别已取消');return;}
    if(error){
      if(error.code!=='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'&&error.killed&&error.signal==='SIGKILL'){
        fail('OCR_TIMEOUT',`本地文字识别超时（OCR_TIMEOUT，${timeoutMs/1000} 秒），系统识别服务未及时返回。`);return;
      }
      const detail=result?.error||String(stderr||'').trim().slice(0,1000)||error.message;
      fail(result?.code||'OCR_FAILED',`本地自动文字识别失败：${detail}（退出码 ${error.code??'未知'}${error.signal?`，信号 ${error.signal}`:''}）`);return;
    }
    if(result?.error){fail(result.code||'OCR_FAILED',`本地自动文字识别失败：${result.error}`);return;}
    if(!result||!Array.isArray(result.lines)){fail('OCR_INVALID_RESULT','本地识别结果无效。');return;}
    resolve(result);
  }));
}
// Never silently replace accurate OCR with a different engine. A cold model
// may need more than 20 seconds; explicit timeouts remain retryable.
const runVision=createVisionRunner();

/** OCR has its own small process pool; cloud slots do not spawn 30 Vision processes. */
export function createRecognizer({concurrency=OCR_CONCURRENCY,execute=runVision}={}){
const cache=new Map(),queue=new TranslationQueue(concurrency);
return async function recognize(data,runtime,signal){
  if(signal?.aborted)throw new Error('识别已取消');
  const encoded=String(data.image||'').replace(/^data:image\/[^;]+;base64,/, '');
  if(!encoded||encoded.length>22000000||!/^[A-Za-z0-9+/=\r\n]+$/.test(encoded))throw new Error('图片数据无效或过大。');
  const image=Buffer.from(encoded,'base64'),key=createHash('sha256').update(image).digest('hex');
  if(cache.has(key))return {...cache.get(key),cached:true};
  return queue.enqueue(randomUUID(),async activeSignal=>{
  if(cache.has(key))return {...cache.get(key),cached:true};
  const directory=join(runtime,'ocr-tmp');await mkdir(directory,{recursive:true,mode:0o700});
  const temp=await mkdtemp(join(directory,'image-'));
  try{
    const input=join(temp,'input.png');await writeFile(input,image,{mode:0o600});
    const result=await execute(input,activeSignal);
    if(activeSignal.aborted)throw new Error('识别已取消');
    cache.set(key,result);while(cache.size>128)cache.delete(cache.keys().next().value);
    return {...result,cached:false};
  }finally{await rm(temp,{recursive:true,force:true});}
  },signal);
};
}
export const recognize=createRecognizer();
