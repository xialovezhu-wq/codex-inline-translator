import { handleCodexMessage, localRequest, localTranslationStream } from "../codex/bridge";
import { getExtensionApi } from '../shared/extensionRuntime';
import { createLocalPipelineClient } from '../shared/localPipelineClient';
import { createLocalExtensionPortPair } from '../shared/localExtensionPort';
import { LOCAL_PIPELINE_CLIENT_PORT } from '@shinobu/image-pipeline/protocol';
import { BackgroundImageWorkerPool } from './imageJobs/backgroundImageWorkerPool';
import { BackgroundImageCacheLookup } from './imageJobs/backgroundImageCacheLookup';
import { SharedImageSource } from './imageJobs/sharedImageSource';
import { ImageJobEventBroker } from './imageJobs/imageJobEventBroker';
import { registerTranslationStream } from './translationStream';
import { holdNativeWorkerConnection } from './imageJobs/nativeWorkerKeepAlive';
import type { ExtensionMessageSender } from '../shared/extensionRuntime';
import {
  getRuntimeErrorCode,
  getRuntimeTransportMetadata,
  isRuntimeMessage,
  type RuntimeMessage,
  type RuntimeResponse,
} from '../shared/messages';
import { toErrorMessage } from '../shared/utils';
import { getGeminiAppRawResponse } from './geminiAppClient';
import {
  getSettings,
  getSettingsState,
  setSettingsState,
} from './settings/settingsStore';
import {
  clearDiagnosticLog,
  exportDiagnosticLog,
  recordDiagnosticLogEvent,
} from './diagnostics/logStore';
import {
  captureVisibleTab,
} from './images/imageService';
import { createImageDownloader } from './images/imageDownloader';
import { registerMenusAndCommands } from './menus/registerMenus';
import {
  getOpenAiOAuthStatus,
  logoutOpenAiOAuth,
} from './openai/oauthService';
import { readGeminiAppAuthStatus } from './gemini/authService';
import { routeBackgroundMessage } from './messages/router';
import type { BackgroundServices } from './messages/router';
import { registerPipelineHostBroker } from './localPipeline/offscreenBroker';
import type { PipelineHostBroker } from './localPipeline/offscreenBroker';
import type { PipelineHostLifecycle } from './localPipeline/pipelineHostLifecycle';
import { isPipelineLifecycleTestBuild } from '../shared/buildFlags';
import { createDiagnosticLogEmitter } from '../shared/diagnosticLogClient';
import { createExtensionSettingsRepository } from './extensionControl/settingsRepository';
import { createTranslationConfigurationModule } from './extensionControl/translationConfiguration';
import { createProviderAccessModule } from './extensionControl/providerAccess';
import { createExtensionControlModule } from './extensionControl/extensionControl';
import { registerExtensionControlPort } from './extensionControl/extensionControlPort';
import { isTrustedPopupSender } from './extensionControl/credentialDisclosurePolicy';

const imageDownloader = createImageDownloader();
const settingsRepository = createExtensionSettingsRepository({
  readState: getSettingsState,
  writeState: async (state) => {
    await setSettingsState(state);
  },
});
const translationConfiguration = createTranslationConfigurationModule(settingsRepository);
const providerAccess = createProviderAccessModule(settingsRepository, {
  openAi: {
    status: getOpenAiOAuthStatus,
    login: async () => { throw new Error("请通过官方 Codex 登录订阅"); },
    logout: logoutOpenAiOAuth,
  },
  gemini: {
    status: readGeminiAppAuthStatus,
    login: async () => { throw new Error("本地版本不启用 Gemini 登录"); },
  },
});
const extensionControl = createExtensionControlModule(
  translationConfiguration,
  providerAccess,
);

