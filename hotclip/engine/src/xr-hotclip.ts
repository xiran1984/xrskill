import "./runtime";
import { createHash } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { cacheDir, evidenceCacheDir, llmFromEnv, modelsRoot, renderCacheDir, userDataDir } from "./core/appenv";
import { audiogramSpec, runAudiogram } from "./core/audiogram";
import { configureCodexBridge, codexProvider, writeJson } from "./core/codex-bridge";
import { cutClip, cutJumpClip } from "./core/cut";
import { runDoctor } from "./core/doctor";
import { sanitizeFilename } from "./core/export";
import { loadGlossary, saveGlossary } from "./core/glossary-store";
import { ensureModel } from "./core/models";
import { importPerformanceFile, loadPerformanceMemory, performanceReport } from "./core/performance-memory";
import { transcribeCached, validateDetectionOptions } from "./core/pipeline";
import { probeMedia } from "./core/probe";
import { buildPerformanceTemplate, loadPublishLedger } from "./core/publish-ledger";
import { recordReview } from "./core/review-memory";
import { previewTranscriptAlignment } from "./core/transcript-alignment";
import { importMediaUrl } from "./core/url-import";
import { detectDesktop, exportDesktop } from "./desktop-workflow";
import { review, reviewedCandidate } from "./review";
import { transcribeWhisper, type WhisperOptions } from "./whisper";
import { clipDurationSec } from "./shared/pieces";
import { indexTranscript, searchSimilarTranscript, searchTranscript } from "./shared/transcript-search";
import { contextWindow } from "./shared/review";
import { fingerprint, readJson, relinkSource, verifySource, Workspace, withProjectLock } from "./workspace";
import type { AlignmentRequest, ExportOptions, ExportProgressEvent, GlossaryEntry, Transcript } from "./shared/api-types";
import type { Session } from "./workspace";

type Render = Omit<Partial<ExportOptions>, "translate" | "publishCopy" | "variants" | "aiCover" | "transcript">;
interface Config {
  project?: string;
  source?: string;
  url?: string;
  subtitle?: string;
  output?: string;
  llm?: "codex" | "endpoint";
  asr?: WhisperOptions;
  detection?: Parameters<typeof detectDesktop>[3];
  export?: Render & { targetLang?: string; publishCopy?: boolean; variants?: number; aiCover?: "volume" | "premium" };
  ids?: number[];
  useRecommended?: boolean;
  actions?: Parameters<typeof review>[1];
  query?: string;
  similar?: boolean;
  speaker?: number;
  segmentId?: number;
  id?: number;
  alignment?: AlignmentRequest;
  glossary?: GlossaryEntry[];
  download?: boolean;
}
const commands = [
  "doctor", "import", "prepare", "detect", "review", "status", "transcript", "search", "preview", "align-preview",
  "align-apply", "undo", "redo", "relink", "export", "clip", "glossary", "feedback", "feedback-report", "feedback-template"
];
const publicCandidate = (candidate: Session["candidates"][number]) => ({ ...candidate, durationSec: clipDurationSec(candidate) });
const result = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + "\n");
const defaultExport: Render = {
  vertical: true, captionStyle: "keyword", jumpCut: true, cleanFillers: true,
  titleCard: true, normalizeLoudness: true, quality: "high"
};

function requiredPath(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Required path: " + name);
  return resolve(value);
}

function model(config: Config) {
  if (config.llm !== undefined && config.llm !== "codex" && config.llm !== "endpoint") throw new Error("llm must be codex or endpoint.");
  return config.llm === "endpoint" ? llmFromEnv() : codexProvider;
}

function status(ws: Workspace, state: Session) {
  return {
    project: ws.root, source: state.source, pendingAlignment: Boolean(state.pendingAlignment),
    language: state.transcript.language, engine: state.transcript.engine,
    durationSec: state.transcript.durationSec, segmentCount: state.transcript.segments.length,
    candidates: state.candidates.map(publicCandidate), decisions: state.decisions, vision: state.vision, detection: state.detection
  };
}

