import { type Browser, chromium } from "playwright-core";

// WebGL in headless Chromium without a GPU: ANGLE on SwiftShader, the software renderer that ships with
// Chromium. The 3D view, the frames Grok compares, and the GLB export all need it.
const ARGS = ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];

// Starts headless Chromium for terminal mode. It uses the Chromium that `npx playwright-core install
// chromium` downloads, or the installed Google Chrome when CHROME_CHANNEL=chrome is set.
export async function launchBrowser(): Promise<Browser> {
  const channel = process.env.CHROME_CHANNEL;
  try {
    return await chromium.launch({ args: ARGS, ...(channel && { channel }) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Executable doesn't exist|install/i.test(message)) {
      throw new Error("Terminal mode reads the clip in headless Chromium. Install it once with: npx playwright-core install chromium");
    }
    throw error;
  }
}
