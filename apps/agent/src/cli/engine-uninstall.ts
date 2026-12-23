import path from "node:path";
import { promises as fs } from "node:fs";
import type { CliEngine, CliEngineInfo } from "@anytimevibe/protocol";
import type { EngineUpgradeStep, EngineUpgradeTarget } from "./engine-upgrade";
import { resolveNpmEnginePrefix, resolvePiManagedInstallRoot } from "./engine-upgrade";
import { resolveNativeEngineLaunchers, type NativeLauncher, type NativeUninstallOptions } from "./native-engine-uninstall";
export { trashNativeEngineLaunchers } from "./native-engine-uninstall";

export type EngineUninstallCapability = NonNullable<CliEngineInfo["uninstall"]>;
export type EngineUninstallPlan = { capability: EngineUninstallCapability; steps?: EngineUpgradeStep[]; nativeFiles?: NativeLauncher[] };
export type EngineUninstallOptions = NativeUninstallOptions & { npmCommand?: string | undefined; brewCommand?: string | undefined };

const packages: Partial<Record<CliEngine, string>> = {
  codex: "@openai/codex", claude: "@anthropic-ai/claude-code", gemini: "@google/gemini-cli", pi: "@earendil-works/pi-coding-agent"
};

/** Target must first be resolved locally with resolveNpmEnginePrefix ownership verification. */
export function buildEngineUninstallSteps(target: EngineUpgradeTarget): EngineUpgradeStep[] {
  const installation = target.installation;
  const packageName = packages[target.engine];
  if (installation.kind === "brew" && target.engine === "codex" && target.platform === "darwin" && installation.command.trim()) {
    return [{ command: installation.command, args: ["uninstall", "--cask", "codex"] }];
  }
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

/** Read-only inspection: no npm subprocess, model query, or mutation of the install. */
export async function resolveEngineUninstallPlan(options: EngineUninstallOptions): Promise<EngineUninstallPlan> {
  const unsupported = (source: EngineUninstallCapability["source"], reason: string): EngineUninstallPlan => ({ capability: { supported: false, source, reason } });
  try {
    if (!path.isAbsolute(options.binary)) return unsupported("unknown", "尚未确认 CLI 的实际安装路径，请检查引擎后重试。");
    const realBinary = await fs.realpath(options.binary);
    if (!(await fs.stat(realBinary)).isFile()) return unsupported("unknown", "CLI 启动路径不是可验证的文件，请在电脑端检查。");
    if (options.platform === "darwin" && /\/Caskroom\/codex\//i.test(realBinary.replace(/\\/g, "/"))) {
      if (!options.brewCommand) return unsupported("homebrew", "检测到 Homebrew Codex，但未找到 brew；请在电脑端检查。");
      const caskRoot = path.join(path.dirname(path.dirname(options.brewCommand)), "Caskroom", "codex");
      const relative = path.relative(await fs.realpath(caskRoot).catch(() => caskRoot), realBinary);
      if (!path.isAbsolute(options.brewCommand) || path.basename(options.brewCommand) !== "brew" || !relative
        || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return unsupported("homebrew", "CLI 与当前 brew 命令不属于同一个安装前缀，请在电脑端确认 Homebrew 安装来源。");
      }
      return { capability: { supported: true, source: "homebrew" }, steps: buildEngineUninstallSteps({ ...options, installation: { kind: "brew", command: options.brewCommand } }) };
    }
    if (options.engine === "pi" && await resolvePiManagedInstallRoot(options.binary)) {
      return unsupported("pi-managed", "Pi managed 安装暂不支持自动卸载，请在电脑端按官方方式处理；保留配置和历史。");
    }
    const prefix = await resolveNpmEnginePrefix(options.binary, options.engine, "");
    if (prefix) {
      if (!options.npmCommand) return unsupported("npm", "已确认 npm 安装，但未找到 npm 命令，请先修复 Node.js/npm 环境。");
      return { capability: { supported: true, source: "npm" }, steps: buildEngineUninstallSteps({ ...options, installation: { kind: "npm", command: options.npmCommand, prefix } }) };
    }
    const nativeFiles = await resolveNativeEngineLaunchers(options);
    if (nativeFiles?.length) return { capability: { supported: true, source: "native", reason: "仅将已验证的 CLI 启动文件移入系统回收站；可恢复，保留配置、历史和版本缓存。" }, nativeFiles };
    return unsupported("unknown", "此安装的来源或启动文件归属无法安全验证，请在电脑端手动卸载；不会删除配置和历史。");
  } catch { return unsupported("unknown", "无法读取或验证 CLI 安装，请重新检查引擎或在电脑端手动卸载。"); }
}
