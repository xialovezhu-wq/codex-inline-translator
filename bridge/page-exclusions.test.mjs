import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {normalizePageRule,isPageExcluded,updatePageRules} from './page-exclusions.mjs';
import {createTranslationBridge} from './server.mjs';
import {ImageJobs} from './image-jobs.mjs';

test('empty exclusions skip URL conversion and immediately honor the first rule',t=>{
 const rules=[],page=new URL('https://example.com/a#part');
 const convert=t.mock.method(page,'toString');
 assert.equal(isPageExcluded(rules,page),false);
 assert.equal(convert.mock.callCount(),0);
 rules.push(normalizePageRule('page','https://example.com/a'));
 assert.equal(isPageExcluded(rules,page),true);
});

test('page and site scopes preserve query, ignore fragment, and do not match other origins',()=>{
 const rules=[normalizePageRule('page','https://example.com/a?q=1#part')];
 assert.equal(isPageExcluded(rules,'https://example.com/a?q=1#next'),true);
 for(const url of ['https://example.com/a?q=2','https://example.com/b','https://other.com/a?q=1'])assert.equal(isPageExcluded(rules,url),false);
 rules.push(normalizePageRule('site','https://example.com/anything'));
 assert.equal(isPageExcluded(rules,'https://example.com/b'),true);
 for(const url of ['https://sub.example.com/b','http://example.com/b','https://example.com:99/b'])assert.equal(isPageExcluded(rules,url),false);
 assert.throws(()=>normalizePageRule('site','javascript:alert(1)'));
 assert.throws(()=>normalizePageRule('page','https://user:secret@example.com'));
 assert.equal(updatePageRules(rules,{action:'add',scope:'site',url:'https://example.com/c'}).length,2);
});

test('HTTP exclusions persist across restart and blocked translations never reach model',async()=>{
 const root=mkdtempSync(join(tmpdir(),'translator-exclusions-'));
 mkdirSync(join(root,'runtime'));writeFileSync(join(root,'runtime','settings.json'),JSON.stringify({enabled:true}));
 const client={close:async()=>{},translate:async()=>{throw new Error('MODEL_MUST_NOT_RUN');}};
 const cache={available:async()=>true,has:async()=>false};
 let bridge=createTranslationBridge({root,client,imageCache:cache,port:0});
 try{
 let {origin}=await bridge.start(); const token=readFileSync(join(root,'runtime','local-token'),'utf8');
 const request=async(path,body)=>{const r=await fetch(origin+'/v1/'+path,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json()};};
 assert.equal((await request('exclusions',{action:'add',scope:'page',url:'https://example.com/a#x'})).status,200);
 let state=(await request('state?pageUrl='+encodeURIComponent('https://example.com/a'))).data;
 assert.equal(state.enabled,false);assert.equal(state.globalEnabled,true);assert.equal(state.pageBlocked,true);
 assert.equal((await request('state?pageUrl='+encodeURIComponent('https://example.com/b'))).data.enabled,true);
 const poll=async page=> (await request('state?fields=enabled&pageUrl='+encodeURIComponent(page))).data;
 assert.deepEqual(await poll('https://example.com/a#part'),{enabled:false});
 assert.deepEqual(await poll('https://example.com/b'),{enabled:true});
 const denied=await request('translate',{pageUrl:'https://example.com/a',items:[{id:'x',text:'hello'}]});
 assert.equal(denied.status,400);assert.match(denied.data.error,/此网页已设为不翻译/);
 await bridge.close();bridge=createTranslationBridge({root,client,imageCache:cache,port:0});({origin}=await bridge.start());
 assert.equal((await request('state')).data.excludedPages.length,1);
 await request('exclusions',{action:'remove',scope:'page',url:'https://example.com/a'});
 assert.equal((await request('state?pageUrl='+encodeURIComponent('https://example.com/a'))).data.enabled,true);
 assert.deepEqual(await poll('https://example.com/a'),{enabled:true});
 await request('enabled',{enabled:false});
 assert.deepEqual(await poll('https://example.com/a'),{enabled:false});
 assert.equal((await request('exclusions',{action:'add',scope:'site',url:'bad-url'})).status,400);
 }finally{await bridge.close();rmSync(root,{recursive:true,force:true});}
});

test('image rules reject new admission, release affected leases, preserve cache and resume removed rules',async()=>{
 const root=mkdtempSync(join(tmpdir(),'image-exclusions-'));let blocked=false;
 const queue=new ImageJobs({file:join(root,'jobs.json'),cache:{available:async()=>true,has:async()=>true},pageAllowed:url=>!blocked||!url.startsWith('https://blocked.example/'),concurrency:2});
 const item=(name,site)=>({imageUrl:`https://images.example/${name}.png`,pageUrl:`https://${site}.example/a`});
 try{
 await queue.enqueue({items:[item('one','blocked'),item('two','allowed')]},true);
 const first=(await queue.claim({workerId:'one'},true)).job;blocked=true;await queue.recover(true);
 assert.equal((await queue.heartbeat(first,true)).accepted,false);
 assert.equal((await queue.complete({...first,outcome:'translated',cacheKey:'kept'},true)).accepted,false);
 assert.equal((await queue.enqueue({items:[item('three','blocked')]},true)).accepted,0);
 const other=(await queue.claim({workerId:'two'},true)).job;assert.match(other.pageUrl,/allowed/);
 await queue.complete({...other,outcome:'translated',cacheKey:'kept'},true);
 assert.equal((await queue.claim({workerId:'three'},true)).job,null);
 blocked=false;const resumed=(await queue.claim({workerId:'four'},true)).job;assert.equal(resumed.id,first.id);
 assert.equal(queue.jobs.get(other.id).cacheKey,'kept');assert.equal(queue.jobs.size,2);
 }finally{rmSync(root,{recursive:true,force:true});}
});


test('local file rules accept encoded or literal Chinese paths, exclude only one file and reject site scope',()=>{
 const raw='file:///Users/test/本地项目/index.html';
 const encoded=new URL(raw).href;
 const rule=normalizePageRule('page',raw+'#timer');
 assert.equal(rule.url,encoded);
 assert.deepEqual(updatePageRules([],{action:'add',scope:'page',url:raw+'#timer'}),[rule]);
 assert.equal(isPageExcluded([rule],encoded+'#controls'),true);
 assert.equal(isPageExcluded([rule],'file:///Users/test/本地项目/other.html'),false);
 assert.throws(()=>normalizePageRule('site',raw),/仅这个网页/);
 assert.throws(()=>normalizePageRule('page','data:text/html,hello'),/无效/);
 assert.equal(updatePageRules([rule],{action:'add',scope:'page',url:encoded}).length,1);
 assert.equal(updatePageRules([rule],{action:'remove',scope:'page',url:raw}).length,0);
});
