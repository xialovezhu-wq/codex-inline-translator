import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,writeFileSync,readFileSync,mkdtempSync,rmSync,mkdirSync} from 'node:fs';
import {join,delimiter} from 'node:path';
const execute=promisify(execFile);let tail=Promise.resolve();
function binary(name){const candidates=[`/opt/homebrew/bin/${name}`,`/usr/local/bin/${name}`,...(process.env.PATH||'').split(delimiter).map(p=>join(p,name))];const found=candidates.find(existsSync);if(!found)throw new Error(`缺少本地 ${name}，请运行安装说明中的语音依赖安装步骤。`);return found;}
function pcmEnergy(wav){let offset=12;while(offset+8<wav.length){const length=wav.readUInt32LE(offset+4);if(wav.toString('ascii',offset,offset+4)==='data'){let sum=0,count=0;for(let p=offset+8;p+1<Math.min(wav.length,offset+8+length);p+=2){const value=wav.readInt16LE(p)/32768;sum+=value*value;count++;}return Math.sqrt(sum/Math.max(1,count));}offset+=8+length+(length%2);}return 0;}
export async function transcribe(data,runtime,signal){
  if(typeof data.audioBase64!=='string'||data.audioBase64.length>23000000)throw new Error('音频片段无效或过大。');
  const task=tail.catch(()=>{}).then(async()=>{
    if(signal?.aborted)throw new Error('听译已取消');
    const model=join(runtime,'models','ggml-base.en.bin');if(!existsSync(model))throw new Error('本地语音模型尚未就绪。');
    const audioDirectory=join(runtime,'audio');mkdirSync(audioDirectory,{recursive:true});const directory=mkdtempSync(join(audioDirectory,'segment-'));
    try{
      const input=join(directory,'input.webm'),wav=join(directory,'audio.wav'),output=join(directory,'transcript');
      writeFileSync(input,Buffer.from(data.audioBase64,'base64'),{mode:0o600});
      await execute(binary('ffmpeg'),['-nostdin','-hide_banner','-loglevel','error','-y','-i',input,'-t','35','-vn','-ar','16000','-ac','1','-c:a','pcm_s16le',wav],{signal,timeout:30000,maxBuffer:1024*1024});
      if(pcmEnergy(readFileSync(wav))<0.0025)return {text:'',cues:[],engine:'whisper.cpp',local:true};
      await execute(binary('whisper-cli'),['-m',model,'-f',wav,'-l','en','-t','4','-oj','-of',output,'-nt'],{signal,timeout:90000,maxBuffer:2*1024*1024});
      const parsed=JSON.parse(readFileSync(output+'.json','utf8'));
      const cues=(parsed.transcription||[]).map(t=>({start:(t.offsets?.from||0)/1000,end:(t.offsets?.to||0)/1000,text:String(t.text||'').trim()})).filter(t=>t.text&&!/^\s*[\[(].*[\])]\s*$/.test(t.text));
      return {text:cues.map(c=>c.text).join(' '),cues,engine:'whisper.cpp',local:true};
    }finally{rmSync(directory,{recursive:true,force:true});}
  });tail=task.catch(()=>{});return task;
}
