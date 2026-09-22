import {stat,readFile,writeFile,rename,mkdir,readdir,rm,utimes} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {randomBytes} from 'node:crypto';

export const IMAGE_CACHE_VOLUME=process.env.TRANSLATOR_CACHE_VOLUME||'/Volumes/T9-Data';
export const IMAGE_CACHE_DIRECTORY=join(IMAGE_CACHE_VOLUME,'CodexInlineTranslator/image-cache');
// null means retain files until the user explicitly clears this cache.
const LIMIT=null;
const PNG=Buffer.from([137,80,78,71,13,10,26,10]);

/** File-backed cache; no image index or decoded images are held in memory. */
export class ImageCache {
  constructor({directory=IMAGE_CACHE_DIRECTORY,volume=IMAGE_CACHE_VOLUME,maxBytes=LIMIT,available,statsTtlMs=30000,now=()=>Date.now()}={}){
    this.directory=directory;this.volume=volume;this.maxBytes=maxBytes;
    this.available=available||(async()=>{try{const [disk,root]=await Promise.all([stat(this.volume),stat('/')]);return disk.isDirectory()&&disk.dev!==root.dev;}catch{return false;}});
    this.writes=Promise.resolve();
    this.statsTtlMs=statsTtlMs;this.now=now;this.statsRevision=0;this.statsSummary=null;this.statsFlight=null;
  }
  key(value){if(!/^[a-f0-9]{64}$/.test(value||''))throw new Error('译图缓存编号无效。');return value;}
  async has(key){
    key=this.key(key);if(!await this.available())return false;
    try{const [png,json]=await Promise.all([stat(join(this.directory,key+'.png')),stat(join(this.directory,key+'.json'))]);return png.isFile()&&png.size>8&&json.isFile()&&json.size>0;}catch{return false;}
  }
  async get(key){
    key=this.key(key);if(!await this.available())return {hit:false,available:false};
    try{
      const [bytes,json]=await Promise.all([readFile(join(this.directory,key+'.png')),readFile(join(this.directory,key+'.json'),'utf8')]);
      const meta=JSON.parse(json);if(meta.version!==1||!bytes.subarray(0,8).equals(PNG))return {hit:false,available:true};
      const now=new Date();await utimes(join(this.directory,key+'.png'),now,now).catch(()=>{});
      return {hit:true,available:true,image:bytes.toString('base64'),metadata:meta.metadata};
    }catch{return {hit:false,available:true};}
  }
  async put({key,image,metadata}){
    key=this.key(key);if(!await this.available())return {saved:false,available:false};
    const bytes=Buffer.from(String(image||'').replace(/^data:image\/png;base64,/,''),'base64');
    const json=JSON.stringify({version:1,metadata});
    if(bytes.length>32*1024*1024||!bytes.subarray(0,8).equals(PNG)||json.length>5000000)throw new Error('译图缓存内容无效或过大。');
    const run=this.writes.catch(()=>{}).then(async()=>{
      if(!await this.available())return {saved:false,available:false};
      // Never recreate a missing mount point on the internal disk.
      for(const directory of [dirname(this.directory),this.directory])await mkdir(directory,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
      const nonce=randomBytes(6).toString('hex');
      const imageTemp=join(this.directory,`${key}.${nonce}.tmp`),jsonTemp=imageTemp+'.json';
      try{
        await writeFile(imageTemp,bytes,{mode:0o600});await writeFile(jsonTemp,json,{mode:0o600});
        await rename(imageTemp,join(this.directory,key+'.png'));await rename(jsonTemp,join(this.directory,key+'.json'));
        await this.prune();return {saved:true,available:true};
      }finally{this.invalidateStats();await rm(imageTemp,{force:true}).catch(()=>{});await rm(jsonTemp,{force:true}).catch(()=>{});}
    });
    this.writes=run.then(()=>{},()=>{});return run;
  }
  async entries(){
    try{const names=(await readdir(this.directory)).filter(n=>/^[a-f0-9]{64}\.png$/.test(n));
      const entries=[];
      for(let offset=0;offset<names.length;offset+=32){
        const batch=await Promise.all(names.slice(offset,offset+32).map(async name=>{try{const info=await stat(join(this.directory,name));return {key:name.slice(0,-4),bytes:info.size,used:info.mtimeMs};}catch{return null;}}));
        entries.push(...batch.filter(Boolean));
      }
      return entries;
    }catch{return [];}
  }
  async prune(){
    if(this.maxBytes===null)return;
    const entries=(await this.entries()).sort((a,b)=>a.used-b.used);let bytes=entries.reduce((sum,e)=>sum+e.bytes,0);
    for(const entry of entries){if(bytes<=this.maxBytes)break;await this.remove(entry.key);bytes-=entry.bytes;}
  }
  invalidateStats(){this.statsRevision++;this.statsSummary=null;}
  async remove(key){try{await Promise.all(['.png','.json'].map(ext=>rm(join(this.directory,key+ext),{force:true})));}finally{this.invalidateStats();}}
  async stats({refresh=false}={}){
    const available=await this.available();
    const describe=summary=>({available,directory:this.directory,...summary,maxBytes:this.maxBytes,unlimited:this.maxBytes===null});
    if(!available){this.invalidateStats();return describe({entries:0,bytes:0});}
    if(refresh)this.invalidateStats();
    if(this.statsSummary&&this.now()<this.statsSummary.expiresAt)return describe(this.statsSummary.value);
    const revision=this.statsRevision;
    if(!this.statsFlight||this.statsFlight.revision!==revision){
      const flight={revision,promise:null};
      flight.promise=this.entries().then(entries=>{
        const value={entries:entries.length,bytes:entries.reduce((n,e)=>n+e.bytes,0)};
        if(this.statsRevision===revision)this.statsSummary={value,expiresAt:this.now()+this.statsTtlMs};
        return value;
      }).finally(()=>{if(this.statsFlight===flight)this.statsFlight=null;});
      this.statsFlight=flight;
    }
    return describe(await this.statsFlight.promise);
  }
  async clear(){
    const run=this.writes.catch(()=>{}).then(async()=>{if(!await this.available())return {cleared:false,available:false};for(const e of await this.entries())await this.remove(e.key);this.invalidateStats();return {cleared:true,available:true};});
    this.writes=run.then(()=>{},()=>{});return run;
  }
}
