import test from 'node:test';
import assert from 'node:assert/strict';
import {CodexClient,DEFAULTS} from './codex.mjs';
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){const client=new CodexClient();client.ensure=async()=>client;return client;}

test('concurrent catalog readers retain per-request subscription checks while sharing paginated discovery',async()=>{
  const client=fixture(),first=deferred();let accounts=0,pages=0;
  client.request=async(method,params)=>{
    if(method==='account/read'){accounts++;return {account:{type:'chatgpt'}};}
    assert.equal(method,'model/list');pages++;
    if(!params.cursor)return first.promise;
    assert.equal(params.cursor,'next');return {data:[{model:'second'}],nextCursor:null};
  };
  const a=client.models(),b=client.models();await tick();assert.equal(accounts,2);assert.equal(pages,1);
  first.resolve({data:[{model:'first'}],nextCursor:'next'});
  assert.deepEqual(await a,[{model:'first'},{model:'second'}]);assert.deepEqual(await b,await a);assert.equal(pages,2);
  await client.models();assert.equal(accounts,3);assert.equal(pages,4); // New work refreshes, no stale TTL.
});
test('a new connection generation never reuses an old in-flight model list',async()=>{
  const client=fixture(),old=deferred();let lists=0;
  client.request=async method=>method==='account/read'?{account:{type:'chatgpt'}}:++lists===1?old.promise:{data:[{model:'new'}],nextCursor:null};
  const first=client.models(),rejected=assert.rejects(first,/连接已更新/);await tick();client.generation++;
  assert.deepEqual(await client.models(),[{model:'new'}]);old.resolve({data:[{model:'old'}],nextCursor:null});await rejected;
});
test('catalog failure is not cached and API-key identities never discover models',async()=>{
  const client=fixture();let lists=0,type='apiKey';
  client.request=async method=>{if(method==='account/read')return {account:{type}};if(++lists===1)throw new Error('discovery failed');return {data:[],nextCursor:null};};
  await assert.rejects(client.models(),/仅允许/);assert.equal(lists,0);type='chatgpt';
  await assert.rejects(client.models(),/discovery failed/);assert.deepEqual(await client.models(),[]);assert.equal(lists,2);
});
test('one translation performs one subscription check and still rejects an unavailable model',async()=>{
  const client=fixture();let accounts=0,lists=0;
  client.request=async method=>{if(method==='account/read'){accounts++;return {account:{type:'chatgpt'}};}assert.equal(method,'model/list');lists++;return {data:[],nextCursor:null};};
  await assert.rejects(client.translate([{id:'x',text:'neutral'}],DEFAULTS),/没有提供/);assert.equal(accounts,1);assert.equal(lists,1);
});
