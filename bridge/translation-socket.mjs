import {WebSocketServer} from 'ws';

const PATH='/v1/translation-socket';
const MAX_PAYLOAD=1024*1024;
const MAX_BUFFERED=4*1024*1024;
const MAX_ACTIVE=30;
const AUTH_TIMEOUT_MS=5000;
const MAX_RECENT_IDS=2048;
const isRecord=value=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const validId=value=>typeof value==='string'&&value.length>0&&value.length<=160;
const cancelled=()=>Object.assign(new Error('翻译已取消'),{name:'AbortError',code:'TASK_CANCELLED',retryable:false});
const protocolError=(code,message,retryable=false)=>({code,message,retryable});
function describeError(error){
  return {code:typeof error?.code==='string'?error.code.slice(0,80):'TRANSLATION_FAILED',
    message:(error instanceof Error?error.message:typeof error==='string'?error:'翻译失败').slice(0,1000),
    ...(typeof error?.retryable==='boolean'?{retryable:error.retryable}:{})};
}

/** originAllowed is a synchronous Origin+Host predicate; authorize may be async.
 * execute owns the existing TranslationQueue/model behavior. This adapter only multiplexes transport.
 */
export function attachTranslationSocket(server,{originAllowed,authorize,execute}){
  if(typeof originAllowed!=='function'||typeof authorize!=='function'||typeof execute!=='function')throw new TypeError('Translation socket hooks are required');
  const wss=new WebSocketServer({noServer:true,maxPayload:MAX_PAYLOAD,perMessageDeflate:false});
  const connections=new Set(),executing=new Set();
  let closing=false,closePromise;
  const rejectUpgrade=(socket,status)=>{
    if(socket.destroyed)return;
    socket.once('error',()=>socket.destroy());
    socket.end(`HTTP/1.1 ${status} ${status===404?'Not Found':'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  const upgrade=(request,socket,head)=>{
    if(closing||request.method!=='GET'||request.url!==PATH){rejectUpgrade(socket,404);return;}
    const {origin,host}=request.headers;
    let allowed=false;
    try{allowed=typeof origin==='string'&&typeof host==='string'&&origin.length>0&&host.length>0&&originAllowed(origin,host)===true;}catch{}
    if(!allowed){rejectUpgrade(socket,403);return;}
    try{wss.handleUpgrade(request,socket,head,ws=>wss.emit('connection',ws,request));}catch{socket.destroy();}
  };
  server.on('upgrade',upgrade);

  wss.on('connection',ws=>{
    let state='auth',authTimer,closeTimer;
    const active=new Map(),recent=new Set();
    const deadline=Date.now()+AUTH_TIMEOUT_MS;
    const remember=id=>{recent.add(id);while(recent.size>MAX_RECENT_IDS)recent.delete(recent.values().next().value);};
    const abortOwned=()=>{for(const request of active.values())request.controller.abort(cancelled());};
    const shutdown=(code=1008,reason='Protocol rejected')=>{
      if(state==='closed'||state==='closing')return;
      state='closing';clearTimeout(authTimer);abortOwned();
      try{ws.close(code,reason);}catch{ws.terminate();}
      closeTimer=setTimeout(()=>ws.terminate(),1000);closeTimer.unref?.();
    };
    const connection={ws,shutdown};connections.add(connection);
    const send=frame=>{
      if(state==='closing'||state==='closed'||ws.readyState!==1)return false;
      const encoded=JSON.stringify(frame),bytes=Buffer.byteLength(encoded);
      if(bytes>MAX_PAYLOAD)throw Object.assign(new Error('翻译响应超过 1MiB 限制'),{code:'RESPONSE_TOO_LARGE',retryable:false});
      if(ws.bufferedAmount+bytes>MAX_BUFFERED){shutdown(1013,'Client backpressure limit');return false;}
      ws.send(encoded,error=>{if(error)shutdown(1011,'Transport error');});return true;
    };
    const rejectProtocol=(code,message)=>{
      try{send({type:'error',error:protocolError(code,message)});}catch{}
      shutdown(1008,'Protocol rejected');
    };
    const settle=(request,error,data)=>{
      if(active.get(request.id)!==request)return;
      active.delete(request.id);executing.delete(request);remember(request.id);
      if(state!=='ready'||ws.readyState!==1)return;
      const failure=request.failure??(request.controller.signal.aborted?cancelled():error);
      try{send(failure?{type:'error',id:request.id,error:describeError(failure)}:{type:'done',id:request.id,data:data??null});}
      catch(cause){try{send({type:'error',id:request.id,error:describeError(cause)});}catch{shutdown(1011,'Response encoding failed');}}
    };
    authTimer=setTimeout(()=>shutdown(1008,'Authentication timeout'),AUTH_TIMEOUT_MS);authTimer.unref?.();
    ws.on('message',(raw,isBinary)=>{
      if(state==='closing'||state==='closed')return;
      if(isBinary){rejectProtocol('INVALID_FRAME','只接受 JSON 文本帧');return;}
      let frame;try{frame=JSON.parse(raw.toString());}catch{rejectProtocol('INVALID_FRAME','无效 JSON 帧');return;}
      if(!isRecord(frame)){rejectProtocol('INVALID_FRAME','无效消息');return;}
      if(state!=='ready'){
        if(state!=='auth'||frame.type!=='auth'||typeof frame.token!=='string'||!frame.token||frame.token.length>4096){rejectProtocol('UNAUTHENTICATED','请先完成鉴权');return;}
        state='authenticating';
        void Promise.resolve().then(()=>authorize(frame.token)).then(allowed=>{
          if(state!=='authenticating')return;
          if(allowed!==true||Date.now()>deadline){rejectProtocol('AUTH_FAILED','鉴权失败');return;}
          clearTimeout(authTimer);state='ready';send({type:'ready'});
        }).catch(()=>{if(state==='authenticating')rejectProtocol('AUTH_FAILED','鉴权失败');});
        return;
      }
      if(frame.type==='cancel'){
        if(!validId(frame.id)){rejectProtocol('INVALID_REQUEST_ID','无效请求编号');return;}
        // The terminal cancellation frame is sent only after execute settles and
        // the slot is released, allowing the client to safely admit its next request.
        active.get(frame.id)?.controller.abort(cancelled());return;
      }
      if(frame.type!=='start'||!validId(frame.id)){rejectProtocol('INVALID_FRAME','无效翻译请求');return;}
      if(active.has(frame.id)){rejectProtocol('DUPLICATE_REQUEST_ID','请求编号重复');return;}
      if(recent.has(frame.id)){send({type:'error',id:frame.id,error:protocolError('DUPLICATE_REQUEST_ID','请求编号已结束，请使用新编号')});return;}
      if(!isRecord(frame.body)){remember(frame.id);send({type:'error',id:frame.id,error:protocolError('INVALID_REQUEST','翻译内容必须是对象')});return;}
      if(executing.size>=MAX_ACTIVE){remember(frame.id);send({type:'error',id:frame.id,error:protocolError('CAPACITY_EXCEEDED','翻译通道已满，请稍后重试',true)});return;}
      const request={id:frame.id,controller:new AbortController(),failure:null};
      active.set(request.id,request);executing.add(request);
      const onPartial=item=>{
        if(state!=='ready'||request.controller.signal.aborted||active.get(request.id)!==request)return;
        try{send({type:'item',id:request.id,item});}catch(error){request.failure=error;request.controller.abort(error);}
      };
      // Attach both settlement handlers immediately, even for synchronously failing hooks.
      void Promise.resolve().then(()=>{
        if(request.controller.signal.aborted)throw cancelled();
        return execute(frame.body,{signal:request.controller.signal,onPartial});
      }).then(data=>settle(request,null,data),error=>settle(request,error));
    });
    ws.on('error',()=>shutdown(1011,'Socket error'));
    ws.on('close',()=>{state='closed';clearTimeout(authTimer);clearTimeout(closeTimer);abortOwned();connections.delete(connection);});
  });

  const close=()=>{
    if(closePromise)return closePromise;
    closing=true;server.off('upgrade',upgrade);server.off('close',onServerClose);
    for(const connection of connections){connection.shutdown(1001,'Server shutdown');connection.ws.terminate();}
    closePromise=new Promise(resolve=>wss.close(()=>resolve()));return closePromise;
  };
  const onServerClose=()=>{void close();};server.once('close',onServerClose);
  return {close,dispose:close};
}
