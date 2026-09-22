import type { TextTranslator, TextTranslationRegion } from '@shinobu/text-translation';
import { callCodex } from './bridge';
import { callCodexStream } from './translationStream';
import { validateTranslationReply } from '../shared/translationStreamProtocol';

export function createCodexTextTranslator(): TextTranslator {
  return {
    async translateRegions<T extends TextTranslationRegion>({regions,signal,onPartial}: {regions: readonly T[]; config: unknown; signal?: AbortSignal; onPartial?: (regions: T[]) => void}) {
      const translated = new Map<string,string>();
      const previews = new Map<string,string>();
      const snapshot = () => regions.filter(region => previews.has(region.id)||translated.has(region.id)).map(region => ({...region,translatedText:previews.get(region.id)??translated.get(region.id)!,translatedColumns:undefined}));
      const notify = () => { try { void Promise.resolve(onPartial?.(snapshot())).catch(()=>undefined); } catch {} };
      for(let i=0;i<regions.length;i+=32){
        const batch=regions.slice(i,i+32).filter(region=>region.sourceText.trim());
        if(!batch.length)continue;
        const body={items:batch.map(region=>({id:region.id,text:region.sourceText})),context:'Comic dialogue in reading order. Natural concise Simplified Chinese. Keep character names consistent.'};
        const ids=new Set(batch.map(region=>region.id));
        let active=true;
        try {
          const partial = (item: {id:string;text:string}) => {
            if(!active||signal?.aborted||!ids.has(item.id)||!item.text.trim())return;
            previews.set(item.id,item.text);notify();
          };
          const result=onPartial ? await callCodexStream(body,signal,partial) : await callCodex('translate',body,signal);
          if(signal?.aborted)throw new DOMException('已取消','AbortError');
          // A malformed final response must never be filled from the preview map.
          for(const item of validateTranslationReply(result,body.items)){translated.set(item.id,item.text);previews.delete(item.id);}
          if(onPartial)notify();
        } finally {active=false;}
      }
      return {regions:regions.map(region=>({...region,translatedText:translated.get(region.id)||'',translatedColumns:undefined})),translationDebug:null};
    },
  };
}
