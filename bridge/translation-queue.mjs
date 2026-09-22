/** Independent requests share configured slots; cancellation never strands a queued job. */
export class TranslationQueue {
  constructor(concurrency=2){
    if(!Number.isInteger(concurrency)||concurrency<1||concurrency>30)throw new Error('Invalid concurrency: expected an integer from 1 to 30');
    this.concurrency=concurrency;this.controllers=new Map();this.activeIds=new Set();this.pending=[];
  }
  enqueue(id,task,signal){
    if(this.controllers.has(id))return Promise.reject(new Error('任务编号重复。'));
    const controller=new AbortController();
    let resolve,reject;
    const result=new Promise((yes,no)=>{resolve=yes;reject=no;});
    const job={id,task,controller,resolve,reject,cleanup:null};
    const abort=()=>controller.abort(signal?.reason);
    const cancelQueued=()=>{
      if(this.activeIds.has(id))return;
      const index=this.pending.indexOf(job);if(index<0)return;
      this.pending.splice(index,1);job.cleanup();reject(new Error('翻译已取消'));this.pump();
    };
    job.cleanup=()=>{this.controllers.delete(id);signal?.removeEventListener('abort',abort);controller.signal.removeEventListener('abort',cancelQueued);};
    this.controllers.set(id,controller);this.pending.push(job);
    controller.signal.addEventListener('abort',cancelQueued,{once:true});
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();else this.pump();
    return result;
  }
  pump(){
    while(this.activeIds.size<this.concurrency&&this.pending.length){
      const job=this.pending.shift();this.activeIds.add(job.id);void this.run(job);
    }
  }
  async run(job){
    try{
      const result=await job.task(job.controller.signal);
      if(job.controller.signal.aborted)throw new Error('翻译已取消');
      job.resolve(result);
    }catch(error){job.reject(error);}
    finally{this.activeIds.delete(job.id);job.cleanup();this.pump();}
  }
}
