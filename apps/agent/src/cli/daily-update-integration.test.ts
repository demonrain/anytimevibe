import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { createSourceFile, isFunctionDeclaration, ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { describe, expect, it } from "vitest";
import { boundedUpdateFeed } from "../client-update-provider";

const source = createSourceFile("main.ts", readFileSync(path.resolve("apps/agent/src/main.ts"), "utf8"), ScriptTarget.Latest, true);
function productionFunction(name: string, context: object) {
  const declaration = source.statements.find((node) => isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration) throw new Error(`Missing function ${name}`);
  const helpers = source.statements.filter((node) => isFunctionDeclaration(node) && ["engineManagementSnapshot", "rememberEngineVersionChecks"].includes(node.name?.text || ""));
  return new Script(`${transpileModule([...helpers, declaration].map((node) => node.getText(source)).join("\n"), { compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS } }).outputText}\n${name};`).runInNewContext(context);
}

function updaterFixture() {
  const effects: string[] = [];
  const state = { update: { status: "idle" } as Record<string, unknown> };
  const context = {
    app: { isPackaged: true }, clientUpdateController: null, updateCheckInFlight: null, installingUpdate: false,
    publicState: state, config: { relayUrl: "https://relay.test" }, agentAppVersion: () => "1.0.0",
    registerUpdateListeners: () => {}, applyLocalProxyToElectronSessions: async () => {},
    refreshAgentUpdateNetwork: async () => ({ updateFeedUrl: "https://updates.test" }),
    resolveUpdateSources: () => [{ url: "https://updates.test", mode: "auto", kind: "direct" }], boundedUpdateFeed,
    updateState: (patch: object) => Object.assign(state, patch),
    pendingDownloadedVersion: null, pendingDownloadedUpdateFile: null,
    autoUpdater: { setFeedURL: () => {},
      checkForUpdates: async () => { effects.push("check"); return { isUpdateAvailable: true, updateInfo: { version: "1.1.0" } }; },
      downloadUpdate: async () => { effects.push("download"); return ["C:/updates/setup.exe"]; }
    }, logWarn: () => {}, redactEngineUpdateOutput: (value: string) => value
  };
  return { effects, state, context, check: productionFunction("checkForAgentUpdate", context) as (options?: { download?: boolean }) => Promise<void> };
}

describe("automatic checks integration", () => {
  it("restores CLI version badges after restart without repeating a successful daily check", async () => {
    const state = { availableEngines: [], engineCapabilities: [], environment: {} };
    const refresh = productionFunction("refreshAvailableEngines", {
      publicState: state, codex: null, codexCommand: "codex", codexVersion: "unknown", engineMaintenanceInstance: null, busyCodingEngines: () => [],
      config: { dailyUpdateVersions: { engines: { pi: "1.1.0" }, checks: { pi: { status: "error", checkedAt: 1000, attemptedAt: 2000 } } } },
      detectAvailableEngines: async () => [{ engine: "pi", ready: true, version: "1.0.0" }],
      normalizeVersionLabel: (version: string) => version, isUpdateAvailable: () => true,
      taskStore: { getDefaultEngine: () => "pi" }, updateState: (patch: object) => Object.assign(state, patch)
    });
    await refresh({ forceModels: false });
    expect(state.availableEngines[0]).toMatchObject({ latestVersion: "1.1.0", updateAvailable: true,
      versionCheck: { status: "error", checkedAt: 1000, attemptedAt: 2000 } });
  });
  it("restores a cached client update notice without starting a download", () => {
    const state = { update: { status: "idle" } };
    productionFunction("restoreDailyClientUpdateNotice", {
      config: { dailyUpdateVersions: { client: "1.1.0" } }, publicState: state,
      agentAppVersion: () => "1.0.0", compareSemverLike: () => 1,
      updateState: (patch: object) => Object.assign(state, patch)
    })();
    expect(state.update).toMatchObject({ status: "available", version: "1.1.0" });
  });
  it("retains known update notices when the version source is offline and requests a retry", async () => {
    const state = { availableEngines: [{ engine: "pi", ready: true, version: "1.0.0", latestVersion: "1.1.0", updateAvailable: true }] };
    const check = productionFunction("checkInstalledEngineUpdates", {
      publicState: state, config: {}, saveConfig: async () => {}, logWarn: () => {}, refreshAgentUpdateNetwork: async () => {},
      enrichEnginesWithLatestVersions: async (items: Array<object>) => items.map((item) => ({ ...item, versionCheck: { status: "error", attemptedAt: 2000 } })),
      updateState: (patch: object) => Object.assign(state, patch), publishHostStatus: async () => {}
    });
    expect(await check()).toBe(false);
    expect(state.availableEngines[0]).toMatchObject({ latestVersion: "1.1.0", updateAvailable: true, versionCheck: { status: "error", attemptedAt: 2000 } });
  });
  it("does not mark an empty installation list as checked for the day", async () => {
    const check = productionFunction("checkInstalledEngineUpdates", {
      publicState: { availableEngines: [] }, refreshAgentUpdateNetwork: async () => {},
      enrichEnginesWithLatestVersions: async () => [], updateState: () => {}, publishHostStatus: async () => {},
      config: {}, saveConfig: async () => {}, logWarn: () => {}
    });
    expect(await check()).toBe(false);
  });
  it("checks only the scheduled engine and persists failed check diagnostics", async () => {
    const state = { availableEngines: [{ engine: "pi", ready: true, version: "1.0.0" }, { engine: "codex", ready: true, version: "2.0.0" }] };
    const config: Record<string, any> = {};
    const requested: string[] = [];
    const check = productionFunction("checkInstalledEngineUpdates", {
      publicState: state, config, saveConfig: async () => {}, logWarn: () => {}, refreshAgentUpdateNetwork: async () => {},
      enrichEnginesWithLatestVersions: async (items: Array<{ engine: string }>) => items.map((item) => {
        requested.push(item.engine); return { ...item, versionCheck: { status: "error", attemptedAt: 2000 } };
      }),
      updateState: (patch: object) => Object.assign(state, patch), publishHostStatus: async () => {}
    });
    expect(await check("pi")).toBe(false);
    expect(requested).toEqual(["pi"]);
    expect(config.dailyUpdateVersions.checks.pi).toEqual({ status: "error", attemptedAt: 2000 });
  });
  it("does not replace a downloaded or pending installation state during daily checks", async () => {
    const f = updaterFixture(); f.state.update = { status: "waiting", version: "1.1.0" };
    await f.check({ download: false });
    expect(f.effects).toEqual([]);
    expect(f.state.update.status).toBe("waiting");
  });
  it("keeps current runtime state if a CLI is removed while version requests are in flight", async () => {
    const state = { availableEngines: [{ engine: "pi", ready: true, version: "1.0.0", latestVersion: "1.0.0" }] };
    const check = productionFunction("checkInstalledEngineUpdates", {
      publicState: state, config: {}, saveConfig: async () => {}, logWarn: () => {}, refreshAgentUpdateNetwork: async () => {},
      enrichEnginesWithLatestVersions: async () => {
        state.availableEngines = [{ engine: "pi", ready: false, version: "", latestVersion: "1.0.0" }];
        return [{ engine: "pi", ready: true, version: "1.0.0", latestVersion: "1.1.0" }];
      },
      normalizeVersionLabel: (value: string) => value, isUpdateAvailable: () => true,
      updateState: (patch: object) => Object.assign(state, patch), publishHostStatus: async () => {}
    });
    await check();
    expect(state.availableEngines[0]).toMatchObject({ ready: false, version: "" });
  });
  it("notifies of client updates without downloading the installer", async () => {
    const f = updaterFixture();
    await f.check({ download: false });
    expect(f.effects).toEqual(["check"]);
    expect(f.state.update).toMatchObject({ status: "available", version: "1.1.0" });
  });
  it("retains explicit upgrade download behavior", async () => {
    const f = updaterFixture(); await f.check();
    expect(f.effects).toEqual(["check", "download"]);
    expect(f.state.update).toMatchObject({ status: "ready", version: "1.1.0" });
  });
  it("does not swallow explicit upgrade requests arriving during an automatic check", async () => {
    const f = updaterFixture();
    await Promise.all([f.check({ download: false }), f.check()]);
    expect(f.effects.filter((item) => item === "download")).toHaveLength(1);
    expect(f.state.update.status).toBe("ready");
  });
  it("reports an empty updater result and releases the check so the user can retry", async () => {
    const f = updaterFixture();
    f.context.autoUpdater.checkForUpdates = async () => null as never;
    await expect(f.check({ download: false })).rejects.toThrow();
    expect(f.state.update.status).toBe("error");
    expect(f.context.updateCheckInFlight).toBeNull();
    f.context.autoUpdater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: "1.1.0" } });
    await f.check({ download: false });
    expect(f.state.update.status).toBe("available");
  });
  it("does not stay checking when the server returns blank update sources", async () => {
    const f = updaterFixture();
    f.context.refreshAgentUpdateNetwork = async () => ({ updateFeedUrl: "   " });
    f.context.resolveUpdateSources = () => [];
    await f.check({ download: false }).catch(() => {});
    expect(f.state.update.status).toBe("error");
    expect(f.context.updateCheckInFlight).toBeNull();
  });
  it("does not treat an update-config failure as an artifact-source failure and fetch it twice", async () => {
    const f = updaterFixture();
    let requests = 0;
    f.context.refreshAgentUpdateNetwork = async () => { requests++; throw new Error("config offline"); };
    await expect(f.check({ download: false })).rejects.toThrow();
    expect(requests).toBe(1);
    expect(f.state.update.status).toBe("error");
  });
});
