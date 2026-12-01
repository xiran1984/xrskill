import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { withAtomicOutput } from "./core/atomic-output";
import { resolveFfmpegPath } from "./core/binaries";
import { colorOutputArgs } from "./core/color";
import { ffmpegAudioStreamSpecifier, ffmpegVideoStreamSpecifier } from "./core/probe";
import type { OverlayRenderFn } from "./core/caption-overlay/payload";
import { resources } from "./runtime";

export const renderCaptionOverlay: OverlayRenderFn = async (base, output, payload, duration, template = "bubble", options = {}) => {
  const { signal } = options;
  const { width, height } = payload;
  const fps = 30;
  const defaultEdge = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe");
  const executablePath = process.env.XR_HOTCLIP_CHROMIUM || (existsSync(defaultEdge) ? defaultEdge : undefined);
  signal?.throwIfAborted();
  await withAtomicOutput(output, async (target) => {
    const browser = await chromium.launch({ executablePath, headless: true });
    const closeBrowser = () => { void browser.close().catch(() => {}); };
    signal?.addEventListener("abort", closeBrowser, { once: true });
    try {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      await page.goto(pathToFileURL(join(resources, "caption-templates", template + ".html")).href);
      await page.evaluate(async (data) => {
        (globalThis as any).__hotclip_load(data);
        await (globalThis as any).document.fonts.ready;
      }, payload);
      signal?.throwIfAborted();
      const encoder = spawn(resolveFfmpegPath(), [
        "-hide_banner","-loglevel","error","-y", "-i",base,
        "-framerate",String(fps), "-f","image2pipe","-vcodec","png","-i","pipe:0",
        "-filter_complex", "[" + ffmpegVideoStreamSpecifier(options.videoStreamIndex) + "][1:v:0]overlay=eof_action=pass[vout]",
        "-map","[vout]", "-map",ffmpegAudioStreamSpecifier(options.audioStreamIndex, 0, true),
        "-c:a","copy","-c:v","libx264","-crf","19","-preset","medium",
        ...(options.color?.action === "tonemap-bt709" ? ["-pix_fmt","yuv420p"] : []),
        ...colorOutputArgs(options.color),"-movflags","+faststart",target
      ], { stdio: ["pipe","ignore","pipe"], signal, windowsHide: true });
      let stderr = "";
      let error: Error | undefined;
      encoder.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
      encoder.on("error", (caught) => { error = caught; });
      encoder.stdin.on("error", (caught) => { error ??= caught; });
      const done = new Promise<Error | undefined>((resolve) => encoder.on("close", (code) => {
        resolve(error ?? (code === 0 ? undefined : new Error("Caption encoder exited " + code + ": " + stderr)));
      }));
      try {
        const frames = Math.ceil(duration * fps);
        for (let frame = 0; frame < frames; frame++) {
          signal?.throwIfAborted();
          await page.evaluate((time) => { (globalThis as any).__hotclip_seek(time); }, frame * 1000 / fps);
          const png = await page.screenshot({ omitBackground: true });
          await new Promise<void>((resolve, reject) => encoder.stdin.write(png, (err) => err ? reject(err) : resolve()));
        }
        encoder.stdin.end();
        const result = await done;
        signal?.throwIfAborted();
        if (result) throw result;
      } finally {
        if (encoder.exitCode === null && encoder.signalCode === null) encoder.kill();
        await done;
      }
    } finally {
      signal?.removeEventListener("abort", closeBrowser);
      await browser.close();
    }
  }, signal);
};