const services: BackgroundServices = {
  settings: {
    get: getSettings,
  },
  extensionControl: {
    handle(command, sender) {
      const popupUrl = getExtensionApi()?.runtime?.getURL?.('popup.html') ?? '';
      return extensionControl.handle(command, {
        canRevealApiKeys: isTrustedPopupSender(sender, popupUrl),
      });
    },
  },
  diagnostics: {
    record: recordDiagnosticLogEvent,
    export: exportDiagnosticLog,
    clear: clearDiagnosticLog,
  },
  images: {
    download: imageDownloader.download,
    capture: captureVisibleTab,
  },
  providers: {
    llm: async () => { throw new Error("本地版本仅允许 Codex 订阅翻译"); },
    geminiAppImage: async () => { throw new Error("本地版本不启用 Gemini 翻译"); },
    geminiApiImage: async () => { throw new Error("本地版本不启用付费 API 翻译"); },
  },
};


let initialized = false;
let pipelineHostBroker: PipelineHostBroker | null = null;
let backgroundImageWorker: BackgroundImageWorkerPool | null = null;
let backgroundImageCacheLookup: BackgroundImageCacheLookup | null = null;
let sharedImageSource: SharedImageSource | null = null;
let imageJobEvents: ImageJobEventBroker | null = null;
const imageWorkerAlarm = 'codex-background-image-recovery';

export function kickBackgroundImageWorker(): void {
  void backgroundImageWorker?.kick();
  void backgroundImageCacheLookup?.refresh();
}

const pipelineHostBrokerDiagnostics = createDiagnosticLogEmitter(async (event) => {
  try {
    const settings = await getSettings();
    if (settings.enableDebugLog) await recordDiagnosticLogEvent(event);
    return true;
  } catch {
    return false;
  }
});

export async function dispatchBackgroundMessage(
  message: RuntimeMessage,
  sender: ExtensionMessageSender = {},
): Promise<RuntimeResponse> {
  try {
    return await routeBackgroundMessage(message, sender, services);
  } catch (error) {
    const geminiRawResponse = getGeminiAppRawResponse(error);
    const errorCode = getRuntimeErrorCode(error);
    const transportMetadata = getRuntimeTransportMetadata(error);
    return {
      ok: false,
      type: message.type,
      error: toErrorMessage(error),
      ...(errorCode ? { errorCode } : {}),
      ...transportMetadata,
      ...(geminiRawResponse !== null
        ? {
            errorDetail: {
              title: 'Gemini 实际回复',
              content: geminiRawResponse,
            },
          }
        : {}),
    } satisfies RuntimeResponse;
  }
}

