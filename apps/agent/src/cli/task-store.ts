import { promises as fs } from "node:fs";
import path from "node:path";
import type { CliEngine } from "@anytimevibe/protocol";
import type { StoredTask } from "./types";

export type TaskStoreData = {
  defaultEngine: CliEngine;
  tasks: Record<string, StoredTask>;
};

export class TaskStore {
  private data: TaskStoreData = { defaultEngine: "codex", tasks: {} };
  private filePath = "";

  async load(userDataDir: string): Promise<void> {
    this.filePath = path.join(userDataDir, "multi-cli-tasks.json");
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, "utf8")) as TaskStoreData;
      this.data = {
        defaultEngine: raw.defaultEngine === "claude" || raw.defaultEngine === "grok" || raw.defaultEngine === "codex" || raw.defaultEngine === "cursor" || raw.defaultEngine === "antigravity" || raw.defaultEngine === "pi" || raw.defaultEngine === "gemini"
          ? raw.defaultEngine
          : "codex",
        tasks: raw.tasks && typeof raw.tasks === "object" ? raw.tasks : {}
      };
    } catch {
      this.data = { defaultEngine: "codex", tasks: {} };
    }
  }

  private async save(): Promise<void> {
    if (!this.filePath) return;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(this.data, null, 2), "utf8");
  }

  getDefaultEngine(): CliEngine {
    return this.data.defaultEngine;
  }

  async setDefaultEngine(engine: CliEngine): Promise<void> {
    this.data.defaultEngine = engine;
    await this.save();
  }

  get(threadId: string): StoredTask | undefined {
    return this.data.tasks[threadId];
  }

  /**
   * Prefer AnytimeVibe web tasks (UUID threadId + providerSessionId = native id)
   * over pure CLI imports keyed by native id alone.
   */
  findByProviderSession(providerSessionId: string, engine?: CliEngine): StoredTask | undefined {
    const id = providerSessionId.trim();
    if (!id) return undefined;
    const matches = Object.values(this.data.tasks).filter((task) => {
      if (engine && task.engine !== engine) return false;
      return task.providerSessionId === id || task.threadId === id;
    });
    if (!matches.length) return undefined;
    // Web-created multi-CLI tasks: threadId is UUID, providerSessionId is native session.
    const webBound = matches.find((task) => task.providerSessionId === id && task.threadId !== id);
    if (webBound) return webBound;
    return matches.find((task) => task.threadId === id) || matches[0];
  }

  list(limit = 50): StoredTask[] {
    return Object.values(this.data.tasks)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  async upsert(task: StoredTask): Promise<void> {
    this.data.tasks[task.threadId] = task;
    await this.save();
  }

  async remove(threadId: string): Promise<void> {
    if (!this.data.tasks[threadId]) return;
    delete this.data.tasks[threadId];
    await this.save();
  }

  async appendMessage(threadId: string, message: StoredTask["messages"][number]): Promise<void> {
    const task = this.data.tasks[threadId];
    if (!task) return;
    task.messages.push(message);
    // Cap stored transcript for local index size (keep enough early turns for long chats).
    if (task.messages.length > 2000) task.messages = task.messages.slice(-2000);
    task.updatedAt = Date.now() / 1000;
    await this.save();
  }

  async setStatus(threadId: string, status: string): Promise<void> {
    const task = this.data.tasks[threadId];
    if (!task) return;
    task.status = status;
    task.updatedAt = Date.now() / 1000;
    await this.save();
  }

  async setProviderSession(threadId: string, providerSessionId: string): Promise<void> {
    const task = this.data.tasks[threadId];
    if (!task) return;
    task.providerSessionId = providerSessionId;
    await this.save();
  }
}
