import { describe, expect, it } from 'vitest';
import { readTranslationStream, CODEX_TRANSLATION_STREAM_PORT } from '../../apps/extension/src/shared/translationStreamProtocol';
import { createTranslationStreamClient } from '../../apps/extension/src/codex/translationStream';
import { handleTranslationStreamPort } from '../../apps/extension/src/background/translationStream';
import { createLocalExtensionPortPair } from '../../apps/extension/src/shared/localExtensionPort';

const items=[{id:'region-1',text:'第一句。'},{id:'region-2',text:'第二句。'}];
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
describe('subscription text stream transport',()=>{
  it('decodes UTF8 split at every byte and waits for final done after partials',async()=>{
    const final=deferred<void>();const partial=deferred<void>();const received:unknown[]=[];
    const stream=new ReadableStream<Uint8Array>({async start(controller){
      const send=(value:unknown)=>{for(const byte of new TextEncoder().encode(JSON.stringify(value)+'\n'))controller.enqueue(new Uint8Array([byte]));};
      send({type:'item',item:items[0]});await final.promise;send({type:'item',item:items[1]});send({type:'done',data:{translations:items}});controller.close();
    }});
    let finished=false;const task=readTranslationStream(new Response(stream),undefined,item=>{received.push(item);partial.resolve();}).then(value=>{finished=true;return value;});
    await partial.promise;expect(received).toEqual([items[0]]);expect(finished).toBe(false);final.resolve();expect((await task).translations).toEqual(items);
  });
  it('rejects a premature end or explicit error after partials',async()=>{
    for(const suffix of ['',JSON.stringify({type:'error',error:'model failed'})+'\n']){
      const response=new Response(JSON.stringify({type:'item',item:items[0]})+'\n'+suffix);
      await expect(readTranslationStream(response)).rejects.toThrow();
    }
  });
  it('ports forward partials before complete and preserve independent requests when one is cancelled',async()=>{
    const first=deferred<{translations:typeof items}>(),second=deferred<{translations:typeof items}>();const entered=deferred<void>();const signals:AbortSignal[]=[];const partials:unknown[]=[];let count=0;
    const connect=()=>{const [client,server]=createLocalExtensionPortPair(CODEX_TRANSLATION_STREAM_PORT);handleTranslationStreamPort(server,async(_body,signal,onPartial)=>{const index=count++;signals.push(signal);onPartial(items[index]!);if(count===2)entered.resolve();return index===0?first.promise:second.promise;});return client;};
    const client=createTranslationStreamClient(connect);const controller=new AbortController();const a=client({items},controller.signal,item=>partials.push(item));const rejected=expect(a).rejects.toMatchObject({name:'AbortError'});const b=client({items},undefined,item=>partials.push(item));
    await entered.promise;expect(partials).toEqual(items);controller.abort();await rejected;expect(signals[0]!.aborted).toBe(true);expect(signals[1]!.aborted).toBe(false);
    second.resolve({translations:items});expect((await b).translations).toEqual(items);first.resolve({translations:items});
  });
});
