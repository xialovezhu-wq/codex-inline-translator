# Codex 原位翻译：网页、漫画与视频字幕

一个在 Chrome 中把外语内容替换到原位置的本地连接项目。网页扩展修改原 DOM 文本；漫画扩展识别文字、调用翻译、清除原文并在原图排入中文。视频支持已有字幕翻译及手动分段听译。

项目由本地 Node.js 连接程序、基于 KISS Translator 的网页扩展、基于 ShinobuTranslator 的漫画扩展组成。它通过本机 Codex App Server 使用用户自己的登录与可用模型；本地连接不意味着模型推理离线。不是 Google 或 OpenAI 官方项目。

## 结构与运行逻辑

- `bridge/`：本地 HTTP/WebSocket/Native Messaging、Codex 适配、OCR、语音转写、持久任务与图片缓存。
- `extensions/web/`：网页与字幕扩展源码，保留上游 GPL-3.0 许可。
- `extensions/manga/`：漫画扩展、图像管线、模型运行与排字工作区，保留上游 GPL-3.0 许可。
- `scripts/`：安装、本机身份生成、资源准备与验证脚本。

图片先登记任务，缓存命中则复用结果；未命中进入 OCR、翻译和排字。已登记任务可在标签页关闭后继续，缓存与队列由用户本机维护。并发、取消与重试逻辑保留在源码中。

## 安装与构建

当前实现面向 macOS + Chrome，需要 Node.js 22+、Python 3、Swift 编译工具、pnpm，以及用户自行安装并登录的 Codex。模型目录与协议依赖本机客户端能力。

```sh
npm install
npm run build:ocr
cd extensions/web && pnpm install && cd ../..
cd extensions/manga && npm ci && cd ../..
npm run prepare:assets
python3 scripts/download-models.py
node scripts/download-fonts.mjs
npm run install:local
cd extensions/web && pnpm build:chrome && cd ../..
cd extensions/manga && npm run build:extension:chromium && cd ../..
```

`install:local` 在本机生成扩展身份、写入 Chrome Native Messaging 注册并安装连接程序；它会写当前用户的 Application Support，不应在只想阅读代码时运行。模型下载按清单校验大小与 SHA-256，字体按本仓库资源清单校验。大型模型、字体、ONNX/WASM、依赖与构建产物均由安装时准备。

在 Chrome 扩展页面开启开发者模式，加载 `extensions/web/build/chrome` 与 `extensions/manga/apps/extension/dist-chromium`。随后双击 `启动翻译.command` 或运行 `node scripts/launch.mjs` 打开本机设置。修改源码后需要重新构建、安装及重载对应扩展。

## 只读测试预检

在项目根目录运行 `node scripts/test-plan.mjs --summary`。也可从上级目录按实际相对路径调用这个脚本。它从脚本所在位置识别三个包，输出 JSON，不安装依赖、不执行项目配置或测试、不读取 `.env` 和本机身份内容。

- `suites` 列出各组的工作目录、命令与文件数。去掉 `--summary` 可看完整相对路径。字幕脚本与两项无参合成验证单列，不计入测试文件数。
- `outsideDefaults` 列出三个默认测试命令未覆盖的候选。另看 `unplanned`、`unverified` 和 `directoriesMissing`，分别核对没有执行计划的文件、无法静态确认的配置和缺失目录。
- `checks` 只检查文件是否存在、当前进程是否提供两项公开构建变量。网页测试需要 `REACT_APP_NAME` 与 `REACT_APP_VERSION`，加载器另行提供的值无法在预检时确认。仅看清单不能判断原生库能否加载或测试是否通过。

清单以 `scope` 所列源码目录里的 `*.test.*` 和 `*.spec.*` 命名为准，包括未提交的文件。忽略依赖、生成目录和目录链接。Vitest 只识别本项目的静态路径与 `目录/**/*.test.ts` 模式。最终收集结果以各测试运行器为准。

## 本机配置与局限

图片缓存默认使用独立外置卷 `/Volumes/T9-Data`，可通过 `TRANSLATOR_CACHE_VOLUME` 改挂载点。缓存检查要求目标在独立磁盘卷上；磁盘未挂载时等待，不把缺失挂载点当普通目录创建。通过 Native Messaging 启动时，需让运行环境获得该变量，或在部署前调整 `bridge/image-cache.mjs` 默认值。

听译还需要本机 whisper.cpp 与语音模型，路径在 `bridge/speech.mjs` 中解析；本仓库不附带它们。OCR、复杂背景修复、竖排与特殊网页图片发现都有各自边界。测试命令 `npm test` 只验证连接层；浏览器实机行为、模型账户权限与整页译图质量必须另外验证。

仓库不包含任何登录状态、Token、扩展运行身份、浏览记录、原始漫画、译图、OCR 结果、任务队列、语音文件或性能实测报告。根许可证为 GPL-3.0，详细署名见 `THIRD_PARTY_NOTICES.md`。
