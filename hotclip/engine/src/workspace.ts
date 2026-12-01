import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeJson } from "./core/codex-bridge";
import type { AlignmentPreview, HighlightCandidate, Transcript, VisionStats } from "./shared/api-types";

export interface Session {
  version: 1;
  source: string;
  fingerprint: { size: number; mtimeMs: number };
  transcript: Transcript;
  candidates: HighlightCandidate[];
  originals: HighlightCandidate[];
  decisions: Record<number, "keep" | "reject">;
  genre?: { id?: string; custom?: string };
  vision?: VisionStats;
  pendingAlignment?: AlignmentPreview;
  detection?: { referenceError?: string; funnel?: unknown; emotion?: unknown; danmaku?: unknown; voice?: unknown };
}

interface Head {
  revisions: string[];
  index: number;
}

export async function readJson<T = unknown>(path: string): Promise<T> {
  return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
}

export async function fingerprint(file: string) {
  const info = await stat(file);
  if (!info.isFile()) throw new Error("Source must be a file: " + file);
  return { size: info.size, mtimeMs: info.mtimeMs };
}

export class Workspace {
  root: string;
  private headFile: string;
  private revisions: string[];
  private index: number;

  private constructor(root: string, head: Head) {
    this.root = root;
    this.headFile = join(root, "head.json");
    this.revisions = head.revisions;
    this.index = head.index;
  }

  static async open(directory: string) {
    const root = resolve(directory);
    const head = await readJson<Head>(join(root, "head.json")).catch((error) => {
      if (error.code === "ENOENT") return { revisions: [], index: -1 };
      throw error;
    });
    if (!Array.isArray(head.revisions) || !Number.isInteger(head.index) || head.index < -1 ||
        head.index >= head.revisions.length || head.revisions.some((id) => !/^[a-f0-9-]{36}$/i.test(id))) {
      throw new Error("Invalid project revision index: " + root);
    }
    return new Workspace(root, head);
  }

  async load(): Promise<Session | null> {
    const id = this.revisions[this.index];
    if (!id) return null;
    const state = await readJson<Session>(join(this.root, "revisions", id + ".json"));
    if (state.version !== 1) throw new Error("Unsupported project revision: " + id);
    return state;
  }

  async require() {
    const state = await this.load();
    if (!state) throw new Error("Run prepare before opening this project.");
    await verifySource(state);
    return state;
  }

  async save(state: Session) {
    const id = randomUUID();
    const revisionDir = join(this.root, "revisions");
    await mkdir(revisionDir, { recursive: true });
    await writeJson(join(revisionDir, id + ".json"), state);
    this.revisions = [...this.revisions.slice(0, this.index + 1), id];
    this.index = this.revisions.length - 1;
    await this.commitHead();
  }

  async step(direction: -1 | 1) {
    const index = this.index + direction;
    if (index < 0 || index >= this.revisions.length) throw new Error("No revision in that direction.");
    this.index = index;
    await this.commitHead();
    return this.require();
  }

  private async commitHead() {
    await writeJson(this.headFile, { revisions: this.revisions, index: this.index });
  }
}

export async function verifySource(state: Session) {
  const current = await fingerprint(state.source);
  if (current.size !== state.fingerprint.size || current.mtimeMs !== state.fingerprint.mtimeMs) {
    throw new Error("Source changed since transcription. Use prepare with a fresh project or explicitly relink a matching file.");
  }
}

export async function relinkSource(state: Session, path: string) {
  const source = await realpath(path);
  const current = await fingerprint(source);
  if (current.size !== state.fingerprint.size || current.mtimeMs !== state.fingerprint.mtimeMs) {
    throw new Error("Relinking requires the original file size and modification time.");
  }
  return { ...state, source, fingerprint: current };
}

export async function withProjectLock<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  const file = join(root, ".busy");
  const handle = await open(file, "wx").catch(async (error) => {
    if (error.code !== "EEXIST") throw error;
    const details = await readFile(file, "utf8").catch(() => "");
    throw new Error("Project is busy: " + file + (details ? " " + details.trim() : ""));
  });
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, since: new Date().toISOString() }) + "\n");
    return await run();
  } finally {
    await handle.close();
    await unlink(file);
  }
}
