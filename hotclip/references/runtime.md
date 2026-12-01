# 运行环境与来源

## 本机运行

- Node.js 22 或以上。PowerShell 下用 `Get-Command -All node,npm` 确认可执行文件。
- 本机使用 `node "<skill>/scripts/hotclip.cjs" doctor` 自检。Node 依赖在 `engine/node_modules`，媒体工具、模型与缓存独立于 HotClip 桌面应用。Windows 默认用户数据目录为 `%LOCALAPPDATA%/XrHotClip`，`doctor` 输出当前实际路径。
- 需要重装 Node 依赖时执行 `pwsh -File "<skill>/scripts/bootstrap.ps1"`。也可在相应平台使用 `npm ci --prefix "<skill>/engine"`。FFmpeg、FFprobe 可走 PATH，或设置 `XR_HOTCLIP_FFMPEG`、`XR_HOTCLIP_FFPROBE` 为绝对路径。若本机已有 HotClip 安装，可用 `-HotClipInstall` 和 `-ExistingModels` 一次性复制媒体工具和常用模型。之后启动时只读复制后的工具及模型。
- 本机原生模型使用 ASCII 路径。Windows 中文路径无法打开 Sherpa 模型时，用 `-ModelsDir` 设置可写的全英文路径。自定义用户数据目录设 `XR_HOTCLIP_DATA`。
- SenseVoice 等模型首次使用可由核心下载。Faster-Whisper 模式还需可执行的 `uv` 与 Python 3.13。该模式首用时安装依赖并下载模型。
- `bubble` 使用无界面的 Chromium 与上游字幕模板。Windows 默认尝试系统 Edge。如没有可用浏览器，可设 `XR_HOTCLIP_CHROMIUM` 为已安装 Chromium 的可执行文件，或通过 engine 内的 Playwright 命令安装 Chromium。

## 上游

`engine/src/core`、`engine/src/shared` 和字幕资源来自 HotClip [v0.33.0](https://github.com/xixihhhh/hotclip/tree/ebd0dae5b869276b9afdeb7473dad27eb9431b10)。源码随技能保留，按 [AGPL-3.0](../engine/LICENSE) 提供。主要适配位于 `desktop-workflow.ts`、`overlay.ts`、`workspace.ts`、`review.ts` 和 `xr-hotclip.ts`。上游三处兼容改动见 `appenv.ts`、`binaries.ts` 和 `highlight/detect.ts`。Faster-Whisper 是这个技能额外提供的语种适配。

业务层沿用 HotClip 原有匹配、质量门、拼接、字幕和导出逻辑。Codex 替换了文本选段模型，字幕气泡由独立 Chromium 渲染，审阅通过命令和项目文件完成。
