import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as uninstall from "./engine-uninstall";
import * as native from "./native-engine-uninstall";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });
async function fixture(engine: "claude" | "cursor" | "grok" | "antigravity" = "claude") {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "av-native-uninstall-")); dirs.push(home);
  const localAppData = path.join(home, "AppData", "Local");
  const dir = engine === "claude" ? path.join(home, ".local", "bin")
    : engine === "cursor" ? path.join(localAppData, "cursor-agent")
    : engine === "grok" ? path.join(home, ".grok", "bin") : path.join(localAppData, "agy", "bin");
  const binary = path.join(dir, engine === "cursor" ? "cursor-agent.exe" : engine === "antigravity" ? "agy.exe" : `${engine}.exe`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(binary, Buffer.from(`MZ-native-${engine}`));
  return { engine, home, localAppData, binary, platform: "win32" as const };
}

describe("recoverable verified native CLI uninstall", () => {
  it.each(["claude", "cursor", "grok", "antigravity"] as const)("supports the known per-user %s launcher without deleting data directories", async (engine) => {
    const options = await fixture(engine);
    const history = path.join(options.home, ".history.json"); await fs.writeFile(history, "keep");
    const plan = await uninstall.resolveEngineUninstallPlan?.(options);
    expect(plan).toMatchObject({ capability: { supported: true, source: "native" } });
    expect(plan?.nativeFiles?.map((item) => item.path)).toEqual([options.binary]);
    expect(await fs.readFile(history, "utf8")).toBe("keep");
  });
  it("collects Cursor's byte-identical agent alias but not a different engine's alias", async () => {
    const options = await fixture("cursor");
    const alias = path.join(path.dirname(options.binary), "agent.exe");
    await fs.copyFile(options.binary, alias);
    let plan = await uninstall.resolveEngineUninstallPlan?.(options);
    expect(plan?.nativeFiles?.map((item) => path.basename(item.path)).sort()).toEqual(["agent.exe", "cursor-agent.exe"]);
    await fs.writeFile(alias, "MZ-native-grok");
    plan = await uninstall.resolveEngineUninstallPlan?.(options);
    expect(plan?.nativeFiles?.map((item) => item.path)).toEqual([options.binary]);
  });
  it("refuses a directory disguised as an executable", async () => {
    const options = await fixture(); await fs.unlink(options.binary); await fs.mkdir(options.binary);
    const plan = await uninstall.resolveEngineUninstallPlan?.(options);
    expect(plan).toMatchObject({ capability: { supported: false } });
  });
  it("does not accept an arbitrary custom executable", async () => {
    const options = await fixture();
    const custom = path.join(options.home, "custom", "claude.exe"); await fs.mkdir(path.dirname(custom)); await fs.copyFile(options.binary, custom);
    expect(await uninstall.resolveEngineUninstallPlan?.({ ...options, binary: custom })).toMatchObject({ capability: { supported: false } });
  });
  it("never treats a package-manager tree as a native per-user installation", async () => {
    const options = await fixture(); const home = path.join(options.home, "node_modules", "example");
    const binary = path.join(home, ".local", "bin", "claude.exe"); await fs.mkdir(path.dirname(binary), { recursive: true }); await fs.copyFile(options.binary, binary);
    expect(await uninstall.resolveEngineUninstallPlan({ ...options, home, binary })).toMatchObject({ capability: { supported: false } });
  });
  it("refuses an ancestor junction that redirects a recognized directory into another tree", async () => {
    const options = await fixture(); const otherHome = path.join(options.home, "redirected-home"); await fs.mkdir(otherHome);
    await fs.symlink(path.join(options.home, ".local"), path.join(otherHome, ".local"), process.platform === "win32" ? "junction" : "dir");
    expect(await uninstall.resolveEngineUninstallPlan?.({ ...options, home: otherHome, binary: path.join(otherHome, ".local", "bin", "claude.exe") })).toMatchObject({ capability: { supported: false } });
  });
  it("recycles only planned fixture files and preserves configuration and version caches", async () => {
    const options = await fixture();
    const data = path.join(options.home, ".claude"); await fs.mkdir(data); await fs.writeFile(path.join(data, "history.json"), "keep");
    const versions = path.join(options.home, ".local", "share", "claude", "versions"); await fs.mkdir(versions, { recursive: true }); await fs.writeFile(path.join(versions, "1.0.0"), "cached");
    const plan = await uninstall.resolveEngineUninstallPlan(options);
    const recycle = path.join(options.home, "recycle"); await fs.mkdir(recycle);
    await native.trashNativeEngineLaunchers?.(plan.nativeFiles!, async (file) => { await fs.rename(file, path.join(recycle, path.basename(file))); });
    expect(await fs.readdir(path.dirname(options.binary))).not.toContain("claude.exe");
    expect(await fs.readFile(path.join(recycle, "claude.exe"), "utf8")).toBe("MZ-native-claude");
    expect(await fs.readFile(path.join(data, "history.json"), "utf8")).toBe("keep");
    expect(await fs.readFile(path.join(versions, "1.0.0"), "utf8")).toBe("cached");
  });
  it("refuses a changed file before any recycle operation", async () => {
    const options = await fixture("cursor"); const alias = path.join(path.dirname(options.binary), "agent.exe"); await fs.copyFile(options.binary, alias);
    const plan = await uninstall.resolveEngineUninstallPlan(options);
    await fs.writeFile(alias, "MZ-another-provider");
    const recycled: string[] = [];
    const error = await native.trashNativeEngineLaunchers?.(plan.nativeFiles!, async (file) => { recycled.push(file); }).then(() => undefined, (reason) => reason);
    expect(error?.message).toMatch(/已变化/); expect(recycled).toEqual([]);
  });
  it.skipIf(process.platform === "win32")("supports a macOS Claude version symlink and trashes the link rather than its target", async () => {
    const options = await fixture(); const binary = path.join(path.dirname(options.binary), "claude");
    const release = path.join(options.home, ".local", "share", "claude", "versions", "2.1.0");
    await fs.mkdir(path.dirname(release), { recursive: true }); await fs.writeFile(release, Buffer.from([0xcf, 0xfa, 0xed, 0xfe])); await fs.symlink(release, binary);
    const plan = await uninstall.resolveEngineUninstallPlan({ ...options, platform: "darwin", binary });
    expect(plan.capability).toMatchObject({ supported: true, source: "native" });
    const recycled: string[] = []; await native.trashNativeEngineLaunchers?.(plan.nativeFiles!, async (file) => { recycled.push(file); await fs.unlink(file); });
    expect(recycled).toEqual([binary]); expect(await fs.readFile(release)).toEqual(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
  });
});
