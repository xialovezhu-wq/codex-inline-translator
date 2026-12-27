import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks=vi.hoisted(()=>({stream:vi.fn(),plain:vi.fn()}));
vi.mock('../../apps/extension/src/codex/translationStream',()=>({callCodexStream:mocks.stream}));
vi.mock('../../apps/extension/src/codex/bridge',()=>({callCodex:mocks.plain}));
import { createCodexTextTranslator } from '../../apps/extension/src/codex/textTranslator';
const regions=[{id:'first',sourceText:'Wait.',translatedText:''},{id:'second',sourceText:'Go.',translatedText:''}];
beforeEach(()=>{mocks.stream.mockReset();mocks.plain.mockReset();});
describe('partial translation versus final region commit',()=>{
  it('cannot promote existing partials when final items are missing, duplicated or unknown',async()=>{
    for(const translations of [[],[{id:'first',text:'等待'}],[{id:'first',text:'等待'},{id:'first',text:'出发'}],[{id:'first',text:'等待'},{id:'wrong',text:'出发'}]]){
      const previews:unknown[]=[];
      mocks.stream.mockImplementation(async(_body,_signal,onPartial)=>{
        for(const {id} of regions)onPartial({id,text:'预览'});
        return {translations};
      });
      await expect(createCodexTextTranslator().translateRegions({regions,config:{} as never,onPartial:value=>previews.push(value)})).rejects.toThrow(/完整译文/);
      expect(previews).toHaveLength(regions.length);
      expect(previews.at(-1)).toMatchObject([{id:'first',translatedText:'预览'},{id:'second',translatedText:'预览'}]);
    }
  });
  it('uses the validated final text and ignores a callback after stream completion',async()=>{
    let partial!:(item:{id:string;text:string})=>void;const previews:unknown[]=[];
    mocks.stream.mockImplementation(async(_body,_signal,onPartial)=>{partial=onPartial;partial({id:'first',text:'预览'});return {translations:[{id:'second',text:'出发'},{id:'first',text:'等待'}]};});
    const result=await createCodexTextTranslator().translateRegions({regions,config:{} as never,onPartial:value=>previews.push(value)});
    expect(result.regions.map(region=>region.translatedText)).toEqual(['等待','出发']);
    const count=previews.length;partial({id:'first',text:'晚到旧帧'});expect(previews.length).toBe(count);
  });
});
