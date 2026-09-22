import codexIdentity from "./codex-identity.json";
export type ExtensionTarget = 'chromium' | 'firefox';

type Manifest = Record<string, unknown>;

const COMMON_PERMISSIONS = [
  'storage',
  'contextMenus',
  'declarativeNetRequest',
  'webRequest',
  'nativeMessaging',
  'alarms',
];

const EXTENSION_ICONS = {
  16: 'icons/icon16.png',
  32: 'icons/icon32.png',
  48: 'icons/icon48.png',
  128: 'icons/icon128.png',
};

const TOOLBAR_ACTION = {
  default_title: 'ShinobuTranslator',
  default_popup: 'popup.html',
  default_icon: EXTENSION_ICONS,
};

const EXTENSION_PAGE_CSP = "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'self';";

export function createExtensionManifest(target: ExtensionTarget, version: string): Manifest {
  const common: Manifest = {
    name: codexIdentity.name,
    key: codexIdentity.key,
    version,
    description: '使用本机 Codex Pro 订阅，清除漫画外文并在原位置嵌入中文。',
    icons: EXTENSION_ICONS,
    commands: {
      'start-screenshot-translate': {
        suggested_key: {
          default: 'Alt+Shift+Q',
        },
        description: '截图翻译',
      },
      'translate-hover-target': {
        suggested_key: {
          default: 'Alt+W',
        },
        description: '翻译悬停元素',
      },
    },
    content_scripts: [
      {
        matches: ['<all_urls>'],
        js: ['content.js'],
        run_at: 'document_end',
      },
    ],
  };

  if (target === 'chromium') {
    return {
      ...common,
      manifest_version: 3,
      action: TOOLBAR_ACTION,
      minimum_chrome_version: '109',
      background: {
        service_worker: 'background-chromium.js',
        type: 'module',
      },
      permissions: [...COMMON_PERMISSIONS, 'offscreen'],
      host_permissions: ['<all_urls>'],
      // The processing document and its same-origin Worker need shared WASM memory.
      // This applies to extension pages, not to the reader website.
      cross_origin_embedder_policy: { value: 'require-corp' },
      cross_origin_opener_policy: { value: 'same-origin' },
      web_accessible_resources: [
        {
          resources: ['fonts/*'],
          matches: ['<all_urls>'],
        },
      ],
      content_security_policy: {
        extension_pages: EXTENSION_PAGE_CSP,
      },
    };
  }

  return {
    ...common,
    manifest_version: 2,
    browser_action: TOOLBAR_ACTION,
    background: {
      page: 'background-firefox.html',
      persistent: true,
    },
    permissions: [...COMMON_PERMISSIONS, '<all_urls>'],
    web_accessible_resources: ['fonts/*'],
    content_security_policy: EXTENSION_PAGE_CSP,
    browser_specific_settings: {
      gecko: {
        id: 'shinobu-translator@donutshinobu',
        strict_min_version: '140.0',
        data_collection_permissions: {
          required: ['websiteContent', 'authenticationInfo'],
        },
      },
    },
  };
}
