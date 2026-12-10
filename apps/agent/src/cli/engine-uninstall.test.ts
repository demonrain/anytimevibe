import { describe, expect, it } from "vitest";
import { buildEngineUninstallSteps } from "./engine-uninstall";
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
    ["claude", "@anthropic-ai/claude-code"], ["pi", "@earendil-works/pi-coding-agent"]
  ] as const)("selects the official %s package rather than trusting remote input", (engine, name) => {
    expect(buildEngineUninstallSteps({ ...target, engine })[0]?.args.at(-1)).toBe(name);
  });
  it.each(["self", "brew", "pi-managed"] as const)("refuses unimplemented %s sources instead of deleting directories", (kind) => {
    const installation = kind === "brew" ? { kind, command: "brew" }
      : kind === "pi-managed" ? { kind, installRoot: "/home/user/.pi" } : { kind };
    expect(() => buildEngineUninstallSteps({ ...target, installation })).toThrow(/手动卸载/);
  });
  it.each(["", "relative-prefix", "C:/", "/"])("rejects unsafe npm prefixes: %s", (prefix) => {
    expect(() => buildEngineUninstallSteps({ ...target, installation: { kind: "npm", command: "npm", prefix } })).toThrow();
  });
  it("does not apply npm removal to unsupported engines", () => {
    expect(() => buildEngineUninstallSteps({ ...target, engine: "antigravity" })).toThrow(/手动卸载/);
  });
});
