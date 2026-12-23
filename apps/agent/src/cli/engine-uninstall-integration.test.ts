import { readFileSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Script } from "node:vm";
import { createSourceFile, isFunctionDeclaration, ScriptTarget, transpileModule } from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import type { CliEngineInfo } from "@anytimevibe/protocol";
import { EngineMaintenance } from "./engine-maintenance";
import { resolveEngineUninstallPlan, trashNativeEngineLaunchers } from "./engine-uninstall";

const source = createSourceFile("main.ts", readFileSync(path.resolve("apps/agent/src/main.ts"), "utf8"), ScriptTarget.Latest, true);
function load(name: string, context: Record<string, unknown>) {
  const declarations = source.statements.filter(isFunctionDeclaration).filter((node) => [name, "engineManagementSnapshot"].includes(node.name?.text || ""));
  return new Script(transpileModule(declarations.map((node) => node.getText(source)).join("\n"), {
    compilerOptions: { target: ScriptTarget.ES2022 }
  }).outputText + `\n${name};`).runInNewContext(context);
}
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

describe("desktop uninstall integration", () => {
  it("retains global and per-installation capabilities in refreshed local state", async () => {
    const info: CliEngineInfo = { engine: "pi", ready: true, uninstall: { supported: false, source: "pi-managed", reason: "手动卸载" } };
    const state = { availableEngines: [] as CliEngineInfo[], engineCapabilities: [], environment: {}, engineManagement: undefined as { uninstallSupported?: boolean } | undefined };
    const refresh = load("refreshAvailableEngines", {
      publicState: state, codex: null, codexCommand: "codex", codexVersion: "unknown", config: {},
      detectAvailableEngines: async () => [info], discoverEngineCapabilities: async () => [],
      engineMaintenanceInstance: null, busyCodingEngines: () => [], taskStore: { getDefaultEngine: () => "pi" },
      updateState: (patch: object) => Object.assign(state, patch)
    });
    await refresh({ forceModels: false });
    expect(state.engineManagement?.uninstallSupported).toBe(true);
    expect(state.availableEngines).toEqual([info]);
  });
  it("routes a confirmed native uninstall through the real maintenance pipeline and recycle-bin boundary", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "av-uninstall-integration-")); dirs.push(home);
    const binary = path.join(home, ".local", "bin", "claude.exe");
    await fs.mkdir(path.dirname(binary), { recursive: true }); await fs.writeFile(binary, "MZ-native-claude");
    const recycle = path.join(home, "recycled.exe");
    const info: CliEngineInfo = { engine: "claude", ready: true };
    const state = { availableEngines: [info], engineCapabilities: [], engineManagement: {} };
    const manager = load("getEngineMaintenance", {
      EngineMaintenance, engineMaintenanceInstance: null, publicState: state, busyCodingEngines: () => [],
      applyLoginPathToProcess: async () => {}, clearEngineBinaryCache: () => {},
      resolveEngineBinary: async () => binary, resolveEngineUninstallPlan, trashNativeEngineLaunchers,
      npmExecutable: async () => null, process: { platform: "win32", env: {} }, os: { homedir: () => home },
      collectLocalProxyEnv: async () => ({}), mergeProxyIntoEnv: (env: unknown) => env,
      shell: { trashItem: async (file: string) => { expect(file).toBe(binary); await fs.rename(file, recycle); info.ready = false; } },
      clearCodexDebugModelsCache: () => {}, resolveEngineBinaryCache: () => {},
      refreshAvailableEngines: async () => {}, updateState: (patch: object) => Object.assign(state, patch),
      publishHostStatus: async () => {}
    })() as EngineMaintenance;
    await manager.execute({ type: "host.engine.uninstall", commandId: crypto.randomUUID(), cliEngine: "claude", confirmed: true });
    expect(await fs.readFile(recycle, "utf8")).toBe("MZ-native-claude");
    expect(manager.operation).toMatchObject({ phase: "completed", action: "uninstall" });
    expect(info.ready).toBe(false);
  });
});
