import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const resources = join(__dirname, "..", "resources");
export const fontsDir = join(resources, "fonts");
export const dataDir = resolve(process.env.XR_HOTCLIP_DATA || (process.platform === "win32"
  ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "XrHotClip")
  : join(homedir(), ".local", "share", "xr-hotclip")));
process.env.XR_HOTCLIP_DATA = dataDir;

for (const tool of ["ffmpeg", "ffprobe"]) {
  const envName = "XR_HOTCLIP_" + tool.toUpperCase();
  const filename = tool + (process.platform === "win32" ? ".exe" : "");
  const local = join(dataDir, "bin", filename);
  process.env[envName] ||= existsSync(local) ? local : filename;
}
