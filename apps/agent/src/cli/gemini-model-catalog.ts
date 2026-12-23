import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineModelOption } from "@anytimevibe/protocol";
import { PRODUCT_VERSION } from "@anytimevibe/protocol";
import { windowsCmdArguments, windowsNeedsCmdShim } from "../windows-command";
import { killProcessTree } from "./exec-file-tree-kill";
import type { EngineCapability } from "./model-catalog";

type NativeCatalog = { models: EngineModelOption[]; currentModel?: string };

function normalizedPath(value: string): string {
  const absolute = path.resolve(value).replace(/\\/g, "/");
  return process.platform === "win32" || process.platform === "darwin" ? absolute.toLowerCase() : absolute;
}

async function removeDiscoveryArtifacts(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const ownedPaths = new Set([normalizedPath(cwd), normalizedPath(await fs.realpath(cwd))]);
    const geminiDir = path.join(env.GEMINI_CLI_HOME?.trim() || os.homedir(), ".gemini");
    const registry = JSON.parse(await fs.readFile(path.join(geminiDir, "projects.json"), "utf8"));
    if (!registry?.projects || typeof registry.projects !== "object") return;
    for (const [projectPath, slug] of Object.entries(registry.projects)) {
      if (!ownedPaths.has(normalizedPath(projectPath)) || typeof slug !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(slug)) continue;
      for (const scope of ["tmp", "history"]) {
        try {
          const root = path.resolve(geminiDir, scope);
          const target = path.resolve(root, slug);
          if (path.dirname(target) !== root) continue;
          const stat = await fs.lstat(target);
          if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
          if (normalizedPath(path.dirname(await fs.realpath(target))) !== normalizedPath(await fs.realpath(root))) continue;
          const marker = path.join(target, ".project_root");
          if (!(await fs.lstat(marker)).isFile()) continue;
          if (!ownedPaths.has(normalizedPath((await fs.readFile(marker, "utf8")).trim()))) continue;
          // This native storage belongs exclusively to our unique mkdtemp cwd.
          // Do not edit the shared registry or touch another project's history.
          await fs.rm(target, { recursive: true, force: true });
        } catch { /* Unknown storage layouts and unverifiable ownership must be left alone. */ }
      }
    }
  } catch { /* Best-effort cleanup; never guess paths when native metadata is unavailable. */ }
}

function parseNativeCatalog(result: unknown): NativeCatalog {
  const data = result as { models?: { availableModels?: unknown; currentModelId?: unknown } } | null;
  const rows = data?.models?.availableModels;
  if (!Array.isArray(rows)) throw new Error("Gemini did not return a native model catalog");
  const models: EngineModelOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const id = typeof row.modelId === "string" ? row.modelId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof row.name === "string" ? row.name.trim() : "";
    models.push({ id, label: label || id });
  }
  if (!models.length) throw new Error("Gemini returned an empty native model catalog");
  const currentModel = typeof data?.models?.currentModelId === "string" ? data.models.currentModelId.trim() : "";
  if (currentModel && !seen.has(currentModel)) models.push({ id: currentModel, label: currentModel });
  return { models, ...(currentModel ? { currentModel } : {}) };
}

