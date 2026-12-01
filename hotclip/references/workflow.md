# 剪辑工作流

## 调用

在 PowerShell 7 中执行 `node "<skill>/scripts/hotclip.cjs" <命令> "<配置.json>"`。每个配置用 UTF-8 JSON 文件传递。使用绝对路径，或使用相对当前终端工作目录的路径。命令退出成功后标准输出为 JSON。进度和 Codex 请求路径出现在标准错误。

同一个 `project` 目录保存转写、候选、改动历史和推理请求。在下一轮用原目录运行 `status` 和 `export`。项目操作可通过同一执行会话发送 SIGINT 取消。强制退出后若存在 `.busy`，先核对其中 PID 对应的实际命令及项目，确认没有活动任务后再删除这一文件，重跑可继续使用已经完成的转写和导出。

## 导入、转写、检测

| 命令 | 配置 |
| --- | --- |
| `import` | `url` 和下载目录 `output`。完成后将返回的本地文件交给 `prepare` |
| `prepare` | `project`、`source`。可加 `subtitle` 指定与素材对齐的 UTF-8 SRT/VTT |
| `transcript` | `project`。返回词级时间、时间来源和源句编号 |
| `detect` | `project`，可加 `detection`。重选会替换当前候选，旧状态可撤销 |
| `clip` | 合并 `prepare`、`detect`、`export` 的配置，一次执行；自动筛选通过质量门的候选 |
| `status` | `project`。读取当前转写和候选摘要 |
| `relink` | `project`、`source`。源素材迁移后重链。要求文件大小和修改时间相同 |

`asr.engineId` 可指定 `sensevoice`（默认）、`paraformer`、`fireredasr`、`qwen3`、`faster-whisper`。Qwen3 可用 `asr.localServiceUrl` 指定本地服务。Faster-Whisper 可配置 `asr.language`（马来语 `ms`、印尼语 `id`）及 `asr.model`（默认 `small`）。明确重做转写时用 `asr.restart`，转写完成后再重新选段。由字幕导入时跳过 ASR。

```json
{
  "project": "D:/clips/project-01",
  "source": "D:/recordings/live.mp4",
  "asr": {"engineId": "faster-whisper", "language": "ms"},
  "detection": {
    "genre": {"id": "shopping"},
    "length": "extended",
    "maxClips": 6,
    "products": ["Vanila 710", "Vanila 400"],
    "brief": {"focus": "演示、型号对比和购买建议", "exclude": "催互动和重复价格"},
    "referencePath": "D:/reference/sample.mp4"
  },
  "output": "D:/clips/project-01-delivery",
  "export": {"vertical": true, "captionStyle": "keyword", "subtitleFile": true, "timeline": true}
}
```

时长档沿用原版 `short` 10–30 秒、`standard` 8–40 秒、`long` 40–90 秒、`extended` 60–120 秒。实际输出可能因跳剪缩短。最多 1–12 个候选。品类默认 `auto`，其他 ID 见引擎的 `src/core/genre.ts`。`genre.custom` 覆盖预设判据。可选 `detection.diarize` 开启说话人标注，`detection.prefilter` 或 `detection.vision` 配置各自的 `baseUrl` 与 `model`。指定 `detection.scan: true` 后走全场视觉扫描。视觉服务若为远程端点会收到抽取的画面，只有用户指定该服务并授权时使用。视觉 API Key 可设 `XR_HOTCLIP_VISION_KEY`，文本模型使用 `HOTCLIP_LLM_BASE_URL`、`HOTCLIP_LLM_MODEL`、`HOTCLIP_LLM_API_KEY`。项目 JSON 不存文本模型的 Key。

## 搜索、审阅、剪切

- `search` 传 `project`、`query`。可加 `similar: true` 在无精确命中时查近似台词，或用 `speaker`（从 0 开始）限制说话人。全场视觉扫描的备注与屏显文字随结果返回。
- `preview` 传 `project` 和候选 `id` 或句子 `segmentId`，连续段生成含前后语境的 MP4，拼接段按实际选中的区间预览，音频素材用波形 MP4。
- `align-preview` 传 `project` 和 `alignment: {"engine": "paraformer", "segmentIds": [3, 4]}`。核对结果后用 `align-apply` 应用本轮局部校准。`undo`、`redo` 按修订回放。
- `review` 传 `project` 和 `actions`。文本改写沿用 HotClip 的估时标记。手工挑选的片段默认采用。不同位置的原句按源片顺序拼接。

```json
{
  "project": "D:/clips/project-01",
  "actions": [
    {"type": "text", "segmentId": 16, "text": "校正后的原声台词"},
    {"type": "decision", "id": 1, "value": "keep"},
    {"type": "decision", "id": 2, "value": "reject"},
    {"type": "bounds", "id": 1, "startSec": 399.5, "endSec": 432.4, "snap": true},
    {"type": "step", "id": 1, "edge": "end", "direction": 1},
    {"type": "add", "title": "型号对比", "segmentIds": [16, 17, 23, 24]}
  ]
}
```

其他操作为 `title` 修改标题、`reset` 恢复候选的原始切点、`decision: clear` 清除决定。`add` 和 `pieces` 支持 `pieces: [{"startSec": 7, "endSec": 14}]`。起止时间为绝对源时间，区间须有证据，按源序无重叠，实际保留时长 3–120 秒。

## 导出与反馈

`export` 默认导出明确采用的候选。也可传 `ids: [1, 4]` 明确指定，或用 `useRecommended: true` 加入建议发布项。每次改交付设置后可使用新 `output` 目录保留前一批。默认竖版 1080×1920、关键词动态字幕、剪气口、剪口头词、标题贴片与响度归一。原画幅用 `vertical: false`。

| 需求 | `export` 字段 |
| --- | --- |
| 字幕与画质 | `captionStyle`（`none`、`karaoke`、`keyword`、`pop`、`hormozi`、`minimal`、`bubble`），`subtitleFile`，`targetLang`，`speakerLabels`，`quality`（`high`、`standard`、`compact`） |
| 节奏和画面 | `jumpCut`、`keepBreath`、`cleanFillers`、`cutRetakes`、`preciseAlign`、`autoZoom`、`trimUi`、`autoEnhance`、`alsoLandscape`、`titleCard`、`openingHook`、`coldOpen`、`flashForward` |
| 声音 | `normalizeLoudness`、`denoise`、`denoiseMode`（`basic`、`smart`）、`muteTerms`、`sfx`、`bgmPath` |
| 后续生产 | `timeline`、`jianyingDraft`、`compilation`、`publishCopy`、`variants`（版数）、`publishPack`（如 `["douyin", "xiaohongshu"]`）、`seriesPack`、`brand`、`aigcLabel`、`evidencePack` |
| AI 封面 | `aiCover` 用 `volume` 或 `premium`，通过用户配置的 Atlas 端点。默认还有本地抓帧封面 |

从 `clips.json` 读取 `render`、`sourcePieces`、`qa` 和修复记录并核实文件。用户选段以保存的工作区为准，输出时间线、字幕与剪映草稿以导出回执为准。发布包是本地文件。

`glossary` 无配置时查看热词，可传 `glossary: [{"wrong": "识别错词", "right": "正确品牌"}]` 保存。 `feedback` 用 `source` 导入真实发布数据 CSV/JSON，`feedback-report` 查看归纳，`feedback-template` 用 `output` 导出空白反馈表。审阅采用和否决也可在之后的选段请求中作为偏好。
