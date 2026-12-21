import { mkdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Folder names come from the move, which is user input, or from the plan, which is model output. Both
// become lowercase letters, digits, and dashes, so neither can name a path outside output/.
export function slugify(text: string): string {
  return (
    text
      .normalize("NFKD")
      // Drop the accents NFKD splits off, so "é" becomes "e" rather than "e-".
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "move"
  );
}

// A new folder for a run: output/<slug>/, or output/<slug>-2/ and so on when that's taken, so two runs
// of the same move never write over each other's files. Making the folder is the claim on the name, so
// two runs starting at once can't both get it. Throws if the result would land outside `root`.
export async function outputDir(root: string, name: string): Promise<string> {
  const base = resolve(root);
  await mkdir(base, { recursive: true });
  const slug = slugify(name);
  for (let n = 1; n < 1000; n++) {
    const dir = resolve(base, n === 1 ? slug : `${slug}-${n}`);
    if (!dir.startsWith(base + sep)) throw new Error("The output folder would be outside output/.");
    try {
      await mkdir(dir);
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`There are already 999 output folders for ${slug}.`);
}

// Where `npm start` and `npm run web` read the API key from: the .env at the root of the repository, three
// folders above this app (package.json's scripts pass it to Node with --env-file-if-exists).
export const ENV_FILE = resolve(fileURLToPath(new URL("../../../../.env", import.meta.url)));

// The SDK reads XAI_API_KEY, or GROK_API_KEY.
export function hasApiKey(): boolean {
  return Boolean(process.env.XAI_API_KEY?.trim() || process.env.GROK_API_KEY?.trim());
}
