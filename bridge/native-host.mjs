#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {readFileSync,openSync,closeSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname,join,resolve} from 'node:path';
const ROOT=dirname(dirname(fileURLToPath(import.meta.url)));

export async function connectNativeHost({root=ROOT,origin='http://127.0.0.1:43187',fetchImpl=fetch,launch=spawn}={}){
  const health=async()=>{try{const r=await fetchImpl(origin+'/health',{signal:AbortSignal.timeout(800)});return (await r.json()).program==='codex-inline-translator';}catch{return false;}};
  if(!await health()){
    const log=openSync(join(root,'runtime','bridge.log'),'a',0o600);
    try{
      const child=launch(process.execPath,[join(root,'bridge','server.mjs')],{cwd:root,detached:true,stdio:['ignore',log,log]});child.unref();
    }finally{closeSync(log);}
    for(let i=0;i<50;i++){if(await health())break;await new Promise(done=>setTimeout(done,100));}
  }
  if(!await health())throw new Error('本地翻译程序启动失败，请查看使用说明。');
  const token=readFileSync(join(root,'runtime','local-token'),'utf8').trim();
  return {protocolVersion:1,origin,token,dashboardUrl:origin+'/#'+token};
}

export function handleNativeMessage(message,connect=connectNativeHost){
  if(message?.protocolVersion!==1||message?.type!=='connect')throw new Error('不支持的本地通信协议。');
  return connect();
}

export function serveNativeMessages({input=process.stdin,output=process.stdout,connect=connectNativeHost,onFatal=()=>process.exit(1)}={}){
  let buffer=Buffer.alloc(0), stopped=false, pending=0, writing=0;
  function detachOutput(){
    output.off('error',writeFailed);
    output.off('close',closed);
  }
  function stop(){
    if(stopped)return;
    stopped=true;
    input.off('data',receive);
    input.off('end',inputClosed);
    input.off('close',inputClosed);
    input.pause();
    output.off('finish',stop);
    // destroy(error) can queue an error event before stop() runs.
    if(!writing&&!output.errored)detachOutput();
  }
  function inputClosed(){
    input.off('data',receive);
    // Normal EOF can also auto-close stdin while the peer still reads stdout.
    if(!input.readableEnded||!pending)stop();
  }
  function closed(){stop();detachOutput();}
  function writeFailed(error){
    closed();
    if(error.code!=='EPIPE')onFatal(error);
  }
  function respond(value){
    if(stopped||(input.destroyed&&!input.readableEnded)||output.destroyed||output.writableEnded)return;
    const data=Buffer.from(JSON.stringify(value)),header=Buffer.alloc(4);
    header.writeUInt32LE(data.length);
    writing++;
    try{
      output.write(Buffer.concat([header,data]),error=>{
        // The stream emits 'error' after a failed write callback, even after EOF.
        if(error)return;
        writing--;
        if(stopped&&!writing&&!output.errored)detachOutput();
      });
    }catch(error){writeFailed(error);}
  }
  async function handleFrame(raw){
    pending++;
    try{respond(await handleNativeMessage(JSON.parse(raw),connect));}
    catch(error){respond({error:error.message});}
    finally{
      pending--;
      if(input.readableEnded&&!pending)stop();
    }
  }
  const receive=chunk=>{
    buffer=Buffer.concat([buffer,chunk]);
    while(!stopped&&buffer.length>=4){
      const length=buffer.readUInt32LE();
      if(length>1048576){respond({error:'Native message too large'});stop();onFatal();return;}
      if(buffer.length<length+4)return;
      const raw=buffer.subarray(4,length+4);buffer=buffer.subarray(length+4);
      void handleFrame(raw);
    }
  };
  output.on('error',writeFailed);
  output.once('close',closed);
  output.once('finish',stop);
  input.once('end',inputClosed);
  input.once('close',inputClosed);
  input.on('data',receive);
  return stop;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))serveNativeMessages();