/** Query ACP metadata only. Never prompt, authenticate, grant permissions, or expose project files. */
export async function queryGeminiModelCatalog(
  command: string,
  options: { env: NodeJS.ProcessEnv; timeoutMs?: number }
): Promise<NativeCatalog> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "anytimevibe-gemini-models-"));
  let child: ReturnType<typeof spawn> | undefined;
  const env: NodeJS.ProcessEnv = { ...options.env, NO_BROWSER: "1" };
  // This directory was created exclusively by us; trust it for this child so
  // its disabling settings and the CLI's own authentication .env both load.
  // Do not override a caller's explicit trust setting.
  if (env.GEMINI_CLI_TRUST_WORKSPACE === undefined) env.GEMINI_CLI_TRUST_WORKSPACE = "true";
  try {
    await fs.mkdir(path.join(cwd, ".gemini"));
    // Keep the real user/auth/model settings, but do not run their hooks/MCP servers
    // or load a real task directory merely to populate a model picker.
    await fs.writeFile(path.join(cwd, ".gemini", "settings.json"), JSON.stringify({
      hooksConfig: { enabled: false }, admin: { mcp: { enabled: false } },
      experimental: { autoMemory: false }, tools: { sandbox: false }
    }));
    const args = ["--acp", "--extensions", "none"];
    const useCmd = windowsNeedsCmdShim(command);
    const processHandle = spawn(useCmd ? process.env.ComSpec ?? "cmd.exe" : command,
      useCmd ? windowsCmdArguments(command, args) : args, {
        cwd, env,
        windowsHide: true, windowsVerbatimArguments: useCmd,
        detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"]
      });
    child = processHandle;
    return await new Promise<NativeCatalog>((resolve, reject) => {
      let settled = false;
      let buffer = "";
      let bytes = 0;
      let waitingFor: 1 | 2 = 1;
      const finish = (error?: Error, result?: NativeCatalog) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result!);
      };
      const timer = setTimeout(() => finish(new Error("Gemini model discovery timed out")), options.timeoutMs ?? 20_000);
      const write = (message: unknown) => {
        if (settled) return;
        try { processHandle.stdin!.write(`${JSON.stringify(message)}\n`); }
        catch { finish(new Error("Gemini model discovery connection closed")); }
      };
      processHandle.once("error", () => finish(new Error("Gemini model discovery could not start")));
      processHandle.once("close", () => finish(new Error("Gemini closed without a model catalog")));
      processHandle.stdin!.on("error", () => finish(new Error("Gemini model discovery connection closed")));
      // Drain stderr without leaking local configuration, credentials, or noisy startup logs.
      processHandle.stderr!.resume();
      processHandle.stdout!.setEncoding("utf8");
      processHandle.stdout!.on("data", (text: string) => {
        if (settled) return;
        bytes += Buffer.byteLength(text);
        if (bytes > 1_000_000) { finish(new Error("Gemini model catalog exceeded the output limit")); return; }
        buffer += text;
        let newline: number;
        while (!settled && (newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          let message;
          try { message = JSON.parse(line); } catch { continue; }
          if (!message || message.jsonrpc !== "2.0") continue;
          if (message.method && message.id !== undefined) {
            write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Model discovery does not execute tools" } });
            continue;
          }
          if (message.id !== waitingFor || message.method) continue;
          if (message.error) { finish(new Error("Gemini native model catalog is unavailable")); continue; }
          if (waitingFor === 1) {
            if (message.result?.protocolVersion !== 1) { finish(new Error("Unsupported Gemini ACP protocol")); continue; }
            waitingFor = 2;
            write({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, mcpServers: [] } });
          } else {
            try { finish(undefined, parseNativeCatalog(message.result)); }
            catch { finish(new Error("Gemini did not return a usable native model catalog")); }
          }
        }
      });
      write({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: 1, clientCapabilities: {},
        clientInfo: { name: "anytimevibe-model-catalog", version: PRODUCT_VERSION }
      } });
    });
  } finally {
    try { if (child) await killProcessTree(child); }
    finally {
      // ACP initializes empty native chats; --delete-session ignores empty chats
      // in some versions. Reclaim only storage with verified ownership of our cwd.
      await removeDiscoveryArtifacts(cwd, env);
      await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function configuredGeminiModel(): Promise<string | undefined> {
  const environmentModel = process.env.GEMINI_MODEL?.trim();
  if (environmentModel) return environmentModel;
  const home = process.env.GEMINI_CLI_HOME?.trim() || os.homedir();
  const systemPath = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH?.trim() || (process.platform === "win32"
    ? "C:\\ProgramData\\gemini-cli\\settings.json"
    : process.platform === "darwin" ? "/Library/Application Support/GeminiCli/settings.json" : "/etc/gemini-cli/settings.json");
  const files = [
    process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH?.trim() || path.join(path.dirname(systemPath), "system-defaults.json"),
    path.join(home, ".gemini", "settings.json"), systemPath
  ];
  let configured: string | undefined;
  for (const file of files) {
    try {
      const settings = JSON.parse(await fs.readFile(file, "utf8"));
      if (typeof settings?.model?.name === "string") configured = settings.model.name.trim() || undefined;
    } catch { /* Only expose model names from readable configuration. */ }
  }
  return configured;
}

export async function discoverGeminiCapability(): Promise<EngineCapability> {
  try {
    const { resolveEngineBinary } = await import("./detect");
    const command = await resolveEngineBinary("gemini");
    if (command) {
      const { cloudProxyChildEnv } = await import("../local-proxy");
      const catalog = await queryGeminiModelCatalog(command, { env: await cloudProxyChildEnv() });
      return { engine: "gemini", ...catalog, reasoningEfforts: [],
        modelCatalogSource: "cli", modelCatalogCheckedAt: new Date().toISOString() };
    }
  } catch { /* Native discovery/auth may be unavailable; never manufacture provider models. */ }
  const currentModel = await configuredGeminiModel();
  return {
    engine: "gemini", reasoningEfforts: [],
    models: currentModel ? [{ id: currentModel, label: currentModel }] : [],
    ...(currentModel ? { currentModel } : {}),
    modelCatalogSource: currentModel ? "config" : "fallback",
    modelCatalogCheckedAt: new Date().toISOString()
  };
}
