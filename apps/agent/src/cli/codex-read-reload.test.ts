import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { createSourceFile, isFunctionDeclaration, ScriptTarget, transpileModule } from "typescript";
import { describe, expect, it } from "vitest";

const source = createSourceFile("main.ts", readFileSync(path.resolve("apps/agent/src/main.ts"), "utf8"), ScriptTarget.Latest, true);
const names = ["requestCodexRead", "listCodexThreadsForSync", "extractCodexThreadList", "extractCodexNextCursor", "threadMatchesQuery", "syncAllThreads"];
const declarations = source.statements.filter(isFunctionDeclaration).filter((node) => names.includes(node.name?.text || ""));
const script = new Script(transpileModule(declarations.map((node) => node.getText(source)).join("\n"), {
  compilerOptions: { target: ScriptTarget.ES2022 }
}).outputText + "\n({ listCodexThreadsForSync, syncAllThreads });");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const requests: string[] = [];
  const adapter = { request: async (method: string, _params?: unknown): Promise<unknown> => {
    requests.push(method);
    return { data: [{ id: "parent", updatedAt: 10 }] };
  } };
  const context = {
    codex: adapter as typeof adapter | null, codexReloadInFlight: null as Promise<void> | null,
    quitting: false, installingUpdate: false, engineMaintenanceInstance: null,
    ensureCodex: async () => {},
    SEARCH_LIST_LIMIT: 100, SEARCH_MAX_PAGES: 20, DEFAULT_SYNC_LIMIT: 10,
    codexThreads: { observeThread: () => {} }, isHiddenCodexSubagentTask: () => false,
    hideCodexSubagentTask: async () => {}, cleanupCodexSubagentTasks: async () => {},
    isThreadDeleted: () => false, mapPool: async (items: unknown[], _limit: number, work: (item: unknown, index: number) => Promise<void>) => {
      for (const [index, item] of items.entries()) await work(item, index);
    },
    publish: async () => {}, publishThread: async () => {}, crypto,
    handleError: (error: unknown) => { throw error; }
  };
  return { context, adapter, requests, ...script.runInNewContext(context) as {
    listCodexThreadsForSync(options: { limit: number }): Promise<Array<{ id: string }>>;
    syncAllThreads(): Promise<{ threadCount: number }>;
  } };
}

describe("Codex read requests across app-server reloads", () => {
  it("waits for an in-progress reload before reading a task list", async () => {
    const f = fixture(); const gate = deferred();
    f.context.codex = null;
    f.context.codexReloadInFlight = gate.promise.then(() => { f.context.codex = f.adapter; f.context.codexReloadInFlight = null; });
    const pending = f.listCodexThreadsForSync({ limit: 10 });
    const result = expect(pending).resolves.toEqual([{ id: "parent", updatedAt: 10 }]);
    await Promise.resolve();
    expect(f.requests).toEqual([]);
    gate.resolve(); await result;
  });

  it("recovers when cleanup yields to a credential reload after ensureCodex", async () => {
    const f = fixture(); const gate = deferred();
    f.context.cleanupCodexSubagentTasks = async () => {
      f.context.codex = null;
      f.context.codexReloadInFlight = gate.promise.then(() => { f.context.codex = f.adapter; f.context.codexReloadInFlight = null; });
    };
    const result = f.syncAllThreads().then((value) => ({ value }), (error: unknown) => ({ error }));
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolve(); expect(await result).toMatchObject({ value: { threadCount: 1 } });
  });

  it("waits again if the server reloads between list pages", async () => {
    const f = fixture(); let calls = 0;
    f.adapter.request = async () => {
      calls++;
      if (calls === 1) return { data: [{ id: "one", updatedAt: 2 }], nextCursor: "page-2" };
      return { data: [{ id: "two", updatedAt: 1 }] };
    };
    f.context.codexThreads.observeThread = () => {
      if (calls !== 1) return;
      f.context.codex = null;
      f.context.codexReloadInFlight = Promise.resolve().then(() => { f.context.codex = f.adapter; f.context.codexReloadInFlight = null; });
    };
    await expect(f.listCodexThreadsForSync({ limit: 2 })).resolves.toEqual([{ id: "one", updatedAt: 2 }, { id: "two", updatedAt: 1 }]);
  });

  it("does not publish a stale response from a replaced connection", async () => {
    const f = fixture();
    f.adapter.request = async () => {
      f.context.codex = { request: async () => ({ data: [{ id: "fresh", updatedAt: 11 }] }) };
      return { data: [{ id: "stale", updatedAt: 1 }] };
    };
    await expect(f.listCodexThreadsForSync({ limit: 1 })).resolves.toEqual([{ id: "fresh", updatedAt: 11 }]);
  });

  it("surfaces a normal server error without retrying", async () => {
    const f = fixture(); let calls = 0;
    f.adapter.request = async () => { calls++; throw new Error("invalid cursor"); };
    await expect(f.listCodexThreadsForSync({ limit: 1 })).rejects.toThrow("invalid cursor");
    expect(calls).toBe(1);
  });

  it("limits recovery to one retry when connections keep being replaced", async () => {
    const f = fixture(); let calls = 0;
    const request = async (): Promise<unknown> => {
      calls++; f.context.codex = { request }; throw new Error("Codex app-server reloading");
    };
    f.context.codex = { request };
    await expect(f.listCodexThreadsForSync({ limit: 1 })).rejects.toThrow(/reloading|重载/);
    expect(calls).toBe(2);
  });

  it.each(["quitting", "installingUpdate"] as const)("does not restart Codex while %s", async (flag) => {
    const f = fixture(); f.context[flag] = true;
    await expect(f.listCodexThreadsForSync({ limit: 1 })).rejects.toThrow(/退出|更新/);
    expect(f.requests).toEqual([]);
  });
});
