import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { createSourceFile, isFunctionDeclaration, ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { describe, expect, it } from "vitest";
import * as adapter from "../codex-adapter";
import { TaskStore } from "./task-store";
import { CodexThreadRegistry } from "./codex-threads";
import { mergeContextUsage, windowTranscriptMessages } from "@anytimevibe/protocol";

// Run the actual event/sync entry points without starting Electron or a model turn.
const source = createSourceFile("main.ts", readFileSync(path.resolve("apps/agent/src/main.ts"), "utf8"), ScriptTarget.Latest, true);
const names = [
  "startCodexSteeringFollowUp", "resumeCodexOriginalTask", "restoreSteeringQueueItem", "codexSteeringTransitionTurnId", "bindCodexSteeringTurn",
  "requestCodexRead", "handleCommandBody", "clearTurnQueue", "enqueueTurnStart", "appendStoredUserPrompt", "startCodexTurn", "buildCodexTurnPayload",
  "handleCodexMessage", "handleCodexMessageBody", "touchAgentTask", "extractCodexThreadList", "extractCodexNextCursor",
  "threadMatchesQuery", "listCodexThreadsForSync", "mapPool", "hideCodexSubagentTask", "cleanupCodexSubagentTasks", "pruneJunkCliImports", "evictStaleNativeCliImports", "isProtectedFromCliImportCleanup",
  "refreshLocalTasks", "refreshLocalTasksImpl", "reconcileOrphanedActiveTasks", "reconcileStaleNativeCodexTurns", "isAnytimeVibeManagedTask", "isHiddenCodexSubagentTask", "retainExternalHandoff", "releaseExternalHandoff", "reserveClientOperation", "withClientOperation", "publishThread", "publishStoredTaskSnapshot", "hasActiveCodexTurn", "hasRunningCodexTurn", "busyCodingEngines", "resolveRelayTask", "recoverAfterCodexAppServerExit"
];
const declarations = source.statements.filter((node) => isFunctionDeclaration(node) && names.includes(node.name?.text || ""));
const script = new Script(`${transpileModule(declarations.map((node) => node.getText(source)).join("\n"), {
  compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS }
}).outputText}\n({ startCodexTurn, handleCommandBody, handleCodexMessage, listCodexThreadsForSync, refreshLocalTasks, publishThread, publishStoredTaskSnapshot, hideCodexSubagentTask, pruneJunkCliImports, evictStaleNativeCliImports, hasActiveCodexTurn, hasRunningCodexTurn, busyCodingEngines, resolveRelayTask, recoverAfterCodexAppServerExit, reconcileOrphanedActiveTasks, reconcileStaleNativeCodexTurns, retainExternalHandoff, releaseExternalHandoff });`);

function fixture() {
  const events: Array<Record<string, any>> = [];
  const commands: Array<Record<string, any>> = [];
  const nativeRequests: Array<{ method: string; params: Record<string, any> }> = [];
  const diffCalls: string[] = [];
  const drainCalls: string[] = [];
  const baselineCalls: string[] = [];
  const clearDiffCalls: string[] = [];
  const deltas: Array<{ threadId: string; text: string }> = [];
  const deletedLocalThreadIds: string[] = [];
  const threads = new Map<string, Record<string, any>>([
    ["parent", { id: "parent", source: "appServer", parentThreadId: null, name: "主任务", updatedAt: 1, turns: [] }],
    ["child", { id: "child", source: { subAgent: { thread_spawn: { parent_thread_id: "parent", depth: 1 } } }, parentThreadId: "parent", updatedAt: 3, turns: [] }]
  ]);
  const publicState = { tasks: [{ threadId: "parent", title: "主任务", cwd: "", status: "active", updatedAt: 1, engine: "codex" }], activities: [] };
  const context = {
    codexReloadInFlight: null, engineMaintenanceInstance: null, quitting: false, installingUpdate: false,
    ...adapter,
    crypto: globalThis.crypto,
    setTimeout,
    publicState, taskStore: new TaskStore(),
    clientUpdateController: null,
    clientOperations: 0,
    activeTurnByThread: new Map([["parent", "parent-turn"]]),
    lastProgressAtByThread: new Map(), turnUsageByThread: new Map(), pendingUsageByThread: new Map(),
    usageFlushTimers: new Map(), turnStartingByThread: new Set(), pendingCodexSteeringByThread: new Map(),
    queuedCommandIds: new Set<string>(), queueSteeringInFlight: new Set<string>(),
    persistTurnQueue: async () => {}, publishTurnQueueUpdated: async () => {},
    externalHandoffCountByThread: new Map<string, number>(),
    activityItemsByThread: new Map(), activityOutputBuffers: new Map(), activityFlushTimers: new Map(),
    remoteDeltaBuffers: new Map(),
    pendingRequestTypes: new Map(), pendingAnswerMeta: new Map(),
    SEARCH_LIST_LIMIT: 100, SEARCH_MAX_PAGES: 20,
    normalizeContextUsage: () => undefined, normalizeTurnContextUsage: () => undefined, normalizeSessionContextUsage: () => undefined,
    mergeContextUsage,
    noteThreadProgress: () => {},
    clearEngineDiffChunks: (threadId: string) => { clearDiffCalls.push(threadId); },
    captureTurnDiffBaseline: async (threadId: string) => { baselineCalls.push(threadId); },
    handleCommandImpl: async (_command: Record<string, any>, _steeringOwner?: Record<string, any>) => {},
    preferTaskCwd: (...values: string[]) => values.find(Boolean) || "",
    codexRunInfo: async () => ({ engine: "codex" }),
    persistAndPublishRunInfo: async (threadId: string) => { events.push({ type: "turn.info", threadId }); },
    startLocalActivity: () => {}, appendLocalActivity: () => {}, appendLocalActivityStage: () => {}, activityItemLabel: () => null,
    queueRemoteDelta: (threadId: string, _itemId: string, text: string) => { deltas.push({ threadId, text }); },
    finishLocalActivity: () => {}, flushRemoteDeltas: async () => {},
    publishTaskDiff: async (threadId: string) => { diffCalls.push(threadId); },
    publishThread: async (threadId: string) => { events.push({ type: "thread.snapshot", threadId }); },
    deleteLocalThread: async (threadId: string) => { deletedLocalThreadIds.push(threadId); },
    scheduleDrainTurnQueue: (threadId: string) => { drainCalls.push(threadId); }, scheduleEngineBusyStatus: () => {}, maybeReloadCodexAppServerWhenIdle: async () => {}, handleError: () => {},
    updateState: (patch: object) => { Object.assign(publicState, patch); },
    publish: async (event: Record<string, any>) => { events.push(event); },
    logInfo: () => {}, logWarn: () => {},
    acceptFullAccessApproval: () => false,
    socket: { readyState: 1 }, WebSocket: { OPEN: 1 },
    hiddenCodexSubagentIds: new Set(),
    reportedCodexProductTaskConflicts: new Set(),
    codexThreads: new CodexThreadRegistry(),
    pendingCodexRequestOwners: new Map(),
    activeNativeCodexTurns: new Map<string, string>(),
    nativeTurnReconcileInFlight: null,
    nativeTurnLastReconciledAt: 0,
    codexMessageChains: new Map<string, Promise<void>>(),
    codexMessageGeneration: 0,
    cancelledCodexSteeringTurnIds: new Set<string>(),
    pendingCursorApprovalsByThread: new Map(), turnQueueByThread: new Map(),
    isHeadlessThreadActive: () => false, resolveActivityEngine: () => "codex",
    subagentCleanupInFlight: null,
    DEFAULT_SYNC_LIMIT: 10, ensureCodex: async () => {},
    reconcileOrphanedActiveTasks: async () => {}, importLocalCliSessions: async () => ({}), pruneImportedCliSessions: async () => {},
    workspaceAllowRoots: () => [], resolveAbsoluteCwd: (cwd: string) => cwd,
    normalizeTaskCwd: async (cwd: string) => cwd,
    taskGitBranch: async () => undefined, gitBranchCache: new Map(),
    isThreadDeleted: () => false,
    isInProgressStoredStatus: (status: string) => status === "active",
    sanitizeTranscriptMessages: (messages: unknown[]) => messages, windowTranscriptMessages,
    queuedTurnsForThread: () => [],
    isHeadlessCliEngine: () => false,
    isThreadTurnBusy: () => false,
    threadHasPendingCursorApproval: () => false,
    clearThreadCursorApprovals: () => {},
    codex: { request: async (method: string, params: Record<string, any>): Promise<any> => {
      nativeRequests.push({ method, params });
      if (method === "thread/resume") return { thread: threads.get(params.threadId) };
      if (method === "turn/interrupt") return {};
      if (method === "thread/read") return { thread: threads.get(params.threadId) };
      if (method === "thread/list") return { data: [...threads.values()].filter((thread) =>
        params.sourceKinds?.length ? !!thread.parentThreadId : true), nextCursor: null };
      throw new Error(`Unexpected RPC ${method}`);
    } }
    , threadToSnapshot: adapter.threadToSnapshot,
    isTerminalTurnStatus: adapter.isTerminalTurnStatus
  };
  Object.assign(context, {
    handleCommandImpl: async (command: Record<string, any>) => {
      commands.push(command);
      const turnId = "next-" + commands.length;
      context.activeTurnByThread.set(command.threadId, turnId);
      events.push({ type: "turn.started", threadId: command.threadId, turnId, prompt: command.prompt });
    }
  });
  const functions = script.runInNewContext(context) as {
    handleCommandBody(command: Record<string, any>, steeringOwner?: Record<string, any>): Promise<void>;
    startCodexTurn(options: Record<string, any>): Promise<any>;
    handleCodexMessage(message: Record<string, any>): Promise<void>;
    listCodexThreadsForSync(options: { limit: number; query?: string }): Promise<Array<Record<string, any>>>;
    refreshLocalTasks(limit?: number): Promise<void>;
    publishThread(threadId: string): Promise<void>;
    publishStoredTaskSnapshot(threadId: string): Promise<void>;
    hasActiveCodexTurn(): boolean;
    hasRunningCodexTurn(): boolean;
    busyCodingEngines(): string[];
    resolveRelayTask(threadId: string): Promise<unknown>;
    recoverAfterCodexAppServerExit(detail: string): Promise<void>;
    reconcileOrphanedActiveTasks(): Promise<number>;
    reconcileStaleNativeCodexTurns(): Promise<number>;
    hideCodexSubagentTask(threadId: string): Promise<void>;
    pruneJunkCliImports(threadIds: string[]): Promise<void>;
    evictStaleNativeCliImports(threadIds: string[]): Promise<void>;
    retainExternalHandoff(threadId: string): number;
    releaseExternalHandoff(threadId: string): boolean;
  };
  return { ...functions, context, events, deltas, threads, publicState, deletedLocalThreadIds, commands, nativeRequests, diffCalls, drainCalls, baselineCalls, clearDiffCalls };
}

function insertPriority(f: ReturnType<typeof fixture>, queueCommandId: string, turnId: string) {
  return f.handleCommandBody({ type: "turn.queue.steer", commandId: "steer-" + queueCommandId, threadId: "parent", queueCommandId, turnId });
}

function completeTurn(f: ReturnType<typeof fixture>, id: string, status = "completed", error?: string) {
  return f.handleCodexMessage({ method: "turn/completed", params: { threadId: "parent", turn: { id, status, ...(error ? { error: { message: error } } : {}) } } });
}

describe("nested Codex priority tasks", () => {
  it("runs A → B → C → B → A and publishes completion only after A finishes", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({ threadId: "parent", engine: "codex", providerSessionId: "parent", title: "A", cwd: "", status: "active", createdAt: 1, updatedAt: 1,
      messages: [{ id: "a", role: "user", text: "Build A" }], permissionMode: "full-access", model: "model-a", reasoningEffort: "high", fast: false });
    f.context.turnQueueByThread.set("parent", [
      { commandId: "b", prompt: "Build B", permissionMode: "ask-for-approval", model: "model-b", reasoningEffort: "low", fast: true },
      { commandId: "c", prompt: "Build C" }
    ]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    Object.assign(f.context.taskStore.get("parent")!, { permissionMode: "ask-for-approval", model: "model-b", reasoningEffort: "low", fast: true });
    await insertPriority(f, "c", "next-1");
    await completeTurn(f, "next-1", "interrupted");
    await completeTurn(f, "next-2");
    expect(f.commands[2]).toMatchObject({ type: "turn.start", prompt: expect.stringContaining("Build B"), permissionMode: "ask-for-approval", model: "model-b", reasoningEffort: "low", fast: true });
    expect(f.commands[2]!.prompt).not.toContain("Build A");
    await completeTurn(f, "next-3");
    expect(f.commands[3]).toMatchObject({ type: "turn.start", prompt: expect.stringContaining("Build A"), permissionMode: "full-access", model: "model-a", reasoningEffort: "high", fast: false });
    expect(f.events.filter((event) => event.type === "turn.completed" || event.type === "error")).toEqual([]);
    expect(f.diffCalls).toEqual([]);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(true);
    await completeTurn(f, "next-4");
    expect(f.commands).toHaveLength(4);
    expect(f.events.filter((event) => event.type === "turn.completed")).toEqual([expect.objectContaining({ turnId: "next-4", status: "completed" })]);
    expect(f.diffCalls).toEqual(["parent"]);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
  });

  it("can interrupt a resumed original task again without resuming an already finished priority task", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "Build B" }, { commandId: "c", prompt: "Build C" }]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    await completeTurn(f, "next-1");
    await insertPriority(f, "c", "next-2");
    await completeTurn(f, "next-2", "interrupted");
    await completeTurn(f, "next-3");
    await completeTurn(f, "next-4");
    expect(f.commands).toHaveLength(4);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
  });

  it("reserves the thread before persistence so simultaneous insertions cannot consume two queue items", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B" }, { commandId: "c", prompt: "C" }]);
    let persisted!: () => void;
    f.context.persistTurnQueue = () => new Promise<void>((resolve) => { persisted = resolve; });
    const first = insertPriority(f, "b", "parent-turn");
    const second = insertPriority(f, "c", "parent-turn");
    await expect(second).rejects.toThrow(/切换/);
    persisted();
    await first;
    expect(f.context.turnQueueByThread.get("parent")).toEqual([{ commandId: "c", prompt: "C" }]);
    expect(f.nativeRequests.filter((request) => request.method === "turn/interrupt")).toHaveLength(1);
  });

  it("restores the parent recovery chain if requesting a nested interrupt fails", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B" }, { commandId: "c", prompt: "C" }]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    const nativeRequest = f.context.codex.request;
    f.context.codex.request = async (method, params) => {
      if (method === "turn/interrupt") throw new Error("interrupt rejected");
      return nativeRequest(method, params);
    };
    await expect(insertPriority(f, "c", "next-1")).rejects.toThrow("interrupt rejected");
    await completeTurn(f, "next-1");
    await completeTurn(f, "next-2");
    expect(f.commands).toHaveLength(2);
    expect(f.context.turnQueueByThread.get("parent")).toEqual([{ commandId: "c", prompt: "C" }]);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
  });

  it("stops the entire nested recovery chain and waiting queue", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B" }, { commandId: "c", prompt: "C" }, { commandId: "d", prompt: "D" }]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    await insertPriority(f, "c", "next-1");
    await completeTurn(f, "next-1", "interrupted");
    await f.handleCommandBody({ type: "turn.interrupt", commandId: "stop", threadId: "parent", turnId: "next-2" });
    await completeTurn(f, "next-2", "interrupted");
    expect(f.commands).toHaveLength(2);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.context.turnQueueByThread.has("parent")).toBe(false);
  });

  it("does not start priority work or resume suspended work after a real failure", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", { phase: "interrupting", interruptedTurnId: "parent-turn", queued: { commandId: "b", prompt: "B" } });
    await completeTurn(f, "parent-turn", "failed", "authentication failed");
    expect(f.commands).toEqual([]);
    expect(f.context.turnQueueByThread.get("parent")).toEqual([{ commandId: "b", prompt: "B" }]);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringContaining("authentication failed") }));
    expect(f.drainCalls).toEqual([]);
  });

  it("does not restore a consumed priority item after Stop cancels an in-flight request", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B" }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.context.ensureCodex = () => gate;
    const insertion = insertPriority(f, "b", "parent-turn");
    await new Promise((resolve) => setImmediate(resolve));
    f.context.pendingCodexSteeringByThread.delete("parent");
    f.context.activeTurnByThread.delete("parent");
    release();
    await insertion;
    expect(f.context.turnQueueByThread.has("parent")).toBe(false);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.nativeRequests).toEqual([]);
  });

  it("retains every outer task across three nested insertions", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({ threadId: "parent", engine: "codex", providerSessionId: "parent", title: "A", cwd: "", status: "active", createdAt: 1, updatedAt: 1, messages: [{ id: "a", role: "user", text: "Build A" }] });
    f.context.turnQueueByThread.set("parent", [
      { commandId: "b", prompt: "Build B" }, { commandId: "c", prompt: "Build C" }, { commandId: "d", prompt: "Build D" }
    ]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    await insertPriority(f, "c", "next-1");
    await completeTurn(f, "next-1", "interrupted");
    await insertPriority(f, "d", "next-2");
    await completeTurn(f, "next-2", "interrupted");
    await completeTurn(f, "next-3");
    expect(f.commands[3]!.prompt).toContain("Build C");
    await completeTurn(f, "next-4");
    expect(f.commands[4]!.prompt).toContain("Build B");
    await completeTurn(f, "next-5");
    expect(f.commands[5]!.prompt).toContain("Build A");
    await completeTurn(f, "next-6");
    expect(f.commands).toHaveLength(6);
    expect(f.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
  });

  it("restores the native active request instead of a stale imported transcript", async () => {
    const f = fixture();
    f.threads.set("parent", { ...f.threads.get("parent"), turns: [{ id: "parent-turn", status: "inProgress", items: [{ id: "native-user", type: "userMessage", content: [{ type: "text", text: "Actual desktop request" }] }] }] });
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B" }]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    await completeTurn(f, "next-1");
    expect(f.commands[1]!.prompt).toContain("Actual desktop request");
  });

  it("restores only unstarted nested work after an app-server crash", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B" }, { commandId: "c", prompt: "C" }]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    await insertPriority(f, "c", "next-1");
    await f.recoverAfterCodexAppServerExit("pipe closed");
    expect(f.context.turnQueueByThread.get("parent")).toEqual([{ commandId: "c", prompt: "C" }]);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.commands).toHaveLength(1);
    expect(f.drainCalls).toEqual([]);
  });

  it("keeps an unstarted nested item queued when its launch fails, without replaying its parent", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B" }, { commandId: "c", prompt: "C" }]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    await insertPriority(f, "c", "next-1");
    f.context.handleCommandImpl = async () => { throw new Error("nested launch rejected"); };
    await completeTurn(f, "next-1", "interrupted");
    expect(f.context.turnQueueByThread.get("parent")).toEqual([{ commandId: "c", prompt: "C" }]);
    expect(f.commands).toHaveLength(1);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.events).toContainEqual(expect.objectContaining({ type: "turn.completed", status: "failed" }));
  });

  it("does not resume B or A after C actually fails", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B" }, { commandId: "c", prompt: "C" }]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    await insertPriority(f, "c", "next-1");
    await completeTurn(f, "next-1", "interrupted");
    await completeTurn(f, "next-2", "failed", "request rejected");
    expect(f.commands).toHaveLength(2);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.context.turnQueueByThread.has("parent")).toBe(false);
    expect(f.events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringContaining("request rejected") }));
  });

  it("does not issue a late interrupt if the original turn completes during the resume RPC", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B" }]);
    const nativeRequest = f.context.codex.request;
    f.context.codex.request = async (method, params) => {
      if (method === "thread/resume") await completeTurn(f, "parent-turn");
      return nativeRequest(method, params);
    };
    await insertPriority(f, "b", "parent-turn");
    expect(f.commands).toHaveLength(1);
    expect(f.nativeRequests.filter((request) => request.method === "turn/interrupt")).toEqual([]);
  });

  it("does not start a cancelled internal recovery command", async () => {
    const f = fixture();
    f.context.isThreadTurnBusy = () => true;
    await f.handleCommandBody({ type: "turn.start", commandId: "resume", threadId: "parent", prompt: "Continue" }, { phase: "resumingStarting" });
    expect(f.context.turnQueueByThread.has("parent")).toBe(false);
    expect(f.nativeRequests).toEqual([]);
  });

  it("interrupts a late-starting native turn after Stop, ignoring its queued started notification", async () => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    let cancelled = false;
    f.context.codex.request = async (method, params) => {
      f.nativeRequests.push({ method, params });
      if (method === "turn/start") {
        // In reality a native started notification can arrive before the RPC reply.
        cancelled = true;
        f.context.activeNativeCodexTurns.set("parent", "late-turn");
        return { turn: { id: "late-turn" } };
      }
      if (method === "turn/interrupt") return {};
      throw new Error("Unexpected RPC " + method);
    };
    const result = await f.startCodexTurn({ threadId: "parent", commandId: "resume", prompt: "Continue", isCancelled: () => cancelled });
    expect(result).toBeNull();
    expect(f.nativeRequests).toContainEqual({ method: "turn/interrupt", params: { threadId: "parent", turnId: "late-turn" } });
    await f.handleCodexMessage({ method: "turn/started", params: { threadId: "parent", turn: { id: "late-turn" } } });
    expect(f.context.activeTurnByThread.has("parent")).toBe(false);
    expect(f.context.activeNativeCodexTurns.has("parent")).toBe(false);
  });

  it.each(["priority start", "nested resume"])("accepts another insertion as soon as the frontend sees the %s", async (phase) => {
    const f = fixture();
    const original = { phase: "priority", interruptedTurnId: "a-turn", priorityTurnId: "b-turn", queued: { commandId: "b", prompt: "Build B" } };
    f.context.pendingCodexSteeringByThread.set("parent", phase === "priority start"
      ? { phase: "interrupting", interruptedTurnId: "parent-turn", queued: { commandId: "b", prompt: "Build B" } }
      : { phase: "priority", interruptedTurnId: "b-turn", priorityTurnId: "parent-turn", queued: { commandId: "c", prompt: "Build C" }, parent: original, interruptedTask: { prompt: "Build B" } });
    f.context.turnQueueByThread.set("parent", [{ commandId: "d", prompt: "Build D" }]);
    f.context.handleCommandImpl = (command, owner) => f.handleCommandBody(command, owner);
    const nativeRequest = f.context.codex.request;
    f.context.codex.request = async (method, params) => method === "turn/start" ? { turn: { id: "new-turn" } } : nativeRequest(method, params);
    f.context.publish = async (event) => {
      f.events.push(event);
      if (event.type === "turn.started") await insertPriority(f, "d", event.turnId);
    };
    await completeTurn(f, "parent-turn", phase === "priority start" ? "interrupted" : "completed");
    expect(f.context.pendingCodexSteeringByThread.get("parent")).toMatchObject({ phase: "interrupting", interruptedTurnId: "new-turn", queued: { commandId: "d" } });
    expect(f.context.turnQueueByThread.has("parent")).toBe(false);
    expect(f.events.filter((event) => event.type === "error")).toEqual([]);
  });

  it("does not requeue an accepted priority turn when publishing its started event fails", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", { phase: "interrupting", interruptedTurnId: "parent-turn", queued: { commandId: "b", prompt: "B" } });
    f.context.handleCommandImpl = (command, owner) => f.handleCommandBody(command, owner);
    const nativeRequest = f.context.codex.request;
    f.context.codex.request = async (method, params) => method === "turn/start" ? { turn: { id: "accepted-turn" } } : nativeRequest(method, params);
    f.context.publish = async (event) => {
      if (event.type === "turn.started") throw new Error("relay unavailable");
      f.events.push(event);
    };
    await completeTurn(f, "parent-turn", "interrupted");
    expect(f.context.turnQueueByThread.has("parent")).toBe(false);
    expect(f.context.activeTurnByThread.get("parent")).toBe("accepted-turn");
    expect(f.context.pendingCodexSteeringByThread.get("parent")).toMatchObject({ phase: "priority", priorityTurnId: "accepted-turn" });
  });

  it("captures the native model for an imported task without stored model settings", async () => {
    const f = fixture();
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B", model: "priority-model" }]);
    const nativeRequest = f.context.codex.request;
    f.context.codex.request = async (method, params) => method === "thread/resume"
      ? { thread: f.threads.get("parent"), model: "native-model", reasoningEffort: "high" } : nativeRequest(method, params);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    await completeTurn(f, "next-1");
    expect(f.commands[1]).toMatchObject({ model: "native-model", reasoningEffort: "high", fast: false });
  });

  it("does not inherit stale run-info effort when the suspended task selected a different model", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({ threadId: "parent", engine: "codex", providerSessionId: "parent", title: "A", cwd: "", status: "active", createdAt: 1, updatedAt: 1,
      model: "model-a", messages: [{ id: "a", role: "user", text: "Build A" }], runInfo: { engine: "codex", model: "old-model", reasoningEffort: "high", fast: true } });
    f.context.turnQueueByThread.set("parent", [{ commandId: "b", prompt: "B", model: "model-b", reasoningEffort: "low", fast: true }]);
    await insertPriority(f, "b", "parent-turn");
    await completeTurn(f, "parent-turn", "interrupted");
    Object.assign(f.context.taskStore.get("parent")!, { model: "model-b", reasoningEffort: "low", fast: true });
    await completeTurn(f, "next-1");
    expect(f.commands[1]).toMatchObject({ model: "model-a", fast: false });
    expect(f.commands[1]).not.toHaveProperty("reasoningEffort");
    expect(f.context.taskStore.get("parent")?.reasoningEffort).toBeUndefined();
  });

  it("does not requeue priority work that started natively before its RPC reply and then crashed", async () => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    f.context.pendingCodexSteeringByThread.set("parent", { phase: "priorityStarting", interruptedTurnId: "parent-turn", queued: { commandId: "b", prompt: "B" } });
    let release!: () => void;
    f.context.codexMessageChains.set("parent", new Promise<void>((resolve) => { release = resolve; }));
    const started = f.handleCodexMessage({ method: "turn/started", params: { threadId: "parent", turn: { id: "native-started-turn" } } });
    await f.recoverAfterCodexAppServerExit("pipe closed");
    release();
    await started;
    expect(f.context.turnQueueByThread.has("parent")).toBe(false);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.context.activeTurnByThread.has("parent")).toBe(false);
  });
});

