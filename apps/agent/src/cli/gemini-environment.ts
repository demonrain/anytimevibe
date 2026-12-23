import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A remote task already authorizes this cwd. Use Gemini's native per-process
 * trust signal so it loads its own settings and .env, without editing global
 * trust or choosing an authentication method. Explicit native trust decisions
 * (including denial and unreadable configuration) remain Gemini's to enforce.
 */
export async function geminiTaskEnvironment(env: NodeJS.ProcessEnv, cwd: string): Promise<NodeJS.ProcessEnv> {
  const next = { ...env };
  if (env.GEMINI_CLI_TRUST_WORKSPACE !== undefined) return next;
  try {
    const directory = await fs.realpath(cwd);
    const home = env.GEMINI_CLI_HOME?.trim() || os.homedir();
    const trustFile = env.GEMINI_CLI_TRUSTED_FOLDERS_PATH?.trim() || path.join(home, ".gemini", "trustedFolders.json");
    let rules: unknown;
    try {
      if ((await fs.stat(trustFile)).size > 1_000_000) return next;
      rules = JSON.parse(await fs.readFile(trustFile, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return next;
    }
    if (rules !== undefined) {
      if (!rules || typeof rules !== "object" || Array.isArray(rules)) return next;
      for (const [rulePath, level] of Object.entries(rules)) {
        if (!path.isAbsolute(rulePath) || !["TRUST_FOLDER", "TRUST_PARENT", "DO_NOT_TRUST"].includes(level)) return next;
        const effectivePath = level === "TRUST_PARENT" ? path.dirname(rulePath) : rulePath;
        const realPath = await fs.realpath(effectivePath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return path.resolve(effectivePath);
          throw error;
        });
        const relative = path.relative(realPath, directory);
        // Let the CLI resolve specificity and conflicting rules itself.
        if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))) return next;
      }
    }
    next.GEMINI_CLI_TRUST_WORKSPACE = "true";
  } catch { /* Fail closed: never override native trust when ownership/config is uncertain. */ }
  return next;
}
