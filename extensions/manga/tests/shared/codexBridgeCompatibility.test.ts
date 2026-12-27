import {afterEach,describe,expect,it,vi} from 'vitest';
import {callCodex} from '../../apps/extension/src/codex/bridge';
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
function oldWorker(state:Record<string,unknown>) {
 const sendMessage=vi.fn((message,reply)=>reply(message.path==='state'?{ok:true,data:state}:{ok:false,error:'本地操作不受支持'}));
 const query=vi.fn(async()=>[{url:'https://reader.example/a?q=1#section'}]);
 vi.stubGlobal('chrome',{runtime:{sendMessage},tabs:{query}});
 return {sendMessage,query};
}
describe('updated manga UI with the previous Chrome service worker',()=>{
 it('recovers a missing state reply without requiring a toolbar click or page refresh',async()=>{
  vi.useFakeTimers();
  type Reply = (response: { ok: true; data: { enabled: boolean } }) => void;
  const sendMessage = vi.fn<(message: { path: string }, reply: Reply) => void>();
  vi.stubGlobal('chrome',{runtime:{sendMessage}});
  const stalled=callCodex('state');
  const rejected=expect(stalled).rejects.toThrow('超时');
  await vi.advanceTimersByTimeAsync(10000);await rejected;
  expect(sendMessage).toHaveBeenCalledOnce();
  const [request, delayed] = sendMessage.mock.calls[0];
  expect(request.path).toBe('state');
  sendMessage.mockImplementation((_message,reply)=>reply({ok:true,data:{enabled:true}}));
  expect(await callCodex('state')).toEqual({enabled:true});
  delayed({ok:true,data:{enabled:false}});
  expect(sendMessage.mock.calls.some(([message])=>message.path==='cancel')).toBe(false);
 });
 it('reads current tab without asking the old worker for active-page',async()=>{
  const {sendMessage,query}=oldWorker({enabled:true});
  expect(await callCodex('active-page')).toEqual({url:'https://reader.example/a?q=1#section'});
  expect(query).toHaveBeenCalledOnce();expect(sendMessage).not.toHaveBeenCalled();
 });
 it('uses the old state command while still enforcing exact page exclusions',async()=>{
  const {sendMessage}=oldWorker({enabled:true,excludedPages:[{scope:'page',url:'https://reader.example/a?q=1'}]});
  expect(await callCodex('state?pageUrl='+encodeURIComponent('https://reader.example/a?q=1#part'))).toMatchObject({globalEnabled:true,enabled:false,pageBlocked:true});
  expect(sendMessage.mock.calls[0][0].path).toBe('state');
  expect(await callCodex('state?pageUrl='+encodeURIComponent('https://reader.example/a?q=2'))).toMatchObject({enabled:true,pageBlocked:false});
 });
 it('keeps global OFF and site boundaries intact, including settings fallback',async()=>{
  oldWorker({enabled:true,settings:{excludedPages:[{scope:'site',url:'https://reader.example'}]}});
  expect(await callCodex('state?pageUrl='+encodeURIComponent('https://reader.example/b'))).toMatchObject({enabled:false,pageBlocked:true});
  expect(await callCodex('state?pageUrl='+encodeURIComponent('https://sub.reader.example/b'))).toMatchObject({enabled:true,pageBlocked:false});
  oldWorker({enabled:false});
  expect(await callCodex('state?pageUrl='+encodeURIComponent('https://reader.example/b'))).toMatchObject({enabled:false,globalEnabled:false});
 });
 it('still rejects unknown commands',async()=>{
  oldWorker({enabled:true});await expect(callCodex('unknown')).rejects.toThrow('本地操作不受支持');
 });
});