export function initializeBackground(lifecycle: PipelineHostLifecycle): void {
  if (initialized) return;
  const chromeApi = getExtensionApi();
  if (!chromeApi?.runtime?.onMessage?.addListener) {
    return;
  }
  initialized = true;

  pipelineHostBroker = registerPipelineHostBroker(
    chromeApi,
    lifecycle,
    pipelineHostBrokerDiagnostics,
    { maxActiveJobs: isPipelineLifecycleTestBuild() ? 1 : 30, maxBufferedJobs: 30 },
  );
  registerExtensionControlPort(chromeApi, extensionControl);
  registerTranslationStream(chromeApi, localTranslationStream);

  if (!isPipelineLifecycleTestBuild()) {
    const broker = pipelineHostBroker;
    sharedImageSource = new SharedImageSource({
      download: (job, signal) => imageDownloader.downloadBlob(
        { imageUrl: job.imageUrl, referrerPolicy: job.referrerPolicy },
        { documentUrl: job.pageUrl }, signal,
      ),
    });
    imageJobEvents = new ImageJobEventBroker({
      onPrioritize: imageUrls => sharedImageSource?.prioritize(imageUrls),
      consumeLastError: () => { void chromeApi.runtime?.lastError; },
    });
    imageJobEvents.register(chromeApi);
    backgroundImageCacheLookup = new BackgroundImageCacheLookup({
      request: localRequest,
      acquire: sharedImageSource.acquire,
      onCompleted: job => imageJobEvents?.completed(job),
      keepAlive: () => holdNativeWorkerConnection(chromeApi),
    });
    backgroundImageWorker = new BackgroundImageWorkerPool({
      request: localRequest,
      prepareExecution: () => translationConfiguration.prepareExecution(),
      acquire: sharedImageSource.acquire,
      onStarted: event => imageJobEvents?.started(event),
      onPreview: event => imageJobEvents?.preview(event),
      onInvalidated: event => imageJobEvents?.invalidated(event),
      onCompleted: job => imageJobEvents?.completed(job),
      runPipeline: createLocalPipelineClient(() => {
        // These ports belong to the background worker, not to the page that registered the URL.
        const [ownerPort, brokerPort] = createLocalExtensionPortPair(LOCAL_PIPELINE_CLIENT_PORT);
        broker.handlePort(brokerPort);
        return ownerPort;
      }),
      keepAlive: () => holdNativeWorkerConnection(chromeApi),
    }, 30);
    const recover = () => backgroundImageCacheLookup?.recoverWorkers(() => { void backgroundImageWorker?.kick(); });
    chromeApi.runtime.onStartup?.addListener(recover);
    chromeApi.runtime.onSuspend?.addListener(() => {
      backgroundImageWorker?.stop();
      backgroundImageCacheLookup?.stop();
      sharedImageSource?.dispose();
      imageJobEvents?.dispose();
    });
    chromeApi.alarms?.onAlarm?.addListener(alarm => {
      if (alarm.name === imageWorkerAlarm) recover();
    });
    try { void Promise.resolve(chromeApi.alarms?.create?.(imageWorkerAlarm, { periodInMinutes: 1 })).catch(() => undefined); } catch { /* Startup and enqueue still recover without alarms. */ }
    recover();
  }

  if (isPipelineLifecycleTestBuild()) {
    chromeApi.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
      if (
        !message
        || typeof message !== 'object'
        || (message as { type?: unknown }).type !== 'mt:pipeline-host-test-snapshot'
      ) {
        return false;
      }
      sendResponse({
        ok: true,
        type: 'mt:pipeline-host-test-snapshot',
        snapshot: pipelineHostBroker?.getLifecycleSnapshot() ?? null,
      });
      return false;
    });
    void import('./localPipeline/lifecycleSelfTest')
      .then(({ runPipelineHostLifecycleSelfTest }) => (
        pipelineHostBroker
          ? runPipelineHostLifecycleSelfTest(pipelineHostBroker)
          : undefined
      ));
  }

  chromeApi.runtime.onMessage.addListener((message: unknown, sender: ExtensionMessageSender, sendResponse: (response: unknown) => void) => {
    if (message && typeof message === "object" && (message as {action?: string}).action === "CODEX_LOCAL") {
      const args = (message as { args: { path: string; body?: unknown } }).args;
      void handleCodexMessage(args).then(response => {
        if (response.ok) {
          if (args.path === 'image-jobs/enqueue' || args.path === 'image-jobs/retry') {
            // Register before replying; probing is asynchronous and survives the page connection.
            backgroundImageCacheLookup?.enqueue(response.data?.jobs);
            imageJobEvents?.observeJobs(response.data?.jobs);
            kickBackgroundImageWorker();
          }
          if (args.path === 'enabled') {
            if (response.data?.enabled === false) {
              backgroundImageWorker?.pause();
              backgroundImageCacheLookup?.setEnabled(false);
              imageJobEvents?.clearPreviews();
            } else if (response.data?.enabled === true) {
              backgroundImageCacheLookup?.setEnabled(true);
              kickBackgroundImageWorker();
            }
          }
        }
        try { sendResponse(response); } catch { /* An admitted background job survives its registering page. */ }
      });
      return true;
    }
    if (!isRuntimeMessage(message)) {
      return false;
    }

    void dispatchBackgroundMessage(message, sender)
      .then((response) => {
        sendResponse(response);
      });
    return true;
  });

  void getSettings()
    .catch(() => undefined);

  registerMenusAndCommands();
}
