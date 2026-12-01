// Adapted from HotClip v0.33.0 src/main/index.ts (AGPL-3.0-only).
// IPC, app paths and browser bindings are replaced by the headless Skill entrypoints.
import { join, basename, extname } from "node:path";
import { probeMedia } from "./core/probe";
import { planColorRender } from "./core/color";
import type { AnalysisVideoOptions } from "./core/analysis-video";
import { ensureModel, SEGMENTATION_MODEL, SPEAKER_EMBEDDING_MODEL } from "./core/models";
import { runDiarization, labelTranscript } from "./core/diarize";
import { detectHighlights, chatComplete } from "./core/highlight/detect";
import { collectEmotionSignal } from "./core/emotion";
import { collectDanmakuSignal } from "./core/danmaku";
import { collectVoiceEmotionSignal } from "./core/voice-emotion";
import { collectSignalsEvidence, collectVisionEvidence } from "./core/media-evidence";
import { reviewCandidatesVision } from "./core/highlight/review-vision";
import { modelsRoot, cacheDir as transcriptCacheDir, userDataDir, renderCacheDir as baseRenderCacheDir, evidenceCacheDir as baseEvidenceCacheDir } from "./core/appenv";
import { loadGlossary } from "./core/glossary-store";
import { loadReviewMemory } from "./core/review-memory";
import { loadPerformanceMemory } from "./core/performance-memory";
import { analyzeReferenceVideo } from "./core/pipeline";
import type { ReferenceProfile } from "./core/reference";
import { isClipLength, normalizeMaxClips } from "./shared/detection-options";
import { QUALITY_CRF } from "./shared/api-types";
import type { Transcript, TranscriptWord, LlmConfig, HighlightCandidate, ExportOptions, ExportProgressEvent, VisionStats, EmotionStats, DanmakuStats, VoiceTagStats } from "./shared/api-types";
import { sanitizeSensitiveWords } from "./core/sensitive-words";
import { exportNeedsTranscript } from "./shared/export-transcript";
import { exportClips } from "./core/export";
import { createClipAligner } from "./core/align";
import { optionalExportStep } from "./core/export-task";
import { sanitizeBrand } from "./core/brand";
import { collectClipSegments, translateSegments, clipTranslationLines } from "./core/translate";
import { generatePublishCopies } from "./core/publish";
import { generateVariantPlans, expandClipSpecs, VARIANT_TOTAL_MAX } from "./core/variants";
import { validPlatformIds } from "./shared/platform-specs";
import { sliceWords } from "./core/subtitle";
import { wordsInPieces } from "./shared/pieces";
import { snapContextAround } from "./core/shots";
import { publishExperimentId, registerPublishItems } from "./core/publish-ledger";
import { renderCaptionOverlay } from "./overlay";
import { fontsDir } from "./runtime";

function timeoutValue<T>(value: T, parent: AbortSignal) {
  const timeout = AbortSignal.timeout(120_000);
  const signal = AbortSignal.any([timeout, parent]);
  return new Promise<T>((resolve, reject) => {
    if (parent.aborted) { reject(parent.reason); return; }
    signal.addEventListener("abort", () => parent.aborted ? reject(parent.reason) : resolve(value), { once: true });
  });
}
async function warmSignals(filePath: string, signal: AbortSignal) {
  const media = await probeMedia(filePath).catch(() => null);
  return collectSignalsEvidence({ videoPath: filePath, evidenceDir: baseEvidenceCacheDir(), signal,
    analysis: media?.hasVideo ? { videoStreamIndex: media.videoStreamIndex, color: planColorRender(media) } : {} });
}

/** Ensure diarization models, run, and label the transcript. Throws on failure. */
async function diarizeTranscript(t: Transcript, filePath: string): Promise<Transcript> {
  const root = modelsRoot();
  await ensureModel(root, SEGMENTATION_MODEL);
  await ensureModel(root, SPEAKER_EMBEDDING_MODEL);
  const turns = await runDiarization(filePath, root);
  return labelTranscript(t, turns);
}


