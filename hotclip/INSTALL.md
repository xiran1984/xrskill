# HotClip 安装

把整个 `hotclip` 文件夹交给支持 Agent Skills 的本地 Agent。入口是目录根部的 [SKILL.md](SKILL.md)，调用名为 `hotclip`。

## Windows 安装

使用 PowerShell 7 和 Node.js 22 或以上（含 npm）。在本目录运行以下任一行。

```powershell
pwsh -File .\install.ps1 -Agent Codex
pwsh -File .\install.ps1 -Agent ClaudeCode
pwsh -File .\install.ps1 -Agent AgentSkills
pwsh -File .\install.ps1 -SkillsDir "D:\你的 Agent\skills"
```

Codex 和 AgentSkills 使用用户目录下的 `.agents/skills`。Claude Code 使用 `.claude/skills` 或 `CLAUDE_CONFIG_DIR` 下的 `skills`。找到同名技能时，安装脚本会保留已安装版本。安装到其他 Agent 的自定义技能目录时用 `-SkillsDir`。 [Codex 技能目录](https://learn.chatgpt.com/docs/build-skills) · [Claude Code 技能目录](https://code.claude.com/docs/en/skills#choose-where-skills-load)

安装脚本会在目标目录执行 `npm ci` 并运行健康检查。缺少 FFmpeg 和 FFprobe 时会下载并校验 Windows x64 的 Gyan Essentials 构建。首次使用本地转写时按所选引擎下载模型。Windows 中文路径机器可用 `-ModelsDir "D:\HotClip-models"` 指定全英文模型路径。型号和媒体依赖保存在技能目录外。 [FFmpeg 构建来源](https://www.gyan.dev/ffmpeg/builds/)

安装后开启新会话。在 Codex 中使用 `$hotclip`，在 Claude Code 中使用 `/hotclip`。随后可以直接说「把这段直播剪成 3 条，带字幕」。

## 手动安装

也可以把整个 `hotclip` 文件夹复制到 Agent 的技能目录，并在安装副本中运行 `npm ci --prefix ./engine`。确保本机有支持 libass 和 x264 的 FFmpeg 及 FFprobe，然后运行 `node ./scripts/hotclip.cjs doctor`。只有挂载能力或网络受限时，Windows 可附加 `-SkipRuntime` 先注册技能，运行剪辑前仍需安装依赖。可选的 Faster-Whisper 和气泡字幕依赖见 [运行环境](references/runtime.md)。

本包使用 [Agent Skills 格式](https://agentskills.io/specification)。录音、视频、成片、模型缓存和安装后的 `node_modules` 由各自环境管理。正式剪辑须在能够访问素材和运行本地命令的 Agent 环境中执行。
