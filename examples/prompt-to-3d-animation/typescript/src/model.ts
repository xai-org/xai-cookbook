import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { APP_DIR } from "./static.ts";

// MediaPipe's heavy pose model (Apache-2.0). It's 30 MB, so it isn't in the repo: the first run downloads
// it from this fixed URL into models/ and checks it against a known SHA-256, so the file can't be swapped.
const URL_ = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task";
const SHA256 = "64437af838a65d18e5ba7a0d39b465540069bc8aae8308de3e318aad31fcbc7b";
export const POSE_MODEL_PATH = join(APP_DIR, "models", "pose_landmarker_heavy.task");

let ready: Promise<void> | undefined;

export function ensurePoseModel(log: (line: string) => void = () => {}): Promise<void> {
  ready ??= (async () => {
    try {
      if (sha256(await readFile(POSE_MODEL_PATH)) === SHA256) return;
    } catch {
      // Not downloaded yet.
    }
    log("Downloading the pose model (30 MB, once)...");
    await mkdir(join(APP_DIR, "models"), { recursive: true });
    let bytes: Buffer;
    try {
      bytes = await download(URL_, log);
    } catch (error) {
      // Some networks stall Node's download while other tools get through, so say how to fetch it by hand.
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Couldn't download the pose model (${reason}). Download it yourself with: curl --create-dirs -o "${POSE_MODEL_PATH}" "${URL_}"`);
    }
    if (sha256(bytes) !== SHA256) throw new Error("The pose model download doesn't match its known checksum.");
    await mkdir(join(APP_DIR, "models"), { recursive: true });
    await writeFile(`${POSE_MODEL_PATH}.part`, bytes);
    await rename(`${POSE_MODEL_PATH}.part`, POSE_MODEL_PATH);
  })();
  ready.catch(() => (ready = undefined));
  return ready;
}

// Slow or flaky links are fine. A connection that sends nothing for a minute, or that the server or Node
// drops ("terminated"), is opened again and the download resumes where it stopped, with an HTTP Range
// request. It gives up after 6 attempts, 15 minutes, or more than 40 MB.
const STALL_MS = 60_000;
const TOTAL_MS = 15 * 60_000;
const MAX_BYTES = 40 * 1024 * 1024;
const ATTEMPTS = 6;

export async function download(url: string, log: (line: string) => void, limits = { stallMs: STALL_MS, totalMs: TOTAL_MS, maxBytes: MAX_BYTES }): Promise<Buffer> {
  const { stallMs, totalMs, maxBytes } = limits;
  const deadline = Date.now() + totalMs;
  const chunks: Buffer[] = [];
  let received = 0;
  let nextLog = 10 * 1024 * 1024;
  let lastError: unknown;
  for (let attempt = 1; attempt <= ATTEMPTS && Date.now() < deadline; attempt++) {
    if (attempt > 1) log(`  the download broke off (${lastError instanceof Error ? lastError.message : lastError}); resuming at ${Math.round(received / 1024 / 1024)} MB...`);
    const controller = new AbortController();
    const total = setTimeout(() => controller.abort(new Error(`took more than ${totalMs / 60_000} minutes`)), deadline - Date.now());
    let stall: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(stall);
      stall = setTimeout(() => controller.abort(new Error(`no data for ${stallMs / 1000} s`)), stallMs);
    };
    try {
      alive();
      const response = await fetch(url, { signal: controller.signal, headers: received ? { range: `bytes=${received}-` } : {} });
      if (!response.body || response.status !== (received ? 206 : 200)) throw new Error(`HTTP ${response.status}`);
      const reader = response.body.getReader();
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        alive();
        received += read.value.byteLength;
        if (received > maxBytes) throw new Error("the file is larger than expected");
        chunks.push(Buffer.from(read.value));
        if (received >= nextLog) {
          log(`  ${Math.round(received / 1024 / 1024)} MB...`);
          nextLog += 10 * 1024 * 1024;
        }
      }
      return Buffer.concat(chunks);
    } catch (error) {
      // An abort rejects with the reason given above; report that rather than a bare "terminated".
      lastError = controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : error;
      if (lastError instanceof Error && /^HTTP |larger than expected/.test(lastError.message)) break;
    } finally {
      clearTimeout(stall);
      clearTimeout(total);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
