import { createHash, randomUUID } from "node:crypto";
import { mkdir, stat, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const codexProvider = { baseUrl: "codex-local:", model: "codex", apiKey: "" };
export function isCodexProvider(baseUrl: string): boolean {
  return baseUrl === codexProvider.baseUrl;
}

let requestDir: string | undefined;
export function configureCodexBridge(dir: string): void {
  requestDir = dir;
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function codexComplete(system: string, user: string, parent?: AbortSignal): Promise<string> {
  if (!requestDir) throw new Error("Codex request directory has not been configured.");
  const dir = requestDir;
  await mkdir(dir, { recursive: true });
  const messages = [{ role: "system", content: system }, { role: "user", content: user }];
  const id = createHash("sha256").update(JSON.stringify(messages)).digest("hex");
  const request = join(dir, id + ".request.json");
  const response = join(dir, id + ".response.json");
  const timeout = AbortSignal.timeout(15 * 60 * 1000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const readResponse = async () => {
    signal.throwIfAborted();
    const size = await stat(response).then((result) => result.size, (error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (size === null) return null;
    if (size > 2 * 1024 * 1024) throw new Error("Codex response exceeds 2 MiB.");
    const body: unknown = JSON.parse(await readFile(response, "utf8"));
    if (!body || typeof body !== "object" || !("content" in body) || typeof body.content !== "string" || !body.content.trim()) {
      throw new Error("Codex response requires a nonempty content string: " + response);
    }
    return body.content.trim();
  };
  const cached = await readResponse();
  if (cached !== null) return cached;
  await writeJson(request, { id, response, messages });
  process.stderr.write("CODEX_REQUEST " + request + "\n");
  try {
    for (;;) {
      const answer = await readResponse();
      if (answer !== null) return answer;
      await delay(350, undefined, { signal });
    }
  } catch (error) {
    if (timeout.aborted && !parent?.aborted) throw new Error("Timed out waiting for Codex: " + request);
    throw error;
  }
}
