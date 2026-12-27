import type { TextTranslator, TextTranslationRegion } from '@shinobu/text-translation';
import { callCodex } from './bridge';
import { callCodexStream } from './translationStream';
import { validateTranslationReply, type TranslatedItem } from '../shared/translationStreamProtocol';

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
        const sources = new Map(body.items.map(item => [item.id, item.text]));
        const textForRegion = ({ id, text }: TranslatedItem) => {
          // Echoing the source keeps lost dialogue out of the preview and final change masks.
          const source = sources.get(id);
          return source && /[\p{L}\p{N}]/u.test(source) && /^[\p{P}\s]+$/u.test(text) ? source : text;
        };
        let active=true;
        try {
          const partial = (item: TranslatedItem) => {
            if (!active || signal?.aborted || !sources.has(item.id) || !item.text.trim()) return;
            previews.set(item.id, textForRegion(item));
            notify();
          };
          const result=onPartial ? await callCodexStream(body,signal,partial) : await callCodex('translate',body,signal);
          if(signal?.aborted)throw new DOMException('已取消','AbortError');
          // A malformed final response must never be filled from the preview map.
          for (const item of validateTranslationReply(result, body.items)) {
            translated.set(item.id, textForRegion(item));
            previews.delete(item.id);
          }
          if(onPartial)notify();
        } finally {active=false;}
      }
      return {regions:regions.map(region=>({...region,translatedText:translated.get(region.id)||'',translatedColumns:undefined})),translationDebug:null};
    },
  };
}
