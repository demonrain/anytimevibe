import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { createSourceFile, isFunctionDeclaration, ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { describe, expect, it } from "vitest";
import type { CliEngineInfo } from "@anytimevibe/protocol";

const source = createSourceFile("main.ts", readFileSync(path.resolve("apps/agent/src/main.ts"), "utf8"), ScriptTarget.Latest, true);
const renderer = source.statements.filter(isFunctionDeclaration).find((node) => node.name?.text === "rendererHtml")!;
const htmlScript = new Script(transpileModule(renderer.getText(source), { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText + "\nrendererHtml();");

class Element {
  html = "";
  buttons: Element[] = [];
  disabled = false;
  listeners: Record<string, () => unknown> = {};
  constructor(readonly attributes: Record<string, string> = {}) {}
  set innerHTML(html: string) {
    this.html = html;
    this.buttons = [...html.matchAll(/<button\b([^>]*)>/g)].map((match) => {
      const attributes = Object.fromEntries([...match[1]!.matchAll(/([\w-]+)="([^"]*)"/g)].map((attribute) => [attribute[1], attribute[2]]));
      const button = new Element(attributes); button.disabled = /\bdisabled\b/.test(match[1]!); return button;
    });
  }
  get innerHTML() { return this.html; }
  querySelectorAll(selector: string) {
    const attribute = selector.match(/\[([\w-]+)\]/)?.[1];
    return this.buttons.filter((button) => !attribute || attribute in button.attributes);
  }
  getAttribute(name: string) { return this.attributes[name] || null; }
  addEventListener(event: string, listener: () => unknown) { this.listeners[event] = listener; }
  click() { if (!this.disabled) return this.listeners.click?.(); }
}

async function fixture(locale = "zh-CN") {
  const state = { environmentReady: true, status: "online",
    environment: { nodeInstalled: true, codexInstalled: true, codexCompatible: true, codexVersion: "1.0.0" },
    availableEngines: [{ engine: "codex", ready: true, uninstall: { supported: true, source: "npm" } }, { engine: "pi", ready: true, version: "1.0.0", uninstall: { supported: true, source: "npm" } }, { engine: "claude", ready: false }] as CliEngineInfo[],
    engineManagement: { supported: true, busyEngines: [] as string[], operation: undefined as object | undefined }
  };
  const html = htmlScript.runInNewContext({
    process: { platform: "win32", resourcesPath: "C:/app" }, __dirname: "C:/app/dist", path,
    readFileSync: () => Buffer.from(""), productIconPath: () => "icon.png", publicState: state, PRODUCT_VERSION: "0.5.37"
  }) as string;
  const environment = new Element(); const progress = new Element();
  let update!: (state: unknown) => void;
  let uninstall: (target: string, locale: string) => Promise<unknown> = async () => state;
  const calls: string[][] = [];
  const api = {
    getState: async () => state, onState: (listener: typeof update) => { update = listener; },
    uninstallEnvironment: (target: string, language: string) => { calls.push([target, language]); return uninstall(target, language); }
  };
  const context = {
    window: { anytimeVibe: api },
    document: {
      querySelector: (selector: string) => selector === "#environment" ? environment : selector === "#engineMaintenanceBox" && html.includes('id="engineMaintenanceBox"') ? progress : null,
      querySelectorAll: () => [], activeElement: null
    },
    localStorage: { getItem: (key: string) => key === "anytimevibe-locale" ? locale : "env", setItem: () => {} },
    console: { error: (error: unknown) => { throw error; } },
    alert: (message: string) => { throw new Error(message); }
  };
  new Script(html.match(/<script>([\s\S]*?)<\/script>/)![1]!).runInNewContext(context);
  await Promise.resolve();
  return { state, environment, progress, calls, update: () => update(state), setUninstall: (value: typeof uninstall) => { uninstall = value; } };
}

describe("desktop environment uninstall controls", () => {
  it("does not label failed or stale cached CLI metadata as latest", async () => {
    const f = await fixture();
    Object.assign(f.state.availableEngines.find((item) => item.engine === "pi")!, {
      latestVersion: "1.0.0", updateAvailable: false,
      versionCheck: { status: "error", checkedAt: 1000, attemptedAt: 2000 }
    });
    f.update();
    expect(f.environment.innerHTML).toContain("检查失败");
    expect(f.environment.innerHTML).toContain("上次成功");
    expect(f.environment.innerHTML).not.toContain("已是最新");
    f.state.availableEngines.find((item) => item.engine === "pi")!.versionCheck!.status = "ok";
    f.update();
    expect(f.environment.innerHTML).toContain("已过期");
    expect(f.environment.innerHTML).not.toContain("已是最新");
  });
  it("disables unverified installations and displays the reason before invoking IPC", async () => {
    const f = await fixture(); f.state.availableEngines.find((item) => item.engine === "pi")!.uninstall = { supported: false, source: "pi-managed", reason: "此来源需手动卸载" }; f.update();
    const button = f.environment.querySelectorAll("button[data-uninstall]").find((item) => item.getAttribute("data-uninstall") === "pi")!;
    expect(button.disabled).toBe(true); expect(f.environment.innerHTML).toContain("此来源需手动卸载");
    button.click(); expect(f.calls).toEqual([]);
  });
  it("does not enable removal when per-engine capability is missing", async () => {
    const f = await fixture(); delete f.state.availableEngines[0]!.uninstall; f.update();
    expect(f.environment.querySelectorAll("button[data-uninstall]")[0]!.disabled).toBe(true);
  });
  it("offers uninstall only for installed engines, never Node.js", async () => {
    const f = await fixture();
    expect(f.environment.querySelectorAll("button[data-uninstall]").map((button) => button.getAttribute("data-uninstall"))).toEqual(["codex", "pi"]);
    expect(f.environment.innerHTML).toContain("安装来源：npm");
  });

  it("passes the selected engine and language through the preload bridge", async () => {
    const f = await fixture("en");
    await f.environment.querySelectorAll("button[data-uninstall]").find((button) => button.getAttribute("data-uninstall") === "pi")!.click();
    expect(f.calls).toEqual([["pi", "en"]]);
  });

  it("disables uninstall for engines with genuine task blockers", async () => {
    const f = await fixture(); f.state.engineManagement.busyEngines = ["pi"]; f.update();
    const button = f.environment.querySelectorAll("button[data-uninstall]").find((item) => item.getAttribute("data-uninstall") === "pi")!;
    expect(button.disabled).toBe(true); button.click(); expect(f.calls).toEqual([]);
  });

  it("shows escaped maintenance progress and prevents overlapping maintenance", async () => {
    const f = await fixture();
    f.state.engineManagement.operation = { action: "uninstall", cliEngine: "pi", phase: "uninstalling", detail: "removing <test>" }; f.update();
    expect(f.progress.innerHTML).toContain("Pi");
    expect(f.progress.innerHTML).toContain("removing &lt;test&gt;");
    expect(f.environment.buttons.every((button) => button.disabled)).toBe(true);
  });

  it("keeps buttons disabled across repaints while a confirmation is pending", async () => {
    const f = await fixture(); let finish!: () => void;
    f.setUninstall(() => new Promise((resolve) => { finish = () => resolve(f.state); }));
    const first = f.environment.querySelectorAll("button[data-uninstall]")[0]!.click();
    await Promise.resolve(); f.update();
    expect(f.environment.buttons.every((button) => button.disabled)).toBe(true);
    f.environment.querySelectorAll("button[data-uninstall]")[0]!.click();
    expect(f.calls).toHaveLength(1);
    finish(); await first; await Promise.resolve();
    expect(f.environment.querySelectorAll("button[data-uninstall]")[0]!.disabled).toBe(false);
  });

  it("uses a dedicated IPC channel without exposing arbitrary commands", async () => {
    const calls: unknown[][] = []; let bridge!: { uninstallEnvironment(target: string, locale: string): Promise<void> };
    const preload = transpileModule(readFileSync(path.resolve("apps/agent/src/preload.ts"), "utf8"), { compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS } }).outputText;
    new Script(preload).runInNewContext({ exports: {}, require: () => ({
      contextBridge: { exposeInMainWorld: (_name: string, value: typeof bridge) => { bridge = value; } },
      ipcRenderer: { invoke: async (...args: unknown[]) => { calls.push(args); } }
    }) });
    await bridge.uninstallEnvironment("pi", "en");
    expect(calls).toEqual([["agent:uninstall-environment", "pi", "en"]]);
  });
});
