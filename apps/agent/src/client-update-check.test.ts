import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { NsisUpdater } from "electron-updater";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor";
import { createSourceFile, isFunctionDeclaration, ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DailyUpdateCheck } from "./cli/daily-update-check";
import { resolveUpdateSources } from "./cli/update-feed";
import { boundedUpdateFeed } from "./client-update-provider";

const source = createSourceFile("main.ts", readFileSync(path.resolve("apps/agent/src/main.ts"), "utf8"), ScriptTarget.Latest, true);
const functions = source.statements.filter((node) => isFunctionDeclaration(node)
  && ["checkForAgentUpdate", "registerUpdateListeners", "compareSemverLike"].includes(node.name?.text || ""));
const script = new Script(transpileModule(functions.map((node) => node.getText(source)).join("\n"), {
  compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS }
}).outputText + "\ncheckForAgentUpdate;");

const active: Array<() => void> = [];
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(async () => {
  active.splice(0).forEach((abort) => abort());
  await vi.advanceTimersByTimeAsync(90_000);
  vi.useRealTimers();
});

function fixture() {
  const requests: Array<{ host: string; aborted: boolean; respond(): void }> = [];
  const hanging = new Set(["github.test"]);
  const unfinishedBody = new Set<string>();
  // Keep the real updater, provider, parser and cancellation implementation.
  // Only the Electron network boundary is replaced: no `socket` event is emitted,
  // reproducing requests for which the dependency's socket timeout never starts.
  const executor = new ElectronHttpExecutor();
  executor.createRequest = (options, callback) => {
    const request = new EventEmitter() as EventEmitter & { end(): void; abort(): void };
    const entry = { host: String(options.hostname), aborted: false, respond: () => {
      const response = new EventEmitter() as EventEmitter & { statusCode: number; headers: object; setEncoding(): void };
      Object.assign(response, { statusCode: 200, headers: {}, setEncoding() {} });
      callback(response);
      response.emit("data", "version: 1.1.0\nfiles:\n  - url: setup.exe\n    sha512: fixture\n    size: 1\n");
      if (!unfinishedBody.has(entry.host)) response.emit("end");
    } };
    request.end = () => { if (!hanging.has(entry.host)) queueMicrotask(entry.respond); };
    request.abort = () => { entry.aborted = true; request.emit("abort"); };
    requests.push(entry);
    active.push(request.abort);
    return request as unknown as Electron.ClientRequest;
  };
  const updater = new NsisUpdater(undefined, {
    version: "1.0.0", name: "fixture", isPackaged: true,
    appUpdateConfigPath: "unused", userDataPath: "unused", baseCachePath: "unused",
    whenReady: async () => {}, quit() {}, relaunch() {}, onQuit() {}
  });
  updater.logger = null;
  Object.assign(updater, { httpExecutor: executor,
    stagingUserIdPromise: { value: Promise.resolve("9d807860-100e-4714-a900-d6f3b76a22d0") } });
  const modes: string[] = [];
  const state = { update: { status: "idle" } as Record<string, unknown> };
  const context = {
    process, setTimeout, clearTimeout, updateListenersRegistered: false,
    app: { isPackaged: true }, clientUpdateController: null, updateCheckInFlight: null, installingUpdate: false, quitting: false,
    publicState: state, config: { relayUrl: "https://relay.test" }, agentAppVersion: () => "1.0.0",
    applyLocalProxyToElectronSessions: async (mode: string) => { modes.push(mode); },
    refreshAgentUpdateNetwork: async () => ({ updateDirectUrl: "https://github.test/releases", updateFeedUrl: "https://relay.test/releases" }),
    resolveUpdateSources, boundedUpdateFeed, autoUpdater: updater,
    updateState: (patch: object) => Object.assign(state, patch),
    pendingDownloadedVersion: null, pendingDownloadedUpdateFile: null,
    logWarn() {}, redactEngineUpdateOutput: (value: string) => value
  };
  const check = script.runInNewContext(context) as (options?: { download?: boolean }) => Promise<void>;
  return { state, context, requests, hanging, unfinishedBody, modes, check };
}