export async function detectDesktop(transcript: Transcript, config: LlmConfig, filePath: string, options: {
  diarize?: boolean; prefilter?: unknown; vision?: unknown; length?: unknown; products?: unknown;
  referencePath?: string; genre?: unknown; brief?: unknown; scan?: boolean; maxClips?: unknown;
}, signal: AbortSignal) {
    const { diarize, prefilter, vision, length, products, referencePath, genre, brief, scan, maxClips } = options;
    let t = transcript as Transcript;
    if (!t || !Array.isArray(t.segments)) throw new Error("detect-highlights requires a transcript");
    if (!config?.baseUrl || !config?.model) throw new Error("请先在设置里配置 LLM(baseUrl/model)");
    // 参考爆款画像(可选):用户显式给的输入,分析失败按无参考继续,
    // 但失败原因必须随结果带回给 UI——不静默丢
    let reference: ReferenceProfile | undefined;
    let referenceError: string | undefined;
    if (typeof referencePath === "string" && referencePath.trim()) {
      try {
        reference = await analyzeReferenceVideo(referencePath, {
          modelsRoot: modelsRoot(),
          cacheDir: transcriptCacheDir(),
          evidenceCacheDir: baseEvidenceCacheDir(),
          glossary: await loadGlossary(userDataDir()), signal,
        });
      } catch (e) {
        referenceError = e instanceof Error ? e.message : String(e);
      }
    }
    // Tier-0 audiovisual evidence (loudness peaks + cut density), capped so a
    // pathological source can never stall detection; failures degrade to none.
    let signals;
    if (typeof filePath === "string" && filePath.trim()) {
      // usually already resolved (warmed during transcription); cap the cold path
      signals = await Promise.race([
        warmSignals(filePath, signal),
        timeoutValue(undefined, signal),
      ]).catch(() => undefined);
    }
    // Multi-speaker attribution (opt-in): label the transcript so the LLM knows
    // who says what. Fail-open — a diarization hiccup must not block detection.
    let labeled: Transcript | undefined;
    if (diarize === true && typeof filePath === "string" && filePath.trim()) {
      t = await diarizeTranscript(t, filePath).catch(() => t);
      labeled = t; // surface the labeled transcript so export can color captions by speaker
    }
    // 两级漏斗第一级(可选):本地小模型初筛;字段不合法直接不启用
    const pf = prefilter as { baseUrl?: unknown; model?: unknown } | null | undefined;
    const localFilter =
      pf && typeof pf.baseUrl === "string" && pf.baseUrl.trim() && typeof pf.model === "string" && pf.model.trim()
        ? { baseUrl: pf.baseUrl, model: pf.model }
        : null;
    // 画面侧信号(并发采集,各自 fail-open——失败/证据太薄都退回纯文本检测):
    // - 表情峰值:YuNet+FER+ 零配置自动跑(有画面就看,首次自动下载小模型);
    // - 视觉爆点:端侧 VL 抽帧(可选,需用户配置 Ollama 视觉模型)。
    let visionStats: VisionStats | undefined;
    // 候选段画面复核用的视觉端点(与信号通道同一配置;hasVideo 时才会被赋值)
    let reviewVisionCfg: { baseUrl: string; model: string; apiKey?: string } | null = null;
    let reviewAnalysis: AnalysisVideoOptions | undefined;
    let emotionStats: EmotionStats | undefined;
    let danmakuStats: DanmakuStats | undefined;
    let voiceStats: VoiceTagStats | undefined;
    let voicePending: Promise<Awaited<ReturnType<typeof collectVoiceEmotionSignal>>> = Promise.resolve(null);
    if (typeof filePath === "string" && filePath.trim()) {
      const media = await probeMedia(filePath).catch(() => null);
      // 弹幕热度(零配置):视频旁同名 .xml(录播姬约定)自动发现,纯音频也适用
      if (media && media.durationSec > 1) {
        const dm = await collectDanmakuSignal(filePath, media.durationSec);
        if (dm) {
          signals = { loudPeaks: [], cutDense: [], ...signals, danmakuPeaks: dm.danmakuPeaks };
          danmakuStats = dm.stats;
        }
        // 语音情绪/笑声掌声(零配置,复用已装的 SenseVoice 权重):纯音频素材也适用,
        // 与画面侧信号并发跑——它只吃 CPU 解码,不和抽帧抢 ffmpeg
        voicePending = Promise.race([
          collectVoiceEmotionSignal({
            videoPath: filePath,
            durationSec: media.durationSec,
            modelsRoot: modelsRoot(),
            signals,
          }),
          timeoutValue(null, signal),
        ]).catch(() => null);
      }
      if (media && media.hasVideo && media.durationSec > 1) {
        reviewAnalysis = { videoStreamIndex: media.videoStreamIndex, color: planColorRender(media) };
        const vc = vision as { baseUrl?: unknown; model?: unknown; apiKey?: unknown } | null | undefined;
        const visionCfg =
          vc && typeof vc.baseUrl === "string" && vc.baseUrl.trim() && typeof vc.model === "string" && vc.model.trim()
            ? { baseUrl: vc.baseUrl, model: vc.model, apiKey: typeof vc.apiKey === "string" && vc.apiKey.trim() ? vc.apiKey : undefined }
            : null;
        reviewVisionCfg = visionCfg;
        const [emotionOutcome, visionOutcome] = await Promise.all([
          Promise.race([
            collectEmotionSignal({
              videoPath: filePath,
              durationSec: media.durationSec,
              modelsRoot: modelsRoot(),
              signals,
              analysis: reviewAnalysis,
            }),
            timeoutValue(null, signal),
          ]).catch(() => null),
          visionCfg
            ? collectVisionEvidence({
                videoPath: filePath,
                durationSec: media.durationSec,
                config: visionCfg,
                signals,
                // 全场扫描档(v0.13):用户显式开启才跑(费时;云端按量计费)
                scan: scan === true,
                // 接触表九宫格的序号标注字体(与字幕同一捆绑字体)
                fontFile: join(fontsDir, "SourceHanSansSC-Bold.otf"),
                evidenceDir: baseEvidenceCacheDir(),
                analysis: reviewAnalysis, signal,
              }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (emotionOutcome || visionOutcome) {
          signals = {
            loudPeaks: [],
            cutDense: [],
            ...signals,
            ...(visionOutcome ? { visualPeaks: visionOutcome.visualPeaks } : {}),
            // 画面时刻线(全场扫描档):画面描述回流选段证据
            ...(visionOutcome && visionOutcome.visualNotes.length > 0 ? { visualNotes: visionOutcome.visualNotes } : {}),
            ...(emotionOutcome ? { emotionPeaks: emotionOutcome.emotionPeaks } : {}),
          };
          visionStats = visionOutcome
            ? {
                ...visionOutcome.stats,
                ...(visionOutcome.visualNotes.length > 0 ? { notes: visionOutcome.visualNotes } : {}),
              }
            : undefined;
          emotionStats = emotionOutcome?.stats;
        }
      }
      const voiceOutcome = await voicePending;
      if (voiceOutcome && (voiceOutcome.voiceEmotionPeaks.length > 0 || voiceOutcome.audioEventPeaks.length > 0)) {
        signals = {
          loudPeaks: [],
          cutDense: [],
          ...signals,
          voiceEmotionPeaks: voiceOutcome.voiceEmotionPeaks,
          audioEventPeaks: voiceOutcome.audioEventPeaks,
        };
        voiceStats = voiceOutcome.stats;
      }
    }
    // 时长档:非法值回落标准档
    const clipLength = isClipLength(length) ? length : undefined;
    // 商品词:白名单清洗(字符串数组,单词 ≤30 字,最多 20 个)
    const productWords = Array.isArray(products)
      ? products.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim().slice(0, 30)).slice(0, 20)
      : [];
    // 审阅偏好回流:本机历史采用/否决样例进提示词(空记忆无感)
    const reviewMemory = await loadReviewMemory(userDataDir());
    const performanceMemory = await loadPerformanceMemory(userDataDir());
    // 品类判据:白名单清洗(id 必须是字符串,自定义文本截断由 core 侧兜)
    const g = genre as { id?: unknown; custom?: unknown } | null | undefined;
    const genreArg =
      g && (typeof g.id === "string" || typeof g.custom === "string")
        ? {
            id: typeof g.id === "string" ? g.id : undefined,
            custom: typeof g.custom === "string" ? g.custom : undefined,
          }
        : undefined;
    // 用户点题:白名单清洗(两段自由文本,截断由 core 侧 briefSection 兜)
    const b = brief as { focus?: unknown; exclude?: unknown } | null | undefined;
    const briefArg =
      b && ((typeof b.focus === "string" && b.focus.trim()) || (typeof b.exclude === "string" && b.exclude.trim()))
        ? {
            focus: typeof b.focus === "string" ? b.focus.trim() : undefined,
            exclude: typeof b.exclude === "string" ? b.exclude.trim() : undefined,
          }
        : undefined;
    signal.throwIfAborted();
    const outcome = await detectHighlights(t, config, signal, signals, localFilter, clipLength, productWords, reference, reviewMemory, genreArg, briefArg, performanceMemory, normalizeMaxClips(maxClips));
    // 候选段画面复核(v0.12):每条候选一张接触表让 VL 看画面,画面分回流
    // 排序、看点进 reason。fail-open:失败/超时沿用原候选。
    let candidates = outcome.candidates;
    if (reviewVisionCfg && candidates.length > 0 && typeof filePath === "string") {
      const reviewed = await reviewCandidatesVision({
        videoPath: filePath,
        candidates,
        config: reviewVisionCfg,
        fontFile: join(fontsDir, "SourceHanSansSC-Bold.otf"),
        analysis: reviewAnalysis, signal,
      }).catch(() => null);
      if (reviewed) {
        candidates = reviewed.candidates;
        visionStats = {
          ...(visionStats ?? { framesTotal: 0, framesScored: 0, peakCount: 0 }),
          candidatesReviewed: reviewed.stats.reviewed,
          candidatesAdjusted: reviewed.stats.boosted + reviewed.stats.demoted,
        };
      }
    }
    signal.throwIfAborted();
    return { candidates: candidates.slice(0, normalizeMaxClips(maxClips)), transcript: labeled, funnel: outcome.funnel, vision: visionStats, emotion: emotionStats, danmaku: danmakuStats, voice: voiceStats, reference: reference ?? null, referenceError };
}

/** 一条候选实际要用的词表:拼接片只取落在各段内的词,单段照旧按区间取。 */
function clipWords(transcript: Transcript, c: HighlightCandidate): TranscriptWord[] {
  const words = sliceWords(transcript, c.startSec, c.endSec);
  return c.pieces && c.pieces.length > 1 ? wordsInPieces(words, c.pieces) : words;
}


export async function exportDesktop(filePath: string, list: HighlightCandidate[], opts: Partial<ExportOptions>,
  outDir: string, abortSignal: AbortSignal, onProgress: (event: ExportProgressEvent) => void) {
  if (!list.length) throw new Error("No clips selected.");
  const preparing = (preparation: "translation" | "publish" | "variants" | "media"): void => {
    abortSignal.throwIfAborted();
    onProgress({
      current: 0, total: list.length, clipId: list[0].id, stage: "preparing", preparation,
    });
  };
  preparing("media");
  const style =
    opts.captionStyle && opts.captionStyle !== "none" && opts.transcript ? opts.captionStyle : undefined;
  const jumpCut = Boolean(opts.jumpCut && opts.transcript);
  const cleanFillers = Boolean(opts.cleanFillers && opts.transcript);
  const cutRetakes = Boolean(opts.cutRetakes && opts.transcript);
  const muteTerms = sanitizeSensitiveWords(opts.muteTerms);
  const needWords = Boolean(opts.transcript) && exportNeedsTranscript({ ...opts, captionStyle: style ?? "none", muteTerms });
  // 镜头吸附的外扩守卫:片外紧邻词的时刻(有转写才算得出;没有则 undefined,
  // 吸附退化为「只信片内词」的保守模式)
  const allWords = opts.transcript
    ? opts.transcript.segments.flatMap((s) => s.words).sort((a, b) => a.startSec - b.startSec)
    : null;
  // 双语字幕:导出前把所有选中切片覆盖的整句一次性批量翻译好(fail-open——
  // 翻译失败/端点不可用只是没有译文轨,绝不拖垮导出)。
  let translations: Map<number, string> | null = null;
  let translatable: ReturnType<typeof collectClipSegments> = [];
  const tr = opts.translate;
  if (
    tr && typeof tr.targetLang === "string" && tr.targetLang.trim() &&
    tr.llm?.baseUrl && tr.llm?.model && opts.transcript
  ) {
    translatable = collectClipSegments(opts.transcript, list);
    preparing("translation");
    translations = await optionalExportStep(abortSignal, () => translateSegments(translatable, tr.targetLang, tr.llm, chatComplete, abortSignal));
  }
  // 发布文案(可选):一次 LLM 批量为所有切片生成标题+话题+简介(fail-open)。
  const zh = !(opts.transcript?.language ?? "zh").startsWith("en");
  // saveWorthy:实用密度达线的候选(v0.14),发布文案转收藏/搜索导向
  const copySources = list.map((c) => ({ id: c.id, title: c.title, hook: c.hook, text: c.text, keywords: c.keywords, saveWorthy: Boolean(c.utility) }));
  let publishCopies: Map<number, import("@core/publish").PublishCopy> | null = null;
  const pub = opts.publishCopy;
  if (pub?.llm?.baseUrl && pub.llm.model) {
    preparing("publish");
    publishCopies = await optionalExportStep(abortSignal, () => generatePublishCopies(copySources, zh, pub.llm, chatComplete, abortSignal));
  }
  // 一片多版(可选):一次 LLM 为整批切片生成差异化包装计划(fail-open——
  // 失败只是没有变体,原版照常导出)。
  let variantPlans: Map<number, import("@core/variants").VariantPackaging[]> | null = null;
  const varOpt = opts.variants;
  if (varOpt?.llm?.baseUrl && varOpt.llm.model && Number(varOpt.count) >= 2) {
    preparing("variants");
    variantPlans = await optionalExportStep(abortSignal, () => generateVariantPlans(
      copySources,
      Math.min(Number(varOpt.count), VARIANT_TOTAL_MAX),
      zh,
      varOpt.llm,
      chatComplete,
      abortSignal
    ));
  }
  preparing("media");
  // 精准切点:主转写不是 Paraformer 档时才有意义(它自己的 CIF 时间戳已是
  // 最优);对齐器整批复用一个,模型首次使用才下载(用户显式开了才发生)
  const alignWords =
    opts.preciseAlign && needWords && opts.transcript && opts.transcript.engine !== "paraformer-local"
      ? createClipAligner(modelsRoot(), abortSignal)
      : undefined;
  const baseSpecs: import("@core/export").ExportClipSpec[] = list.map((c) => ({
      id: c.id,
      title: c.title,
      startSec: c.startSec,
      endSec: c.endSec,
      // 多片段拼接:段清单原样带下去,段间空隙在 export 里当强制剪除区间处理
      pieces: Array.isArray(c.pieces) && c.pieces.length > 1 ? c.pieces : undefined,
      snapContext: allWords ? snapContextAround(allWords, c.startSec, c.endSec) : undefined,
      manualBounds: c.manualBounds === true,
      // 拼接片的词表只取真正剪进去的那几段——空隙里的词既不该上字幕,
      // 也不该参与跳剪/重录判定
      words: needWords ? clipWords(opts.transcript!, c) : undefined,
      // 多留 1.5s 余量:导出时镜头吸附最多外扩 0.8s,夹取在 export 里做
      translation: translations
        ? clipTranslationLines(translatable, translations, c.startSec - 1.5, c.endSec + 1.5)
        : undefined,
      publish: publishCopies?.get(c.id),
      keywords: c.keywords,
      meta: {
        hook: c.hook,
        score: c.score,
        reason: c.reason,
        text: c.text,
        recommended: c.recommended,
        reviewNote: c.reviewNote,
        visualEvidence: c.visualEvidence,
        scoreDims: c.scoreDims,
        teaser: c.teaser,
      },
    }));
  const exportSpecs = variantPlans
    ? expandClipSpecs(baseSpecs, variantPlans, Boolean(pub?.llm?.baseUrl && pub.llm.model), !opts.flashForward)
    : baseSpecs;
  const exported = await exportClips(
    filePath,
    // 一片多版:变体克隆原 spec(换标题/悬念句/文案/封面峰),紧跟原版排列;
    // 全局爆点闪现没开时,最后一版再换开场结构(flash-forward 差异维度)
    exportSpecs,
    outDir,
    {
      vertical: Boolean(opts.vertical),
      captionStyle: style,
      jumpCut,
      // 保留呼吸口(v0.14):跳剪的剪口留一口气;只在跳剪开着时有意义
      keepBreath: Boolean(opts.keepBreath),
      // 说话人标签(v0.14):缺省开——词表没有说话人标注时自然不生效
      speakerLabels: opts.speakerLabels !== false,
      // 模板受控微扰(v0.14):批量出片反量产指纹,显式开启才抖
      templateJitter: Boolean(opts.templateJitter),
      cleanFillers,
      cutRetakes,
      autoZoom: Boolean(opts.autoZoom),
      autoEnhance: Boolean(opts.autoEnhance),
      // 音效/BGM/品类分档:声音设计层(见 core/sound-design.ts 与 genre.ts)
      sfx: Boolean(opts.sfx),
      bgmPath: typeof opts.bgmPath === "string" && opts.bgmPath.trim() ? opts.bgmPath : undefined,
      genreId: typeof opts.genreId === "string" ? opts.genreId : undefined,
      trimUi: Boolean(opts.trimUi),
      titleCard: Boolean(opts.titleCard),
      openingHook: Boolean(opts.openingHook),
      normalizeLoudness: Boolean(opts.normalizeLoudness),
      // 修复:这四个开关此前从未传进导出层——UI 点了没效果,被 fail-open
      // 语义掩盖(降噪/合集/横屏版/高潮前置在桌面端一直是死开关)
      denoise: Boolean(opts.denoise),
      denoiseMode: opts.denoiseMode === "smart" ? "smart" : "basic",
      muteTerms: muteTerms.length > 0 ? muteTerms : undefined,
      compilation: Boolean(opts.compilation),
      coldOpen: Boolean(opts.coldOpen),
      alsoLandscape: Boolean(opts.alsoLandscape),
      // 爆点闪现(v0.12):情绪峰画面 0.3-1s 前置,视觉钩子
      flashForward: Boolean(opts.flashForward),
      // 精准切点(v0.12):Paraformer 二遍对齐修正词级时间戳
      alignWords,
      faceTrack: true,
      snapToShots: true,
      brand: sanitizeBrand(opts.brand),
      // 画质档只影响 CRF;不认的值回落 high,保持历史默认画质
      crf: QUALITY_CRF[opts.quality && opts.quality in QUALITY_CRF ? opts.quality : "high"],
      translateLang: translations ? opts.translate!.targetLang : undefined,
      subtitleFile: Boolean(opts.subtitleFile),
      timeline: Boolean(opts.timeline),
      // 剪映草稿(v0.14):AI 切点进剪映时间轴,国民级「粗剪→精修」通道
      jianyingDraft: Boolean(opts.jianyingDraft),
      aigcLabel: Boolean(opts.aigcLabel),
      // 留证包(v0.14):源片前后各 3 分钟流复制留档(授权审核新规)
      evidencePack: Boolean(opts.evidencePack),
      // AI 封面双档(v0.14):透传用户 LLM 档的 Atlas Key,导出层判端点可用性
      aiCover:
        opts.aiCover?.llm?.baseUrl && opts.aiCover.llm.apiKey && (opts.aiCover.tier === "volume" || opts.aiCover.tier === "premium")
          ? { tier: opts.aiCover.tier, baseUrl: opts.aiCover.llm.baseUrl, apiKey: opts.aiCover.llm.apiKey, zh }
          : undefined,
      // 平台发布包:未知平台 id 直接过滤(不猜),空清单等于没开
      publishPack: Array.isArray(opts.publishPack) ? validPlatformIds(opts.publishPack.filter((p): p is string => typeof p === "string")) : undefined,
      seriesPack: Boolean(opts.seriesPack),
      modelsRoot: modelsRoot(),
      fontsDir,
      renderOverlay: renderCaptionOverlay,
      renderCacheDir: baseRenderCacheDir(),
      evidenceCacheDir: baseEvidenceCacheDir(),
    },
    (p) => {
      onProgress(p);
    },
    abortSignal
  );
  if (tr && translatable.length > 0 && !translations?.size) process.stderr.write("WARN No translated captions were returned.\n");
  if (pub && !publishCopies?.size) process.stderr.write("WARN No generated publication copy was returned.\n");
  if (varOpt && !variantPlans?.size) process.stderr.write("WARN No alternate variants were returned.\n");
  const platforms = Array.isArray(opts.publishPack)
    ? validPlatformIds(opts.publishPack.filter((p): p is string => typeof p === "string"))
    : [];
  const exportedAt = new Date().toISOString();
  const ledgerInputs = exported
    .filter((result) => result.id > 0)
    .flatMap((result) => {
      const spec = exportSpecs.find((candidate) => candidate.id === result.id);
      const rootId = spec ? (spec.variantOf ?? spec.id) : null;
      const group = rootId === null ? [] : exportSpecs.filter((candidate) => (candidate.variantOf ?? candidate.id) === rootId);
      const control = group.find((candidate) => candidate.id === rootId);
      const dimensions: Array<"packaging" | "opening"> = ["packaging"];
      if (group.some((candidate) => Boolean(candidate.flashForward) !== Boolean(control?.flashForward))) dimensions.push("opening");
      return (platforms.length > 0 ? platforms : ["unassigned"]).map((platform) => ({
        filePath: result.path,
        title: result.title,
        hook: spec?.meta?.hook,
        platform,
        durationSec: result.durationSec,
        keywords: spec?.keywords,
        exportedAt,
        ...(spec && rootId !== null && group.length > 1 ? {
          experimentId: publishExperimentId({ sourcePath: filePath, platform, exportedAt, candidateId: rootId }),
          variantIndex: spec.variant ?? 1,
          variantTotal: group.length,
          variantRole: spec.variantOf ? "challenger" as const : "control" as const,
          experimentDimensions: dimensions,
        } : {}),
      }));
    });
  await registerPublishItems(userDataDir(), ledgerInputs).catch((error) => {
    console.error("publish ledger registration failed:", error);
  });
  return exported;
}
