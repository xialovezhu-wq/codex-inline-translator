import {createHash} from 'node:crypto';

const cacheCommits=new WeakMap();
const MAX_CACHE_ENTRIES=8000;

async function commitCache(cache,updates,persist,active,skipUnchangedWrites){
  const previous=cacheCommits.get(cache)||Promise.resolve();
  const commit=previous.catch(()=>{}).then(async()=>{
    active();
    // Only opt in when the published map mirrors this writer's durable contents.
    if(skipUnchangedWrites&&cache.size<=MAX_CACHE_ENTRIES&&[...updates].every(([key,text])=>cache.get(key)===text))return;
    // Build from the latest published cache only after earlier commits finish.
    const candidate=new Map(cache);
    for(const [key,text] of updates)candidate.set(key,text);
    while(candidate.size>MAX_CACHE_ENTRIES)candidate.delete(candidate.keys().next().value);
    await persist(candidate);
    // Once persistence succeeds, publish synchronously so disk and memory agree.
    cache.clear();
    for(const [key,text] of candidate)cache.set(key,text);
  });
  cacheCommits.set(cache,commit);
  try{await commit;}
  finally{if(cacheCommits.get(cache)===commit)cacheCommits.delete(cache);}
}

/** Partial output is observable, but never committed to the persistent text cache. */
export async function translateWithCache({items,settings,context,format,signal,cache,translate,persist,onPartial,onCacheHit,skipUnchangedWrites=false}){
  const result=new Map(),missing=[],keys=new Map(),emitted=new Map();
  const {enabled,...cacheSettings}=settings;
  const active=()=>{if(signal?.aborted)throw new Error('翻译已取消');};
  const emit=item=>{
    if(signal?.aborted||emitted.get(item.id)===item.text)return;
    emitted.set(item.id,item.text);
    try{onPartial?.(item);}catch{} // A preview observer cannot change the final result.
  };
  active();
  // Hash the shared part of the v3 JSON array once, keeping existing cache keys byte-for-byte.
  const prefix=items.length>1
    ? createHash('sha256').update(JSON.stringify([3,cacheSettings,context,format]).slice(0,-1)+',')
    : null;
  for(const item of items){
    const key=prefix
      ? prefix.copy().update(JSON.stringify(item.text)+']').digest('hex')
      : createHash('sha256').update(JSON.stringify([3,cacheSettings,context,format,item.text])).digest('hex');
    keys.set(item.id,key);
    if(!item.text.trim()){result.set(item.id,'');emit({id:item.id,text:''});}
    else if(cache.has(key)){const text=cache.get(key);result.set(item.id,text);onCacheHit?.();emit({id:item.id,text});}
    else missing.push(item);
  }
  if(missing.length){
    const output=await translate(missing,settings,{signal,context,format,...(onPartial?{onPartial:emit}:{})});
    active();
    const expected=new Map(missing.map(item=>[item.id,item]));
    if(!Array.isArray(output)||output.length!==missing.length)throw new Error('译文数量或编号不匹配，未保存译文。');
    const validated=new Map();
    for(const item of output){
      if(!expected.has(item?.id)||validated.has(item.id)||typeof item.text!=='string'||!item.text.trim())throw new Error('译文数量或编号不匹配，未保存译文。');
      validated.set(item.id,item.text);
    }
    for(const [id,text] of validated){result.set(id,text);emit({id,text});}
    active();
    const updates=new Map([...validated].map(([id,text])=>[keys.get(id),text]));
    await commitCache(cache,updates,persist,active,skipUnchangedWrites);
  }
  active();
  return items.map(item=>({id:item.id,text:result.get(item.id)}));
}