describe("client update check recovery", () => {
  it("keeps a successful GitHub check on the primary source and clears its deadline", async () => {
    const f = fixture(); f.hanging.clear();
    await f.check({ download: false });
    expect(f.state.update).toMatchObject({ status: "available", version: "1.1.0" });
    expect(f.requests.map((request) => request.host)).toEqual(["github.test"]);
    expect(f.requests[0]!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.requests[0]!.aborted).toBe(false);
  });

  it("aborts a hung GitHub metadata request before switching to the relay", async () => {
    const f = fixture();
    const work = f.check({ download: false }).catch(() => {});
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.state.update).toMatchObject({ status: "available", version: "1.1.0" });
    expect(f.requests.map((request) => request.host)).toEqual(["github.test", "relay.test"]);
    expect(f.requests[0]!.aborted).toBe(true);
    expect(f.modes).toEqual(["auto", "direct"]);
    expect(f.context.updateCheckInFlight).toBeNull();
    const snapshot = { ...f.state.update };
    f.requests[0]!.respond();
    await Promise.resolve();
    expect(f.state.update).toEqual(snapshot);
    await work;
  });

  it("releases both updater locks on timeout and allows retry without restarting", async () => {
    const f = fixture(); f.hanging.add("relay.test");
    const work = f.check({ download: false }).catch(() => {});
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.state.update.status).toBe("error");
    expect(f.requests).toHaveLength(2);
    expect(f.requests.every((request) => request.aborted)).toBe(true);
    expect(f.context.updateCheckInFlight).toBeNull();
    await work;
    f.hanging.clear();
    await f.check({ download: false });
    expect(f.state.update.status).toBe("available");
    expect(f.requests).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("also cancels a metadata response that sends headers and data but never finishes", async () => {
    const f = fixture(); f.hanging.clear(); f.unfinishedBody.add("github.test");
    const work = f.check({ download: false });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.requests.map((request) => request.host)).toEqual(["github.test", "relay.test"]);
    expect(f.requests[0]!.aborted).toBe(true);
    expect(f.state.update.status).toBe("available");
    await work;
  });

  it("does not apply the short metadata deadline to installer downloads", async () => {
    const f = fixture(); f.hanging.clear();
    Object.defineProperty(f.context.autoUpdater, "doDownloadUpdate", { value: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      return ["C:/fixture/setup.exe"];
    } });
    const work = f.check();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.state.update).toMatchObject({ status: "ready", version: "1.1.0" });
    expect(f.requests.map((request) => request.host)).toEqual(["github.test"]);
    expect(f.context.pendingDownloadedUpdateFile).toBe("C:/fixture/setup.exe");
    expect(f.requests[0]!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await work;
  });

  it("deduplicates concurrent checks while retaining one bounded fallback sequence", async () => {
    const f = fixture();
    const first = f.check({ download: false });
    const second = f.check({ download: false });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.requests.map((request) => request.host)).toEqual(["github.test", "relay.test"]);
    expect(f.state.update.status).toBe("available");
    await Promise.all([first, second]);
  });

  it("continues the daily CLI checks after both client sources time out", async () => {
    const f = fixture(); f.hanging.add("relay.test");
    let engineChecks = 0;
    const saved: Array<Record<string, number>> = [];
    const checker = new DailyUpdateCheck({
      now: Date.now, allowed: () => true, lastChecked: {},
      checks: { client: () => f.check({ download: false }), engines: async () => { engineChecks++; } },
      save: async (value) => { saved.push(value); }
    });
    const work = checker.tick();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(engineChecks).toBe(1);
    expect(f.state.update.status).toBe("error");
    expect(saved).toHaveLength(1);
    expect(saved[0]).not.toHaveProperty("client");
    expect(saved[0]).toHaveProperty("engines");
    await work;
  });
});
