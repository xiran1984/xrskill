import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cacheDir, modelsRoot } from "./core/appenv";
import { resolveFfmpegPath } from "./core/binaries";
import { writeJson } from "./core/codex-bridge";
import { probeMedia } from "./core/probe";
import { applyGlossaryToTranscript } from "./shared/glossary";
import type { GlossaryEntry, Transcript } from "./shared/api-types";
import { fingerprint, readJson } from "./workspace";

export interface WhisperOptions {
  language?: string;
  model?: string;
  restart?: boolean;
  localServiceUrl?: string;
  engineId?: string;
}

async function execute(bin: string, args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(bin, args, { signal, windowsHide: true, stdio: ["ignore", "ignore", "inherit"] });
    proc.once("error", reject);
    proc.once("close", (code) => code === 0 ? resolve() : reject(new Error(bin + " exited " + code)));
  });
}

export async function transcribeWhisper(source: string, opts: WhisperOptions, glossary: GlossaryEntry[], signal: AbortSignal) {
  const model = opts.model ?? "small";
  if (!["tiny","base","small","medium","large-v3","turbo"].includes(model)) throw new Error("Unknown faster-whisper model.");
  if (opts.language && !/^[a-z]{2,3}$/.test(opts.language)) throw new Error("Whisper language must be an ISO language code such as ms or id.");
  const key = createHash("sha256").update(JSON.stringify(["whisper-v1", source, await fingerprint(source), model, opts.language])).digest("hex");
  const dir = join(cacheDir(), "whisper");
  const cache = join(dir, key + ".json");
  const apply = (transcript: Transcript) => applyGlossaryToTranscript(transcript, glossary).transcript;
  if (!opts.restart) {
    const existing = await readJson<Transcript>(cache).catch((err) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (existing) return apply(existing);
  }
  const media = await probeMedia(source);
  if (!media.hasAudio) throw new Error("faster-whisper requires an audio stream.");
  const temporary = await mkdtemp(join(tmpdir(), "xr-whisper-"));
  try {
    const wav = join(temporary, "audio.wav");
    const data = join(temporary, "transcript.json");
    const modelDir = join(modelsRoot(), "faster-whisper");
    await mkdir(modelDir, { recursive: true });
    await execute(resolveFfmpegPath(), ["-v","error","-nostdin","-i",source,"-map","0:a:0","-ac","1","-ar","16000","-c:a","pcm_s16le",wav], signal);
    const reader = resolve(__dirname, "..", "..", "scripts", "whisper.py");
    await execute(process.env.XR_HOTCLIP_UV ?? "uv", ["run","--no-project","--python","3.13","--with","faster-whisper==1.2.1","--with","socksio==1.0.0","python",
      reader,wav,data,"--model",model,"--models",modelDir,...(opts.language ? ["--language",opts.language] : [])], signal);
    const raw = await readJson<Transcript>(data);
    raw.durationSec = media.durationSec > 0 ? media.durationSec : raw.durationSec;
    await mkdir(dir, { recursive: true });
    await writeJson(cache, raw);
    return apply(raw);
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}
