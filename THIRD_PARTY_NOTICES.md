# 上游项目与许可证

本仓库将本地连接层与两个经过定制的浏览器扩展一起公开。保留各上游的版权声明与许可证，整体按 GPL-3.0 发布。

- `extensions/web/` 基于 [fishjar/kiss-translator](https://github.com/fishjar/kiss-translator)，许可证见 `extensions/web/LICENSE`。
- `extensions/manga/` 基于 [DonutShinobu/ShinobuTranslator](https://github.com/DonutShinobu/ShinobuTranslator)，许可证见 `extensions/manga/LICENSE`。
- WebSocket 依赖 `ws` 由 npm 安装，适用其 MIT 许可证。
- OCR、ONNX Runtime、字体、语音模型等由使用者另行下载；其授权条件以各发布方为准。

本仓库不包含漫画原图、译图缓存、浏览记录、运行身份和登录凭据，也不代表 Google 或 OpenAI 官方项目。
