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

## 本机配置与局限

图片缓存默认使用独立外置卷 `/Volumes/T9-Data`，可通过 `TRANSLATOR_CACHE_VOLUME` 改挂载点。缓存检查要求目标在独立磁盘卷上；磁盘未挂载时等待，不把缺失挂载点当普通目录创建。通过 Native Messaging 启动时，需让运行环境获得该变量，或在部署前调整 `bridge/image-cache.mjs` 默认值。

听译还需要本机 whisper.cpp 与语音模型，路径在 `bridge/speech.mjs` 中解析；本仓库不附带它们。OCR、复杂背景修复、竖排与特殊网页图片发现都有各自边界。测试命令 `npm test` 只验证连接层；浏览器实机行为、模型账户权限与整页译图质量必须另外验证。

仓库不包含任何登录状态、Token、扩展运行身份、浏览记录、原始漫画、译图、OCR 结果、任务队列、语音文件或性能实测报告。根许可证为 GPL-3.0，详细署名见 `THIRD_PARTY_NOTICES.md`。

## 在同一提交里批量查文件

在仓库根目录固定一次本地 `HEAD`，再用一个 Git 进程查询连接程序和两个扩展。每项依次显示对象编号、类型和字节数。核对指定版本时，把 `HEAD` 换成完整提交号。示例在 Git 2.54 上用 Bash 和 zsh 验证过。

```bash
(
  set -eo pipefail
  export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0
  rev=$(git rev-parse --verify 'HEAD^{commit}')
  printf '%s\0' "${rev}:bridge/server.mjs" "${rev}:extensions/web/package.json" "${rev}:extensions/manga/package.json" |
    git cat-file --batch-check --buffer -Z |
    while IFS= read -r -d '' result; do printf '%q\n' "$result"; done
)
```

按仓库根目录填写路径，每项单独加引号。大写 `-Z` 让输入和输出都用 NUL 分隔，保留路径中的空格和换行。逐项核对返回数量和类型，只有 `blob` 才按文件读取。即使退出码为零，也可能返回 `missing`。[命令只查本机对象](https://git-scm.com/docs/git)，缺项不能证明远端缺文件。未提交的修改请另看工作树。

- 只看一个小文件可用 `git --no-lazy-fetch --no-replace-objects show HEAD:bridge/server.mjs`。若 Git 不支持大写 `-Z`，请逐项核对，不要换成小写 `-z`。
- 只列路径可复用已有清单或运行 `git --no-lazy-fetch --no-replace-objects ls-tree -r -z --name-only HEAD`。
- 程序批读正文时，先按大小筛选，再用 [`git cat-file --batch --buffer -Z`](https://git-scm.com/docs/git-cat-file) 代替上面的查询和显示循环。每个命中项先读到头部末尾的 NUL，再按所报字节数读正文，核对尾部 NUL。二进制正文里也可能有 NUL。
