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

describe('dialogue lost to punctuation-only replies', () => {
  const config = {
    sourceLang: 'auto', targetLang: 'zh-CHS', translator: 'llm', llmProvider: 'openai',
    llmAuthMode: 'openai_oauth', llmBaseUrl: '', llmModel: 'test',
  } as const;

  it('keeps exact source text by id across scripts without retrying a plain request', async () => {
    const examples = [
      ['  Wait.\n', '...'],
      ['「待って！」', ' 「…」 '],
      ['잠깐만', '？！'],
      ['توقف', '؟'],
      ['Жди', '—\n…'],
      ['走', '。'],
      ['42', '!?'],
    ];
    const input = examples.map(([sourceText], i) => ({ id: String(i), sourceText, translatedText: '' }));
    mocks.plain.mockResolvedValue({
      translations: input.map(({ id }, i) => ({ id, text: examples[i][1] })).reverse(),
    });

    const { regions: output } = await createCodexTextTranslator().translateRegions({ regions: input, config });
    expect(output.map(r => r.translatedText)).toEqual(examples.map(([source]) => source));
    expect(mocks.plain).toHaveBeenCalledOnce();
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('preserves cumulative previews and rechecks the final reply independently in source order', async () => {
    const frames: string[][] = [];
    mocks.stream.mockImplementation(async (_body, _signal, partial) => {
      partial({ id: 'second', text: '走！' });
      partial({ id: 'first', text: '…?!' });
      return { translations: [{ id: 'second', text: '……' }, { id: 'first', text: '等一下。' }] };
    });

    const result = await createCodexTextTranslator().translateRegions({
      regions, config, onPartial: frame => frames.push(frame.map(r => r.translatedText)),
    });
    expect(frames).toEqual([['走！'], [regions[0].sourceText, '走！'], ['等一下。', regions[1].sourceText]]);
    expect(result.regions.map(r => r.translatedText)).toEqual(['等一下。', regions[1].sourceText]);
    expect(mocks.stream).toHaveBeenCalledOnce();
    expect(mocks.plain).not.toHaveBeenCalled();
  });

  it('accepts punctuation sources, expressive symbols, numbers and even one-letter translations', async () => {
    const examples = [
      ['...?!', '……？！'], ['♪', '…'], ['♥', '！'], ['Look!', '👀'], ['Sing!', '♫'],
      ['How much?', '￥'], ['More', '+'], ['The answer?', '7'], ['Go!', '走'], ['Yes', 'Y'],
      ['Are you ready?', ' 「准备好了吗？」 '],
    ];
    const input = examples.map(([sourceText], i) => ({ id: String(i), sourceText, translatedText: '' }));
    const translations = input.map(({ id }, i) => ({ id, text: examples[i][1] }));
    const frames: string[][] = [];
    mocks.stream.mockImplementation(async (_body, _signal, partial) => {
      translations.forEach(partial);
      return { translations };
    });

    const result = await createCodexTextTranslator().translateRegions({
      regions: input, config, onPartial: frame => frames.push(frame.map(r => r.translatedText)),
    });
    const expected = examples.map(([, reply]) => reply);
    expect(frames.at(-2)).toEqual(expected);
    expect(result.regions.map(r => r.translatedText)).toEqual(expected);
    expect(mocks.stream).toHaveBeenCalledOnce();
    expect(mocks.plain).not.toHaveBeenCalled();
  });

  it('does not rescue a blank final reply or publish late items after cancellation', async () => {
    const controller = new AbortController();
    const onPartial = vi.fn();
    const translations = [{ id: 'first', text: '…' }, { id: 'second', text: ' ' }];
    mocks.plain.mockResolvedValue({ translations });
    await expect(createCodexTextTranslator().translateRegions({ regions, config })).rejects.toThrow(/完整译文/);
    mocks.stream.mockImplementation(async (_body, _signal, partial) => {
      controller.abort();
      partial(translations[0]);
      return { translations };
    });
    await expect(createCodexTextTranslator().translateRegions({
      regions, config, signal: controller.signal, onPartial,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(onPartial).not.toHaveBeenCalled();
    expect(mocks.stream).toHaveBeenCalledOnce();
    expect(mocks.plain).toHaveBeenCalledOnce();
  });
});
