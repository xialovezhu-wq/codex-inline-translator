import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {request as httpRequest} from 'node:http';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {childEnvironment,requireSubscription} from './codex.mjs';
import {connectNativeHost,handleNativeMessage,serveNativeMessages} from './native-host.mjs';
import {createTranslationBridge} from './server.mjs';

// All capabilities below belong to temporary fixtures. No real CLI, 43187,
// Native Messaging registration, production token, or T9 directory is touched.
const fixtureToken='a'.repeat(64);
const fixtureConnection={protocolVersion:1,origin:'http://127.0.0.1:12345',token:fixtureToken,dashboardUrl:'http://127.0.0.1:12345/#'+fixtureToken};

test('subscription gate rejects API-key and absent authentication',()=>{
  assert.throws(()=>requireSubscription({type:'apiKey',planType:'pro'}),/仅允许/);
  assert.throws(()=>requireSubscription(null),/仅允许/);
  assert.equal(requireSubscription({type:'chatgpt',planType:'pro'}).type,'chatgpt');
});
test('child process never inherits API credentials or alternate service URLs',()=>{
  const env=childEnvironment({HOME:'/example',PATH:'/usr/bin',HTTPS_PROXY:'http://127.0.0.1:7897',OPENAI_API_KEY:'do-not-send',CODEX_API_KEY:'do-not-send',OPENAI_API_KEY_FILE:'/secret',OPENAI_BASE_URL:'https://example.invalid',CUSTOM_PROVIDER_TOKEN:'do-not-send'});
  assert.equal(env.HOME,'/example');assert.equal(env.HTTPS_PROXY,'http://127.0.0.1:7897');
  for(const key of ['OPENAI_API_KEY','CODEX_API_KEY','OPENAI_API_KEY_FILE','OPENAI_BASE_URL','CUSTOM_PROVIDER_TOKEN'])assert.equal(env[key],undefined);
});
test('native host exposes only the connection protocol and rejects arbitrary operations',async()=>{
  let connected=0;const connect=async()=>{connected++;return fixtureConnection;};
  for(const message of [null,{}, {protocolVersion:2,type:'connect'},{protocolVersion:1,type:'exec',command:'anything'}])assert.throws(()=>handleNativeMessage(message,connect),/不支持/);
  assert.equal(connected,0);
  const good=await handleNativeMessage({protocolVersion:1,type:'connect'},connect);
  assert.equal(good.origin,fixtureConnection.origin);assert.equal(good.protocolVersion,1);assert.match(good.token,/^[a-f0-9]{64}$/);assert.equal(good.apiKey,undefined);
});
test('native framing accepts fragmented input without running a native process',async()=>{
  const input=new PassThrough(),output=new PassThrough();
  const reply=new Promise(resolve=>output.once('data',resolve));
  const stop=serveNativeMessages({input,output,connect:async()=>fixtureConnection,onFatal:()=>assert.fail('unexpected fatal frame')});
  try{
    const data=Buffer.from(JSON.stringify({protocolVersion:1,type:'connect'})),header=Buffer.alloc(4);header.writeUInt32LE(data.length);
    const frame=Buffer.concat([header,data]);input.write(frame.subarray(0,2));input.write(frame.subarray(2,9));input.write(frame.subarray(9));
    const bytes=await reply;assert.equal(bytes.readUInt32LE(),bytes.length-4);assert.deepEqual(JSON.parse(bytes.subarray(4)),fixtureConnection);
  }finally{stop();input.destroy();output.destroy();}
});
test('oversized native messages are rejected before connecting',()=>{
  const input=new PassThrough(),output=new PassThrough();let fatal=0,connected=0,reply;
  output.on('data',bytes=>{reply=JSON.parse(bytes.subarray(4));});
  const stop=serveNativeMessages({input,output,connect:async()=>{connected++;},onFatal:()=>{fatal++;}});
  try{const header=Buffer.alloc(4);header.writeUInt32LE(1048577);input.write(header);assert.match(reply.error,/too large/);assert.equal(connected,0);assert.equal(fatal,1);}
  finally{stop();input.destroy();output.destroy();}
});
test('native connection reads only its temporary root and never starts a process when healthy',async()=>{
  const root=await mkdtemp(join(tmpdir(),'translator-native-fixture-'));
  try{
    await mkdir(join(root,'runtime'));await writeFile(join(root,'runtime','local-token'),fixtureToken,{mode:0o600});
    const connection=await connectNativeHost({root,origin:fixtureConnection.origin,fetchImpl:async url=>{assert.equal(url,fixtureConnection.origin+'/health');return {json:async()=>({program:'codex-inline-translator'})};},launch:()=>assert.fail('must not start a service')});
    assert.deepEqual(connection,fixtureConnection);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('HTTP bridge rejects unauthenticated, foreign-Origin and invalid-Host requests in an isolated server',async()=>{
  const root=await mkdtemp(join(tmpdir(),'translator-http-fixture-'));let bridge;
  try{
    await mkdir(join(root,'runtime'));await writeFile(join(root,'runtime','local-token'),fixtureToken,{mode:0o600});
    const client={status:async()=>assert.fail('unauthorized request reached client'),close:async()=>{}};
    bridge=createTranslationBridge({root,port:0,client,imageCache:{available:async()=>false}});
    const {origin,port}=await bridge.start();assert.notEqual(port,43187);
    assert.equal((await fetch(origin+'/v1/status')).status,401);
    assert.equal((await fetch(origin+'/health',{headers:{Origin:'https://unrelated.example'}})).status,403);
    const invalidHost=await new Promise((resolve,reject)=>{const request=httpRequest(origin+'/health',{headers:{Host:'unrelated.example'}},response=>{response.resume();resolve(response.statusCode);});request.on('error',reject);request.end();});
    assert.equal(invalidHost,403);
    const state=await fetch(origin+'/v1/state',{headers:{Authorization:'Bearer '+fixtureToken}});
    assert.equal(state.status,200);assert.equal((await state.json()).concurrency,30);
    assert.equal(JSON.parse(await readFile(join(root,'runtime','connection.json'),'utf8')).origin,origin);
  }finally{await bridge?.close();await rm(root,{recursive:true,force:true});}
});
