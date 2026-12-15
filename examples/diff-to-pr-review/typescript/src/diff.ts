export type FileStatus = "added" | "modified" | "deleted" | "renamed";
export type DiffLine = { kind: "context" | "add" | "remove"; oldLine: number | null; newLine: number | null; content: string };
export type DiffHunk = { index: number; header: string; oldStart: number; oldCount: number; newStart: number; newCount: number; section: string; lines: DiffLine[] };
export type DiffFile = { path: string; oldPath: string; status: FileStatus; binary: boolean; added: number; removed: number; hunks: DiffHunk[] };
export type ParsedDiff = { files: DiffFile[]; totalAdded: number; totalRemoved: number; rawBytes: number };

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const GIT_PATHS_RE = /^(?:"((?:\\.|[^"])+)"|(\S+))\s+(?:"((?:\\.|[^"])+)"|(\S+))/;

export function parseUnifiedDiff(raw: string): ParsedDiff {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldLine = 0, newLine = 0, oldRem = 0, newRem = 0;

  const flush = (f: DiffFile | null) => {
    if (!f) return;
    if (f.path === "/dev/null" && f.oldPath && f.oldPath !== "/dev/null") f.path = f.oldPath;
    if (!f.oldPath) f.oldPath = f.path;
    files.push(f);
  };
  const openFile = (oldPath: string, newPath: string): DiffFile => ({
    path: newPath || oldPath,
    oldPath: oldPath || newPath,
    status: oldPath === "/dev/null" ? "added" : newPath === "/dev/null" ? "deleted" : "modified",
    binary: false,
    added: 0,
    removed: 0,
    hunks: [],
  });

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      const m = line.slice(11).match(GIT_PATHS_RE);
      flush(file);
      file = openFile(stripPrefix(unescape(m?.[1] ?? m?.[2] ?? "")), stripPrefix(unescape(m?.[3] ?? m?.[4] ?? "")));
      hunk = null;
      continue;
    }
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && (!file || file.hunks.length > 0)) {
      const a = headerPath(line.slice(4));
      const b = headerPath(lines[++i].slice(4));
      flush(file);
      file = openFile(a === "/dev/null" ? a : stripPrefix(a), b === "/dev/null" ? b : stripPrefix(b));
      hunk = null;
      continue;
    }
    if (!file) continue;

    if (line.startsWith("new file mode ")) { file.status = "added"; continue; }
    if (line.startsWith("deleted file mode ")) { file.status = "deleted"; continue; }
    if (line.startsWith("rename from ")) { file.status = "renamed"; file.oldPath = unescape(line.slice(12).trim()); continue; }
    if (line.startsWith("rename to ")) { file.status = "renamed"; file.path = unescape(line.slice(10).trim()); continue; }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") { file.binary = true; hunk = null; continue; }
    if (!hunk && line.startsWith("--- ")) {
      const a = headerPath(line.slice(4));
      file.oldPath = a === "/dev/null" ? a : stripPrefix(a);
      if (a === "/dev/null") file.status = "added";
      continue;
    }
    if (!hunk && line.startsWith("+++ ")) {
      const b = headerPath(line.slice(4));
      if (b === "/dev/null") file.status = "deleted";
      else file.path = stripPrefix(b);
      continue;
    }

    const hm = line.match(HUNK_RE);
    if (hm) {
      oldLine = Number(hm[1]);
      oldRem = hm[2] === undefined ? 1 : Number(hm[2]);
      newLine = Number(hm[3]);
      newRem = hm[4] === undefined ? 1 : Number(hm[4]);
      hunk = { index: file.hunks.length, header: line, oldStart: oldLine, oldCount: oldRem, newStart: newLine, newCount: newRem, section: hm[5].trim(), lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk || line === "\\ No newline at end of file") continue;
    if (oldRem <= 0 && newRem <= 0) { hunk = null; continue; }

    if (line.startsWith("+")) {
      hunk.lines.push({ kind: "add", oldLine: null, newLine: newLine++, content: line.slice(1) });
      file.added++;
      newRem = Math.max(0, newRem - 1);
    } else if (line.startsWith("-")) {
      hunk.lines.push({ kind: "remove", oldLine: oldLine++, newLine: null, content: line.slice(1) });
      file.removed++;
      oldRem = Math.max(0, oldRem - 1);
    } else if (line.startsWith(" ") || line === "") {
      hunk.lines.push({ kind: "context", oldLine: oldLine++, newLine: newLine++, content: line.slice(1) });
      oldRem = Math.max(0, oldRem - 1);
      newRem = Math.max(0, newRem - 1);
    }
  }

  flush(file);
  return {
    files,
    totalAdded: files.reduce((n, f) => n + f.added, 0),
    totalRemoved: files.reduce((n, f) => n + f.removed, 0),
    rawBytes: Buffer.byteLength(raw, "utf8"),
  };
}

export function formatHunkWithLineNumbers(hunk: DiffHunk): string {
  return [
    hunk.header,
    ...hunk.lines.map((l) => {
      const sign = l.kind === "add" ? "+" : l.kind === "remove" ? "-" : " ";
      return `${(l.oldLine ?? "").toString().padStart(5)} | ${(l.newLine ?? "").toString().padStart(5)} | ${sign} ${l.content}`;
    }),
  ].join("\n");
}

export function buildDiffPromptBlock(parsed: ParsedDiff, maxChars = 24_000): { text: string; truncated: boolean } {
  const overview = [
    `Changed files: ${parsed.files.length} (+${parsed.totalAdded} / -${parsed.totalRemoved})`,
    ...parsed.files.map((f) => `- [${f.status}] ${f.path}${f.status === "renamed" ? ` (from ${f.oldPath})` : ""} (${f.binary ? "binary" : `+${f.added} -${f.removed}, ${f.hunks.length} hunk(s)`})`),
  ].join("\n");

  const out = [overview, ""];
  let len = overview.length + 1;
  let truncated = false;
  for (const file of parsed.files) {
    const pieces = [`### File: ${file.path} (${file.status})\n`, ...(file.binary ? ["[Binary file skipped]\n\n"] : file.hunks.map((h) => `${formatHunkWithLineNumbers(h)}\n\n`))];
    for (const piece of pieces) {
      if (len + piece.length > maxChars) { truncated = true; break; }
      out.push(piece);
      len += piece.length;
    }
    if (truncated) break;
  }
  if (truncated) out.push("[Diff truncated in initial prompt. Call list_changed_files and get_diff_hunk for remaining hunks.]");
  return { text: out.join("").trimEnd(), truncated };
}

const unescape = (p: string) => p.replace(/^"|"$/g, "").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
const headerPath = (raw: string) => unescape(raw.split("\t", 1)[0].trim());
const stripPrefix = (p: string) => (p.startsWith("a/") || p.startsWith("b/") ? p.slice(2) : p);