describe("Codex priority task transitions", () => {
  it("switches to a priority turn without reporting the intentional interruption as task completion", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "interrupting", interruptedTurnId: "parent-turn",
      queued: { commandId: "queued-command", prompt: "Priority work", model: "gpt-test", fast: true }
    });
    await f.handleCodexMessage({ method: "turn/completed", params: {
      threadId: "parent", turn: { id: "parent-turn", status: "interrupted" }
    } });
    expect(f.events.filter((event) => event.type === "error" || event.type === "turn.completed")).toEqual([]);
    expect(f.commands).toEqual([expect.objectContaining({ type: "turn.start", commandId: "queued-command", prompt: "Priority work", model: "gpt-test", fast: true })]);
    expect(f.diffCalls).toEqual([]);
    expect(f.events.some((event) => event.type === "turn.delta" && event.itemId === "stage:priority-switch")).toBe(true);
    expect(f.context.pendingCodexSteeringByThread.get("parent")).toMatchObject({ phase: "priority", priorityTurnId: "next-1" });
  });

  it("resumes the original task without waiting for intermediate diff or snapshot sync", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "priority", interruptedTurnId: "original-turn", priorityTurnId: "parent-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    await f.handleCodexMessage({ method: "turn/completed", params: {
      threadId: "parent", turn: { id: "parent-turn", status: "completed" }
    } });
    expect(f.diffCalls).toEqual([]);
    expect(f.events.some((event) => event.type === "turn.completed")).toBe(false);
    expect(f.commands).toEqual([expect.objectContaining({ type: "turn.start", prompt: expect.stringContaining("Continue the original task") })]);
    expect(f.context.pendingCodexSteeringByThread.get("parent")).toMatchObject({ phase: "resuming", resumeTurnId: "next-1" });
  });

  it("does not hide real Codex failure while priority work is pending", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "interrupting", interruptedTurnId: "parent-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    await f.handleCodexMessage({ method: "turn/completed", params: {
      threadId: "parent", turn: { id: "parent-turn", status: "failed", error: { message: "authentication failed" } }
    } });
    expect(f.events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringContaining("authentication failed") }));
  });

  it("preserves the original diff baseline when the priority turn starts", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "priority", interruptedTurnId: "original-turn", priorityTurnId: "priority-turn", preserveDiffBaseline: true,
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    await f.handleCodexMessage({ method: "turn/started", params: { threadId: "parent", turn: { id: "priority-turn" } } });
    expect(f.baselineCalls).toEqual([]);
    expect(f.clearDiffCalls).toEqual([]);
  });

  it("keeps a native interrupted snapshot active while starting priority work", async () => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "priorityStarting", interruptedTurnId: "original-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    f.threads.set("parent", { ...f.threads.get("parent"), turns: [{ id: "original-turn", status: "interrupted" }] });
    await f.publishThread("parent");
    expect(f.events.find((event) => event.type === "thread.snapshot")).toMatchObject({ status: "active", activeTurnId: "original-turn" });
  });

  it("restores the queue and surfaces a real priority-start failure", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "interrupting", interruptedTurnId: "parent-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    f.context.handleCommandImpl = async () => { throw new Error("priority launch rejected"); };
    await f.handleCodexMessage({ method: "turn/completed", params: {
      threadId: "parent", turn: { id: "parent-turn", status: "interrupted" }
    } });
    expect(f.events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringContaining("priority launch rejected") }));
    expect(f.context.turnQueueByThread.get("parent")).toEqual([{ commandId: "queued-command", prompt: "Priority work" }]);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
  });

  it("publishes completion and diff only after the resumed original turn finishes", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "resuming", interruptedTurnId: "original-turn", priorityTurnId: "priority-turn", resumeTurnId: "parent-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    await f.handleCodexMessage({ method: "turn/completed", params: {
      threadId: "parent", turn: { id: "parent-turn", status: "completed" }
    } });
    expect(f.events).toContainEqual(expect.objectContaining({ type: "turn.completed", turnId: "parent-turn", status: "completed" }));
    expect(f.diffCalls).toEqual(["parent"]);
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.commands).toEqual([]);
  });

  it("does not resume after the user cancels during the handover notification", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "interrupting", interruptedTurnId: "parent-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    f.context.publish = async (event) => {
      f.events.push(event);
      if (event.type === "turn.delta") f.context.pendingCodexSteeringByThread.delete("parent");
    };
    await f.handleCodexMessage({ method: "turn/completed", params: {
      threadId: "parent", turn: { id: "parent-turn", status: "interrupted" }
    } });
    expect(f.commands).toEqual([]);
  });

  it("reports an original-task resume failure without re-enqueueing already executed priority work", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({ threadId: "parent", providerSessionId: "parent", engine: "codex", title: "Task", cwd: "", status: "active", createdAt: 1, updatedAt: 1, messages: [] });
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "priority", interruptedTurnId: "original-turn", priorityTurnId: "parent-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    f.context.handleCommandImpl = async () => { throw new Error("resume launch rejected"); };
    await f.handleCodexMessage({ method: "turn/completed", params: {
      threadId: "parent", turn: { id: "parent-turn", status: "completed" }
    } });
    expect(f.events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringContaining("resume launch rejected") }));
    expect(f.context.turnQueueByThread.get("parent")).toBeUndefined();
    expect(f.context.taskStore.get("parent")?.status).toBe("failed");
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
  });

  it("keeps stored fallback snapshots active during a reconnect in the resume gap", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({ threadId: "parent", providerSessionId: "parent", engine: "codex", title: "Task", cwd: "", status: "completed", createdAt: 1, updatedAt: 1, messages: [] });
    f.context.activeTurnByThread.clear();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "resumingStarting", interruptedTurnId: "original-turn", priorityTurnId: "priority-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    await f.publishStoredTaskSnapshot("parent");
    expect(f.events.find((event) => event.type === "thread.snapshot")).toMatchObject({ status: "active", activeTurnId: "priority-turn" });
  });

  it("does not let orphan reconciliation stop a task during the priority handover", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({ threadId: "parent", providerSessionId: "parent", engine: "codex", title: "Task", cwd: "", status: "active", createdAt: 1, updatedAt: 1, messages: [] });
    f.context.activeTurnByThread.clear();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "priorityStarting", interruptedTurnId: "original-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    f.threads.set("parent", { ...f.threads.get("parent"), turns: [{ id: "original-turn", status: "interrupted" }] });
    expect(await f.reconcileOrphanedActiveTasks()).toBe(0);
    expect(f.events.some((event) => event.type === "turn.completed")).toBe(false);
  });

  it.each([false, true])("clears a handover after Codex exits and restores priority work (starting reservation: %s)", async (reserved) => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    if (reserved) f.context.turnStartingByThread.add("parent");
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "priorityStarting", interruptedTurnId: "original-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    await f.recoverAfterCodexAppServerExit("pipe closed");
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.context.turnStartingByThread.has("parent")).toBe(false);
    expect(f.context.turnQueueByThread.get("parent")).toEqual([{ commandId: "queued-command", prompt: "Priority work" }]);
    expect(f.events).toContainEqual(expect.objectContaining({ type: "turn.completed", status: "failed" }));
  });

  it("does not requeue already started priority work after a Codex crash", async () => {
    const f = fixture();
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "priority", interruptedTurnId: "original-turn", priorityTurnId: "parent-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    await f.recoverAfterCodexAppServerExit("pipe closed");
    expect(f.context.pendingCodexSteeringByThread.has("parent")).toBe(false);
    expect(f.context.turnQueueByThread.get("parent")).toBeUndefined();
    expect(f.events).toContainEqual(expect.objectContaining({ type: "turn.completed", status: "failed" }));
  });

  it("publishes final usage even when an intermediate completion is suppressed", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({ threadId: "parent", providerSessionId: "parent", engine: "codex", title: "Task", cwd: "", status: "active", createdAt: 1, updatedAt: 1, messages: [] });
    Object.assign(f.context, { normalizeContextUsage: () => ({ totalTokens: 123 }) });
    f.context.pendingCodexSteeringByThread.set("parent", {
      phase: "interrupting", interruptedTurnId: "parent-turn",
      queued: { commandId: "queued-command", prompt: "Priority work" }
    });
    await f.handleCodexMessage({ method: "turn/completed", params: {
      threadId: "parent", turn: { id: "parent-turn", status: "interrupted" }
    } });
    expect(f.events).toContainEqual(expect.objectContaining({ type: "usage.updated", contextUsage: { totalTokens: 123 } }));
    expect(f.context.taskStore.get("parent")?.contextUsage).toMatchObject({ totalTokens: 123 });
    expect(f.events.some((event) => event.type === "turn.completed")).toBe(false);
  });
});

