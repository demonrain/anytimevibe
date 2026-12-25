import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { createSourceFile, isFunctionDeclaration, ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliEngine, ClientCommand } from "@anytimevibe/protocol";
import { EngineMaintenance } from "./engine-maintenance";

const source = createSourceFile("main.ts", readFileSync(path.resolve("apps/agent/src/main.ts"), "utf8"), ScriptTarget.Latest, true);
function entryPoints(names: string[]) {
  const declarations = source.statements.filter((node) => isFunctionDeclaration(node) && [...names, "engineManagementSnapshot"].includes(node.name?.text || ""));
  return new Script(`${transpileModule(declarations.map((node) => node.getText(source)).join("\n"), {
    compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS }
  }).outputText}\n({ ${names.filter((name) => declarations.some((node) => isFunctionDeclaration(node) && node.name?.text === name)).join(", ")} });`);
}

afterEach(() => vi.useRealTimers());

function fixture(fail = false) {
  vi.useFakeTimers();
  const reports: CliEngine[][] = [];
  const active = new Map<string, string>();
  const queues = new Map<string, object[]>();
  const approvals = new Map<string, Map<string, object>>();
  const state = { engineManagement: { supported: true, busyEngines: [] as CliEngine[] } };
  let run!: (command: ClientCommand) => Promise<void>;
  let busy!: () => CliEngine[];
  const maintenance = new EngineMaintenance({
    busyEngines: () => busy(),
    installedEngine: () => undefined, detect: async () => [],
    prepareUpdate: async () => {}, upgrade: async () => {}, install: async () => {}, uninstall: async () => {},
    installRuntime: async () => "22.0.0", reload: async () => {}, syncModels: async () => {}, notify: async () => {}
  });
  const context = {
    crypto, Date, setTimeout, clearTimeout,
    config: {}, clientOperations: 0, clientUpdateController: null,
    engineBusyStatusTimer: null, engineMaintenanceInstance: maintenance,
    activeTurnByThread: active, turnStartingByThread: new Set(),
    externalHandoffCountByThread: new Map(), pendingCodexSteeringByThread: new Map(),
    pendingCursorApprovalsByThread: approvals, turnQueueByThread: queues, activeNativeCodexTurns: new Map(),
    resolveActivityEngine: () => "antigravity", commandEngine: () => "antigravity",
    reserveClientOperation: () => () => {}, getEngineMaintenance: () => maintenance,
    queuedCommandIds: new Set(), saveConfig: async () => {}, publishCommandStatus: async () => {},
    publicState: state, updateState: (patch: object) => Object.assign(state, patch),
    publish: async () => {},
    codexMessageThreadId: (message: { params?: { threadId?: string } }) => message.params?.threadId || "",
    codexMessageGeneration: 0, codexMessageChains: new Map(),
    cancelledCodexSteeringTurnIds: new Set(),
    codexThreads: { observeItem: () => {}, observeThread: () => {} },
    handleCodexMessageBody: async () => {},
    publishHostStatus: async (options: { refresh?: boolean }) => {
      expect(options.refresh).toBe(false);
      reports.push([...maintenance.busyEngines()]);
    },
    handleError: (error: unknown) => { throw error; },
    handleCommandBody: async () => {
      active.set("agy-task", "turn-1");
      reports.push([...maintenance.busyEngines()]);
      active.delete("agy-task");
      if (fail) throw new Error("CLI failed");
    }
  };
  const functions = entryPoints(["handleCommand", "handleCommandImpl", "busyCodingEngines", "scheduleEngineBusyStatus", "publishTurnQueueUpdated", "handleCodexMessage"]).runInNewContext(context);
  busy = functions.busyCodingEngines;
  run = functions.handleCommand;
  return { reports, queues, approvals, state, maintenance, run, context,
    impl: functions.handleCommandImpl as typeof run,
    notifyQueue: functions.publishTurnQueueUpdated as (threadId: string) => Promise<void>,
    nativeMessage: functions.handleCodexMessage as (message: object) => Promise<void>
  };
}

const start: ClientCommand = { type: "turn.start", commandId: "test-command", threadId: "agy-task", prompt: "test" };

describe("engine busy status publication", () => {
  it.each([false, true])("reports idle after all remote run reservations are released (failed=%s)", async (fail) => {
    const f = fixture(fail);
    if (fail) await expect(f.run(start)).rejects.toThrow("CLI failed");
    else await f.run(start);
    await vi.runAllTimersAsync();
    expect(f.maintenance.busyEngines()).toEqual([]);
    expect(f.reports.at(-1)).toEqual([]);
    expect(f.state.engineManagement.busyEngines).toEqual([]);
  });

  it("updates state after a local command without the remote receipt wrapper", async () => {
    const f = fixture();
    await f.impl(start);
    await vi.runAllTimersAsync();
    expect(f.reports.at(-1)).toEqual([]);
  });

  it.each(["queue", "approval"])("does not clear a genuine %s blocker when a turn finishes", async (blocker) => {
    const f = fixture();
    if (blocker === "queue") f.queues.set("agy-task", [{ prompt: "next" }]);
    else f.approvals.set("agy-task", new Map([["approval-1", {}]]));
    await f.run(start);
    await vi.runAllTimersAsync();
    expect(f.reports.at(-1)).toEqual(["antigravity"]);
    expect(f.state.engineManagement.busyEngines).toEqual(["antigravity"]);
  });

  it("refreshes availability when the last queued item is removed", async () => {
    const f = fixture();
    f.state.engineManagement.busyEngines = ["antigravity"];
    await f.notifyQueue("agy-task");
    await vi.runAllTimersAsync();
    expect(f.reports.at(-1)).toEqual([]);
  });

  it("refreshes after a native Codex completion even without a command reservation", async () => {
    const f = fixture();
    f.context.activeNativeCodexTurns.set("native-task", "native-turn");
    await f.nativeMessage({ method: "turn/completed", params: { threadId: "native-task", turnId: "native-turn" } });
    await vi.runAllTimersAsync();
    expect(f.reports.at(-1)).toEqual([]);
  });

  it("refreshes only status when the engine panel opens, without CLI probes or history import", async () => {
    const reports: object[] = [];
    const { handleCommandBody } = entryPoints(["handleCommandBody"]).runInNewContext({
      crypto, Date, clientUpdateController: null,
      updateState: () => {}, engineMaintenanceInstance: null, busyCodingEngines: () => [],
      publishHostStatus: async (options: object) => { reports.push(options); },
      gitBranchCache: { clear: () => { throw new Error("unexpected full host refresh"); } }
    }) as { handleCommandBody(command: object): Promise<void> };
    await handleCommandBody({ type: "host.refresh", commandId: "panel-open", statusOnly: true });
    expect(reports).toEqual([{ refresh: false }]);
  });
});