async function prepare(config: Config, ws: Workspace, signal: AbortSignal) {
  const previous = await ws.load();
  if (previous && config.source === undefined && !config.subtitle && !config.asr) {
    await verifySource(previous);
    return previous;
  }
  const source = await realpath(config.source ? requiredPath(config.source, "source") : previous?.source ?? requiredPath(undefined, "source"));
  const file = await fingerprint(source);
  const media = await probeMedia(source);
  if (!media.hasAudio && !media.hasVideo) throw new Error("No audio or video stream.");
  signal.throwIfAborted();
  const same = previous?.source === source && previous.fingerprint.size === file.size && previous.fingerprint.mtimeMs === file.mtimeMs;
  if (previous && !same) throw new Error("This workspace has another source. Use a new project or relink the original.");
  if (previous && config.subtitle === undefined && config.asr === undefined) return previous;
  const subtitle = config.subtitle ? requiredPath(config.subtitle, "subtitle") : undefined;
  process.stderr.write(subtitle ? "Importing time-coded subtitles. Word times are estimated.\n" : "Transcribing with local speech engine.\n");
  const glossary = await loadGlossary(userDataDir());
  const transcript: Transcript = !subtitle && config.asr?.engineId === "faster-whisper"
    ? await transcribeWhisper(source, config.asr, glossary, signal)
    : await transcribeCached(source, modelsRoot(), cacheDir(), glossary, signal, subtitle, config.asr);
  signal.throwIfAborted();
  const state: Session = {
    version: 1, source, fingerprint: file, transcript, candidates: [], originals: [], decisions: {}
  };
  await verifySource(state);
  await ws.save(state);
  return state;
}

async function detect(config: Config, ws: Workspace, state: Session, signal: AbortSignal): Promise<Session> {
  const supplied = config.detection ?? {};
  const validated = validateDetectionOptions({ ...supplied, clipLength: supplied.length });
  const visionConfig = supplied.vision && typeof supplied.vision === "object" && !Array.isArray(supplied.vision)
    ? { ...supplied.vision, apiKey: process.env.XR_HOTCLIP_VISION_KEY || ("apiKey" in supplied.vision ? supplied.vision.apiKey : undefined) }
    : supplied.vision;
  const options = { ...supplied, vision: visionConfig, length: validated.clipLength, genre: validated.genre, maxClips: validated.maxClips };
  process.stderr.write("Collecting media evidence and detecting highlights.\n");
  const detected = await detectDesktop(state.transcript, model(config), state.source, options, signal);
  await verifySource(state);
  const { candidates, transcript, vision, reference, ...detection } = detected;
  const next: Session = { ...state, transcript: transcript ?? state.transcript, candidates, originals: structuredClone(candidates),
    decisions: {}, genre: validated.genre, vision, detection };
  await ws.save(next);
  return next;
}

async function render(config: Config, ws: Workspace, state: Session, signal: AbortSignal, automatic: boolean) {
  const approved = (clip: Session["candidates"][number]) =>
    clip.recommended && (clip.gate === undefined || clip.gate === "publish");
  if (config.ids !== undefined && (!Array.isArray(config.ids) || !config.ids.length || config.ids.some((id) => !Number.isInteger(id)))) {
    throw new Error("ids must be a nonempty array of candidate IDs.");
  }
  const chosen = new Set(config.ids);
  if (chosen.size && state.candidates.filter((clip) => chosen.has(clip.id)).length !== chosen.size) throw new Error("Unknown candidate ID in ids.");
  const list = state.candidates.filter((clip) => chosen.size ? chosen.has(clip.id)
    : state.decisions[clip.id] === "keep" || (state.decisions[clip.id] !== "reject" && (automatic || config.useRecommended) && approved(clip)));
  if (!list.length) return { ...status(ws, state), exported: [], message: "No selected or recommended candidates." };
  const output = config.output ? requiredPath(config.output, "output") : join(dirname(state.source),
    sanitizeFilename(basename(state.source, extname(state.source)), "video") + "-xr-hotclip");
  const { targetLang, publishCopy, variants, aiCover, ...overrides } = config.export ?? {};
  if (overrides.quality !== undefined && !["high","standard","compact"].includes(overrides.quality)) throw new Error("Unknown quality preset.");
  if (overrides.captionStyle !== undefined && !["none","karaoke","keyword","pop","hormozi","minimal","bubble"].includes(overrides.captionStyle)) throw new Error("Unknown caption style.");
  const llm = targetLang || publishCopy || variants || aiCover ? model(config) : undefined;
  if (aiCover && (config.llm !== "endpoint" || !llm?.apiKey)) throw new Error("AI cover requires an explicitly configured Atlas endpoint.");
  const options: Partial<ExportOptions> = {
    ...defaultExport, genreId: state.genre?.id, ...overrides, transcript: state.transcript,
    translate: targetLang && llm ? { targetLang, llm } : undefined,
    publishCopy: publishCopy && llm ? { llm } : undefined,
    variants: typeof variants === "number" && variants >= 2 && llm ? { count: variants, llm } : undefined,
    aiCover: aiCover && llm ? { tier: aiCover, llm } : undefined
  };
  let lastProgress = "";
  const progress = (event: ExportProgressEvent) => {
    const key = [event.current, event.stage, event.preparation].join("/");
    if (key !== lastProgress) process.stderr.write("EXPORT " + JSON.stringify(event) + "\n");
    lastProgress = key;
  };
  await verifySource(state);
  const exported = await exportDesktop(state.source, list, options, output, signal, progress);
  if (!automatic) {
    const kept = list.map(reviewedCandidate);
    const rejected = state.candidates.filter((clip) => state.decisions[clip.id] === "reject" && !list.some((picked) => picked.id === clip.id)).map(reviewedCandidate);
    await recordReview(userDataDir(), { at: new Date().toISOString(), video: basename(state.source), kept, rejected })
      .catch((error) => process.stderr.write("WARN Could not record review preferences: " + error.message + "\n"));
  }
  return { project: ws.root, outDir: output, receipt: join(output, "clips.json"), exported };
}

