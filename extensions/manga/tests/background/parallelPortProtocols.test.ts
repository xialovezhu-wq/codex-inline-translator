import { expect, it, vi } from 'vitest';
import { LOCAL_PIPELINE_CLIENT_PORT, LOCAL_PIPELINE_HOST_PORT } from '@shinobu/image-pipeline/protocol';
import { registerPipelineHostBroker } from '../../apps/extension/src/background/localPipeline/offscreenBroker';
import { registerTranslationStream } from '../../apps/extension/src/background/translationStream';
import { ImageJobEventBroker } from '../../apps/extension/src/background/imageJobs/imageJobEventBroker';
import { createTranslationStreamClient } from '../../apps/extension/src/codex/translationStream';
import { createLocalExtensionPortPair } from '../../apps/extension/src/shared/localExtensionPort';
import { CODEX_TRANSLATION_STREAM_PORT } from '../../apps/extension/src/shared/translationStreamProtocol';
import { IMAGE_JOB_UPDATES_PORT } from '../../apps/extension/src/shared/imageJobEvents';
import type { ExtensionBrowserApi, ExtensionPort } from '../../apps/extension/src/shared/extensionRuntime';

it('pipeline, streamed text and image update listeners coexist without disconnecting one another',async()=>{
  const listeners:((port:ExtensionPort)=>void)[]=[];
  const api:ExtensionBrowserApi={runtime:{onConnect:{addListener:listener=>listeners.push(listener)}}};
  const lifecycle={ensureHost:vi.fn(async()=>undefined),closeHost:vi.fn(async()=>{}),matchesHostPort:()=>true};
  const broker = registerPipelineHostBroker(api, lifecycle);
  const translated=[{id:'region',text:'在这里等。'}];
  registerTranslationStream(api,async(_body,_signal,onPartial)=>{onPartial(translated[0]!);return {translations:translated};});
  const events=new ImageJobEventBroker();events.register(api);
  const connect=(name:string)=>{const [client,server]=createLocalExtensionPortPair(name);for(const listener of listeners)listener(server);return client;};
  // The broker must still route its own ports while leaving other protocols alone.
  const host = connect(LOCAL_PIPELINE_HOST_PORT);
  const client = connect(LOCAL_PIPELINE_CLIENT_PORT);
  host.postMessage({ type: 'host-ready', hostInstanceId: 'test-host' });
  const received:unknown[]=[];const page=connect(IMAGE_JOB_UPDATES_PORT);page.onMessage.addListener(value=>received.push(value));page.postMessage({type:'subscribe',imageUrls:['https://images.test/1.png']});
  const partials:unknown[]=[];const call=createTranslationStreamClient(()=>connect(CODEX_TRANSLATION_STREAM_PORT));
  expect((await call({items:[{id:'region',text:'Wait here.'}]},undefined,item=>partials.push(item))).translations).toEqual(translated);
  events.completed({id:'image',imageUrl:'https://images.test/1.png',state:'completed',cacheKey:'saved'});await Promise.resolve();await Promise.resolve();
  expect(partials).toEqual(translated);expect(received).toEqual([expect.objectContaining({type:'job-completed'})]);
  expect(broker.getLifecycleSnapshot()).toMatchObject({ hostReady: true, clientCount: 1 });
  expect(lifecycle.ensureHost).not.toHaveBeenCalled();
  client.disconnect();
  host.disconnect();
  page.disconnect();
  events.dispose();
});