describe("Codex subagent task visibility", () => {
  it("does not keep the coding engine busy for an empty durable queue marker", () => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    f.context.turnQueueByThread.set("empty-queue", []);

    expect(f.busyCodingEngines()).toEqual([]);
  });

  it("clears native turns whose durable Codex snapshot is already terminal", async () => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    f.context.activeNativeCodexTurns.set("child", "child-turn");
    f.threads.set("child", {
      ...f.threads.get("child"),
      status: "idle",
      turns: [{ id: "child-turn", status: "completed", completedAt: 2 }]
    });
    expect(adapter.threadToSnapshot(f.threads.get("child")!)).toMatchObject({ status: "idle" });
    expect(adapter.isTerminalTurnStatus("completed")).toBe(true);

    expect(await f.reconcileStaleNativeCodexTurns()).toBe(1);
    expect([...f.context.activeNativeCodexTurns]).toEqual([]);
    expect(f.busyCodingEngines()).toEqual([]);
  });

  it("clears a native turn when Codex omits the turn id on completion", async () => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    f.threads.set("child", {
      ...f.threads.get("child"),
      status: "idle",
      turns: [{ id: "child-turn", status: "completed", completedAt: 2 }]
    });

    await f.handleCodexMessage({ method: "turn/started", params: { threadId: "child", turn: { id: "child-turn" } } });
    await f.handleCodexMessage({ method: "turn/completed", params: { threadId: "child", status: "completed" } });

    expect([...f.context.activeNativeCodexTurns]).toEqual([]);
    expect(f.busyCodingEngines()).toEqual([]);
  });

  it("does not clear a native turn for a stale idle hint while the native turn is active", async () => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    f.threads.set("child", {
      ...f.threads.get("child"),
      status: "active",
      turns: [{ id: "child-turn", status: "inProgress" }]
    });

    await f.handleCodexMessage({ method: "turn/started", params: { threadId: "child", turn: { id: "child-turn" } } });
    await f.handleCodexMessage({
      method: "thread/status/changed",
      params: { threadId: "child", status: { type: "idle", activeFlags: [] } }
    });

    expect(f.context.activeNativeCodexTurns.get("child")).toBe("child-turn");
    expect(f.busyCodingEngines()).toEqual(["codex"]);
  });

  it("does not hide a task created by AnytimeVibe when Codex metadata marks its thread as a subagent", async () => {
    const f = fixture();
    f.context.codexThreads.observeThread({ id: "parent", source: { subAgent: "review" } });
    await f.context.taskStore.upsert({
      threadId: "parent", engine: "codex", providerSessionId: "parent", cwd: "D:/project",
      title: "由 Web 创建的任务", status: "active", createdAt: 1, updatedAt: 2,
      permissionMode: "ask-for-approval", managedByAnytimeVibe: true, messages: []
    });

    await f.hideCodexSubagentTask("parent");

    expect(f.publicState.tasks.some((task) => task.threadId === "parent")).toBe(true);
    expect(f.context.activeTurnByThread.get("parent")).toBe("parent-turn");
    expect(f.events.filter((event) => event.type === "thread.deleted")).toEqual([]);
  });

  it("recognizes product tasks saved before the explicit ownership marker", async () => {
    const f = fixture();
    f.context.codexThreads.observeThread({ id: "parent", source: { subAgent: "review" } });
    await f.context.taskStore.upsert({
      threadId: "parent", engine: "codex", providerSessionId: "parent", cwd: "D:/project",
      title: "旧版本产品任务", status: "active", createdAt: 1, updatedAt: 2,
      permissionMode: "full-access", messages: []
    });

    await f.hideCodexSubagentTask("parent");

    expect(f.publicState.tasks.some((task) => task.threadId === "parent")).toBe(true);
    expect(f.context.activeTurnByThread.get("parent")).toBe("parent-turn");
    expect(f.events.filter((event) => event.type === "thread.deleted")).toEqual([]);
  });

  it("preserves active turn and task row when the native thread list reports stale subagent metadata", async () => {
    const f = fixture();
    f.threads.set("parent", { ...f.threads.get("parent"), source: { subAgent: "review" } });
    await f.context.taskStore.upsert({
      threadId: "parent", engine: "codex", providerSessionId: "parent", cwd: "D:/project",
      title: "Web 任务", status: "active", createdAt: 1, updatedAt: 2,
      permissionMode: "ask-for-approval", messages: []
    });

    await f.listCodexThreadsForSync({ limit: 10 });

    expect(f.publicState.tasks.some((task) => task.threadId === "parent")).toBe(true);
    expect(f.context.activeTurnByThread.get("parent")).toBe("parent-turn");
    expect(f.events.filter((event) => event.type === "thread.deleted").map((event) => event.threadId)).toEqual(["child"]);
  });

  it("does not prune or evict product tasks even if they match imported-session cleanup criteria", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({
      threadId: "parent", engine: "codex", providerSessionId: "parent", cwd: "C:/Temp",
      title: "Web 任务", status: "active", createdAt: 1, updatedAt: 2,
      permissionMode: "ask-for-approval", messages: []
    });

    await f.pruneJunkCliImports(["parent"]);
    await f.evictStaleNativeCliImports(["parent"]);

    expect(f.context.taskStore.get("parent")).toBeDefined();
    expect(f.events.filter((event) => event.type === "thread.deleted")).toEqual([]);
  });

  it("protects a managed task when automatic cleanup only has its provider session id", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({
      threadId: "web-task", engine: "claude", providerSessionId: "native-session", cwd: "D:/project",
      title: "Web 任务", status: "active", createdAt: 1, updatedAt: 2,
      managedByAnytimeVibe: true, messages: []
    });

    await f.pruneJunkCliImports(["native-session"]);
    await f.evictStaleNativeCliImports(["native-session"]);

    expect(f.deletedLocalThreadIds).toEqual([]);
    expect(f.context.taskStore.get("web-task")).toBeDefined();
    expect(f.events.filter((event) => event.type === "thread.deleted")).toEqual([]);
  });

  it("keeps child turns and streamed output out of the task list while the parent continues", async () => {
    const f = fixture();
    await f.handleCodexMessage({ method: "thread/started", params: { thread: f.threads.get("child") } });
    await f.handleCodexMessage({ method: "turn/started", params: { threadId: "child", turn: { id: "child-turn" } } });
    await f.handleCodexMessage({ method: "item/agentMessage/delta", params: { threadId: "child", itemId: "reply", delta: "子任务输出" } });
    await f.handleCodexMessage({ method: "turn/completed", params: { threadId: "child", turn: { id: "child-turn", status: "completed" } } });

    expect(f.publicState.tasks.map((task) => task.threadId)).toEqual(["parent"]);
    expect(f.context.activeTurnByThread.get("parent")).toBe("parent-turn");
    expect(f.events.filter((event) => event.threadId === "child" && event.type !== "thread.deleted")).toEqual([]);
    expect(f.deltas).toEqual([]);
  });

  it("omits child sessions from history without hiding a normal unnamed or forked session", async () => {
    const f = fixture();
    f.threads.set("unnamed", { id: "unnamed", source: "cli", name: null, preview: "", updatedAt: 4 });
    f.threads.set("fork", { id: "fork", source: "vscode", forkedFromId: "parent", parentThreadId: null, updatedAt: 2 });
    const rows = await f.listCodexThreadsForSync({ limit: 10 });
    expect(rows.map((row) => row.id)).toEqual(["unnamed", "fork", "parent"]);
  });

  it("routes a nested child's approval and its resolution to the root task without changing native ids", async () => {
    const f = fixture();
    f.threads.set("grandchild", { id: "grandchild", parentThreadId: "child", source: { subAgent: "review" } });
    await f.handleCodexMessage({ id: 42, method: "item/commandExecution/requestApproval", params: {
      threadId: "grandchild", turnId: "native-child-turn", itemId: "cmd", command: "git status"
    } });
    await f.handleCodexMessage({ method: "serverRequest/resolved", params: { threadId: "grandchild", requestId: 42 } });
    expect(f.events.filter((event) => event.type === "approval.requested")).toEqual([
      expect.objectContaining({ threadId: "parent", requestId: 42, turnId: "native-child-turn", itemId: "cmd" })
    ]);
    expect(f.events.filter((event) => event.type === "request.resolved")).toEqual([
      expect.objectContaining({ threadId: "parent", requestId: 42 })
    ]);
    expect(f.context.activeTurnByThread.get("parent")).toBe("parent-turn");
  });

  it("cleans already-synced child tasks on local refresh even when the default native list excludes them", async () => {
    const f = fixture();
    f.publicState.tasks.push({ threadId: "child", title: "未命名任务", cwd: "", status: "completed", updatedAt: 3, engine: "codex" });
    const request = f.context.codex.request;
    f.context.codex.request = async (method, params) => {
      if (method === "thread/list" && !params.sourceKinds?.length) return { data: [f.threads.get("parent")], nextCursor: null };
      return request(method, params);
    };
    await f.refreshLocalTasks();
    expect(f.publicState.tasks.map((task) => task.threadId)).toEqual(["parent"]);
    expect(f.events.filter((event) => event.type === "thread.deleted").map((event) => event.threadId)).toEqual(["child"]);
    expect(f.threads.has("child")).toBe(true);
  });

  it("never republishes a known child from the stored snapshot fallback", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({ threadId: "child", engine: "codex", providerSessionId: "child", cwd: "", title: "未命名任务", status: "completed", createdAt: 1, updatedAt: 3, messages: [] });
    f.context.codexThreads.observeThread(f.threads.get("child"));
    await f.publishStoredTaskSnapshot("child");
    expect(f.events.filter((event) => event.type === "thread.snapshot")).toEqual([]);
    expect(f.publicState.tasks.map((task) => task.threadId)).toEqual(["parent"]);
    expect(f.context.taskStore.get("child")).toBeDefined();
  });

  it("persists a Codex task loaded from native history before a fail-fast turn", async () => {
    const f = fixture();
    expect(f.context.taskStore.get("parent")).toBeUndefined();

    await f.publishThread("parent");

    expect(f.context.taskStore.get("parent")).toMatchObject({
      threadId: "parent",
      engine: "codex",
      providerSessionId: "parent",
      title: "主任务"
    });
  });

  it("fills the recent task window across pages occupied by subagents", async () => {
    const f = fixture();
    const cursors: unknown[] = [];
    f.context.codex.request = async (method, params) => {
      if (method !== "thread/list") throw new Error(`Unexpected RPC ${method}`);
      cursors.push(params.cursor);
      return params.cursor
        ? { data: [f.threads.get("parent"), { id: "older", source: "cli", updatedAt: 0 }], nextCursor: null }
        : { data: [f.threads.get("child")], nextCursor: "next" };
    };
    const rows = await f.listCodexThreadsForSync({ limit: 2 });
    expect(rows.map((row) => row.id)).toEqual(["parent", "older"]);
    expect(cursors).toEqual([undefined, "next"]);
  });

  it("keeps active tasks outside the recent refresh window", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({
      threadId: "active-old", engine: "claude", providerSessionId: "active-old", cwd: "",
      title: "仍在运行", status: "active", createdAt: 1, updatedAt: 1, messages: []
    });
    f.publicState.tasks.push({ threadId: "active-old", title: "仍在运行", cwd: "", status: "active", updatedAt: 1, engine: "claude" });
    for (let index = 0; index < 12; index += 1) {
      await f.context.taskStore.upsert({
        threadId: `recent-${index}`, engine: "claude", providerSessionId: `recent-${index}`, cwd: "",
        title: `最近任务 ${index}`, status: "completed", createdAt: 10 + index, updatedAt: 10 + index, messages: []
      });
    }

    await f.refreshLocalTasks(10);

    expect(f.publicState.tasks.some((task) => task.threadId === "active-old")).toBe(true);
  });

  it("keeps a task that becomes active while refresh metadata is still loading", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({
      threadId: "baseline", engine: "claude", providerSessionId: "baseline", cwd: "baseline",
      title: "基准任务", status: "completed", createdAt: 1, updatedAt: 1, messages: []
    });

    let releaseMetadata!: () => void;
    let metadataEntered!: () => void;
    const metadataReady = new Promise<void>((resolve) => { metadataEntered = resolve; });
    const metadataRelease = new Promise<void>((resolve) => { releaseMetadata = resolve; });
    let injected = false;
    f.context.normalizeTaskCwd = async (cwd: string) => {
      if (cwd === "baseline" && !injected) {
        injected = true;
        metadataEntered();
        await metadataRelease;
      }
      return cwd;
    };

    const refresh = f.refreshLocalTasks(10);
    await metadataReady;
    await f.context.taskStore.upsert({
      threadId: "late-active", engine: "claude", providerSessionId: "late-active", cwd: "late-active",
      title: "刷新期间启动", status: "active", createdAt: 2, updatedAt: 2, messages: []
    });
    f.context.activeTurnByThread.set("late-active", "late-turn");
    f.publicState.tasks.push({
      threadId: "late-active", title: "刷新期间启动", cwd: "late-active", status: "active", updatedAt: 2, engine: "claude"
    });
    releaseMetadata();
    await refresh;

    expect(f.publicState.tasks.some((task) => task.threadId === "late-active")).toBe(true);
  });

  it("materializes a live turn even when refresh has no stored or public task row", async () => {
    const f = fixture();
    f.publicState.tasks = [];
    f.context.activeTurnByThread.set("turn-without-row", "live-turn");

    await f.refreshLocalTasks(1);

    expect(f.publicState.tasks).toContainEqual(expect.objectContaining({
      threadId: "turn-without-row", status: "active", engine: "codex"
    }));
  });

  it("keeps an old task visible while its desktop CLI handoff is still open", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({
      threadId: "external-handoff", engine: "codex", providerSessionId: "external-handoff", cwd: "D:/talk-bot",
      title: "谈话机器人项目", status: "completed", createdAt: 1, updatedAt: 1, messages: []
    });
    f.context.externalHandoffCountByThread.set("external-handoff", 1);

    await f.refreshLocalTasks(1);

    expect(f.publicState.tasks).toContainEqual(expect.objectContaining({
      threadId: "external-handoff", title: "谈话机器人项目", status: "active"
    }));
    expect(f.busyCodingEngines()).toContain("codex");
  });

  it("ignores a stale Codex completion after a newer turn has started on the same thread", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({
      threadId: "parent", engine: "codex", providerSessionId: "parent", cwd: "D:/talk-bot",
      title: "谈话机器人项目", status: "active", createdAt: 1, updatedAt: 2,
      permissionMode: "full-access", messages: []
    });
    f.context.activeTurnByThread.set("parent", "new-turn");
    f.context.activeNativeCodexTurns.set("parent", "new-turn");

    await f.handleCodexMessage({
      method: "turn/completed",
      params: { threadId: "parent", turn: { id: "old-turn", status: "completed" } }
    });

    expect(f.context.activeTurnByThread.get("parent")).toBe("new-turn");
    expect(f.context.taskStore.get("parent")?.status).toBe("active");
    expect(f.events.filter((event) => event.type === "turn.completed")).toEqual([]);
  });

  it("keeps a task busy until every external handoff terminal has closed", () => {
    const f = fixture();

    expect(f.retainExternalHandoff("parent")).toBe(1);
    expect(f.retainExternalHandoff("parent")).toBe(2);
    expect(f.releaseExternalHandoff("parent")).toBe(false);
    expect(f.context.externalHandoffCountByThread.get("parent")).toBe(1);
    expect(f.releaseExternalHandoff("parent")).toBe(true);
    expect(f.context.externalHandoffCountByThread.has("parent")).toBe(false);
  });

  it("does not convert an active Codex task to interrupted without a terminal native status", async () => {
    const f = fixture();
    await f.context.taskStore.upsert({
      threadId: "parent", engine: "codex", providerSessionId: "parent", cwd: "",
      title: "主任务", status: "active", createdAt: 1, updatedAt: 1, messages: []
    });
    f.context.activeTurnByThread.clear();
    f.threads.set("parent", { ...f.threads.get("parent"), status: "idle", turns: [] });

    const fixed = await f.reconcileOrphanedActiveTasks();

    expect(fixed).toBe(0);
    expect(f.context.taskStore.get("parent")?.status).toBe("active");
    expect(f.events.filter((event) => event.type === "turn.completed")).toEqual([]);
  });

  it("still treats an invisible background child as busy for engine upgrade and reload", async () => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    await f.handleCodexMessage({ method: "turn/started", params: { threadId: "child", turn: { id: "child-turn" } } });
    expect(f.hasActiveCodexTurn()).toBe(true);
    expect(f.hasRunningCodexTurn()).toBe(true);
    expect(f.busyCodingEngines()).toEqual(["codex"]);
    await f.handleCodexMessage({ method: "turn/completed", params: { threadId: "child", turn: { id: "child-turn", status: "completed" } } });
    expect(f.hasActiveCodexTurn()).toBe(false);
    expect(f.busyCodingEngines()).toEqual([]);
  });

  it("publishes cleanup once online after a child was detected offline", async () => {
    const f = fixture();
    f.context.socket.readyState = 0;
    await f.handleCodexMessage({ method: "thread/started", params: { thread: f.threads.get("child") } });
    expect(f.events).toEqual([]);
    f.context.socket.readyState = 1;
    await f.refreshLocalTasks();
    await f.refreshLocalTasks();
    expect(f.events.filter((event) => event.type === "thread.deleted").map((event) => event.threadId)).toEqual(["child"]);
  });

  it("rejects a stale desktop handoff to a native child instead of adding it back", async () => {
    const f = fixture();
    await expect(f.resolveRelayTask("child")).rejects.toThrow();
    expect(f.publicState.tasks.map((task) => task.threadId)).toEqual(["parent"]);
    expect(f.threads.has("child")).toBe(true);
  });

  it("preserves start/completion order while a spawn identifies a child during a slow metadata read", async () => {
    const f = fixture();
    let finishRead!: (value: { thread: Record<string, any> }) => void;
    let readEntered!: () => void;
    const entered = new Promise<void>((resolve) => { readEntered = resolve; });
    const read = new Promise<{ thread: Record<string, any> }>((resolve) => { finishRead = resolve; });
    const request = f.context.codex.request;
    f.context.codex.request = async (method, params) => {
      if (method === "thread/read" && params.threadId === "child") { readEntered(); return read; }
      return request(method, params);
    };
    const started = f.handleCodexMessage({ method: "turn/started", params: { threadId: "child", turn: { id: "child-turn" } } });
    await entered;
    f.context.activeTurnByThread.clear();
    expect(f.hasRunningCodexTurn()).toBe(true);
    f.context.codexThreads.observeItem({ type: "collabAgentToolCall", tool: "spawnAgent", senderThreadId: "parent", receiverThreadIds: ["child"] }, "parent");
    const completed = f.handleCodexMessage({ method: "turn/completed", params: { threadId: "child", turn: { id: "child-turn", status: "completed" } } });
    // In the old handler completion can overtake start while its read is pending.
    await Promise.resolve();
    finishRead({ thread: { id: "child", source: "unknown" } });
    await Promise.all([started, completed]);
    expect([...f.context.activeNativeCodexTurns]).toEqual([]);
    expect(f.hasRunningCodexTurn()).toBe(false);
  });

  it.each(["child", "parent"])("discards a pending %s notification after its app-server exits", async (threadId) => {
    const f = fixture();
    f.context.activeTurnByThread.clear();
    if (threadId === "child") f.context.codexThreads.observeThread({ id: "child", source: { subAgent: "review" } });
    let readEntered!: () => void;
    let rejectRead!: (error: Error) => void;
    const entered = new Promise<void>((resolve) => { readEntered = resolve; });
    const read = new Promise<never>((_resolve, reject) => { rejectRead = reject; });
    f.context.codex.request = async () => { readEntered(); return read; };
    const started = f.handleCodexMessage({ method: "turn/started", params: { threadId, turn: { id: "native-turn" } } });
    await entered;
    Object.assign(f.context, { codex: null });
    await f.recoverAfterCodexAppServerExit("Codex app-server exited");
    rejectRead(new Error("Codex app-server exited"));
    await started;
    expect(f.hasRunningCodexTurn()).toBe(false);
    expect(f.events.filter((event) => event.type !== "thread.deleted")).toEqual([]);
  });
});
