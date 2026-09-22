import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,access,utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ImageCache} from './image-cache.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRa8AAAAASUVORK5CYII=','base64');
test('translated image survives new cache instance and missing disk never creates a fallback',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'translator-cache-'));
  const directory=join(temp,'app/images'),key='a'.repeat(64),metadata={record:{translations:[{text:'你好'}]},summary:{}};
  try{
    const first=new ImageCache({directory,available:async()=>true});
    assert.equal((await first.put({key,image:png.toString('base64'),metadata})).saved,true);
    const second=new ImageCache({directory,available:async()=>true});const hit=await second.get(key);
    assert.equal(hit.hit,true);assert.deepEqual(Buffer.from(hit.image,'base64'),png);assert.deepEqual(hit.metadata,metadata);
    const offlineDirectory=join(temp,'missing-volume/app/images');
    const offline=new ImageCache({directory:offlineDirectory,available:async()=>false});
    assert.equal((await offline.get(key)).hit,false);assert.equal((await offline.put({key,image:png.toString('base64'),metadata})).saved,false);
    await assert.rejects(access(join(temp,'missing-volume')));
    await assert.rejects(first.get('../outside'));
  }finally{await rm(temp,{recursive:true,force:true});}
});
test('disk budget removes least recently used image and its metadata',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'translator-cache-budget-')),directory=join(temp,'app/images');
  try{
    const cache=new ImageCache({directory,available:async()=>true,maxBytes:png.length});
    const a='a'.repeat(64),b='b'.repeat(64);
    await cache.put({key:a,image:png.toString('base64'),metadata:{}});
    await utimes(join(directory,a+'.png'),new Date(0),new Date(0));
    await cache.put({key:b,image:png.toString('base64'),metadata:{}});
    assert.equal((await cache.get(a)).hit,false);assert.equal((await cache.get(b)).hit,true);
    assert.equal((await cache.stats()).entries,1);await cache.clear();assert.equal((await cache.stats()).entries,0);
  }finally{await rm(temp,{recursive:true,force:true});}
});

test('default T9 cache has no capacity eviction and keeps files until explicit clear',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'translator-cache-unlimited-')),directory=join(temp,'app/images');
  try{
    const cache=new ImageCache({directory,available:async()=>true});
    await cache.put({key:'a'.repeat(64),image:png.toString('base64'),metadata:{}});
    await cache.put({key:'b'.repeat(64),image:png.toString('base64'),metadata:{}});
    // Unlimited writes must not enumerate old files to choose eviction candidates.
    const entries=cache.entries.bind(cache);
    cache.entries=async()=>{throw new Error('Unexpected automatic eviction scan');};
    await cache.prune();
    cache.entries=entries;
    const stats=await cache.stats();
    assert.equal(stats.maxBytes,null);assert.equal(stats.unlimited,true);assert.equal(stats.entries,2);
    await cache.clear();assert.equal((await cache.stats()).entries,0);
  }finally{await rm(temp,{recursive:true,force:true});}
});

test('stats coalesces scans and invalidates on writes, removals, explicit refresh, expiry and missing volume',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'translator-cache-stats-'));let now=0,online=true,scans=0;
  const cache=new ImageCache({directory:join(temp,'images'),available:async()=>online,now:()=>now,statsTtlMs:30});
  const entries=cache.entries.bind(cache);cache.entries=async()=>{scans++;return entries();};
  try{
    await Promise.all([cache.stats(),cache.stats(),cache.stats()]);assert.equal(scans,1);
    await cache.stats();assert.equal(scans,1);
    await cache.put({key:'a'.repeat(64),image:png.toString('base64'),metadata:{}});
    assert.equal((await cache.stats()).entries,1);assert.equal(scans,2);
    await cache.stats({refresh:true});assert.equal(scans,3);
    now=30;await cache.stats();assert.equal(scans,4);
    online=false;assert.equal((await cache.stats()).available,false);assert.equal(scans,4);
    online=true;await cache.stats();assert.equal(scans,5);
    await cache.remove('a'.repeat(64));assert.equal((await cache.stats()).entries,0);assert.equal(scans,6);
    await cache.clear();await cache.stats();assert.equal(scans,8); // clear scan plus invalidated statistics.
  }finally{await rm(temp,{recursive:true,force:true});}
});
test('a scan that overlaps a write cannot publish a stale statistics cache',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'translator-cache-stats-race-'));
  const cache=new ImageCache({directory:join(temp,'images'),available:async()=>true});
  let release,entered;const gate=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;}),entries=cache.entries.bind(cache);let scans=0;
  cache.entries=async()=>{scans++;const result=await entries();if(scans===1){entered();await gate;}return result;};
  try{
    const first=cache.stats();await started;
    await cache.put({key:'a'.repeat(64),image:png.toString('base64'),metadata:{}});release();await first;
    assert.equal((await cache.stats()).entries,1);assert.equal(scans,2);
  }finally{release();await rm(temp,{recursive:true,force:true});}
});
