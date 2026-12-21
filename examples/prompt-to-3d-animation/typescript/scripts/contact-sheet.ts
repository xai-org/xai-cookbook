// Feasibility gate, step 3: renders contact sheets, each frame of the video next to the same frame of the
// mannequin seen from the video's camera, to check the retargeting by eye.
//
//   node --experimental-strip-types scripts/contact-sheet.ts <clips dir> <captures dir> <out dir> [name ...]
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openHarness } from "./harness.ts";

const [clipsDir, capturesDir, outDir, ...only] = process.argv.slice(2);
if (!outDir) throw new Error("Usage: contact-sheet.ts <clips dir> <captures dir> <out dir> [name ...]");
await mkdir(outDir, { recursive: true });
const clips = new Map((await readdir(clipsDir)).filter((f) => /\.(webm|mp4)$/.test(f)).map((f) => [f.replace(/\.\w+$/, ""), f]));
const captures = (await readdir(capturesDir)).filter((f) => f.endsWith(".json") && clips.has(f.replace(/\.json$/, "")) && (!only.length || only.some((o) => f.startsWith(o))));

const harness = await openHarness({ clips: clipsDir, captures: capturesDir });
for (const file of captures) {
  const name = file.replace(/\.json$/, "");
  const page = await harness.open();
  try {
    const result = await page.evaluate(
      async ({ capture, clip }) => {
        // These load from the page's server, so the module paths are only known in the browser.
        const load = (path: string) => import(path);
        const { createMannequin } = await load("/motion/mannequin.js");
        const { solveMotion } = await load("/motion/solve.js");
        const { renderPairs, contactSheet, sampleFrames } = await load("/motion/render.js");
        const data = await (await fetch(capture)).json();
        const model = createMannequin();
        const solved = solveMotion(data, model, {});
        const pairs = await renderPairs({ solved, model, videoUrl: clip, frames: sampleFrames(solved.motion.n, 8), width: 360 });
        return { png: contactSheet(pairs).toDataURL("image/png"), report: solved.report };
      },
      { capture: `/captures/${encodeURIComponent(file)}`, clip: `/clips/${encodeURIComponent(clips.get(name) as string)}` },
    );
    await writeFile(join(outDir, `${name}.png`), Buffer.from(result.png.split(",")[1], "base64"));
    console.log(`${name}: ${JSON.stringify(result.report)}`);
  } catch (error) {
    console.log(`${name}: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
  }
  await page.close();
}
await harness.close();
