import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { createSourceFile, isFunctionDeclaration, ScriptTarget, transpileModule } from "typescript";
import { describe, expect, it } from "vitest";
import { EngineMaintenance, type EngineMaintenanceDependencies } from "./engine-maintenance";

const source = createSourceFile("main.ts", readFileSync(path.resolve("apps/agent/src/main.ts"), "utf8"), ScriptTarget.Latest, true);

function fixture() {
  const declarations = source.statements.filter(isFunctionDeclaration).filter((node) => node.name?.text === "uninstallEnvironment");
  const effects: string[] = [];
  const prompts: object[] = [];
  let response = 1; let installed = true;
  const busy: ("pi")[] = [];
  const state = { engineManagement: {}, environment: {} };
  const deps: EngineMaintenanceDependencies = {
    busyEngines: () => busy, installedEngine: () => ({ engine: "pi", ready: installed, version: "1.0.0" }),
    detect: async () => [{ engine: "pi", ready: installed }], prepareUpdate: async () => {},
    upgrade: async () => {}, install: async () => {}, installRuntime: async () => "22", reload: async () => {},
    uninstall: async () => { effects.push("uninstall"); installed = false; },
    syncModels: async () => { effects.push("models"); },
    notify: async (operation) => { state.engineManagement = { operation }; }
  };
  const manager = new EngineMaintenance(deps);
  const script = new Script(transpileModule(declarations.map((node) => node.getText(source)).join("\n"), {
    compilerOptions: { target: ScriptTarget.ES2022 }
  }).outputText + "\n(typeof uninstallEnvironment === 'function' ? uninstallEnvironment : undefined);");
  const uninstall = script.runInNewContext({
    crypto, publicState: state, getEngineMaintenance: () => manager,
    reserveClientOperation: () => { effects.push("reserve"); return () => { effects.push("release"); }; },
    dialog: { showMessageBox: async (...args: object[]) => { prompts.push(args.at(-1)!); return { response }; } },
    isWindowAlive: () => false, windowRef: null,
    scheduleDrainAllTurnQueues: () => { effects.push("drain"); },
    maybeReloadCodexAppServerWhenIdle: async () => {}, handleError: () => {},
    recheckLocalEnvironment: async () => { effects.push("detect"); return state; }
  }) as (target: string, locale?: string) => Promise<unknown>;
  return { uninstall, effects, prompts, state, busy, manager, deps, setResponse: (value: number) => { response = value; } };
}

describe("local desktop engine uninstall", () => {
  it("requires a native confirmation and leaves the CLI installed when canceled", async () => {
    const f = fixture(); f.setResponse(0);
    await f.uninstall("pi");
    expect(f.effects).not.toContain("uninstall");
    expect(f.prompts[0]).toMatchObject({ defaultId: 0, cancelId: 0 });
    expect(f.effects.at(-1)).toBe("release");
  });

  it("uses the same maintenance pipeline and clears the client reservation", async () => {
    const f = fixture();
    await f.uninstall("pi");
    expect(f.effects).toEqual(["reserve", "uninstall", "models", "detect", "drain", "release"]);
    expect(f.manager.operation).toMatchObject({ action: "uninstall", phase: "completed", cliEngine: "pi" });
  });

  it("keeps genuine busy-task protections for local uninstall", async () => {
    const f = fixture(); f.busy.push("pi");
    await expect(f.uninstall("pi")).rejects.toThrow(/运行|排队|审批/);
    expect(f.effects).not.toContain("uninstall");
    expect(f.effects.at(-1)).toBe("release");
  });

  it("rejects an unknown target before asking for confirmation", async () => {
    const f = fixture();
    await expect(f.uninstall("node")).rejects.toThrow(/未知|目标/);
    expect(f.prompts).toEqual([]);
    expect(f.effects).not.toContain("uninstall");
  });

  it("surfaces unsupported installation guidance without deleting files", async () => {
    const f = fixture(); f.deps.uninstall = async () => { throw new Error("当前安装来源需要手动卸载"); };
    await expect(f.uninstall("pi")).rejects.toThrow(/手动卸载/);
    expect(f.manager.operation).toMatchObject({ phase: "failed" });
    expect(f.effects).not.toContain("uninstall");
    expect(f.effects.at(-1)).toBe("release");
  });
});
