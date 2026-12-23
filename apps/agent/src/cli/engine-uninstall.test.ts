import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildEngineUninstallSteps } from "./engine-uninstall";
import * as uninstall from "./engine-uninstall";
import type { EngineUpgradeTarget } from "./engine-upgrade";

const target: EngineUpgradeTarget = { engine: "codex", binary: "C:/npm/codex.cmd", platform: "win32",
  installation: { kind: "npm", command: "C:/node/npm.cmd", prefix: "C:/npm" } };

describe("verified CLI uninstall planner", () => {
  it("uninstalls only the fixed package from its proven npm prefix without lifecycle scripts", () => {
    expect(buildEngineUninstallSteps(target)).toEqual([{ command: "C:/node/npm.cmd", args: [
      "uninstall", "-g", "--ignore-scripts", "--prefix=C:/npm", "@openai/codex"
    ] }]);
  });
  it.each([
    ["claude", "@anthropic-ai/claude-code"], ["pi", "@earendil-works/pi-coding-agent"], ["gemini", "@google/gemini-cli"]
  ] as const)("selects the official %s package rather than trusting remote input", (engine, name) => {
    expect(buildEngineUninstallSteps({ ...target, engine })[0]?.args.at(-1)).toBe(name);
  });
  it.each(["self", "pi-managed"] as const)("does not invent uninstall commands for %s sources", (kind) => {
    const installation = kind === "pi-managed" ? { kind, installRoot: "/home/user/.pi" } : { kind };
    expect(() => buildEngineUninstallSteps({ ...target, installation })).toThrow(/手动卸载/);
  });
  it("uninstalls a verified Homebrew Codex cask without zap or force", () => {
    expect(buildEngineUninstallSteps({ ...target, platform: "darwin",
      installation: { kind: "brew", command: "/opt/homebrew/bin/brew" }
    })).toEqual([{ command: "/opt/homebrew/bin/brew", args: ["uninstall", "--cask", "codex"] }]);
  });
  it.each(["", "relative-prefix", "C:/", "/"])("rejects unsafe npm prefixes: %s", (prefix) => {
    expect(() => buildEngineUninstallSteps({ ...target, installation: { kind: "npm", command: "npm", prefix } })).toThrow();
  });
  it("does not apply npm removal to unsupported engines", () => {
    expect(() => buildEngineUninstallSteps({ ...target, engine: "antigravity" })).toThrow(/手动卸载/);
  });
});

const tempDirs: string[] = [];
afterEach(async () => { for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

describe("installation-aware uninstall capabilities", () => {
  async function npmFixture() {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "av-uninstall-plan-")); tempDirs.push(home);
    const packageDir = path.join(home, "tools", "node_modules", "@google", "gemini-cli");
    await fs.mkdir(packageDir, { recursive: true });
    await fs.writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name: "@google/gemini-cli" }));
    const binary = path.join(home, "tools", "gemini.cmd");
    await fs.writeFile(binary, '@echo off\nnode "%~dp0node_modules\\@google\\gemini-cli\\dist\\index.js" %*');
    return { engine: "gemini" as const, platform: process.platform, home, binary };
  }
  it("recognizes a nondefault npm prefix without asking npm for its current global prefix", async () => {
    const options = await npmFixture();
    const plan = await uninstall.resolveEngineUninstallPlan?.({ ...options, npmCommand: "npm.cmd" });
    expect(plan).toMatchObject({ capability: { source: "npm", supported: true }, steps: [{
      command: "npm.cmd", args: ["uninstall", "-g", "--ignore-scripts", `--prefix=${path.join(options.home, "tools")}`, "@google/gemini-cli"]
    }] });
  });
  it("explains a missing npm executable rather than misclassifying its package as native", async () => {
    const plan = await uninstall.resolveEngineUninstallPlan?.(await npmFixture());
    expect(plan).toMatchObject({ capability: { source: "npm", supported: false, reason: expect.stringMatching(/npm/) } });
    expect(plan?.steps ?? []).toHaveLength(0);
  });
  it("refuses a missing or unverified installation with a displayable reason", async () => {
    const plan = await uninstall.resolveEngineUninstallPlan?.({ engine: "grok", binary: "/unknown/grok", platform: "linux", home: "/home/user" });
    expect(plan).toMatchObject({ capability: { supported: false, source: "unknown", reason: expect.any(String) } });
    expect(plan?.nativeFiles ?? []).toHaveLength(0);
  });
  it("does not uninstall a different Homebrew prefix based only on a Caskroom substring", async () => {
    const options = await npmFixture(); const binary = path.join(options.home, "first-brew", "Caskroom", "codex", "1.0.0", "codex");
    await fs.mkdir(path.dirname(binary), { recursive: true }); await fs.writeFile(binary, "native");
    const plan = await uninstall.resolveEngineUninstallPlan({ ...options, engine: "codex", platform: "darwin", binary, brewCommand: path.join(options.home, "other-brew", "bin", "brew") });
    expect(plan.capability).toMatchObject({ supported: false, source: "homebrew" });
  });
  it("uses Homebrew only when the executable belongs to that brew prefix", async () => {
    const options = await npmFixture(); const binary = path.join(options.home, "homebrew", "Caskroom", "codex", "1.0.0", "codex");
    await fs.mkdir(path.dirname(binary), { recursive: true }); await fs.writeFile(binary, "native");
    const brewCommand = path.join(options.home, "homebrew", "bin", "brew");
    const plan = await uninstall.resolveEngineUninstallPlan({ ...options, engine: "codex", platform: "darwin", binary, brewCommand });
    expect(plan).toMatchObject({ capability: { supported: true, source: "homebrew" }, steps: [{ command: brewCommand, args: ["uninstall", "--cask", "codex"] }] });
  });
});
