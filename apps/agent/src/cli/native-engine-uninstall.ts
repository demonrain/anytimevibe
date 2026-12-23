import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { CliEngine } from "@anytimevibe/protocol";

export type NativeLauncher = { path: string; realPath: string; size: number; mtimeMs: number; ino: number; dev: number; symlink: boolean };
export type NativeUninstallOptions = { engine: CliEngine; binary: string; platform: NodeJS.Platform; home: string; localAppData?: string | undefined };

function samePath(a: string, b: string): boolean { return path.relative(a, b) === ""; }
function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function snapshot(file: string): Promise<NativeLauncher | null> {
  if (!path.isAbsolute(file) || /[\x00-\x1f]/.test(file)) return null;
  try {
    // Never recycle a directory or follow an ancestor junction to another tree.
    if (!samePath(await fs.realpath(path.dirname(file)), path.dirname(file))) return null;
    const stat = await fs.lstat(file);
    if (!stat.isFile() && !stat.isSymbolicLink()) return null;
    return { path: file, realPath: await fs.realpath(file), size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, dev: stat.dev, symlink: stat.isSymbolicLink() };
  } catch { return null; }
}

const brands: Record<CliEngine, RegExp> = {
  codex: /codex/i, claude: /claude/i, cursor: /cursor-agent/i,
  grok: /grok/i, antigravity: /\bagy\b|antigravity/i, pi: /pi-coding-agent|\bpi\b/i, gemini: /gemini/i
};
const otherBrands: Partial<Record<CliEngine, RegExp>> = {
  cursor: /\.grok|grok-switch|grok-cli|claude|antigravity/i,
  grok: /cursor-agent|claude|antigravity/i
};

async function launcherKind(file: NativeLauncher, engine: CliEngine): Promise<"binary" | "script" | null> {
  const handle = await fs.open(file.realPath, "r");
  try {
    const bytes = Buffer.alloc(64_000); const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const data = bytes.subarray(0, bytesRead);
    if (data.subarray(0, 2).toString() === "MZ" || data.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
      || (data.length >= 4 && [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(data.readUInt32BE(0)))) return "binary";
    if (data.includes(0) || bytesRead >= bytes.length || /\.exe$/i.test(file.path)) return null;
    const text = data.toString("utf8");
    return brands[engine].test(text) && !otherBrands[engine]?.test(text) ? "script" : null;
  } finally { await handle.close(); }
}

/** Only recognized per-user launch entries; never the provider's data directory. */
export async function resolveNativeEngineLaunchers(options: NativeUninstallOptions): Promise<NativeLauncher[] | null> {
  const { engine, binary, home, platform } = options;
  if (!path.isAbsolute(home) || samePath(home, path.parse(home).root)) return null;
  const names: Record<CliEngine, string[]> = { codex: ["codex"], claude: ["claude"], cursor: ["cursor-agent", "agent"],
    grok: ["grok", "agent"], antigravity: ["agy", "antigravity"], pi: ["pi"], gemini: ["gemini"] };
  const dirs = [path.join(home, ".local", "bin")];
  if (engine === "claude") dirs.push(path.join(home, ".claude", "bin"));
  if (engine === "cursor") dirs.push(path.join(home, ".cursor", "bin"));
  if (engine === "grok") dirs.push(path.join(home, ".grok", "bin"));
  if (platform === "win32" && options.localAppData && path.isAbsolute(options.localAppData)) {
    if (engine === "cursor") dirs.push(path.join(options.localAppData, "cursor-agent"));
    if (engine === "antigravity") dirs.push(path.join(options.localAppData, "agy", "bin"));
  }
  if (!dirs.some((dir) => samePath(dir, path.dirname(binary)))) return null;
  const extensions = platform === "win32" ? [".exe", ".cmd", ".ps1", ""] : [""];
  const filenames = names[engine].flatMap((name) => extensions.map((extension) => `${name}${extension}`));
  if (!filenames.includes(path.basename(binary).toLowerCase())) return null;
  const selected = await snapshot(binary);
  if (!selected || /\/node_modules\/|\/(?:Cellar|Caskroom)\//i.test(selected.realPath.split(path.sep).join("/"))) return null;
  const releaseRoots = [path.join(home, ".local", "share", engine === "cursor" ? "cursor-agent" : engine),
    ...dirs.filter((dir) => !samePath(dir, path.join(home, ".local", "bin")))];
  if (selected.symlink && !releaseRoots.some((root) => within(root, selected.realPath))) return null;
  const kind = await launcherKind(selected, engine);
  // Bare shared `agent` scripts/binaries are ambiguous without a provider-specific target.
  if (!kind || (engine === "cursor" || engine === "grok") && path.basename(binary).replace(/\.[^.]+$/, "") === "agent"
    && samePath(path.dirname(binary), path.join(home, ".local", "bin")) && !selected.symlink && kind !== "script") return null;
  const files = [selected];
  let selectedDigest: string | undefined;
  for (const filename of filenames) {
    const candidatePath = path.join(path.dirname(binary), filename);
    if (samePath(candidatePath, binary)) continue;
    const candidate = await snapshot(candidatePath);
    if (!candidate || (candidate.symlink && !samePath(candidate.realPath, selected.realPath))) continue;
    const candidateKind = await launcherKind(candidate, engine);
    if (!candidateKind) continue;
    if (candidateKind === "binary" && !samePath(candidate.realPath, selected.realPath)) {
      // Only byte-identical native aliases; never remove another provider's `agent`.
      const selectedStat = await fs.stat(selected.realPath); const candidateStat = await fs.stat(candidate.realPath);
      if (selectedStat.size !== candidateStat.size || selectedStat.size > 128 * 1024 * 1024) continue;
      selectedDigest ??= createHash("sha256").update(await fs.readFile(selected.realPath)).digest("hex");
      if (createHash("sha256").update(await fs.readFile(candidate.realPath)).digest("hex") !== selectedDigest) continue;
    }
    files.push(candidate);
  }
  return files;
}

/** Inject Electron's recycle-bin operation. No permanent or recursive deletion. */
export async function trashNativeEngineLaunchers(files: NativeLauncher[], trashItem: (file: string) => Promise<void>): Promise<void> {
  if (!files.length) throw new Error("没有可验证的 CLI 启动文件。");
  const verify = async (file: NativeLauncher) => {
    const current = await snapshot(file.path);
    if (!current || JSON.stringify(current) !== JSON.stringify(file)) throw new Error("CLI 启动文件已变化，请重新检查安装来源后重试。");
  };
  // Validate the complete set first, and recycle symlinks before their targets.
  for (const file of files) await verify(file);
  let completed = 0;
  try {
    for (const file of [...files].sort((a, b) => Number(b.symlink) - Number(a.symlink))) {
      await verify(file); await trashItem(file.path); completed += 1;
    }
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} 已移入回收站 ${completed} 个启动文件，其余文件未处理；配置和历史未删除。`);
  }
}
