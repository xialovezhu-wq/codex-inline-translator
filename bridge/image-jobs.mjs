import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync,renameSync,mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {classifyImageFailure,imageRetryDelay,imageRetryStage} from './retry-policy.mjs';

const policies=new Set(['','no-referrer','no-referrer-when-downgrade','origin','origin-when-cross-origin','same-origin','strict-origin','strict-origin-when-cross-origin','unsafe-url']);
function httpUrl(value){
  const url=new URL(String(value));
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.href.length>8192)throw new Error('图片或页面地址无效。');
  url.hash='';return url.href;
}
const publicJob=job=>Object.fromEntries(Object.entries(job).filter(([key])=>!['leaseId','workerId','leaseUntil'].includes(key)));
const imageJobId=imageUrl=>createHash('sha256').update('reader-image-v1\n'+imageUrl).digest('hex');
function requestedIds(input){
  if(input?.ids===undefined)return null;
  if(!Array.isArray(input.ids)||input.ids.some(id=>typeof id!=='string'||!id))throw new Error('任务编号列表无效。');
  return new Set(input.ids);
}
const isRetryJob=job=>job.state==='failed'||(['queued','running'].includes(job.state)&&(Number(job.failures)>0||Boolean(job.recovery&&job.recovery.status!=='completed')));
function sourceIdentity(value){
  const url=new URL(httpUrl(value));
  // The reader rotates full-size image CDN hosts on reload. Keep the image path,
  // format and query intact; thumbnail hosts and unrelated sites are not aliases.
  if(/^i\d*\.nhentai\.net$/.test(url.hostname)&&/^\/galleries\/\d+\/\d+\.(?:png|jpe?g|webp|avif|gif)$/i.test(url.pathname))url.hostname='i.nhentai.net';
  return url.href;
}
function clearedSourceSet(descriptors){
  const sources=new Set();
  for(const descriptor of descriptors.values())try{sources.add(sourceIdentity(descriptor.imageUrl));}catch{}
  return sources;
}

