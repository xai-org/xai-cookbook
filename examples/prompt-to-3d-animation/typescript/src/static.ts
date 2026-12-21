import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";

// The folder that holds package.json. Everything the page loads comes from one of the folders below it.
export const APP_DIR = fileURLToPath(new URL("..", import.meta.url));

// URL prefix, folder on disk, and the paths inside it that may be served. The page loads three.js and
// MediaPipe from node_modules rather than a CDN, so the version that runs is the one in package-lock.json,
// and headless capture works without reaching a third-party host.
const ROOTS: { prefix: string; dir: string; allow: RegExp }[] = [
  { prefix: "/vendor/three/", dir: "node_modules/three", allow: /^(build\/three\.(module|core)\.js|examples\/jsm\/[\w/.-]+\.js)$/ },
  { prefix: "/vendor/mediapipe/", dir: "node_modules/@mediapipe/tasks-vision", allow: /^(vision_bundle\.mjs|wasm\/vision_wasm_module_internal\.(js|wasm))$/ },
  { prefix: "/models/", dir: "models", allow: /^pose_landmarker_heavy\.task$/ },
  { prefix: "/", dir: "public", allow: /^([\w-]+\/)*[\w.-]+\.(html|js|css|svg|png|jpg|webp)$/ },
];

// Where the page finds three.js. The web page has the same map in its <head> (a unit test keeps them equal).
export const IMPORT_MAP_JSON = `{"imports":{"three":"/vendor/three/build/three.module.js","three/addons/":"/vendor/three/examples/jsm/"}}`;
export const IMPORT_MAP = `<script type="importmap">${IMPORT_MAP_JSON}</script>`;

// Scripts, workers, images, and media may only come from the server that sent the page. The pose model
// needs WebAssembly, and the one inline script, the import map, is allowed by its hash.
export const CSP = `default-src 'self'; script-src 'self' 'sha256-${createHash("sha256").update(IMPORT_MAP_JSON).digest("base64")}' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`;

// A server bound to 127.0.0.1 answers only requests addressed to it by a loopback name and its own port.
// A domain that resolves to 127.0.0.1 (DNS rebinding) would otherwise look same-origin to the browser.
export function allowedHost(host: string | undefined, port: number): boolean {
  return host === `localhost:${port}` || host === `127.0.0.1:${port}` || host === `[::1]:${port}`;
}

export const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".task": "application/octet-stream",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".glb": "model/gltf-binary",
  ".bvh": "text/plain; charset=utf-8",
  ".json": "application/json",
};

// Maps a URL path to a file in one of the folders above, or returns undefined. A path with "..", a
// backslash, or a NUL byte never matches, and the resolved file has to stay inside its folder.
export function staticPath(pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
  } catch {
    return undefined;
  }
  if (/\.\.|\\|\0/.test(decoded)) return undefined;
  for (const root of ROOTS) {
    if (!decoded.startsWith(root.prefix)) continue;
    const rest = decoded.slice(root.prefix.length);
    if (!root.allow.test(rest)) return undefined;
    const base = resolve(APP_DIR, root.dir);
    const file = resolve(base, rest);
    return file.startsWith(base + sep) ? file : undefined;
  }
  return undefined;
}

// Sends a file, in byte ranges when the browser asks for one, which is how <video> seeks.
export async function sendFile(req: IncomingMessage, res: ServerResponse, path: string, type = TYPES[extname(path)]): Promise<void> {
  let size: number;
  try {
    ({ size } = await stat(path));
  } catch {
    res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    return;
  }
  const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) {
    res.writeHead(416, { "content-range": `bytes */${size}` }).end();
    return;
  }
  res.writeHead(range ? 206 : 200, {
    "content-type": type ?? "application/octet-stream",
    "content-length": end - start + 1,
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    ...(range && { "content-range": `bytes ${start}-${end}/${size}` }),
  });
  // Browsers drop a video request partway through when they seek, so a response that closes early isn't an error.
  pipeline(createReadStream(path, { start, end }), res, () => {});
}
