import path from "node:path";
import type { CliEngine } from "@anytimevibe/protocol";
import type { EngineUpgradeStep, EngineUpgradeTarget } from "./engine-upgrade";

const packages: Partial<Record<CliEngine, string>> = {
  codex: "@openai/codex", claude: "@anthropic-ai/claude-code", gemini: "@google/gemini-cli", pi: "@earendil-works/pi-coding-agent"
};

/** Target must first be resolved locally with resolveNpmEnginePrefix ownership verification. */
export function buildEngineUninstallSteps(target: EngineUpgradeTarget): EngineUpgradeStep[] {
  const installation = target.installation;
  const packageName = packages[target.engine];
  if (installation.kind !== "npm" || !packageName) {
    throw new Error(`${target.engine} 的当前安装来源暂不支持安全远程卸载，请在电脑端按官方方式手动卸载；配置和历史不会被删除。`);
  }
  const paths = target.platform === "win32" ? path.win32 : path.posix;
  const prefix = installation.prefix.trim();
  if (!installation.command.trim() || !paths.isAbsolute(prefix) || prefix.includes("\0")
    || paths.resolve(prefix) === paths.parse(paths.resolve(prefix)).root) {
    throw new Error("无法验证 CLI 的 npm 安装目录，请在电脑端手动卸载。");
  }
  return [{ command: installation.command, args: ["uninstall", "-g", "--ignore-scripts", `--prefix=${prefix}`, packageName] }];
}