/** Small durable descriptors only. All image bytes stay in the worker or on T9. */
export class ImageJobs {
  constructor({file,cache,now=()=>Date.now(),leaseMs=60000,concurrency=1,pageAllowed=()=>true}){
    if(!Number.isInteger(concurrency)||concurrency<1||concurrency>30)throw new Error('图片并发数必须是 1–30 的整数。');
    this.pageAllowed=pageAllowed;this.file=file;this.cache=cache;this.now=now;this.leaseMs=leaseMs;this.concurrency=concurrency;this.jobs=new Map();this.cleared=new Map();this.clearedSources=new Set();this.cachedSources=new Map();this.mutations=Promise.resolve();
    try{const saved=JSON.parse(readFileSync(file,'utf8'));if(saved.version===1){
      for(const descriptor of saved.cleared||[])if(descriptor?.id&&descriptor.imageUrl)this.cleared.set(descriptor.id,descriptor);
      this.clearedSources=clearedSourceSet(this.cleared);
      for(const job of saved.jobs||[]){
        if(!job?.id||!job.imageUrl||this.cleared.has(job.id))continue;
        if(job.state==='running')Object.assign(job,{state:'queued',stage:'等待后台恢复',leaseId:null,workerId:null,leaseUntil:0});
        this.jobs.set(job.id,job);
        this.rememberCache(job);
      }
    }}catch{}
  }
  save({jobs=this.jobs,cleared=this.cleared}={}){mkdirSync(dirname(this.file),{recursive:true});const temp=this.file+'.tmp';writeFileSync(temp,JSON.stringify({version:1,jobs:[...jobs.values()],cleared:[...cleared.values()]}),{mode:0o600});renameSync(temp,this.file);}
  mutate(action){const run=this.mutations.catch(()=>{}).then(action);this.mutations=run.then(()=>{},()=>{});return run;}
  available(){return this.cache.available();}
  isClearedImage(imageUrl){return this.cleared.has(imageJobId(imageUrl))||this.clearedSources.has(sourceIdentity(imageUrl));}
  rememberCache(job){if(job.state==='completed'&&job.outcome==='translated'&&job.cacheKey)this.cachedSources.set(sourceIdentity(job.imageUrl),job.cacheKey);}
  useCache(job,cacheKey){
    Object.assign(job,{state:'completed',stage:'已读取 T9 译图',cacheKey,outcome:'translated',cacheHit:true,error:'',errorCode:'',workerId:null,leaseId:null,leaseUntil:0,retryAt:0,recovery:job.recovery?{...job.recovery,status:'completed',nextRetryAt:0}:null,updatedAt:this.now()});
    this.rememberCache(job);
  }
  release(job,stage){Object.assign(job,{state:'queued',stage,leaseId:null,workerId:null,leaseUntil:0,updatedAt:this.now()});}
  scheduleRecovery(job,classification,{migrated=false}={}){
    const delay=imageRetryDelay(job.failures,classification),retryAt=this.now()+delay;
    this.release(job,imageRetryStage(classification,delay));
    job.retryAt=retryAt;
    job.recovery={policy:classification.kind,reason:classification.reason,status:'waiting',nextRetryAt:retryAt,retryAfterMs:classification.retryAfterMs,...(migrated?{migratedAt:this.now()}: {})};
  }
  // Called only from mutate-owned operations, including read APIs that recover leases.
  recoverJobs(enabled,available){
    let changed=false,hasExcluded=false;
    for(const job of this.jobs.values()){
      if(job.state==='completed')continue;
      if(job.state==='running'&&job.leaseUntil<this.now()){this.release(job,'后台连接恢复后继续');changed=true;}
      if(!this.pageAllowed(job.pageUrl)){
        hasExcluded=true;
        if(['queued','running'].includes(job.state)&&job.stage!=='此网页已设为不翻译'){this.release(job,'此网页已设为不翻译');changed=true;}
        continue;
      }
      if(!enabled||!available){
        if(['queued','running'].includes(job.state)){
          const stage=!enabled?'自动翻译已暂停':'等待 T9 数据盘连接';
          if(job.state==='running'||job.stage!==stage||job.recovery&&job.recovery.status!=='paused'){
            this.release(job,stage);if(job.recovery)job.recovery={...job.recovery,status:'paused'};changed=true;
          }
        }
        continue;
      }
      if(job.state==='failed'&&(!job.recovery||job.recovery.policy==='automatic')){
        const classification=classifyImageFailure({error:job.error,errorCode:job.errorCode,retryAfterMs:job.recovery?.retryAfterMs});
        if(classification.kind==='automatic'){this.scheduleRecovery(job,classification,{migrated:true});changed=true;}
      }else if(job.state==='queued'&&(job.recovery?.status==='paused'||job.recovery?.status==='running')){
        job.recovery={...job.recovery,status:'waiting'};
        job.stage=job.recovery.policy==='manual'?'等待后台重试':imageRetryStage({kind:job.recovery.policy,reason:job.recovery.reason},Math.max(0,job.retryAt-this.now()));job.updatedAt=this.now();changed=true;
      }else if(job.state==='queued'&&['自动翻译已暂停','等待 T9 数据盘连接','此网页已设为不翻译'].includes(job.stage)){
        job.stage='等待后台恢复';job.updatedAt=this.now();changed=true;
      }
    }
    if(changed)this.save();
    return hasExcluded;
  }
  recover(enabled=false){return this.mutate(async()=>{const available=await this.available();this.recoverJobs(enabled,available);return {enabled,available};});}
  projection(all=[...this.jobs.values()],includePositions=true){
    const counts={queued:0,running:0,completed:0,failed:0},pending=includePositions?[]:null;
    for(const job of all){
      if(job.state in counts)counts[job.state]++;
      if(job.state!=='queued')continue;
      if(pending)pending.push(job);
      // Retain ordering errors for malformed timestamps from older queue files.
      else if(typeof job.createdAt!=='number')return this.projection(all);
    }
    if(!pending)return {counts,positions:null};
    pending.sort((a,b)=>a.createdAt-b.createdAt);
    const positions=new Map(pending.map((job,index)=>[job.id,index+counts.running]));
    return {counts,positions};
  }
  view(job,projection=this.projection()){
    return {...publicJob(job),position:job.state==='queued'?(projection.positions.get(job.id)??projection.counts.running-1):0};
  }
  snapshot(enabled,filter={}){return this.mutate(()=>this.snapshotLocked(enabled,filter));}
  async snapshotLocked(enabled,filter={}){
    const available=await this.available();this.recoverJobs(enabled,available);
    return this.snapshotView(enabled,available,filter);
  }
  snapshotPositions(all,selected,running){
    const visible=selected.length===all.length?null:new Set(selected.filter(job=>job.state==='queued'));
    if(visible?.size===0)return null;
    // Registration order is already stable for equal timestamps. Fall back to
    // the original ordering for clock reversals or non-comparable timestamps.
    const pending=all.filter(job=>job.state==='queued');
    if(!pending.every((job,i)=>!i||pending[i-1].createdAt<=job.createdAt)){
      pending.sort((a,b)=>a.createdAt-b.createdAt);
    }
    const positions=new Map();
    for(let i=0;i<pending.length;i++){
      const job=pending[i];
      if(!visible||visible.has(job))positions.set(job.id,i+running);
    }
    return positions;
  }
  recentJobs(all){
    const limit=50,tailStart=all.length-limit;
    // Keep the original comparator's coercion and errors for older queue files.
    const fullWindow=()=>all.toSorted((a,b)=>b.updatedAt-a.updatedAt).slice(0,limit);
    if(tailStart<=0)return fullWindow();
    // The heap root is the last qualifying job. Later registrations lose ties.
    const oldestFirst=(a,b)=>a.time-b.time||b.index-a.index;
    const heap=[];
    for(let i=tailStart;i<all.length;i++){
      const time=all[i].updatedAt;
      if(!Number.isFinite(time))return fullWindow();
      heap.push({time,index:i});
    }
    heap.sort(oldestFirst);
    // Visit both ends of the remaining range to avoid repeated replacements
    // in long ascending or descending runs. Every index is still considered.
    let left=0,right=tailStart-1;
    for(let step=0;step<tailStart;step++){
      const i=step%2?right--:left++;
      const time=all[i].updatedAt;
      if(!Number.isFinite(time))return fullWindow();
      const entry=heap[0];
      if(time<entry.time||time===entry.time&&i>entry.index)continue;
      // Replace the root and restore heap order along one path.
      entry.time=time;entry.index=i;
      let slot=0;
      while(2*slot+1<limit){
        let child=2*slot+1;
        if(child+1<limit&&oldestFirst(heap[child+1],heap[child])<0)child++;
        if(oldestFirst(entry,heap[child])<=0)break;
        heap[slot]=heap[child];
        slot=child;
      }
      heap[slot]=entry;
    }
    return heap.sort((a,b)=>oldestFirst(b,a)).map(entry=>all[entry.index]);
  }
  snapshotView(enabled,available,filter={}){
    const all=[...this.jobs.values()],projection=this.projection(all,false),{counts}=projection;
    let selected=all,clearedImageUrls;
    if(Array.isArray(filter.ids)){
      const ids=filter.ids.length?new Set(filter.ids):null;
      selected=ids?selected.filter(j=>ids.has(j.id)):[];
    }
    if(Array.isArray(filter.imageUrls)){
      const requested=filter.imageUrls.map(value=>({original:String(value),normalized:httpUrl(value)}));
      const urls=new Set(requested.map(value=>value.normalized));selected=selected.filter(j=>urls.has(j.imageUrl));
      clearedImageUrls=[...new Set(requested.filter(value=>this.isClearedImage(value.normalized)).map(value=>value.original))];
    }
    if(!Array.isArray(filter.ids)&&!Array.isArray(filter.imageUrls)){
      selected=this.recentJobs(all);
      if(filter.summary===true){
        // The settings panel prefers a running job within the same recent window as the full view.
        const active=selected.find(job=>job.state==='running');
        const failed=selected.find(job=>job.state==='failed');
        const jobs=active?[{state:'running',stage:active.stage}]:failed?[{state:'failed',error:failed.error}]:[];
        return {enabled,available,counts,jobs};
      }
    }
    if(selected.length&&counts.queued&&!projection.positions)projection.positions=this.snapshotPositions(all,selected,counts.running);
    return {enabled,available,paused:!enabled||!available,concurrency:this.concurrency,counts,total:all.length,clearedCount:this.cleared.size,...(clearedImageUrls?{clearedImageUrls}:{}),jobs:selected.map(j=>this.view(j,projection))};
  }
  enqueue(input,enabled){return this.mutate(async()=>{
    const items=input?.items;if(!Array.isArray(items)||items.length<1||items.length>80)throw new Error('每批登记 1–80 张图片。');
    if(!enabled)return {...await this.snapshotLocked(false,{ids:[]}),accepted:0};
    const ids=[],clearedImageUrls=new Set(),diskReady=await this.available();let suppressed=0,changed=false;
    for(const item of items){
      const imageUrl=httpUrl(item.imageUrl),pageUrl=httpUrl(item.pageUrl||imageUrl);
      if(!this.pageAllowed(pageUrl)){suppressed++;continue;}
      const referrerPolicy=policies.has(item.referrerPolicy)?item.referrerPolicy:'strict-origin-when-cross-origin';
      const id=imageJobId(imageUrl);
      if(this.isClearedImage(imageUrl)){suppressed++;clearedImageUrls.add(String(item.imageUrl));continue;}
      ids.push(id);
      const now=this.now();let job=this.jobs.get(id);
      if(!job){job={id,imageUrl,pageUrl,referrerPolicy,state:'queued',stage:'已加入后台队列',createdAt:now,updatedAt:now,lastSeenAt:now,attempts:0,failures:0,cacheKey:null,outcome:null,error:'',errorCode:'',retryAt:0,recovery:null};this.jobs.set(id,job);changed=true;}
      else{
        job.lastSeenAt=now;
        if(job.state!=='running'&&(job.pageUrl!==pageUrl||job.referrerPolicy!==referrerPolicy)){Object.assign(job,{pageUrl,referrerPolicy});changed=true;}
        if(diskReady&&job.state==='completed'&&(job.needsOcrRecheck===true||job.outcome!=='no-text'&&(!job.cacheKey||!await this.cache.has(job.cacheKey)))){this.release(job,job.needsOcrRecheck?'旧 OCR 结果已失效，等待重新识别':'缓存已清理，等待重新翻译');delete job.needsOcrRecheck;job.cacheKey=null;job.error='';job.errorCode='';job.failures=0;job.retryAt=0;job.recovery=null;changed=true;}
      }
      const cachedKey=this.cachedSources.get(sourceIdentity(imageUrl));
      if(diskReady&&cachedKey&&['queued','failed'].includes(job.state)){
        if(await this.cache.has(cachedKey)){this.useCache(job,cachedKey);changed=true;}
        else this.cachedSources.delete(sourceIdentity(imageUrl));
      }
    }
    if(changed)this.save();return {...await this.snapshotLocked(enabled,{ids}),accepted:ids.length,suppressed,clearedImageUrls:[...clearedImageUrls]};
  });}
  cacheLink(data,enabled){return this.mutate(async()=>{
    const job=this.jobs.get(data.id);
    if(!enabled||!job||job.imageUrl!==httpUrl(data.imageUrl)||!await this.available())return {linked:false};
    if(!data.cacheKey||!await this.cache.has(data.cacheKey))return {linked:false};
    // The lightweight lookup must never take ownership away from an active worker.
    if(job.state==='running')return {linked:false};
    if(job.state!=='completed'||job.cacheKey!==data.cacheKey){this.useCache(job,data.cacheKey);this.save();}
    return {linked:true,job:this.view(job)};
  });}
  claim({workerId},enabled){return this.mutate(async()=>{
    const available=await this.available(),hasExcluded=this.recoverJobs(enabled,available);
    if(!enabled||!available)return {enabled,available,job:null};
    if(typeof workerId!=='string'||!workerId||workerId.length>160)throw new Error('后台工作进程编号无效。');
    if([...this.jobs.values()].filter(j=>j.state==='running').length>=this.concurrency)return {enabled,available,job:null};
    // Keep excluded pages from consuming a clock read before the next queued job.
    const eligible=hasExcluded
      ? j=>this.pageAllowed(j.pageUrl)&&j.retryAt<=this.now()
      : j=>j.retryAt<=this.now()&&this.pageAllowed(j.pageUrl);
    const job=[...this.jobs.values()].filter(j=>j.state==='queued'&&eligible(j)).sort((a,b)=>a.createdAt-b.createdAt)[0];
    if(!job)return {enabled,available,job:null};
    Object.assign(job,{state:'running',stage:'后台获取图片',error:'',errorCode:'',workerId,leaseId:randomUUID(),leaseUntil:this.now()+this.leaseMs,updatedAt:this.now(),attempts:job.attempts+1,...(job.recovery?{recovery:{...job.recovery,status:'running',nextRetryAt:0}}:{})});
    this.save();return {enabled,available,job:{...job}};
  });}
  lease(data){const job=this.jobs.get(data.id);return job?.state==='running'&&this.pageAllowed(job.pageUrl)&&job.leaseId===data.leaseId&&job.leaseUntil>=this.now()?job:null;}
  heartbeat(data,enabled){return this.mutate(async()=>{
    const available=await this.available(),job=this.lease(data);if(!job)return {accepted:false,enabled,available};
    if(!enabled||!available){this.release(job,!enabled?'自动翻译已暂停':'等待 T9 数据盘连接');if(job.recovery)job.recovery={...job.recovery,status:'paused'};this.save();return {accepted:false,enabled,available};}
    const stage=String(data.stage||job.stage).slice(0,160),changed=stage!==job.stage;
    Object.assign(job,{stage,leaseUntil:this.now()+this.leaseMs,updatedAt:this.now()});if(changed)this.save();return {accepted:true,enabled,available};
  });}
  complete(data,enabled){return this.mutate(async()=>{
    const job=this.lease(data);if(!job)return {accepted:false};
    const available=await this.available();
    if(!enabled||!available){this.release(job,!enabled?'自动翻译已暂停':'等待 T9 数据盘连接');if(job.recovery)job.recovery={...job.recovery,status:'paused'};this.save();return {accepted:false};}
    if(!['translated','no-text'].includes(data.outcome))throw new Error('完成状态无效。');
    if(data.outcome==='translated'&&(!data.cacheKey||!await this.cache.has(data.cacheKey))){this.release(job,'等待将译图保存到 T9');this.save();return {accepted:false,reason:'T9_CACHE_MISSING'};}
    Object.assign(job,{state:'completed',stage:data.outcome==='no-text'?'无需翻译':'已保存到 T9',cacheKey:data.outcome==='translated'?data.cacheKey:null,outcome:data.outcome,error:'',errorCode:'',workerId:null,leaseId:null,leaseUntil:0,retryAt:0,recovery:job.recovery?{...job.recovery,status:'completed',nextRetryAt:0}:null,updatedAt:this.now()});
    this.rememberCache(job);
    this.save();return {accepted:true,job:this.view(job)};
  });}
  fail(data,enabled){return this.mutate(async()=>{
    const job=this.lease(data);if(!job)return {accepted:false};
    const available=await this.available();
    if(!enabled||!available){this.release(job,!enabled?'自动翻译已暂停':'等待 T9 数据盘连接');if(job.recovery)job.recovery={...job.recovery,status:'paused'};this.save();return {accepted:true};}
    job.error=String(data.error||'图片处理失败').slice(0,600);
    job.errorCode=typeof(data.code??data.errorCode)==='string'?String(data.code??data.errorCode).slice(0,100):'';
    const classification=classifyImageFailure({...data,error:job.error,errorCode:job.errorCode});
    if(classification.kind!=='cancelled')job.failures=Math.max(0,Number(job.failures)||0)+1;
    if(classification.kind==='automatic'||classification.kind==='limited'&&job.failures<3)this.scheduleRecovery(job,classification);
    else Object.assign(job,{state:'failed',stage:classification.kind==='cancelled'?'已取消，等待手动恢复':'后台处理失败，已停止自动重试',leaseId:null,workerId:null,leaseUntil:0,retryAt:0,recovery:{policy:'manual',reason:classification.reason,status:classification.kind==='cancelled'?'paused':'stopped',nextRetryAt:0},updatedAt:this.now()});
    this.save();return {accepted:true,job:this.view(job)};
  });}
  pause(){return this.mutate(async()=>{this.recoverJobs(false,true);});}
  clearRetries(input,enabled){return this.clearMatching(input,enabled,isRetryJob);}
  clearQueue(input,enabled){return this.clearMatching(input,enabled,job=>['queued','running','failed'].includes(job.state));}
  clearMatching(input,enabled,matches){return this.mutate(async()=>{
    const ids=requestedIds(input),jobs=new Map(this.jobs),cleared=new Map(this.cleared);
    const counts={cleared:0,pending:0,running:0,failed:0};
    for(const job of this.jobs.values())if((!ids||ids.has(job.id))&&matches(job)){
      // Keep no result, error, or lease data in the suppression record.
      cleared.set(job.id,{id:job.id,imageUrl:job.imageUrl,pageUrl:job.pageUrl,referrerPolicy:job.referrerPolicy,clearedAt:this.now()});
      jobs.delete(job.id);counts.cleared++;counts[job.state==='queued'?'pending':job.state]++;
    }
    if(counts.cleared){
      // Persist deletion and suppression together before publishing or revoking leases.
      this.save({jobs,cleared});this.jobs=jobs;this.cleared=cleared;this.clearedSources=clearedSourceSet(cleared);
    }
    let available=false;try{available=await this.available();}catch{}
    // Clearing retries must not recover, pause, or otherwise mutate unrelated jobs.
    return {...counts,snapshot:this.snapshotView(enabled,available)};
  });}
  retry(input,enabled){return this.mutate(async()=>{
    const ids=requestedIds(input),jobs=new Map(this.jobs),cleared=new Map(this.cleared);
    // Only explicit IDs can release tombstones. A bulk retry never revives cleared jobs.
    if(ids)for(const id of ids){
      const descriptor=cleared.get(id);if(!descriptor)continue;
      const source=sourceIdentity(descriptor.imageUrl);
      for(const [aliasId,alias] of cleared)if(sourceIdentity(alias.imageUrl)===source)cleared.delete(aliasId);
      const now=this.now();jobs.set(id,{id,imageUrl:descriptor.imageUrl,pageUrl:descriptor.pageUrl,referrerPolicy:descriptor.referrerPolicy,state:'queued',stage:'等待后台重试',createdAt:now,updatedAt:now,lastSeenAt:now,attempts:0,failures:0,cacheKey:null,outcome:null,error:'',errorCode:'',retryAt:0,recovery:null});
    }
    for(const [id,existing] of jobs)if(existing.state!=='running'&&(ids?ids.has(id):existing.state==='failed')){
      const job={...existing};this.release(job,'等待后台重试');
      Object.assign(job,{error:'',errorCode:'',failures:0,retryAt:0,cacheKey:null,outcome:null,recovery:{policy:'manual',reason:'user-requested',status:'waiting',nextRetryAt:0}});jobs.set(id,job);
    }
    this.save({jobs,cleared});this.jobs=jobs;this.cleared=cleared;this.clearedSources=clearedSourceSet(cleared);return this.snapshotLocked(enabled);
  });}
}