async function run(command: string, config: Config, signal: AbortSignal) {
  if (command === "doctor") {
    const llm = config.llm === "endpoint" ? model(config) : null;
    const report = await runDoctor({ modelsRoot: modelsRoot(), cacheDir: cacheDir(), renderCacheDir: renderCacheDir(), evidenceCacheDir: evidenceCacheDir(), llm });
    if (config.download) for (const asset of report.missingCoreModels) {
      process.stderr.write("Downloading " + asset.id + "\n");
      await ensureModel(modelsRoot(), asset, undefined, signal);
    }
    if (report.checks.some((check) => check.status === "fail")) process.exitCode = 1;
    const checks = llm ? report.checks : report.checks.map((check) => check.id === "llm"
      ? { id: "llm", name: "模型", status: "ok", detail: "由当前 Codex 执行选段、复评及生成请求" }
      : check);
    return { ...report, checks, ai: llm ? "endpoint" : "codex", dataDir: userDataDir(), modelsDir: modelsRoot() };
  }
  if (command === "import") {
    if (typeof config.url !== "string" || !config.url.trim()) throw new Error("Provide a video URL.");
    const destDir = requiredPath(config.output, "output");
    return importMediaUrl(config.url, { toolsDir: join(userDataDir(), "tools"), destDir, signal });
  }
  if (command === "glossary") {
    if (config.glossary !== undefined && !Array.isArray(config.glossary)) throw new Error("glossary must be an array.");
    return config.glossary ? saveGlossary(userDataDir(), config.glossary) : loadGlossary(userDataDir());
  }
  if (command === "feedback") return importPerformanceFile(userDataDir(), requiredPath(config.source, "source"));
  if (command === "feedback-report") {
    const entries = await loadPerformanceMemory(userDataDir());
    return { report: performanceReport(entries), entries };
  }
  if (command === "feedback-template") {
    const output = requiredPath(config.output, "output");
    await writeFile(output, buildPerformanceTemplate(await loadPublishLedger(userDataDir())), { encoding: "utf8", flag: "wx" });
    return { output };
  }

  const directory = requiredPath(config.project, "project");
  const operation = async () => {
    const ws = await Workspace.open(directory);
    configureCodexBridge(join(ws.root, "codex"));
    if (command === "prepare") return status(ws, await prepare(config, ws, signal));
    if (command === "clip") return render(config, ws, await detect(config, ws, await prepare(config, ws, signal), signal), signal, true);
    if (command === "undo" || command === "redo") return status(ws, await ws.step(command === "undo" ? -1 : 1));
    if (command === "relink") {
      const current = await ws.load();
      if (!current) throw new Error("No workspace to relink.");
      const next = await relinkSource(current, requiredPath(config.source, "source"));
      await ws.save(next);
      return status(ws, next);
    }
    const state = await ws.require();
    switch (command) {
      case "status": return status(ws, state);
      case "transcript": return state.transcript;
      case "detect": return status(ws, await detect(config, ws, state, signal));
      case "review":
        review(state, config.actions ?? []);
        await ws.save(state);
        return status(ws, state);
      case "align-preview": {
        if (!config.alignment) throw new Error("Provide alignment settings with engine and segmentIds.");
        const proposed = await previewTranscriptAlignment(state.source, state.transcript, config.alignment, modelsRoot(), signal);
        state.pendingAlignment = proposed;
        await ws.save(state);
        return proposed;
      }
      case "align-apply": {
        const proposal = state.pendingAlignment;
        if (!proposal?.segments.length) throw new Error("No successful alignment preview to apply.");
        const map = new Map(proposal.segments.map((segment) => [segment.id, segment]));
        state.transcript.segments = state.transcript.segments.map((segment) => map.get(segment.id) ?? segment);
        delete state.pendingAlignment;
        await ws.save(state);
        return status(ws, state);
      }
      case "search": {
        if (typeof config.query !== "string" || !config.query.trim()) throw new Error("Provide a search query.");
        const query = config.query.trim();
        const segments = state.transcript.segments.filter((segment) => config.speaker === undefined || segment.speaker === config.speaker);
        const index = indexTranscript(segments);
        const exact = searchTranscript(index, query);
        const approx = config.similar && !exact.length ? searchSimilarTranscript(index, query) : [];
        const needle = query.toLocaleLowerCase();
        const visual = (state.vision?.notes ?? []).filter((note) => [note.note, ...(note.visibleText ?? [])]
          .some((text) => text.toLocaleLowerCase().includes(needle)));
        return { exact, approx, visual };
      }
      case "preview": {
        const target = config.segmentId !== undefined
          ? state.transcript.segments.find((segment) => segment.id === config.segmentId)
          : state.candidates.find((item) => item.id === config.id);
        if (!target) throw new Error("Provide an existing candidate id or segmentId for preview.");
        const span = contextWindow(target.startSec, target.endSec, state.transcript.durationSec);
        const pieces = "pieces" in target && target.pieces && target.pieces.length > 1 ? target.pieces : undefined;
        const ranges = pieces ?? [{ startSec: span.winStartSec, endSec: span.winEndSec }];
        const id = createHash("sha256").update(JSON.stringify([config.segmentId, config.id, ranges])).digest("hex").slice(0, 12);
        const dir = join(ws.root, "previews");
        await mkdir(dir, { recursive: true });
        const output = join(dir, id + ".mp4");
        const media = await probeMedia(state.source);
        const streams = { videoStreamIndex: media.videoStreamIndex, audioStreamIndex: media.audioStreamIndex, hasAudio: media.hasAudio };
        if (!media.hasVideo) await runAudiogram(state.source, output, ranges, { spec: audiogramSpec(false) }, signal);
        else if (pieces) await cutJumpClip(state.source, output, pieces[0].startSec, pieces, streams, signal);
        else await cutClip(state.source, output, span.winStartSec, span.winEndSec, streams, signal);
        return pieces ? { output, pieces } : { output, ...span };
      }
      case "export": return render(config, ws, state, signal, false);
      default: throw new Error("Unknown command: " + command);
    }
  };
  return ["status", "transcript", "search", "preview"].includes(command) ? operation() : withProjectLock(directory, operation);
}

async function main(signal: AbortSignal) {
  const [command, file] = process.argv.slice(2);
  if (!command || ["-h", "--help", "help"].includes(command)) {
    process.stdout.write("hotclip <" + commands.join("|") + "> [config.json]\n");
    return;
  }
  if (!commands.includes(command)) throw new Error("Unknown command: " + command);
  if (!file && !["doctor", "feedback-report", "glossary"].includes(command)) throw new Error("Provide a UTF-8 JSON config file.");
  const config = file ? await readJson<Config>(resolve(file)) : {};
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Config must be a JSON object.");
  result(await run(command, config, signal));
}

const controller = new AbortController();
const stop = () => controller.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
void main(controller.signal).catch((error) => {
  process.stderr.write((controller.signal.aborted ? "Cancelled." : String(error?.message ?? error)) + "\n");
  process.exitCode = controller.signal.aborted ? 130 : 1;
}).finally(() => {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
});
