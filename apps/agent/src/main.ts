import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  safeStorage,
  session,
  shell,
  Tray
} from "electron";
import { execFile, spawn } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import WebSocket from "ws";
import { autoUpdater } from "electron-updater";
import {
  agentEventSchema,
  base64ToBytes,
  bytesToBase64,
  clientCommandSchema,
  createEnvelope,
  derivePairingKey,
  encryptPayload,
  generatePairingKeyPair,
  importAesKey,
  openEnvelope,
  pageTranscriptMessagesBefore,
  randomKeyBytes,
  TRANSCRIPT_HISTORY_PAGE_SIZE,
  windowTranscriptMessages,
  type AgentEvent,
  type CliEngine,
  type CliEngineInfo,
  type ClientCommand,
  type ClientUpdateState,
  type EngineOperation,
  type EncryptedEnvelope,
  type PermissionMode,
  type ReasoningEffort,
  type RunInfo,
  type EngineQuota,
  type ContextUsage,
  type Workspace,
  PRODUCT_VERSION,
  mergeContextUsage,
  normalizeContextUsage,
  normalizeSessionContextUsage,
  normalizeTurnContextUsage,
  resolveContextUsageTotals,
  SerialPromiseQueue
} from "@anytimevibe/protocol";
import {
  CodexAdapter,
  CODEX_COMPAT_LABEL,
  CODEX_INSTALL_PACKAGE,
  codexMessageThreadId,
  extractCodexTurnError,
  isCodexCompatibleVersion,
  isTerminalTurnStatus,
  normalizeUnixSeconds,
  threadResumeParams,
  threadStartParams,
  codexPermissionParams,
  codexTurnConfigExtras,
  threadToSnapshot,
  mergeSnapshotUserPrompts
} from "./codex-adapter";
import { clearEngineBinaryCache, detectAvailableEngines, resolveCommandPath, resolveEngineBinary } from "./cli/detect";
import { enrichEnginesWithLatestVersions, clearEngineLatestCache } from "./cli/engine-updates";
import { isUpdateAvailable, normalizeVersionLabel } from "./cli/version-compare";
import { EngineMaintenance, sanitizeEngineMaintenanceDetail } from "./cli/engine-maintenance";
import { buildEngineUpgradeSteps, resolveNpmEnginePrefix, resolvePiManagedInstallRoot } from "./cli/engine-upgrade";
import { resolveEngineUninstallPlan, trashNativeEngineLaunchers } from "./cli/engine-uninstall";
import { DailyUpdateCheck } from "./cli/daily-update-check";
import { buildEngineInstallSteps } from "./cli/engine-install";
import { nodeRuntimeArchiveName, nodeRuntimeAsset, parseNodeRuntimeChecksum } from "./cli/node-runtime-install";
import { execFileWithTreeKill } from "./cli/exec-file-tree-kill";
import { queryEngineQuotas, sanitizeEngineQuota } from "./cli/engine-quota";
import { interruptHeadlessThread, isHeadlessThreadActive, runHeadlessTurn, normalizeSystemErrorText } from "./cli/headless-runner";
import { isCodexModelsManagerNoise } from "./cli/log-noise";
import { importLocalCliSessions, sanitizeTranscriptMessages } from "./cli/import-sessions";
import { discoverEngineCapabilities, clearCodexDebugModelsCache, type EngineCapability } from "./cli/model-catalog";
import { startEngineConfigWatch } from "./cli/engine-config-watch";
import { appendEngineDiffChunk, buildTurnDiff, captureTurnDiffBaseline, clearEngineDiffChunks, extractFileChangeDiff, readGitBranch } from "./cli/task-diff";
import { TaskStore } from "./cli/task-store";
import type { StoredTask } from "./cli/types";
import { CodexThreadRegistry } from "./cli/codex-threads";
import { resolveRevealTarget } from "./cli/reveal";
import { geminiSessionArgs } from "./cli/gemini";
import { normalizeCliEngine, isHeadlessCliEngine, type BackendStreamEvent } from "./cli/types";
import { handoffPermissionArgs, normalizePermissionMode } from "./cli/permission-args";
import { ensureWorkspaceTrusted, ensureWorkspaceTrustedForAllEngines } from "./cli/workspace-trust";
import { assertCodexLocalGatewayReady, readCodexCredentialFingerprint, repairCodexModelProviderConfig, resolveCodexOpenaiBaseUrlForEnv, resolveCodexProviderBaseUrl, sanitizeCodexRelayAuth, syncCodexRelayConfigForTurn } from "./cli/codex-gateway";
import { grantMacFsAccessRoot, isMacTccProtectedPath, canProbePathWithoutPrompt, filterMacLoginPathSegment, safePathExists } from "./cli/macos-fs";
import { collectLocalProxyEnv, mergeProxyIntoEnv, proxyClearShellLines, applyProcessProxyEnv, LOCAL_PROXY_BYPASS_RULES } from "./local-proxy";
import { normalizeWindowsCommandPath, windowsCmdArguments } from "./windows-command";
import { summarizeTaskTitle } from "./cli/task-title";
import { resolveUpdateSources } from "./cli/update-feed";
import { listTaskDirectories, resolveTaskDirectory, taskDirectoryRoots } from "./cli/task-directory";
import { fetchAgentUpdateConfig, type AgentUpdateConfig } from "./cli/update-config";
import { buildEngineMaintenanceNetworkEnv, configureEngineUpdateNetwork, createEngineUpdateOutputRedactor, npmUpdateRegistryCandidates, redactEngineUpdateOutput } from "./cli/update-network";
import { ClientUpdateController, isClientUpdateBusy, type ClientUpdateIntent } from "./client-update";
import { prepareSilentClientUpdate } from "./client-update-installer";
import { boundedUpdateFeed } from "./client-update-provider";

const execFileAsync = promisify(execFile);
const DEFAULT_RELAY_URL = "https://vibe.demonrain.top";

function isErrorLookingSystemText(text: string | undefined): boolean {
  const value = String(text || "").trim();
  if (!value || value.length > 800) return false;
  return /^(错误|任务失败|Error|Failed|失败)[:：\s（(]/i.test(value)
    || /退出码|API Error|未找到.*CLI|无法连接|not logged in|auth/i.test(value);
}

type StoredPairing = {
  id: string;
  code: string;
  secret: string;
  expiresAt: number;
};

/**
 * A push hint that could not be delivered because the relay socket was down when
 * the task completed / needed approval. Persisted so a transient disconnect (sleep,
 * network flap, closed laptop) never permanently loses a completion/approval push.
 */
type PendingPushHint = {
  hint: "approval" | "completed";
  occurredAt: string;
};

type AgentConfig = {
  relayUrl: string;
  agentId: string;
  displayName: string;
  hostId?: string;
  encryptedAgentToken?: string;
  encryptedSyncKey?: string;
  encryptedPrivateKey?: string;
  publicKey?: JsonWebKey;
  pairing?: StoredPairing;
  workspaces: Workspace[];
  workspaceBookmarks?: Record<string, string>;
  /** OS folder consent for per-task directories; independent of the legacy workspace list. */
  directoryBookmarks?: Record<string, string>;
  sequence: number;
  processedCommandIds?: Record<string, number>;
  /** Undelivered push hints, flushed to the relay on reconnect. */
  pendingPushHints?: PendingPushHint[];
  clientUpdateIntent?: ClientUpdateIntent;
  dailyUpdateChecks?: Record<string, number>;
  dailyUpdateVersions?: {
    client?: string;
    engines?: Partial<Record<CliEngine, string>>;
    checks?: Partial<Record<CliEngine, CliEngineInfo["versionCheck"]>>;
  };
};

type PublicState = {
  relayUrl: string;
  displayName: string;
  status: "unconfigured" | "waiting_pairing" | "pairing" | "connecting" | "online" | "offline" | "incompatible";
  detail: string;
  pairingCode?: string | undefined;
  pairingExpiresAt?: number | undefined;
  hostId?: string | undefined;
  codexVersion: string;
  /** Default coding CLI for new tasks. */
  cliEngine: CliEngine;
  availableEngines: CliEngineInfo[];
  engineCapabilities: EngineCapability[];
  engineManagement?: import("@anytimevibe/protocol").EngineManagement;
  workspaces: Workspace[];
  environment: EnvironmentState;
  /** False until first local engine/env probe finishes ? UI shows a loading mask. */
  environmentReady: boolean;
  update: UpdateState;
  clientUpdate?: ClientUpdateState;
  /** Running desktop build (prefer Electron app.getVersion when packaged). */
  agentVersion: string;
  tasks: AgentTask[];
  /** @deprecated Prefer activities + selectedActivityThreadId (kept for older UI paint paths). */
  activity?: ActivityState;
  /** Concurrent remote tasks currently tracked in the agent panel. */
  activities: ActivityState[];
  selectedActivityThreadId?: string;
};

type AgentTask = {
  threadId: string;
  title: string;
  cwd: string;
  status: string;
  updatedAt: number;
  engine?: CliEngine;
  gitBranch?: string;
};

type ActivityState = {
  threadId: string;
  title: string;
  prompt: string;
  status: "processing" | "completed" | "failed" | "interrupted";
  output: string;
  engine?: CliEngine;
  updatedAt: number;
};

type EnvironmentState = {
  platform: "windows" | "macos" | "other";
  nodeInstalled: boolean;
  nodeVersion?: string;
  codexInstalled: boolean;
  codexVersion?: string;
  codexCompatible: boolean;
};

type UpdateState = {
  status: "idle" | "checking" | "available" | "downloading" | "ready" | "error";
  version?: string;
  progress?: number;
  message?: string;
};

let windowRef: BrowserWindow | null = null;
let tray: Tray | null = null;
let config: AgentConfig;
let configPath = "";
let codexCommand = "codex.cmd";
let codexVersion = "unknown";
let engineMaintenanceInstance: EngineMaintenance | null = null;
let clientUpdateController: ClientUpdateController | null = null;
let clientOperations = 0;
let hideWindowForUpdateRestart = process.argv.includes("--client-update-restart");
const initialEnvironment: EnvironmentState = { platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "other", nodeInstalled: false, codexInstalled: false, codexCompatible: false };
let publicState: PublicState = {
  relayUrl: DEFAULT_RELAY_URL,
  displayName: "",
  status: "unconfigured",
  detail: "请先配置中继地址。",
  codexVersion,
  cliEngine: "codex",
  availableEngines: [],
  engineCapabilities: [],
  engineManagement: { supported: true, uninstallSupported: true, busyEngines: [] },
  workspaces: [],
  environment: initialEnvironment,
  environmentReady: false,
  update: { status: "idle" },
  agentVersion: PRODUCT_VERSION,
  tasks: [],
  activities: []
};
const taskStore = new TaskStore();
// All encrypted events share one sequence space. Serialize envelope creation
// and socket writes so concurrent CLI callbacks cannot reorder snapshots/errors.
const publishQueue = new SerialPromiseQueue();

/** Prefer packaged Electron version so UI / updater / host.status never drift from protocol constant. */
function agentAppVersion(): string {
  try {
    if (app?.isPackaged) {
      const v = String(app.getVersion() || "").trim();
      if (v) return v;
    }
  } catch {
    // app may not be ready yet during module init
  }
  return PRODUCT_VERSION;
}

function productIconPath(): string {
  const assetRoot = path.join(__dirname, "..", "assets");
  const packagedAssetRoot = path.join(process.resourcesPath, "assets");
  // macOS does not use .ico application assets. Prefer PNG there so a failed ICO
  // decode never causes the generic fallback icon to be used for the window.
  const assetNames = process.platform === "win32" ? ["icon.ico", "icon.png"] : ["icon.png", "icon.ico"];
  const candidates = assetNames.flatMap((name) => [
    path.join(assetRoot, name),
    path.join(packagedAssetRoot, name)
  ]);
  for (const candidate of candidates) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      // try next
    }
  }
  return path.join(__dirname, "..", "assets", "icon.png");
}

function loadProductIcon() {
  const fromFile = nativeImage.createFromPath(productIconPath());
  if (!fromFile.isEmpty()) return fromFile;
  return nativeImage.createFromDataURL(
    "data:image/svg+xml;base64," +
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="15" fill="#17211b"/><path d="M13 20h38v25H13z" fill="#f2eadb"/><path d="m19 27 7 5-7 6" fill="none" stroke="#e25832" stroke-width="5"/><path d="M31 39h14" stroke="#2d7653" stroke-width="5"/><circle cx="46" cy="24" r="3" fill="#3bab70"/></svg>'
      ).toString("base64")
  );
}

function trayTemplateIconPath(): string {
  const candidates = [
    path.join(__dirname, "..", "assets", "tray-template.png"),
    path.join(process.resourcesPath, "assets", "tray-template.png")
  ];
  for (const candidate of candidates) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      // try the packaged location next
    }
  }
  return candidates[0] ?? path.join(__dirname, "..", "assets", "tray-template.png");
}

/**
 * macOS menu-bar icons must be monochrome template images. The product mark is
 * intentionally separate because a colorful application icon can be invisible
 * when macOS applies template rendering in light or dark menu bars.
 */
function loadTrayIcon() {
  if (process.platform !== "darwin") return loadProductIcon().resize({ width: 16, height: 16 });

  const templateSource = nativeImage.createFromPath(trayTemplateIconPath());
  if (templateSource.isEmpty()) {
    // Keep development builds usable if an incomplete asset folder is present.
    return loadProductIcon().resize({ width: 18, height: 18 });
  }
  const trayIcon = templateSource.resize({ width: 18, height: 18 });
  trayIcon.setTemplateImage(true);
  return trayIcon;
}

function resolvedDisplayName(): string {
  const name = config?.displayName?.trim();
  return name || os.hostname();
}
let socket: WebSocket | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let pairingTimer: NodeJS.Timeout | null = null;
let codex: CodexAdapter | null = null;
let codexStartInFlight: Promise<void> | null = null;
let codexStopInFlight: Promise<void> | null = null;
let codexQuitInFlight: Promise<void> | null = null;
/** Fingerprint of config.toml/auth.json that the running app-server last loaded. */
let codexLoadedCredentialFingerprint: string | null = null;
let syncKey: CryptoKey | null = null;
let quitting = false;
/** True after the independent installer acknowledges readiness and we start quitting. */
let installingUpdate = false;
/** Bumped on every intentional connect(); stale socket handlers ignore events. */
let connectGeneration = 0;
let reconnectAttempt = 0;
/** Permanent auth failures must not flap reconnect forever. */
let reconnectBlockedReason: string | null = null;
const lastProgressAtByThread = new Map<string, number>();

/**
 * Mark a thread as alive right now (epoch SECONDS, matching the web's clock).
 *
 * The web flips a running task to「状态待确认」when this timestamp falls more than
 * 120s behind, so anything that proves the engine is still working must land here.
 * Only threads with a live turn are recorded — a notification arriving after
 * `turn/completed` must not resurrect a finished task.
 */
function noteThreadProgress(threadId: string): void {
  if (!threadId || !activeTurnByThread.has(threadId)) return;
  lastProgressAtByThread.set(threadId, Date.now() / 1000);
}

const usageFlushTimers = new Map<string, NodeJS.Timeout>();
const pendingUsageByThread = new Map<string, ContextUsage>();
const turnUsageByThread = new Map<string, ContextUsage>();
const queuedCommandIds = new Set<string>();
const pendingRequestTypes = new Map<string, "command" | "file" | "permission" | "input" | "plan" | "question" | "elicitation">();

/** Protocol question shape (structured options rendered by web ApprovalCard). */
type ApprovalQuestionOut = { id: string; prompt: string; options: Array<{ id: string; label: string }>; allowMultiple?: boolean };

/**
 * Map Codex `item/tool/requestUserInput` questions into structured options.
 * RequestUserInputQuestion = { header?, question, isOther?, isSecret?, options: [{ label }] }.
 * We answer with the selected option label(s) keyed by question id.
 */
function codexInputQuestionsToApproval(rawQuestions: unknown): {
  questions: ApprovalQuestionOut[];
  optionLabelById: Map<string, string>;
} {
  const questions: ApprovalQuestionOut[] = [];
  const optionLabelById = new Map<string, string>();
  const list = Array.isArray(rawQuestions) ? rawQuestions : [];
  list.forEach((rawQ, qIndex) => {
    if (!rawQ || typeof rawQ !== "object") return;
    const q = rawQ as Record<string, any>;
    const qid = String(q.id ?? q.questionId ?? q.name ?? `q${qIndex}`);
    const promptParts = [q.header, q.question ?? q.prompt ?? q.text].filter((v) => typeof v === "string" && v.trim());
    const prompt = promptParts.join("\n") || `问题 ${qIndex + 1}`;
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options: Array<{ id: string; label: string }> = [];
    rawOptions.forEach((rawOpt: unknown, oIndex: number) => {
      const label =
        typeof rawOpt === "string"
          ? rawOpt
          : String((rawOpt as Record<string, any>)?.label ?? (rawOpt as Record<string, any>)?.value ?? "").trim();
      if (!label) return;
      const oid = `${qid}::opt${oIndex}`;
      options.push({ id: oid, label });
      optionLabelById.set(oid, label);
    });
    // "Other" free-form fallback keeps the picker usable even without preset options.
    if (q.isOther || !options.length) {
      const oid = `${qid}::other`;
      const label = q.isOther ? "其他（自定义）" : "确认";
      options.push({ id: oid, label });
      optionLabelById.set(oid, label);
    }
    questions.push({ id: qid, prompt, options, ...(q.allowMultiple ? { allowMultiple: true } : {}) });
  });
  return { questions, optionLabelById };
}

/**
 * Map an MCP elicitation `requestedSchema` (single/multi-select enum, or object of
 * such properties) into structured questions. Returns per-question metadata used to
 * reconstruct the MCP `content` object when the user answers.
 */
type ElicitationField = {
  questionId: string;
  propertyKey: string;
  multiple: boolean;
  optionValueById: Map<string, string>;
};
function mcpElicitationToApproval(params: Record<string, any>): {
  questions: ApprovalQuestionOut[];
  fields: ElicitationField[];
  message: string;
} {
  const message = String(params.message ?? params.title ?? "需要你的确认").trim();
  const schema = (params.requestedSchema ?? params.schema ?? {}) as Record<string, any>;
  const questions: ApprovalQuestionOut[] = [];
  const fields: ElicitationField[] = [];

  const enumFromSchema = (node: Record<string, any>): { values: string[]; labels: string[] } | null => {
    const values = Array.isArray(node.enum) ? node.enum.map((v: unknown) => String(v)) : [];
    if (!values.length && Array.isArray(node.oneOf)) {
      const vs = node.oneOf.map((o: any) => String(o?.const ?? o?.value ?? o?.title ?? "")).filter(Boolean);
      const ls = node.oneOf.map((o: any) => String(o?.title ?? o?.const ?? o?.value ?? ""));
      if (vs.length) return { values: vs, labels: ls };
    }
    if (!values.length) return null;
    const labels = Array.isArray(node.enumNames) && node.enumNames.length === values.length
      ? node.enumNames.map((v: unknown) => String(v))
      : values;
    return { values, labels };
  };

  const buildQuestion = (
    key: string,
    node: Record<string, any>,
    index: number
  ): boolean => {
    const enumInfo = enumFromSchema(node);
    if (!enumInfo) return false;
    const isArray = String(node.type ?? "").toLowerCase() === "array" || Array.isArray(node.items?.enum);
    const arrEnum = isArray && node.items ? enumFromSchema(node.items as Record<string, any>) : null;
    const info = arrEnum ?? enumInfo;
    const qid = `field${index}:${key}`;
    const optionValueById = new Map<string, string>();
    const options = info.values.map((value, oIndex) => {
      const oid = `${qid}::opt${oIndex}`;
      optionValueById.set(oid, value);
      return { id: oid, label: info.labels[oIndex] || value };
    });
    const prompt = String(node.title ?? node.description ?? key);
    questions.push({ id: qid, prompt, options, ...(isArray ? { allowMultiple: true } : {}) });
    fields.push({ questionId: qid, propertyKey: key, multiple: isArray, optionValueById });
    return true;
  };

  const properties = (schema.properties && typeof schema.properties === "object")
    ? (schema.properties as Record<string, any>)
    : null;
  if (properties) {
    Object.entries(properties).forEach(([key, node], index) => {
      if (node && typeof node === "object") buildQuestion(key, node as Record<string, any>, index);
    });
  } else {
    // Schema itself is a single enum select.
    buildQuestion("value", schema, 0);
  }
  return { questions, fields, message };
}

/** Metadata to translate a web answer back into a Codex/MCP response payload. */
type PendingAnswerMeta =
  | { kind: "input"; optionLabelById: Map<string, string> }
  | { kind: "elicitation"; fields: ElicitationField[] };
const pendingAnswerMeta = new Map<string, PendingAnswerMeta>();
/** Cursor createPlan / askQuestion awaiting Web resolve (print mode → --resume follow-up). */
type PendingCursorApproval = {
  threadId: string;
  turnId: string;
  itemId: string;
  approvalType: "plan" | "question";
  title: string;
  detail: string;
  plan?: import("./cli/types").ApprovalPlan;
  questions?: import("./cli/types").ApprovalQuestion[];
  permissionMode: PermissionMode;
};
const pendingCursorApprovals = new Map<string, PendingCursorApproval>();
const pendingCursorApprovalsByThread = new Map<string, Set<string>>();

function trackCursorApproval(requestId: string, pending: PendingCursorApproval): void {
  pendingCursorApprovals.set(requestId, pending);
  const set = pendingCursorApprovalsByThread.get(pending.threadId) ?? new Set<string>();
  set.add(requestId);
  pendingCursorApprovalsByThread.set(pending.threadId, set);
}

function clearCursorApproval(requestId: string): PendingCursorApproval | undefined {
  const pending = pendingCursorApprovals.get(requestId);
  pendingCursorApprovals.delete(requestId);
  if (pending) {
    const set = pendingCursorApprovalsByThread.get(pending.threadId);
    if (set) {
      set.delete(requestId);
      if (!set.size) pendingCursorApprovalsByThread.delete(pending.threadId);
    }
  }
  return pending;
}

function threadHasPendingCursorApproval(threadId: string): boolean {
  return (pendingCursorApprovalsByThread.get(threadId)?.size ?? 0) > 0;
}

/**
 * Drop every stale Cursor approval for a thread. A headless turn that finishes as
 * completed/failed (not an approval pause) means the CLI already exited — any lingering
 * approval can never be answered, so it must not keep the task "active" forever
 * (front-end would spin "远程主机正在处理" indefinitely).
 */
function clearThreadCursorApprovals(threadId: string): void {
  const set = pendingCursorApprovalsByThread.get(threadId);
  if (!set || !set.size) return;
  for (const requestId of [...set]) {
    pendingCursorApprovals.delete(requestId);
  }
  pendingCursorApprovalsByThread.delete(threadId);
}

function buildCursorApprovalFollowUp(
  pending: PendingCursorApproval,
  decision: "accept" | "decline" | "cancel",
  answers?: Array<{ questionId: string; selectedOptionIds: string[] }>
): string {
  if (pending.approvalType === "plan") {
    if (decision !== "accept") {
      return "用户已拒绝该计划。请停止执行该计划，简要确认已停止，并等待新的指示。";
    }
    const parts = [
      "用户已批准以下计划。请立即按该计划继续执行，不要再次询问确认。",
      pending.plan?.name ? `计划名称：${pending.plan.name}` : "",
      pending.plan?.overview ? `概述：${pending.plan.overview}` : "",
      pending.plan?.plan || pending.detail,
      pending.plan?.todos?.length
        ? `待办：\n${pending.plan.todos.map((t) => `- [${t.status || "pending"}] ${t.content}`).join("\n")}`
        : ""
    ].filter(Boolean);
    return parts.join("\n\n");
  }
  if (decision !== "accept") {
    return "用户跳过了选项提问。请根据已有上下文继续，或在必要时再简要确认关键决策。";
  }
  const lines: string[] = ["用户已选择以下选项，请据此继续执行任务："];
  for (const question of pending.questions || []) {
    const answer = answers?.find((item) => item.questionId === question.id);
    const labels = (answer?.selectedOptionIds || [])
      .map((id) => question.options.find((opt) => opt.id === id)?.label || id)
      .filter(Boolean);
    lines.push(`- ${question.prompt}`);
    lines.push(labels.length ? `  选择：${labels.join("、")}` : "  选择：（未选）");
  }
  if (lines.length === 1 && pending.detail.trim()) {
    lines.push(pending.detail.trim());
  }
  return lines.join("\n");
}
/** threadId -> active turnId for streaming turn.delta to web */
const activeTurnByThread = new Map<string, string>();
const codexThreads = new CodexThreadRegistry();
/** Product-list cleanup only; never tombstone or delete a native subagent session. */
const hiddenCodexSubagentIds = new Set<string>();
const reportedCodexProductTaskConflicts = new Set<string>();
/** Track native lifecycle immediately, even before a new thread's identity is read. */
const activeNativeCodexTurns = new Map<string, string>();
/** Codex callbacks are concurrent; preserve native event order within each thread. */
const codexMessageChains = new Map<string, Promise<void>>();
let codexMessageGeneration = 0;
const pendingCodexRequestOwners = new Map<string, string>();
let subagentCleanupInFlight: Promise<void> | null = null;
/** Per-thread local activity buffers (multi-task concurrent remote runs). */
const activityOutputBuffers = new Map<string, string>();
const activityFlushTimers = new Map<string, NodeJS.Timeout>();
const activityItemsByThread = new Map<string, Map<string, string>>();
/** Pending remote stream chunks: key = threadId\\0itemId */
const remoteDeltaBuffers = new Map<string, string>();
let remoteDeltaFlushTimer: NodeJS.Timeout | null = null;

/**
 * Durable per-thread follow-up queue queue.
 * Web may close the browser after enqueueing a second task while the first still runs;
 * the agent must own the queue so prompts still execute after the active turn ends.
 */
type QueuedTurnStart = {
  commandId: string;
  prompt: string;
  permissionMode?: PermissionMode;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  fast?: boolean;
};
const turnQueueByThread = new Map<string, QueuedTurnStart[]>();
type PendingCodexSteering = {
  queued: QueuedTurnStart;
  interruptedTurnId: string;
  /** A linked stack: the newest priority task must finish before its parent resumes. */
  parent?: PendingCodexSteering;
  interruptedTask?: Omit<QueuedTurnStart, "commandId">;
  phase: "interrupting" | "priorityStarting" | "priority" | "resumingStarting" | "resuming" | "finishing";
  priorityTurnId?: string;
  resumeTurnId?: string;
  /** Intermediate turns share the original baseline; sync Diff only at the final boundary. */
  preserveDiffBaseline?: boolean;
};
/** Top of each task's priority/recovery stack. Stop deletes the entire chain. */
const pendingCodexSteeringByThread = new Map<string, PendingCodexSteering>();
/** Bounded tombstones for native starts that return only after their handover was cancelled. */
const cancelledCodexSteeringTurnIds = new Set<string>();
/** Prevent two steering requests from consuming the same queued item concurrently. */
const queueSteeringInFlight = new Set<string>();
/** Covers the gap between accepting turn.start and activeTurnByThread being set. */
const turnStartingByThread = new Set<string>();
/** Active interactive CLI handoff terminals keyed by product task. */
const externalHandoffCountByThread = new Map<string, number>();
let turnQueueFilePath = "";
const WS_CONNECT_TIMEOUT_MS = 15_000;
const PATH_REFRESH_TIMEOUT_MS = 8_000;

/**
 * Dispose a relay socket without crashing the Electron main process.
 * `ws` emits "WebSocket was closed before the connection was established" when
 * terminate/close runs while CONNECTING; if listeners were cleared first, that
 * becomes an uncaughtException and bricks the tray UI after a while.
 */
function safeDisposeSocket(target: WebSocket | null | undefined): void {
  if (!target) return;
  try {
    target.removeAllListeners();
    // Must re-attach AFTER removeAllListeners — CONNECTING abort emits "error".
    target.on("error", () => undefined);
    if (target.readyState !== WebSocket.CLOSED) {
      target.terminate();
    }
  } catch {
    try {
      target.on("error", () => undefined);
      target.close();
    } catch {
      // ignore
    }
  }
}

function isBenignWsAbortError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || "");
  return /WebSocket was closed before the connection was established/i.test(message);
}

/** In-app diagnostics ring buffer + append-only log file for user troubleshooting. */
type AgentLogLevel = "info" | "warn" | "error";
type AgentLogEntry = {
  id: string;
  ts: string;
  level: AgentLogLevel;
  message: string;
};
const MAX_AGENT_LOGS = 1_000;
const agentLogs: AgentLogEntry[] = [];
let agentLogFilePath = "";

function formatLogExtra(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (value instanceof Error) return value.stack || value.message;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Local wall-clock time with numeric offset, matching the machine timezone in agent.log. */
function formatLocalLogTimestamp(date = new Date()): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function appendAgentLog(level: AgentLogLevel, message: string, extra?: unknown): void {
  const extraText = formatLogExtra(extra);
  const full = (extraText ? `${message} ${extraText}` : message).replace(/\s+/g, " ").trim().slice(0, 4_000);
  if (!full) return;
  const entry: AgentLogEntry = {
    id: crypto.randomUUID(),
    ts: formatLocalLogTimestamp(),
    level,
    message: full
  };
  agentLogs.push(entry);
  while (agentLogs.length > MAX_AGENT_LOGS) agentLogs.shift();
  if (agentLogFilePath) {
    const line = `${entry.ts} [${entry.level}] ${entry.message}\n`;
    void fs.appendFile(agentLogFilePath, line, "utf8").catch(() => undefined);
  }
  if (level === "error") console.error(`[agent] ${entry.message}`);
  else if (level === "warn") console.warn(`[agent] ${entry.message}`);
  // Live push to open log panel (does not go through agent:state to avoid UI thrash).
  if (!quitting && !installingUpdate) {
    try {
      if (isWindowAlive()) windowRef!.webContents.send("agent:log", entry);
    } catch {
      // ignore
    }
  }
}

function logInfo(message: string, extra?: unknown): void {
  appendAgentLog("info", message, extra);
}
function logWarn(message: string, extra?: unknown): void {
  appendAgentLog("warn", message, extra);
}
function threadHasFullAccess(threadId: string): boolean {
  if (!threadId) return false;
  return normalizePermissionMode(taskStore.get(threadId)?.permissionMode) === "full-access";
}

/** Full Access means the user already opted out of per-command prompts. */
function acceptFullAccessApproval(requestId: unknown, threadId: unknown, kind: string): boolean {
  const id = String(threadId ?? "");
  if (requestId === undefined || requestId === null) return false;
  if (typeof requestId !== "string" && typeof requestId !== "number") return false;
  if (!codex || !threadHasFullAccess(id)) return false;
  codex.respond(requestId, { decision: "accept" });
  logInfo("Full Access 已自动允许审批", `thread=${id.slice(0, 8)} kind=${kind}`);
  return true;
}

function logError(message: string, extra?: unknown): void {
  appendAgentLog("error", message, extra);
}

async function initAgentLogFile(userDataDir: string): Promise<void> {
  agentLogFilePath = path.join(userDataDir, "agent.log");
  try {
    await fs.mkdir(userDataDir, { recursive: true });
    // Soft-rotate when file grows large so disk use stays bounded.
    try {
      const stat = await fs.stat(agentLogFilePath);
      if (stat.size > 2 * 1024 * 1024) {
        const bak = `${agentLogFilePath}.1`;
        await fs.rm(bak, { force: true }).catch(() => undefined);
        await fs.rename(agentLogFilePath, bak).catch(() => undefined);
      }
    } catch {
      // first run / missing file
    }
    logInfo(`客户端启动 v${PRODUCT_VERSION}`, `${process.platform} ${os.release()} · ${process.arch}`);
  } catch {
    agentLogFilePath = "";
  }
}

function resolveActivityEngine(threadId: string): CliEngine | undefined {
  return taskStore.get(threadId)?.engine
    || publicState.tasks.find((item) => item.threadId === threadId)?.engine;
}

function isThreadTurnBusy(threadId: string): boolean {
  return turnStartingByThread.has(threadId)
    || activeTurnByThread.has(threadId)
    || isHeadlessThreadActive(threadId);
}

async function persistTurnQueue(): Promise<void> {
  if (!turnQueueFilePath) return;
  const payload: Record<string, QueuedTurnStart[]> = {};
  for (const [threadId, items] of turnQueueByThread) {
    if (items.length > 0) payload[threadId] = items;
  }
  try {
    await fs.mkdir(path.dirname(turnQueueFilePath), { recursive: true });
    await fs.writeFile(turnQueueFilePath, JSON.stringify(payload, null, 2), "utf8");
  } catch {
    // ignore disk errors — in-memory queue still works for the current process
  }
}

async function loadTurnQueue(userDataDir: string): Promise<void> {
  turnQueueFilePath = path.join(userDataDir, "turn-queue.json");
  turnQueueByThread.clear();
  try {
    const raw = JSON.parse(await fs.readFile(turnQueueFilePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return;
    for (const [threadId, items] of Object.entries(raw)) {
      if (!threadId || !Array.isArray(items)) continue;
      const cleaned: QueuedTurnStart[] = [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const prompt = String((item as QueuedTurnStart).prompt ?? "").trim();
        const commandId = String((item as QueuedTurnStart).commandId ?? "").trim() || crypto.randomUUID();
        if (!prompt) continue;
        const entry: QueuedTurnStart = { commandId, prompt };
        const mode = (item as QueuedTurnStart).permissionMode;
        if (
          mode === "read-only"
          || mode === "ask-for-approval"
          || mode === "approve-for-me"
          || mode === "full-access"
          || mode === "inherit"
          || mode === "workspace-write"
        ) {
          entry.permissionMode = mode;
        }
        const model = String((item as QueuedTurnStart).model ?? "").trim();
        if (model) entry.model = model;
        const effort = (item as QueuedTurnStart).reasoningEffort;
        if (
          effort === "low"
          || effort === "medium"
          || effort === "high"
          || effort === "xhigh"
          || effort === "max"
        ) {
          entry.reasoningEffort = effort;
        }
        const fast = (item as QueuedTurnStart).fast;
        if (fast === true || fast === false) entry.fast = fast;
        cleaned.push(entry);
      }
      if (cleaned.length) turnQueueByThread.set(threadId, cleaned);
    }
  } catch {
    // missing or corrupt file — start empty
  }
}

async function publishTurnQueueUpdated(threadId: string): Promise<void> {
  const list = turnQueueByThread.get(threadId) ?? [];
  await publish({
    type: "turn.queue.updated",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    threadId,
    items: list.map((item) => ({ commandId: item.commandId, prompt: item.prompt }))
  }, true).catch(() => undefined);
  scheduleEngineBusyStatus();
}

async function enqueueTurnStart(command: Extract<ClientCommand, { type: "turn.start" }>): Promise<void> {
  const list = turnQueueByThread.get(command.threadId) ?? [];
  const entry: QueuedTurnStart = {
    commandId: command.commandId,
    prompt: command.prompt
  };
  if (command.permissionMode) entry.permissionMode = command.permissionMode;
  if (command.model) entry.model = command.model;
  if (command.reasoningEffort) entry.reasoningEffort = command.reasoningEffort;
  if (command.fast === true || command.fast === false) entry.fast = command.fast;
  list.push(entry);
  turnQueueByThread.set(command.threadId, list);
  await persistTurnQueue();
  logInfo(`线程 ${command.threadId.slice(0, 8)} 忙碌，后续指令已入队`, `queue=${list.length}`);
  updateState({
    detail: `任务「${command.threadId.slice(0, 8)}…」当前忙碌，已排队第 ${list.length} 条后续指令（关闭浏览器后仍会执行）。`
  });
  await publishTurnQueueUpdated(command.threadId);
}

async function clearTurnQueue(threadId: string): Promise<void> {
  if (!turnQueueByThread.has(threadId)) return;
  turnQueueByThread.delete(threadId);
  await persistTurnQueue();
  await publishTurnQueueUpdated(threadId);
}

/** Cancel one pending queue item (by commandId) or the entire waiting queue. */
async function cancelTurnQueue(
  threadId: string,
  commandId?: string
): Promise<{ removed: number; remaining: number }> {
  const list = turnQueueByThread.get(threadId) ?? [];
  if (!list.length) return { removed: 0, remaining: 0 };
  let removed = 0;
  if (commandId) {
    const next = list.filter((item) => {
      if (item.commandId === commandId) {
        removed += 1;
        return false;
      }
      return true;
    });
    if (next.length === 0) turnQueueByThread.delete(threadId);
    else turnQueueByThread.set(threadId, next);
  } else {
    removed = list.length;
    turnQueueByThread.delete(threadId);
  }
  if (removed > 0) {
    await persistTurnQueue();
    await publishTurnQueueUpdated(threadId);
    logInfo(`已取消排队指令`, `thread=${threadId.slice(0, 8)} removed=${removed}`);
  }
  const remaining = turnQueueByThread.get(threadId)?.length ?? 0;
  return { removed, remaining };
}

async function steerCodexTurn(
  threadId: string,
  turnId: string,
  prompt: string,
  commandId: string
): Promise<void> {
  const stored = taskStore.get(threadId);
  const engine = stored?.engine || resolveActivityEngine(threadId);
  if (engine && engine !== "codex") {
    throw new Error("鍙湁 Codex 娲昏穬鍥炲悎鏀寔鐩爣寮曞锛涘叾浠栧紩鎿庤浣跨敤鍙戦€佹垨绛夊緟闃熷垪");
  }
  const activeTurnId = activeTurnByThread.get(threadId);
  if (!activeTurnId) {
    throw new Error("褰撳墠浠诲姟娌℃湁鍙紩瀵肩殑 Codex 娲昏穬鍥炲悎锛岃鏀逛负鍙戦€佹柊鍥炲悎");
  }
  if (activeTurnId !== turnId) {
    throw new Error("鐩爣寮曞宸茶繃鏈燂細褰撳墠鍥炲悎宸插彉鍖栵紝璇峰埛鏂颁换鍔″悗閲嶈瘯");
  }
  await ensureCodex();
  await codex!.request("thread/resume", { threadId });
  if (!publicState.activities.some((item) => item.threadId === threadId && item.status === "processing")) {
    startLocalActivity(threadId, prompt, "杩藉姞杩滅▼鎸囦护", "codex");
  }
  await codex!.request("turn/steer", {
    threadId,
    expectedTurnId: turnId,
    clientUserMessageId: commandId,
    input: [{ type: "text", text: prompt, text_elements: [] }]
  });
  // Persist only after Codex accepts the steering request, so a failed request
  // remains solely in the durable queue instead of looking already executed.
  await appendStoredUserPrompt(threadId, prompt);
  activeTurnByThread.set(threadId, turnId);
  await publish({
    type: "turn.started",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    threadId,
    turnId,
    prompt
  }, true);
  const storedForRunInfo = taskStore.get(threadId);
  await persistAndPublishRunInfo(
    threadId,
    turnId,
    await codexRunInfo(storedForRunInfo?.model, storedForRunInfo?.reasoningEffort, storedForRunInfo?.fast)
  );
}

async function restoreSteeringQueueItem(threadId: string, item: QueuedTurnStart): Promise<void> {
  const list = turnQueueByThread.get(threadId) ?? [];
  if (!list.some((queued) => queued.commandId === item.commandId)) {
    turnQueueByThread.set(threadId, [item, ...list]);
    queuedCommandIds.add(item.commandId);
    await persistTurnQueue();
    await publishTurnQueueUpdated(threadId);
  }
}

/** A product task remains active while one native turn hands over to the next. */
function codexSteeringTransitionTurnId(threadId: string): string | undefined {
  const steering = pendingCodexSteeringByThread.get(threadId);
  if (steering?.phase === "interrupting" || steering?.phase === "priorityStarting") return steering.interruptedTurnId;
  if (steering?.phase === "resumingStarting") return steering.priorityTurnId;
  return undefined;
}

/** Bind before turn.started reaches the web, so a subsequent insertion is safe. */
function bindCodexSteeringTurn(threadId: string, steering: PendingCodexSteering, turnId: string): void {
  if (pendingCodexSteeringByThread.get(threadId) !== steering) return;
  if (steering.phase === "priorityStarting") {
    steering.priorityTurnId = turnId;
    steering.phase = "priority";
  } else if (steering.phase === "resumingStarting") {
    steering.resumeTurnId = turnId;
    steering.phase = "resuming";
    if (steering.parent) {
      // The new native turn represents the parent's suspended work, not a
      // separate priority item. Transfer ownership without a terminal event.
      const parent = steering.parent;
      if (parent.phase === "priority") parent.priorityTurnId = turnId;
      else parent.resumeTurnId = turnId;
      pendingCodexSteeringByThread.set(threadId, parent);
    }
  }
}

async function startCodexSteeringFollowUp(threadId: string, steering: PendingCodexSteering): Promise<void> {
  if (pendingCodexSteeringByThread.get(threadId) !== steering) return;
  const queued = steering.queued;
  steering.phase = "priorityStarting";
  queuedCommandIds.delete(queued.commandId);
  const queuedCommand: ClientCommand = {
    type: "turn.start",
    commandId: queued.commandId,
    threadId,
    prompt: queued.prompt,
    ...(queued.permissionMode ? { permissionMode: queued.permissionMode } : {}),
    ...(queued.model ? { model: queued.model } : {}),
    ...(queued.reasoningEffort ? { reasoningEffort: queued.reasoningEffort } : {}),
    ...(queued.fast === true || queued.fast === false ? { fast: queued.fast } : {})
  };
  turnStartingByThread.delete(threadId);
  await handleCommandImpl(queuedCommand, steering);
  if (pendingCodexSteeringByThread.get(threadId) !== steering) return;
  const priorityTurnId = activeTurnByThread.get(threadId);
  if (!priorityTurnId) throw new Error("插队任务未能启动");
  bindCodexSteeringTurn(threadId, steering, priorityTurnId);
}

async function resumeCodexOriginalTask(threadId: string, steering: PendingCodexSteering): Promise<void> {
  if (pendingCodexSteeringByThread.get(threadId) !== steering) return;
  steering.phase = "resumingStarting";
  const target = steering.interruptedTask;
  const stored = taskStore.get(threadId);
  if (stored && target) {
    // A priority turn may have changed these values. Restore even absent values
    // so its model/effort/fast setting cannot leak into the suspended task.
    if (target.permissionMode) stored.permissionMode = target.permissionMode;
    else delete stored.permissionMode;
    if (target.model) stored.model = target.model;
    else delete stored.model;
    if (target.reasoningEffort) stored.reasoningEffort = target.reasoningEffort;
    else delete stored.reasoningEffort;
    if (target.fast !== undefined) stored.fast = target.fast;
    else delete stored.fast;
    await taskStore.upsert(stored);
    if (pendingCodexSteeringByThread.get(threadId) !== steering) return;
  }
  const resumeCommand: ClientCommand = {
    type: "turn.start",
    commandId: crypto.randomUUID(),
    threadId,
    // Identify this layer explicitly; a generic 'original task' is ambiguous
    // after several nested interruptions. The native thread keeps all history.
    prompt: "Continue the original task from before the priority task. Review the previous context and finish any remaining work without repeating completed work."
      + (target?.prompt ? "\n\nResume ONLY this suspended request (not any outer suspended task):\n" + JSON.stringify(target.prompt)
        + "\nOther suspended tasks will be resumed separately." : ""),
    ...(target?.permissionMode ? { permissionMode: target.permissionMode } : {}),
    ...(target?.model ? { model: target.model } : {}),
    ...(target?.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
    ...(target?.fast !== undefined ? { fast: target.fast } : {})
  };
  turnStartingByThread.delete(threadId);
  await handleCommandImpl(resumeCommand, steering);
  if (pendingCodexSteeringByThread.get(threadId) !== steering) return;
  const resumeTurnId = activeTurnByThread.get(threadId);
  if (!resumeTurnId) throw new Error("原任务恢复回合未能启动");
  bindCodexSteeringTurn(threadId, steering, resumeTurnId);
}

// ── Deleted task tombstones (skip on future sync/import) ─────────────────
let deletedThreadsFilePath = "";
const deletedThreadIds = new Set<string>();

async function loadDeletedThreads(userDataDir: string): Promise<void> {
  deletedThreadsFilePath = path.join(userDataDir, "deleted-threads.json");
  deletedThreadIds.clear();
  try {
    const raw = JSON.parse(await fs.readFile(deletedThreadsFilePath, "utf8")) as { ids?: string[] };
    for (const id of raw.ids || []) {
      if (typeof id === "string" && id.trim()) deletedThreadIds.add(id.trim());
    }
  } catch {
    // missing
  }
}

async function persistDeletedThreads(): Promise<void> {
  if (!deletedThreadsFilePath) return;
  try {
    await fs.mkdir(path.dirname(deletedThreadsFilePath), { recursive: true });
    // Cap tombstone list to avoid unbounded growth.
    const ids = [...deletedThreadIds].slice(-2_000);
    deletedThreadIds.clear();
    for (const id of ids) deletedThreadIds.add(id);
    await fs.writeFile(deletedThreadsFilePath, JSON.stringify({ ids }, null, 2), "utf8");
  } catch {
    // ignore
  }
}

function isThreadDeleted(threadId: string): boolean {
  return deletedThreadIds.has(threadId);
}

async function deleteLocalThread(threadId: string): Promise<void> {
  deletedThreadIds.add(threadId);
  // Also tombstone provider session id so re-import of the same native session is blocked.
  const stored = taskStore.get(threadId);
  if (stored?.providerSessionId) deletedThreadIds.add(stored.providerSessionId);
  await persistDeletedThreads();
  await clearTurnQueue(threadId);
  await taskStore.remove(threadId);
  updateState({
    tasks: publicState.tasks.filter((item) => item.threadId !== threadId)
  });
  activityOutputBuffers.delete(threadId);
  activityItemsByThread.delete(threadId);
  activeTurnByThread.delete(threadId);
  pendingCodexSteeringByThread.delete(threadId);
  turnStartingByThread.delete(threadId);
  await publish({
    type: "thread.deleted",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    threadId
  }, true);
  logInfo(`已删除本地任务`, threadId.slice(0, 8));
}

/** Drop Temp/empty Cursor/Grok imports and publish deletions so Web list stays clean. */
async function pruneJunkCliImports(junkIds: string[]): Promise<void> {
  for (const threadId of junkIds) {
    if (!threadId || isThreadDeleted(threadId)) continue;
    if (isProtectedFromCliImportCleanup(threadId)) continue;
    try {
      await deleteLocalThread(threadId);
    } catch {
      // ignore single prune failure
    }
  }
}

/**
 * Drop native CLI imports outside the per-engine recent window.
 * Do not tombstone — they may re-enter the window on a later sync.
 */
async function evictStaleNativeCliImports(threadIds: string[]): Promise<void> {
  for (const threadId of threadIds) {
    if (!threadId || isThreadDeleted(threadId)) continue;
    if (isProtectedFromCliImportCleanup(threadId)) continue;
    try {
      await taskStore.remove(threadId);
      updateState({
        tasks: publicState.tasks.filter((item) => item.threadId !== threadId)
      });
      await publish({
        type: "thread.deleted",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        threadId
      }, true);
    } catch {
      // ignore single eviction failure
    }
  }
}

async function pruneImportedCliSessions(imported: {
  junkCursorIds?: string[];
  junkGrokIds?: string[];
  junkAgyIds?: string[];
  staleNativeIds?: string[];
}): Promise<void> {
  await pruneJunkCliImports([
    ...(imported.junkCursorIds || []),
    ...(imported.junkGrokIds || []),
    ...(imported.junkAgyIds || [])
  ]);
  await evictStaleNativeCliImports(imported.staleNativeIds || []);
}

function scheduleDrainTurnQueue(threadId: string): void {
  setImmediate(() => {
    void drainTurnQueue(threadId).catch(handleError);
  });
}

async function drainTurnQueue(threadId: string): Promise<void> {
  if (clientUpdateController?.applying) return;
  if (isThreadTurnBusy(threadId) || pendingCodexSteeringByThread.has(threadId)) return;
  const engine = resolveActivityEngine(threadId) || "codex";
  if (engineMaintenanceInstance?.isUpdating(engine)) return;
  if (isThreadDeleted(threadId)) {
    await clearTurnQueue(threadId);
    return;
  }
  const list = turnQueueByThread.get(threadId);
  if (!list?.length) return;
  // Reserve before removing the last queue marker: persistence/publishing may
  // yield before handleCommandImpl registers the native task's own reservation.
  const release = getEngineMaintenance().reserveRun(engine);
  try {
    const next = list.shift()!;
    if (list.length === 0) turnQueueByThread.delete(threadId);
    else turnQueueByThread.set(threadId, list);
    await persistTurnQueue();
    await publishTurnQueueUpdated(threadId);
    logInfo(`执行排队指令`, `thread=${threadId.slice(0, 8)} remaining=${list.length}`);
    const queuedCommand: ClientCommand = {
      type: "turn.start",
      commandId: next.commandId,
      threadId,
      prompt: next.prompt,
      ...(next.permissionMode ? { permissionMode: next.permissionMode } : {}),
      ...(next.model ? { model: next.model } : {}),
      ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {}),
      ...(next.fast === true || next.fast === false ? { fast: next.fast } : {})
    };
    queuedCommandIds.delete(next.commandId);
    try {
      await handleCommandImpl(queuedCommand);
      await publishCommandStatus(queuedCommand, "completed");
    } catch (error) {
      await publishCommandStatus(queuedCommand, "failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  } finally {
    release();
  }
}

function scheduleDrainAllTurnQueues(): void {
  for (const threadId of turnQueueByThread.keys()) {
    scheduleDrainTurnQueue(threadId);
  }
}

/** Re-broadcast durable queue snapshots so web clients that missed updates (e.g. switched
 * conversations / reconnected) do not keep showing finished waiting items. */
async function publishAllTurnQueues(): Promise<void> {
  const threadIds = [...turnQueueByThread.keys()];
  for (const threadId of threadIds) {
    await publishTurnQueueUpdated(threadId);
  }
}

/** Bound PATH refresh so a hung shell never blocks relay reconnect forever. */
async function applyLoginPathToProcessBounded(): Promise<void> {
  try {
    await Promise.race([
      applyLoginPathToProcess(),
      new Promise<void>((resolve) => setTimeout(resolve, PATH_REFRESH_TIMEOUT_MS))
    ]);
  } catch {
    // ignore
  }
}

function syncActivitiesState(nextActivities: ActivityState[], selectedThreadId?: string): void {
  const selected = selectedThreadId
    ?? publicState.selectedActivityThreadId
    ?? nextActivities.find((item) => item.status === "processing")?.threadId
    ?? nextActivities[0]?.threadId;
  const selectedActivity = nextActivities.find((item) => item.threadId === selected);
  const next: PublicState = {
    ...publicState,
    activities: nextActivities,
    relayUrl: config?.relayUrl ?? publicState.relayUrl,
    displayName: config ? resolvedDisplayName() : publicState.displayName,
    codexVersion,
    workspaces: config?.workspaces ?? publicState.workspaces,
    agentVersion: agentAppVersion()
  };
  if (selected) next.selectedActivityThreadId = selected;
  else delete next.selectedActivityThreadId;
  if (selectedActivity) next.activity = selectedActivity;
  else delete next.activity;
  publicState = next;
  if (quitting || installingUpdate) return;
  try {
    if (isWindowAlive()) windowRef!.webContents.send("agent:state", publicState);
  } catch {
    // ignore
  }
  try {
    rebuildTray();
  } catch {
    // ignore
  }
}

async function appendStoredUserPrompt(threadId: string, prompt: string): Promise<void> {
  const text = String(prompt || "").trim();
  if (!text) return;
  const stored = taskStore.get(threadId);
  if (!stored) return;
  const already = stored.messages.some((message) => message.role === "user" && message.text.trim() === text);
  let changed = false;
  if (!stored.managedByAnytimeVibe) {
    stored.managedByAnytimeVibe = true;
    changed = true;
  }
  if (!already) {
    stored.messages.push({ id: crypto.randomUUID(), role: "user", text });
    changed = true;
  }
  if (!changed) return;
  stored.updatedAt = Date.now() / 1000;
  await taskStore.upsert(stored);
}

function isAnytimeVibeManagedTask(task?: StoredTask): boolean {
  // permissionMode identifies product tasks written by older client versions.
  return task?.managedByAnytimeVibe === true || Boolean(task?.permissionMode);
}

function isProtectedFromCliImportCleanup(threadId: string): boolean {
  const stored = taskStore.get(threadId)
    || taskStore.findByProviderSession(threadId)
    || taskStore.findByProviderSession(threadId, "codex");
  const taskId = stored?.threadId || threadId;
  return isAnytimeVibeManagedTask(stored)
    || isInProgressStoredStatus(stored?.status)
    || isThreadTurnBusy(taskId)
    || externalHandoffCountByThread.has(taskId);
}

function isHiddenCodexSubagentTask(nativeThreadId: string, task?: StoredTask): boolean {
  if (!codexThreads.isSubagent(nativeThreadId)) return false;
  const productTask = task
    || taskStore.get(nativeThreadId)
    || taskStore.findByProviderSession(nativeThreadId, "codex");
  return !isAnytimeVibeManagedTask(productTask);
}

function startLocalActivity(threadId: string, prompt: string, title = "远程任务", engine?: CliEngine): void {
  activityOutputBuffers.set(threadId, "");
  activityItemsByThread.set(threadId, new Map());
  const existingTimer = activityFlushTimers.get(threadId);
  if (existingTimer) clearTimeout(existingTimer);
  activityFlushTimers.delete(threadId);
  const now = Date.now() / 1000;
  const resolvedEngine = engine || resolveActivityEngine(threadId);
  const entry: ActivityState = {
    threadId,
    title,
    prompt,
    status: "processing",
    output: "",
    updatedAt: now,
    ...(resolvedEngine ? { engine: resolvedEngine } : {})
  };
  const next = [
    entry,
    ...publicState.activities.filter((item) => item.threadId !== threadId)
  ].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12);
  syncActivitiesState(next, threadId);
  // Bump task list so the active thread rises to the top by last activity.
  touchAgentTask(threadId, { title, status: "active", ...(resolvedEngine ? { engine: resolvedEngine } : {}) });
}

function appendLocalActivityStage(threadId: string, text: string): void {
  if (!text.trim()) return;
  const buf = activityOutputBuffers.get(threadId) ?? "";
  const current = publicState.activities.find((item) => item.threadId === threadId)?.output ?? "";
  appendLocalActivity(threadId, `${buf || current ? "\n\n" : ""}${text.trim()}`);
}

function touchAgentTask(threadId: string, patch: Partial<AgentTask> = {}): void {
  if (isHiddenCodexSubagentTask(threadId)) return;
  const now = Date.now() / 1000;
  const existing = publicState.tasks.find((item) => item.threadId === threadId);
  const stored = taskStore.get(threadId);
  const engine = patch.engine || existing?.engine || stored?.engine;
  const gitBranch = "gitBranch" in patch ? patch.gitBranch : (stored?.gitBranch || existing?.gitBranch);
  const task: AgentTask = {
    threadId,
    title: patch.title || existing?.title || stored?.title || "远程任务",
    cwd: preferTaskCwd(patch.cwd, existing?.cwd, stored?.cwd),
    status: patch.status || existing?.status || stored?.status || "active",
    updatedAt: now,
    ...(engine ? { engine } : {}),
    ...(gitBranch ? { gitBranch } : {})
  };
  updateState({
    tasks: [task, ...publicState.tasks.filter((item) => item.threadId !== threadId)]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, 200)
  });
}

function activityItemKey(params: Record<string, any>): string {
  return String(params.item?.id ?? params.itemId ?? "");
}

function activityItemLabel(item: Record<string, any>): string | null {
  if (item.type === "agentMessage") return "Codex 回复";
  if (item.type === "commandExecution") return `执行命令\n${String(item.command ?? "").trim()}`;
  if (item.type === "fileChange") {
    const paths = (item.changes ?? []).map((change: Record<string, any>) => change.path).filter(Boolean).join("\n");
    return `修改文件${paths ? `\n${paths}` : ""}`;
  }
  if (item.type === "mcpToolCall") return `调用工具\n${String(item.tool ?? item.name ?? "")}`;
  if (item.type === "webSearch") return `搜索资料\n${String(item.query ?? "")}`;
  if (item.type === "reasoning") return "思考中";
  return null;
}

function activityItemResult(item: Record<string, any>): string {
  if (item.type === "agentMessage") return "";
  if (item.type === "commandExecution") {
    const output = String(item.aggregatedOutput ?? item.output ?? item.stdout ?? "").trim();
    return output ? `命令输出\n${output}` : `命令${item.status ? ` ${item.status}` : "已完成"}`;
  }
  if (item.type === "fileChange") return `文件修改${item.status ? ` ${item.status}` : "已完成"}`;
  if (item.type === "mcpToolCall") return `工具调用${item.status ? ` ${item.status}` : "已完成"}`;
  if (item.type === "webSearch") return "搜索完成";
  return "";
}

function appendLocalActivity(threadId: string, delta: string): void {
  if (!publicState.activities.some((item) => item.threadId === threadId)) return;
  activityOutputBuffers.set(threadId, (activityOutputBuffers.get(threadId) ?? "") + delta);
  if (activityFlushTimers.has(threadId)) return;
  const timer = setTimeout(() => {
    activityFlushTimers.delete(threadId);
    const activity = publicState.activities.find((item) => item.threadId === threadId);
    if (!activity) return;
    const chunk = activityOutputBuffers.get(threadId) ?? "";
    activityOutputBuffers.set(threadId, "");
    const output = (activity.output + chunk).slice(-100_000);
    const next = publicState.activities.map((item) =>
      item.threadId === threadId
        ? { ...item, output, updatedAt: Date.now() / 1000 }
        : item
    ).sort((a, b) => b.updatedAt - a.updatedAt);
    syncActivitiesState(next, publicState.selectedActivityThreadId);
  }, 50);
  activityFlushTimers.set(threadId, timer);
}

function finishLocalActivity(threadId: string, status: string): void {
  const activity = publicState.activities.find((item) => item.threadId === threadId);
  if (!activity) return;
  const chunk = activityOutputBuffers.get(threadId) ?? "";
  activityOutputBuffers.set(threadId, "");
  const timer = activityFlushTimers.get(threadId);
  if (timer) clearTimeout(timer);
  activityFlushTimers.delete(threadId);
  const normalized = status.toLowerCase();
  const finalStatus: ActivityState["status"] = normalized.includes("interrupt")
    ? "interrupted"
    : normalized.includes("fail")
      ? "failed"
      : "completed";
  const now = Date.now() / 1000;
  const next = publicState.activities.map((item) =>
    item.threadId === threadId
      ? { ...item, output: (item.output + chunk).slice(-100_000), status: finalStatus, updatedAt: now }
      : item
  ).sort((a, b) => b.updatedAt - a.updatedAt);
  syncActivitiesState(next, publicState.selectedActivityThreadId);
  touchAgentTask(threadId, { status: finalStatus });
}

function queueRemoteDelta(threadId: string, itemId: string, delta: string): void {
  if (!delta || !threadId || !itemId) return;
  if (!activeTurnByThread.has(threadId)) return;
  // Any streamed output is proof the turn is alive. Recording it here rather than
  // at each call site is what keeps a new streaming path from silently reviving
  // the「状态待确认」bug: Codex previously refreshed progress only on token-usage
  // notifications, so a long assistant message, command output, or reasoning
  // block with no usage sample for 120s looked stalled to the web.
  noteThreadProgress(threadId);
  const key = `${threadId}\0${itemId}`;
  remoteDeltaBuffers.set(key, (remoteDeltaBuffers.get(key) ?? "") + delta);
  if (remoteDeltaFlushTimer) return;
  remoteDeltaFlushTimer = setTimeout(() => {
    remoteDeltaFlushTimer = null;
    void flushRemoteDeltas();
  }, 60);
}

async function flushRemoteDeltas(): Promise<void> {
  if (!remoteDeltaBuffers.size) return;
  const pending = [...remoteDeltaBuffers.entries()];
  remoteDeltaBuffers.clear();
  for (const [key, delta] of pending) {
    if (!delta) continue;
    const sep = key.indexOf("\0");
    const threadId = key.slice(0, sep);
    const itemId = key.slice(sep + 1);
    const turnId = activeTurnByThread.get(threadId);
    if (!turnId) continue;
    try {
      // Live stream — do not persist every chunk to the relay DB.
      await publish({
        type: "turn.delta",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        threadId,
        turnId,
        itemId,
        delta
      }, false);
    } catch (error) {
      handleError(error);
    }
  }
}

function encryptSecret(value: string): string {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("系统安全存储当前不可用");
  return safeStorage.encryptString(value).toString("base64");
}

function decryptSecret(value: string): string {
  return safeStorage.decryptString(Buffer.from(value, "base64"));
}

let configWriteQueue: Promise<void> = Promise.resolve();
function saveConfig(): Promise<void> {
  const destination = configPath;
  const snapshot = JSON.stringify(config, null, 2);
  // An interrupted upgrade must never leave a truncated pairing/configuration file.
  const write = configWriteQueue.then(async () => {
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const temporary = `${destination}.tmp`;
    await fs.writeFile(temporary, snapshot, "utf8");
    await fs.rename(temporary, destination);
  });
  configWriteQueue = write.catch(() => undefined);
  return write;
}

function isWindowAlive(): boolean {
  return Boolean(windowRef && !windowRef.isDestroyed() && !windowRef.webContents.isDestroyed());
}

/** Keep status-card detail short so npm dumps cannot collapse the rest of the UI. */
function summarizeUiStatusDetail(detail: string, maxLen = 480): string {
  const trimmed = String(detail || "").replace(/\r/g, "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxLen) return trimmed;

  const lines = trimmed.split("\n").map((line) => line.trim()).filter(Boolean);
  const interesting = lines.filter((line) => !/^npm WARN\b/i.test(line) && !/^npm notice\b/i.test(line));
  const pick = interesting.length ? interesting : lines;
  const head = pick[0] || trimmed.slice(0, 120);
  const tailLines = pick.slice(-4);
  const tail = tailLines.join("\n");
  let summary = head;
  if (tail && tail !== head) summary = `${head}\n…\n${tail}`;
  if (summary.length > maxLen) {
    summary = `${summary.slice(0, Math.max(0, maxLen - 24)).trimEnd()}…`;
  }
  return `${summary}\n（完整输出见顶部「日志」）`;
}

function updateState(patch: Partial<PublicState>): void {
  const nextPatch = { ...patch };
  if (typeof nextPatch.detail === "string") {
    nextPatch.detail = summarizeUiStatusDetail(nextPatch.detail);
  }
  publicState = {
    ...publicState,
    ...nextPatch,
    relayUrl: config?.relayUrl ?? publicState.relayUrl,
    displayName: config ? resolvedDisplayName() : publicState.displayName,
    codexVersion,
    agentVersion: nextPatch.agentVersion ?? agentAppVersion(),
    workspaces: config?.workspaces ?? publicState.workspaces
  };
  if (patch.update && clientUpdateController) {
    void clientUpdateController.observe(patch.update).catch((error) => logWarn("更新状态同步失败", String(error)));
  }
  // During quit/update the BrowserWindow/Tray may already be destroyed; never touch them.
  if (quitting || installingUpdate) return;
  if (!isWindowAlive()) {
    try { rebuildTray(); } catch { /* tray may already be destroyed */ }
    return;
  }
  try {
    const snapshot = JSON.parse(JSON.stringify(publicState)) as PublicState;
    windowRef!.webContents.send("agent:state", snapshot);
  } catch (error) {
    logWarn("界面状态发送失败", error instanceof Error ? error.message : String(error));
  }
  if (publicState.environmentReady) {
    void windowRef!.webContents.executeJavaScript(
      "var m=document.getElementById('bootMask');if(m)m.classList.add('hidden');",
      true
    ).catch(() => undefined);
  }
  try {
    rebuildTray();
  } catch {
    // Tray may already be destroyed during shutdown.
  }
}

function rebuildTray(): void {
  if (!tray || quitting || installingUpdate) return;
  if (typeof (tray as Tray & { isDestroyed?: () => boolean }).isDestroyed === "function"
    && (tray as Tray & { isDestroyed: () => boolean }).isDestroyed()) {
    return;
  }
  tray.setToolTip(`${resolvedDisplayName()} · ${publicState.status}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `状态：${publicState.status}`, enabled: false },
    { label: `名称：${resolvedDisplayName()}`, enabled: false },
    { label: "打开控制面板", click: () => showWindow() },
    { label: "重新连接", click: () => connect().catch(handleError) },
    { type: "separator" },
    { label: "退出", click: () => app.quit() }
  ]));
}

function showWindow(): void {
  if (!isWindowAlive()) {
    try {
      if (windowRef && !windowRef.isDestroyed()) windowRef.destroy();
    } catch {
      // ignore
    }
    windowRef = null;
    createWindow();
  }
  try {
    if (windowRef?.isMinimized()) windowRef.restore();
    windowRef?.show();
    windowRef?.focus();
    if (process.platform === "darwin") app.dock?.show();
  } catch (error) {
    logWarn("打开主界面失败，正在重建窗口", error instanceof Error ? error.message : String(error));
    try {
      if (windowRef && !windowRef.isDestroyed()) windowRef.destroy();
    } catch {
      // ignore
    }
    windowRef = null;
    try {
      createWindow();
      const recreatedWindow = windowRef as BrowserWindow | null;
      recreatedWindow?.show();
      recreatedWindow?.focus();
    } catch (recreateError) {
      logError("重建主界面失败", recreateError instanceof Error ? recreateError.message : String(recreateError));
    }
  }
}

function createWindow(): void {
  const icon = loadProductIcon();
  windowRef = new BrowserWindow({
    width: 460,
    height: 680,
    minWidth: 400,
    minHeight: 520,
    resizable: true,
    maximizable: false,
    // Transparent frameless shell — chrome is drawn by the renderer.
    // Windows paints a gray rectangular OS shadow around transparent windows; keep hasShadow off.
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    title: "随码",
    show: !hideWindowForUpdateRestart,
    autoHideMenuBar: true,
    icon,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  if (process.platform === "win32") windowRef.setIcon(icon);
  windowRef.setMenuBarVisibility(false);
  windowRef.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(rendererHtml())}`);
  windowRef.webContents.on("did-finish-load", () => {
    // Push latest state after the page boots (covers races with first getState).
    try {
      if (windowRef && !windowRef.isDestroyed() && !windowRef.webContents.isDestroyed()) {
        windowRef.webContents.send("agent:state", publicState);
      }
    } catch {
      // ignore
    }
  });
  windowRef.webContents.on("console-message", (_event, level, message, line) => {
    const details = level && typeof level === "object" ? level as { message?: string; level?: string | number; lineNumber?: number } : null;
    const text = details ? String(details.message || "") : String(message || "");
    const severity = details ? details.level : level;
    const lineNo = details?.lineNumber ?? line;
    const isError = severity === "error" || severity === "warning" || (typeof severity === "number" && severity >= 2);
    if (!isError || !text) return;
    const where = lineNo ? `:${lineNo}` : "";
    logWarn("界面脚本", `${text.slice(0, 400)}${where}`);
  });
  windowRef.webContents.on("render-process-gone", (_event, details) => {
    logError("渲染进程退出", `${details.reason || "unknown"} · exit=${details.exitCode ?? "?"}`);
    windowRef = null;
    if (!quitting && !installingUpdate) {
      setTimeout(() => {
        if (!quitting && !installingUpdate && !isWindowAlive()) {
          try {
            createWindow();
            windowRef?.hide();
          } catch (error) {
            logError("渲染进程退出后重建窗口失败", error instanceof Error ? error.message : String(error));
          }
        }
      }, 300);
    }
  });
  windowRef.on("unresponsive", () => {
    logWarn("主界面无响应", "可尝试从托盘重新打开");
  });
  windowRef.on("closed", () => {
    windowRef = null;
  });
  windowRef.on("close", (event) => {
    // When quitting for update/install, allow the window to close so quitAndInstall can proceed.
    if (!quitting) {
      event.preventDefault();
      windowRef?.hide();
    }
  });
}

function rendererHtml(): string {
  const platformLabel = process.platform === "darwin" ? "MACOS" : "WINDOWS";
  const iconDataUrl = (() => {
    try {
      return `data:image/png;base64,${readFileSync(productIconPath()).toString("base64")}`;
    } catch {
      return "";
    }
  })();
  // Snapshot state into the page so UI never depends solely on first IPC round-trip.
  const initialStateJson = JSON.stringify(publicState).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  const vendorLogo = (name: string): string => {
    const bases = [
      path.join(__dirname, "..", "assets", "vendors"),
      path.join(process.resourcesPath, "assets", "vendors")
    ];
    for (const dir of bases) {
      try {
        const png = path.join(dir, `${name}.png`);
        return `data:image/png;base64,${readFileSync(png).toString("base64")}`;
      } catch {
        // try svg
      }
      try {
        const svg = readFileSync(path.join(dir, `${name}.svg`), "utf8");
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      } catch {
        // try next dir
      }
    }
    return "";
  };
  const logoMapJson = JSON.stringify({
    codex: vendorLogo("codex"),
    claude: vendorLogo("claude"),
    grok: vendorLogo("grok"),
    cursor: vendorLogo("cursor"),
    antigravity: vendorLogo("antigravity"),
    gemini: vendorLogo("gemini"),
    pi: vendorLogo("pi")
  }).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>随码</title><style>
  :root{font-family:"Bahnschrift","Aptos","Segoe UI",sans-serif;color:#17211b}
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;background:transparent}
  body{overflow:hidden}
  .frame{height:100%;padding:2px;display:flex;background:transparent}
  .shell{flex:1;min-height:0;display:flex;flex-direction:column;gap:8px;padding:12px 12px 10px;border-radius:18px;background:rgba(242,234,219,.92);border:1px solid rgba(23,33,27,.14);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);overflow:hidden}
  .titlebar{display:flex;align-items:center;gap:10px;-webkit-app-region:drag;app-region:drag;padding:2px 2px 4px;cursor:default;user-select:none;-webkit-user-select:none}
  .titlebar,.titlebar *{user-select:none;-webkit-user-select:none}
  .titlebar .win-actions{-webkit-app-region:no-drag;app-region:no-drag;margin-left:auto;display:flex;gap:4px;align-items:center}
  .titlebar .win-actions button{width:28px;height:24px;padding:0;border-radius:7px;background:#e7ddcd;color:#17211b;font-size:12px;line-height:1}
  .titlebar .win-actions button.logs-btn{width:auto;min-width:36px;padding:0 8px;font-size:11px;font-weight:800}
  .titlebar .win-actions button.close{background:#e25832;color:#fff}
  .log-modal-backdrop{position:fixed;inset:0;z-index:80;display:none;align-items:center;justify-content:center;padding:14px;background:rgba(23,33,27,.48);-webkit-app-region:no-drag;app-region:no-drag}
  .log-modal-backdrop.open{display:flex}
  .log-modal{width:100%;max-width:440px;height:min(74vh,540px);display:flex;flex-direction:column;background:rgba(255,250,240,.98);border:1px solid rgba(23,33,27,.14);border-radius:14px;box-shadow:0 22px 48px rgba(23,33,27,.28);overflow:hidden}
  .log-modal header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-bottom:1px solid rgba(23,33,27,.1)}
  .log-modal header h3{margin:0;font:700 13px Rockwell,serif}
  .log-modal header .log-actions{display:flex;flex-wrap:wrap;gap:4px}
  .log-modal header button{padding:5px 8px;font-size:10px}
  .log-view{flex:1;min-height:0;overflow:auto;background:#17211b;color:#c8d0c8;padding:10px;font:10px/1.5 "Cascadia Code",Consolas,monospace;white-space:pre-wrap;word-break:break-word;user-select:text;-webkit-user-select:text}
  .log-view .log-line{display:block;margin:0 0 3px;border-bottom:1px solid rgba(255,255,255,.04);padding-bottom:2px}
  .log-view .log-line .ts{color:#7a857a;margin-right:6px}
  .log-view .log-line.info .lvl{color:#7ec8a3}
  .log-view .log-line.warn .lvl{color:#e6c07b}
  .log-view .log-line.error .lvl{color:#ff8f7a}
  .log-view .log-line .msg{color:#e8eee8}
  .log-modal footer{padding:8px 12px;border-top:1px solid rgba(23,33,27,.08);font-size:10px;color:#6b726b}
  .scroll{flex:1;min-height:0;overflow-x:hidden;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding-right:2px}
  .mark{width:34px;height:34px;border-radius:10px;overflow:hidden;background:#17211b;flex:0 0 auto;box-shadow:0 6px 14px rgba(23,33,27,.16)}
  .mark img{width:100%;height:100%;display:block;object-fit:cover}
  .titlebar h1{font:700 16px Rockwell,serif;margin:0;line-height:1.1}
  .titlebar p{margin:2px 0 0;color:#6b726b;font-size:9px;letter-spacing:.12em}
  .card{background:rgba(255,250,240,.96);border:1px solid rgba(23,33,27,.12);border-radius:12px;padding:10px 11px;box-shadow:0 8px 18px rgba(34,39,31,.05)}
  .card.grow{display:flex;flex-direction:column;min-height:0}
  .status{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
  .status b{text-transform:uppercase;font-size:10px;letter-spacing:.1em}
  .dot{width:8px;height:8px;border-radius:50%;background:#999;flex:0 0 auto}
  .dot.online{background:#3bab70;box-shadow:0 0 0 4px rgba(59,171,112,.14)}
  #statusCard{flex:0 1 auto;max-height:34%;min-height:0;overflow:hidden;display:flex;flex-direction:column}
  .detail{color:#6b726b;font-size:11px;line-height:1.4;margin:6px 0 0;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;max-height:7.2em;overflow-x:hidden;overflow-y:auto;-webkit-app-region:no-drag;app-region:no-drag;min-height:0;flex:0 1 auto}
  .detail-actions{display:none;gap:6px;margin-top:6px;flex:0 0 auto;-webkit-app-region:no-drag;app-region:no-drag}
  .detail-actions.show{display:flex}
  .detail-actions button{padding:4px 8px;font-size:10px;border-radius:8px}
  .meta{font:10px/1.4 "Cascadia Code",monospace;color:#687068;margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .nav-tabs{display:flex;gap:4px;padding:2px;background:rgba(23,33,27,.07);border-radius:11px;flex:0 0 auto;-webkit-app-region:no-drag;app-region:no-drag}
  .nav-tabs button{flex:1 1 0;min-width:0;border:0;border-radius:9px;padding:7px 4px;background:transparent;color:#5c645c;font-size:10px;font-weight:850;cursor:pointer;white-space:nowrap}
  .nav-tabs button.active{background:#17211b;color:#fff;box-shadow:0 4px 10px rgba(23,33,27,.16)}
  .tab-panel{display:none;flex-direction:column;gap:8px;min-height:0}
  .tab-panel.active{display:flex}
  .guide-steps{display:grid;gap:7px;margin-top:8px}
  .guide-step{display:grid;grid-template-columns:22px minmax(0,1fr) auto;gap:8px;align-items:start;padding:8px 9px;background:#eee6d8;border-radius:10px;min-width:0}
  .guide-step .n{width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:#d9d0c0;color:#17211b;font-size:10px;font-weight:900;flex:0 0 auto}
  .guide-step.done .n{background:#3bab70;color:#fff}
  .guide-step.current .n{background:#e25832;color:#fff}
  .guide-step .body{min-width:0}
  .guide-step strong{display:block;font-size:11px;font-weight:850;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .guide-step small{display:block;margin-top:2px;color:#6b726b;font-size:10px;line-height:1.35;word-break:break-word}
  .guide-step button{padding:5px 8px;font-size:10px}
  .guide-tip{margin:0;padding:8px 10px;border-radius:10px;background:rgba(45,118,83,.08);border:1px solid rgba(45,118,83,.18);color:#2d4a3a;font-size:11px;line-height:1.45}
  .hint{margin:6px 0 0;color:#7a827a;font-size:10px;line-height:1.4}
  h2{font:700 12px Rockwell,serif;margin:0}
  .row{display:flex;gap:6px;align-items:center;min-width:0}
  .row.wrap{flex-wrap:wrap}
  input{flex:1 1 auto;min-width:0;border:1px solid rgba(23,33,27,.15);border-radius:8px;padding:7px 9px;background:white;font-size:12px}
  button{border:0;border-radius:8px;padding:7px 10px;background:#17211b;color:white;font-weight:800;font-size:11px;cursor:pointer;white-space:nowrap;flex:0 0 auto}
  button:disabled{opacity:.4;cursor:not-allowed}
  button.secondary{background:#e7ddcd;color:#17211b}
  button.ghost{background:transparent;color:#a43b25;padding:4px 6px}
  .checks{display:grid;gap:5px;margin-top:7px}
  .check{display:flex;align-items:center;gap:7px;padding:6px 8px;background:#eee6d8;border-radius:8px;font-size:11px;min-width:0}
  .check:before{content:"";width:7px;height:7px;border-radius:50%;background:#d35a3b;flex:0 0 auto}
  .check.ok:before{background:#3bab70}
  .check.warn:before{background:#e25832}
  .check.err:before{background:#a63b28}
  .check b{font-weight:800;flex:0 0 auto}
  .check span{flex:1 1 auto;margin-left:6px;color:#687068;font:10px "Cascadia Code",monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;text-align:right}
  .check-source{display:block;margin-top:3px;color:#747a70;font:10px/1.45 system-ui,sans-serif;white-space:normal;overflow-wrap:anywhere}
  .check button{flex:0 0 auto;margin-left:8px;padding:5px 8px;font-size:10px}
  .check-actions{display:flex;align-items:center;gap:4px;flex:0 0 auto}
  .check .check-actions button{margin-left:0}
  .check button.danger{background:rgba(164,59,37,.08);color:#a43b25;border:1px solid rgba(164,59,37,.18)}
  .engine-maintenance{margin-top:8px;padding:8px 10px;border-radius:9px;background:rgba(45,118,83,.07);border:1px solid rgba(45,118,83,.15);font-size:11px;line-height:1.5;overflow-wrap:anywhere}
  .engine-maintenance:empty{display:none}
  .engine-maintenance.error{background:rgba(164,59,37,.06);border-color:rgba(164,59,37,.2)}
  .engine-maintenance strong{display:block;margin-bottom:3px}
  .engine-maintenance p{margin:0;white-space:pre-wrap;color:#687068}
  .update-row{display:flex;align-items:center;gap:6px;margin-top:6px;min-width:0;flex-wrap:wrap}
  .update-row .check{flex:1 1 auto;margin:0}
  .update-progress{flex:1 1 100%;height:6px;border-radius:999px;background:rgba(23,33,27,.1);overflow:hidden;margin-top:2px}
  .update-progress>i{display:block;height:100%;width:0;background:linear-gradient(90deg,#2d7653,#3bab70);transition:width .2s ease}
  .pair{font:900 28px/1 monospace;letter-spacing:.18em;text-align:center;color:#e25832;margin:8px 0 4px;padding-left:.18em}
  .task-rows{display:grid;gap:5px;margin-top:7px}
  .task-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;background:#eee6d8;border-radius:8px;min-width:0}
  .task-row div{flex:1 1 auto;min-width:0;overflow:hidden}
  .task-row strong,.task-row small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .task-row small{color:#747a73;margin-top:1px;font-size:10px}
  .task-main{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 auto}
  .engine-badge{width:18px;height:18px;border-radius:5px;object-fit:cover;flex:0 0 auto;background:#fff;box-shadow:0 0 0 1px rgba(23,33,27,.08)}
  .engine-filter{display:flex;align-items:center;gap:6px;margin-top:7px;flex-wrap:wrap}
  .engine-filter-btn{display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(23,33,27,.14);background:rgba(255,250,240,.72);color:#17211b;border-radius:10px;padding:5px 8px;cursor:pointer;font-weight:800;font-size:10px}
  .engine-filter-btn.active{border-color:rgba(45,118,83,.5);background:rgba(45,118,83,.1);box-shadow:0 0 0 2px rgba(45,118,83,.1)}
  .engine-filter-btn .engine-badge{width:16px;height:16px}
  .engine-filter-clear{border:0;background:transparent;color:#2d7653;padding:4px 6px;font-size:10px;font-weight:850;cursor:pointer}
  .activity-tabs{display:flex;gap:5px;overflow-x:auto;padding:2px 0 6px;margin-top:4px}
  .activity-tab{display:inline-flex;align-items:center;gap:5px;max-width:160px;border:1px solid rgba(23,33,27,.12);background:#eee6d8;color:#17211b;border-radius:9px;padding:5px 8px;font-size:10px;font-weight:800;cursor:pointer;flex:0 0 auto}
  .activity-tab.active{background:#17211b;color:#fff;border-color:#17211b}
  .activity-tab .engine-badge{width:14px;height:14px}
  .activity-tab span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:110px}
  .activity-tab .dot-mini{width:6px;height:6px;border-radius:50%;background:#9a9f98;flex:0 0 auto}
  .activity-tab .dot-mini.run{background:#3bab70;box-shadow:0 0 0 3px rgba(59,171,112,.16)}
  .empty{text-align:center;color:#888;padding:8px;font-size:11px}
  .stack{display:grid;gap:6px;margin-top:6px}
  .label{font-size:10px;font-weight:800;color:#6b726b;letter-spacing:.04em}
  pre.activity{margin:6px 0 0;max-height:160px;overflow:auto;white-space:pre-wrap;word-break:break-word;background:#17211b;color:#e8eee8;border-radius:8px;padding:8px;font:10px/1.45 Cascadia Code,monospace}
  .footer{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 4px 0;border-top:1px solid rgba(23,33,27,.08);margin-top:2px;-webkit-app-region:no-drag;app-region:no-drag;flex-wrap:wrap}
  .footer .author{font-size:10px;color:#6b726b;line-height:1.35}
  .footer .author strong{color:#17211b}
  .footer .author-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px}
  .footer .star-btn{display:inline-flex;align-items:center;gap:4px;border:1px solid rgba(226,88,50,.4);border-radius:999px;background:rgba(226,88,50,.08);color:#c24724;padding:3px 9px;font-size:10px;font-weight:850;cursor:pointer;line-height:1.2}
  .footer .star-btn:hover{background:rgba(226,88,50,.16)}
  .footer .star-btn svg{width:11px;height:11px;flex:0 0 auto}
  .footer .footer-actions{display:flex;gap:6px;align-items:center}
  .footer button.feedback{background:transparent;color:#e25832;border:1px solid rgba(226,88,50,.35);padding:5px 9px}
  .footer .lang-switch{display:inline-flex;border:1px solid rgba(23,33,27,.12);border-radius:8px;overflow:hidden}
  .footer .lang-switch button{border:0;border-radius:0;background:#eee6d8;color:#6b726b;padding:5px 8px;font-size:10px}
  .footer .lang-switch button.active{background:#17211b;color:#fff}
  .boot-mask{position:absolute;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:18px;border-radius:18px;background:rgba(242,234,219,.88);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);-webkit-app-region:no-drag;app-region:no-drag}
  .boot-mask.hidden{display:none}
  .boot-mask .boot-card{max-width:280px;text-align:center}
  .boot-mask .boot-card strong{display:block;font:700 14px Rockwell,serif;color:#17211b;margin-bottom:6px}
  .boot-mask .boot-card span{display:block;font-size:11px;line-height:1.45;color:#6b726b}
  .boot-mask .spinner{width:28px;height:28px;margin:0 auto 12px;border-radius:50%;border:3px solid rgba(23,33,27,.12);border-top-color:#2d7653;animation:bootspin .8s linear infinite}
  @keyframes bootspin{to{transform:rotate(360deg)}}
  </style></head><body><div class="frame"><main class="shell" style="position:relative">
  <div id="bootMask" class="boot-mask" aria-live="polite"><div class="boot-card"><div class="spinner"></div><strong id="bootTitle">&#x6B63;&#x5728;&#x68C0;&#x6D4B;&#x672C;&#x673A;&#x7F16;&#x7801;&#x73AF;&#x5883;</strong><span id="bootHint">&#x52A0;&#x8F7D;&#x5B8C;&#x6210;&#x524D;&#x4E0D;&#x4F1A;&#x63D0;&#x793A;&#x5B89;&#x88C5;&#x524D;&#x7F6E;&#x73AF;&#x5883;&#xFF0C;&#x8BF7;&#x7A0D;&#x5019;&#x2026;</span></div></div>
  <div class="titlebar">${iconDataUrl ? `<div class="mark"><img src="${iconDataUrl}" alt=""></div>` : `<div class="mark"></div>`}<div><h1 id="brandTitle">随码</h1><p id="brandTag">随时续上你的代码 · ${platformLabel}</p></div><div class="win-actions"><button type="button" id="openLogs" class="logs-btn" title="运行日志">日志</button><button type="button" id="winMin" title="最小化">–</button><button type="button" id="winClose" class="close" title="关闭">×</button></div></div>
  <section class="card" id="statusCard"><div class="status"><b id="status">loading</b><span id="dot" class="dot"></span></div><p id="detail" class="detail">正在读取状态…</p><div id="detailActions" class="detail-actions"><button type="button" id="detailOpenLogs" class="secondary">查看日志</button><button type="button" id="detailDismiss" class="secondary">收起</button></div><div class="meta" id="meta"></div></section>
  <nav class="nav-tabs" role="tablist" aria-label="客户端功能">
    <button type="button" role="tab" data-tab="guide" class="active" id="tabGuide">指引</button>
    <button type="button" role="tab" data-tab="env" id="tabEnv">环境</button>
    <button type="button" role="tab" data-tab="pair" id="tabPair">配对</button>
    <button type="button" role="tab" data-tab="tasks" id="tabTasks">任务</button>
  </nav>
  <div class="scroll">
  <div class="tab-panel active" data-panel="guide" id="panelGuide">
    <section class="card">
      <h2 id="guideTitle">快速上手</h2>
      <p class="guide-tip" id="guideTip">按下面步骤完成后，即可在网页端远程下发任务到本机编码引擎。</p>
      <div id="guideSteps" class="guide-steps"></div>
    </section>
  </div>
  <div class="tab-panel" data-panel="env" id="panelEnv">
    <section class="card"><div class="status"><h2 id="envTitle">本机环境</h2><button id="recheck" class="secondary">重新检测</button></div><p class="hint" id="envHint">先安装 Node（Codex 需要）与至少一个编码引擎 CLI，再去做配对。</p><div id="environment" class="checks"></div><div id="engineMaintenanceBox" class="engine-maintenance" role="status" aria-live="polite"></div><div id="updateBox" class="update-row"></div></section>
  </div>
  <div class="tab-panel" data-panel="pair" id="panelPair">
    <section class="card"><h2 id="pairTitle">中继与配对</h2><p class="hint" id="pairHint">保存中继地址后生成配对码，在 Web 端输入即可绑定本机。</p><div class="stack"><div class="label" id="relayLabel">中继服务器</div><div class="row"><input id="relay" placeholder="https://vibe.demonrain.top"><button id="saveRelay" class="secondary">保存</button></div><div class="row"><button id="startPair">生成配对码</button></div><div id="pairBox"></div><div class="label" id="nameLabel">客户端名称</div><div class="row"><input id="displayName" placeholder="例如：公司电脑" maxlength="64"><button id="saveName" class="secondary">保存名称</button></div></div></section>
  </div>
  <div class="tab-panel" data-panel="tasks" id="panelTasks">
    <section class="card" id="activityBox" style="display:none"></section>
    <section class="card" id="taskBox"></section>
  </div>
  </div>
  <footer class="footer"><div class="author"><strong id="authorStrong">随码 AnytimeVibe</strong><div class="author-row"><span id="authorLine">作者 · demonrain · 开源项目</span><button type="button" id="starRepo" class="star-btn" title="Star on GitHub"><svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.751.751 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Z"/></svg><span id="starRepoLabel">Star</span></button></div></div><div class="footer-actions"><div class="lang-switch"><button type="button" id="langZh" class="active">中文</button><button type="button" id="langEn">EN</button></div><button type="button" id="feedback" class="feedback">反馈问题</button></div></footer>
  </main></div>
  <div id="logModal" class="log-modal-backdrop" aria-hidden="true">
    <div class="log-modal" role="dialog" aria-labelledby="logModalTitle">
      <header>
        <h3 id="logModalTitle">运行日志</h3>
        <div class="log-actions">
          <button type="button" id="logRefresh" class="secondary">刷新</button>
          <button type="button" id="logCopy" class="secondary">复制</button>
          <button type="button" id="logClear" class="secondary">清空</button>
          <button type="button" id="logOpenFile" class="secondary">打开文件</button>
          <button type="button" id="logClose">关闭</button>
        </div>
      </header>
      <div id="logView" class="log-view"></div>
      <footer id="logFooter">最近运行记录 · 便于排查连接与任务问题</footer>
    </div>
  </div>
  <script>
  (function(){
  var platformLabel=${JSON.stringify(platformLabel)};
  var initialState=${initialStateJson};
  var vendorLogos=${logoMapJson};
  var api=window.anytimeVibe;
  function engineLogo(engine){
    var src=vendorLogos&&vendorLogos[engine];
    if(!src) return '';
    return '<img class="engine-badge '+(engine||'')+'" src="'+src+'" alt="'+(engine||'')+'" width="18" height="18">';
  }
  function detectEngine(task){
    if(task&&task.engine) return task.engine;
    var title=String(task&&task.title||'');
    if(/^\\[claude\\]/i.test(title)) return 'claude';
    if(/^\\[grok\\]/i.test(title)) return 'grok';
    if(/^\\[cursor\\]/i.test(title)) return 'cursor';
    if(/^\\[antigravity\\]/i.test(title)) return 'antigravity';
    if(/^\\[gemini\\]/i.test(title)) return 'gemini';
    if(/^\\[pi\\]/i.test(title)) return 'pi';
    return 'codex';
  }
  var I18N={
    'zh-CN':{brand:'随码',tag:'随时续上你的代码 · '+platformLabel,authorStrong:'随码 AnytimeVibe',authorLine:'作者 · demonrain · 开源项目',starRepo:'Star 项目',feedback:'反馈问题',logs:'日志',logTitle:'运行日志',logRefresh:'刷新',logCopy:'复制',logClear:'清空',logOpenFile:'打开文件',logEmpty:'暂无日志',logFooter:'最近运行记录 · 便于排查连接与任务问题',logCopied:'已复制到剪贴板',search:'搜索任务标题 / 路径 / 状态',relay:'任务接力',noTask:'暂无可接力任务',noMatch:'没有匹配的任务',latest:'已是最新',checking:'检查中',available:'发现新版本',downloading:'下载中',ready:'更新就绪',error:'更新失败',checkUpdate:'检查更新',installUpdate:'重启并更新',updateCli:'升级',installCli:'一键安装',installCompat:'安装兼容版',expand:'展开',collapse:'收起',open:'接力',tabGuide:'指引',tabEnv:'环境',tabPair:'配对',tabTasks:'任务',guideTitle:'快速上手',guideTip:'按下面步骤完成后，即可在网页端远程下发任务到本机编码引擎。',envTitle:'本机环境',envHint:'先安装 Node（Codex 需要）与至少一个编码引擎 CLI，再去做配对。重新检测会同时查询各 CLI 是否有新版本。',pairTitle:'中继与配对',pairHint:'保存中继地址后生成配对码，在 Web 端输入即可绑定本机。',relayLabel:'中继服务器',nameLabel:'客户端名称',stepEnv:'安装前置环境',stepEnvDesc:'安装 Node.js（Codex 需要）以及 Codex / Claude / Grok / Cursor / Antigravity 中至少一个 CLI 并登录。',stepRelay:'配置中继服务器',stepRelayDesc:'确认中继地址正确并保存（默认体验站可用）。',stepPair:'生成配对码并绑定',stepPairDesc:'点击生成配对码，在网页「添加主机」中输入。码约 10 分钟有效。',stepReady:'开始使用',stepReadyDesc:'网页端在线后即可新建任务。本页「任务」可接力到本机终端。',goEnv:'去环境',goPair:'去配对',goTasks:'看任务',done:'完成',todo:'待办',onlineReady:'已在线，可在网页下发任务。'},
    en:{brand:'AnytimeVibe',tag:'Pick up your code · '+platformLabel,authorStrong:'AnytimeVibe',authorLine:'Author · demonrain · open source',starRepo:'Star',feedback:'Feedback',logs:'Logs',logTitle:'Runtime logs',logRefresh:'Refresh',logCopy:'Copy',logClear:'Clear',logOpenFile:'Open file',logClose:'Close',logEmpty:'No logs yet',logFooter:'Recent runtime events for troubleshooting',logCopied:'Copied to clipboard',search:'Search title / path / status',relay:'Task handoff',noTask:'No tasks yet',noMatch:'No matches',latest:'Up to date',checking:'Checking',available:'Update available',downloading:'Downloading',ready:'Ready to install',error:'Update failed',checkUpdate:'Check update',installUpdate:'Restart & install',updateCli:'Update',installCli:'Install',installCompat:'Install compatible',expand:'Expand',collapse:'Collapse',open:'Open',tabGuide:'Guide',tabEnv:'Setup',tabPair:'Pair',tabTasks:'Tasks',guideTitle:'Get started',guideTip:'Finish the steps below so the web app can send coding tasks to this machine.',envTitle:'Local environment',envHint:'Install Node (for Codex) and at least one coding CLI, then pair. Recheck also queries whether each CLI has a newer release.',pairTitle:'Relay & pairing',pairHint:'Save the relay URL, generate a code, and enter it on the web.',relayLabel:'Relay server',nameLabel:'Client name',stepEnv:'Install prerequisites',stepEnvDesc:'Install Node.js (needed for Codex) and at least one of Codex / Claude / Grok / Cursor / Antigravity CLI, then sign in.',stepRelay:'Configure relay',stepRelayDesc:'Confirm and save the relay URL (public demo works by default).',stepPair:'Pair with the web app',stepPairDesc:'Generate a pairing code and enter it under Add host on the web. Codes expire in ~10 minutes.',stepReady:'You are ready',stepReadyDesc:'When online, create tasks from the web. Use Tasks here to hand off to a local terminal.',goEnv:'Setup',goPair:'Pair',goTasks:'Tasks',done:'Done',todo:'Todo',onlineReady:'Online — send tasks from the web.'}
  };
  // Keep the setup checklist aligned with all supported coding engines.
  I18N['zh-CN'].logClose='关闭';
  I18N['zh-CN'].uninstallCli='卸载';
  I18N.en.uninstallCli='Uninstall';
  I18N['zh-CN'].stepEnvDesc=I18N['zh-CN'].stepEnvDesc.replace('Antigravity','Antigravity / Gemini CLI / Pi');
  I18N.en.stepEnvDesc=I18N.en.stepEnvDesc.replace('Antigravity CLI','Antigravity / Gemini CLI / Pi CLI');
  var locale=(function(){try{return localStorage.getItem('anytimevibe-locale')==='en'?'en':'zh-CN';}catch(e){return 'zh-CN';}})();
  function t(key){return (I18N[locale]&&I18N[locale][key])||I18N.en[key]||key}
  var activeTab=(function(){try{return localStorage.getItem('anytimevibe-tab')||'guide';}catch(e){return 'guide';}})();
  function setActiveTab(name){
    activeTab=(name==='ws'?'guide':(name||'guide'));
    try{localStorage.setItem('anytimevibe-tab',activeTab);}catch(e){}
    document.querySelectorAll('.nav-tabs [data-tab]').forEach(function(btn){
      btn.classList.toggle('active',btn.getAttribute('data-tab')===activeTab);
    });
    document.querySelectorAll('.tab-panel').forEach(function(panel){
      panel.classList.toggle('active',panel.getAttribute('data-panel')===activeTab);
    });
  }
  function applyLocale(){
    var el;
    if(el=document.querySelector('#brandTitle')) el.textContent=t('brand');
    if(el=document.querySelector('#brandTag')) el.textContent=t('tag');
    if(el=document.querySelector('#authorStrong')) el.textContent=t('authorStrong');
    if(el=document.querySelector('#authorLine')) el.textContent=t('authorLine');
    if(el=document.querySelector('#starRepoLabel')) el.textContent=t('starRepo');
    if(el=document.querySelector('#feedback')) el.textContent=t('feedback');
    if(el=document.querySelector('#openLogs')) el.textContent=t('logs');
    if(el=document.querySelector('#logModalTitle')) el.textContent=t('logTitle');
    if(el=document.querySelector('#logRefresh')) el.textContent=t('logRefresh');
    if(el=document.querySelector('#logCopy')) el.textContent=t('logCopy');
    if(el=document.querySelector('#logClear')) el.textContent=t('logClear');
    if(el=document.querySelector('#logOpenFile')) el.textContent=t('logOpenFile');
    if(el=document.querySelector('#logClose')) el.textContent=t('logClose');
    if(el=document.querySelector('#logFooter')) el.textContent=t('logFooter');
    if(el=document.querySelector('#tabGuide')) el.textContent=t('tabGuide');
    if(el=document.querySelector('#tabEnv')) el.textContent=t('tabEnv');
    if(el=document.querySelector('#tabPair')) el.textContent=t('tabPair');
    if(el=document.querySelector('#tabTasks')) el.textContent=t('tabTasks');
    if(el=document.querySelector('#detailOpenLogs')) el.textContent=locale==='en'?'Open logs':'查看日志';
    if(el=document.querySelector('#detailDismiss')) el.textContent=locale==='en'?'Dismiss':'收起';
    if(el=document.querySelector('#guideTitle')) el.textContent=t('guideTitle');
    if(el=document.querySelector('#guideTip')) el.textContent=t('guideTip');
    if(el=document.querySelector('#envTitle')) el.textContent=t('envTitle');
    if(el=document.querySelector('#envHint')) el.textContent=t('envHint');
    if(el=document.querySelector('#pairTitle')) el.textContent=t('pairTitle');
    if(el=document.querySelector('#pairHint')) el.textContent=t('pairHint');
    if(el=document.querySelector('#relayLabel')) el.textContent=t('relayLabel');
    if(el=document.querySelector('#nameLabel')) el.textContent=t('nameLabel');
    if(el=document.querySelector('#langZh')) el.classList.toggle('active',locale==='zh-CN');
    if(el=document.querySelector('#langEn')) el.classList.toggle('active',locale==='en');
  }
  var status=document.querySelector('#status');
  var dot=document.querySelector('#dot');
  var detail=document.querySelector('#detail');
  var detailActions=document.querySelector('#detailActions');
  var detailOpenLogs=document.querySelector('#detailOpenLogs');
  var detailDismiss=document.querySelector('#detailDismiss');
  var relay=document.querySelector('#relay');
  var displayName=document.querySelector('#displayName');
  var pairBox=document.querySelector('#pairBox');
  var startPair=document.querySelector('#startPair');
  var meta=document.querySelector('#meta');
  var environment=document.querySelector('#environment');
  var engineMaintenanceBox=document.querySelector('#engineMaintenanceBox');
  var pendingEngineAction=false;
  var updateBox=document.querySelector('#updateBox');
  var activityBox=document.querySelector('#activityBox');
  var taskBox=document.querySelector('#taskBox');
  var tasksOpen=false;
  var lastTasks=[];
  var taskQuery='';
  var engineFilter=null;
  var lastActivities=[];
  var selectedActivityId=null;
  var lastPaintState=null;
  var guidedOnce=false;
  var detailDismissedText='';
  function escapeHtml(value){return String(value||'').replace(/[&<>"']/g,function(char){return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'})[char];});}
  function isLongDetail(text){
    var raw=String(text||'');
    return raw.length>220 || raw.split(/\\n/).length>4 || /操作失败|npm WARN|Unsupported|failed|错误/i.test(raw);
  }
  function setStatusDetail(text){
    var raw=String(text||'');
    if(detail) detail.textContent=raw;
    if(detailActions) detailActions.classList.toggle('show', isLongDetail(raw));
  }
  function shortAlert(error){
    var msg=error&&error.message?error.message:String(error||'');
    if(msg.length>500){
      msg=msg.slice(0,500)+'\\n…\\n（完整输出见顶部「日志」）';
    }
    alert(msg);
  }
  function renderGuide(state){
    var box=document.querySelector('#guideSteps');
    if(!box) return;
    state=state||{};
    var env=state.environment||{};
    var engines=state.availableEngines||[];
    var anyEngine=!!env.codexCompatible||engines.some(function(item){return item&&item.ready;});
    var hasRelay=!!(state.relayUrl&&String(state.relayUrl).trim());
    var paired=!!state.hostId||state.status==='online'||state.status==='connecting';
    var online=state.status==='online';
    // Task directories are selected per task in the web app.
    var steps=[
      {id:'env',done:anyEngine,title:t('stepEnv'),desc:t('stepEnvDesc'),action:'env',actionLabel:t('goEnv')},
      {id:'relay',done:hasRelay,title:t('stepRelay'),desc:t('stepRelayDesc'),action:'pair',actionLabel:t('goPair')},
      {id:'pair',done:paired,title:t('stepPair'),desc:t('stepPairDesc'),action:'pair',actionLabel:t('goPair')},
      {id:'ready',done:online&&anyEngine,title:t('stepReady'),desc:online?t('onlineReady'):t('stepReadyDesc'),action:'tasks',actionLabel:t('goTasks')}
    ];
    var currentIdx=steps.findIndex(function(s){return !s.done;});
    if(currentIdx<0) currentIdx=steps.length-1;
    box.innerHTML=steps.map(function(step,idx){
      var cls='guide-step'+(step.done?' done':'')+(idx===currentIdx&&!step.done?' current':'');
      var badge=step.done?t('done'):String(idx+1);
      var btn=(!step.done||step.id==='ready')
        ? '<button type="button" class="secondary" data-goto="'+escapeHtml(step.action)+'">'+escapeHtml(step.actionLabel)+'</button>'
        : '<span class="label">'+escapeHtml(t('done'))+'</span>';
      return '<div class="'+cls+'"><span class="n">'+escapeHtml(badge)+'</span><div class="body"><strong>'+escapeHtml(step.title)+'</strong><small>'+escapeHtml(step.desc)+'</small></div>'+btn+'</div>';
    }).join('');
    box.querySelectorAll('[data-goto]').forEach(function(btn){
      btn.addEventListener('click',function(){ setActiveTab(btn.getAttribute('data-goto')||'guide'); });
    });
    // First successful paint: jump to first incomplete step's tab if still on default guide.
    if(!guidedOnce && state.environmentReady){
      guidedOnce=true;
      try{
        var stored=localStorage.getItem('anytimevibe-tab');
        if(!stored){
          var first=steps.find(function(s){return !s.done;});
          if(first&&first.action) setActiveTab(first.action==='env'||first.action==='pair'||first.action==='tasks'?first.action:'guide');
          else setActiveTab('guide');
        }
      }catch(e){}
    }
  }
  function formatActivityTime(ts){
    var n=Number(ts)||0;
    if(!n) return '';
    if(n>1e12) n=n/1000;
    try{
      return new Date(n*1000).toLocaleString(undefined,{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
    }catch(e){ return ''; }
  }
  function engineLabel(engine){
    return {codex:'Codex CLI',claude:'Claude Code',grok:'Grok Build',cursor:'Cursor Agent',antigravity:'Antigravity',gemini:'Gemini CLI',pi:'Pi'}[engine]||engine||'';
  }
  function installationDescription(info){
    var capability=info&&info.uninstall;
    var source=capability&&capability.source;
    var label=source==='npm'?'npm':source==='homebrew'?'Homebrew':source==='native'?(locale==='en'?'Native launcher':'原生启动入口'):source==='pi-managed'?'Pi managed':(locale==='en'?'Unverified':'未验证');
    var reason=capability&&capability.reason||(!capability?(locale==='en'?'Check the engine to verify uninstall support':'请检查引擎以确认卸载能力'):'');
    return (locale==='en'?'Installation: ':'安装来源：')+label+(reason?' · '+reason:'');
  }
  function engineVersionCheckFresh(info){
    var check=info&&info.versionCheck;
    var now=Date.now();
    return !!(check&&check.status==='ok'&&typeof check.checkedAt==='number'&&check.checkedAt<=now&&now-check.checkedAt<24*60*60*1000);
  }
  function engineVersionCheckNote(info){
    if(!info||!info.ready) return '';
    var check=info.versionCheck;
    var text=locale==='en'?'No check history; select Recheck':'尚无检查记录，请点击重新检测';
    if(check){
      text=check.status==='error'?(locale==='en'?'Check failed; will retry automatically':'检查失败，将自动重试')
        :engineVersionCheckFresh(info)?(locale==='en'?'Version check succeeded':'版本检查成功')
        :(locale==='en'?'Out of date check; will check again automatically':'检查结果已过期，将自动重新检查');
      text+=' · '+(locale==='en'?'Last attempt: ':'最近检查：')+new Date(check.attemptedAt).toLocaleString();
      if(typeof check.checkedAt==='number') text+=' · '+(locale==='en'?'Last successful check: ':'上次成功：')+new Date(check.checkedAt).toLocaleString();
    }
    return '<small class="check-source">'+escapeHtml(text)+'</small>';
  }
  function maintenanceIsRunning(state){
    var operation=state.engineManagement&&state.engineManagement.operation;
    return !!(operation&&operation.phase!=='completed'&&operation.phase!=='failed');
  }
  function renderEngineMaintenance(state){
    if(!engineMaintenanceBox) return;
    var operation=state.engineManagement&&state.engineManagement.operation;
    if(!operation){engineMaintenanceBox.innerHTML='';return;}
    var phases=locale==='en'
      ? {checking:'Checking',installing:'Installing',updating:'Updating',uninstalling:'Uninstalling',verifying:'Verifying',syncing:'Syncing models',completed:'Completed',failed:'Failed'}
      : {checking:'检查中',installing:'安装中',updating:'升级中',uninstalling:'卸载中',verifying:'验证中',syncing:'同步模型中',completed:'已完成',failed:'操作失败'};
    engineMaintenanceBox.className='engine-maintenance'+(operation.phase==='failed'?' error':'');
    engineMaintenanceBox.innerHTML='<strong>'+escapeHtml(engineLabel(operation.cliEngine))+' · '+escapeHtml(phases[operation.phase]||operation.phase)+'</strong><p>'+escapeHtml(operation.detail||'')+'</p>';
  }
  function runEnvironmentAction(action,target){
    var method=action+'Environment';
    if(!api||typeof api[method]!=='function'||pendingEngineAction) return;
    pendingEngineAction=true;
    paint(lastPaintState||initialState);
    return Promise.resolve().then(function(){return api[method](target,locale);})
      .then(function(state){if(state) paint(state);})
      .catch(function(error){shortAlert(error);})
      .finally(function(){pendingEngineAction=false;paint(lastPaintState||initialState);refresh();});
  }
  function paint(state){
    try{
      if(!state) return;
      // getState() may resolve after a newer agent:state already marked the environment ready.
      // Applying that older snapshot puts the boot mask back and leaves it there.
      if(lastPaintState && lastPaintState.environmentReady && !state.environmentReady) return;
      lastPaintState=state;
      var bootMask=document.querySelector('#bootMask');
      if(bootMask) bootMask.classList.toggle('hidden',!!state.environmentReady);
      if(status) status.textContent=state.status||'';
      if(dot) dot.className='dot '+(state.status==='online'?'online':'');
      var nextDetail=state.detail||'';
      if(detailDismissedText && nextDetail===detailDismissedText){
        setStatusDetail(state.status==='online'
          ? (locale==='en'?'Agent online. Long error dismissed — open Logs if needed.':'代理在线。已收起长错误，需要时可点「日志」。')
          : (locale==='en'?'Long error dismissed — open Logs if needed.':'已收起长错误，需要时可点「日志」。'));
      }else{
        if(nextDetail!==detailDismissedText) detailDismissedText='';
        setStatusDetail(nextDetail);
      }
      if(relay && document.activeElement!==relay) relay.value=state.relayUrl||'';
      if(displayName && document.activeElement!==displayName) displayName.value=state.displayName||'';
      if(meta) meta.textContent='\u5ba2\u6237\u7aef v'+(state.agentVersion||${JSON.stringify(PRODUCT_VERSION)})+(state.hostId?' \u00b7 '+String(state.hostId).slice(0,8):'');
      var env=state.environment||{nodeInstalled:false,codexCompatible:false,codexInstalled:false};
      var engines=state.availableEngines||[];
      var maintenanceBusy=maintenanceIsRunning(state)||pendingEngineAction;
      var busyEngines=(state.engineManagement&&state.engineManagement.busyEngines)||[];
      renderEngineMaintenance(state);
      if(!state.environmentReady){
        if(environment) environment.innerHTML='<div class="check"><b>\u672c\u673a\u73af\u5883</b><span>\u6b63\u5728\u68c0\u6d4b\u672c\u673a\u7f16\u7801\u73af\u5883\uff0c\u8bf7\u7a0d\u5019\u2026</span></div>';
        renderGuide(state);
        renderUpdate(state.clientUpdate||state.update||{status:'idle'});
        return;
      }
      var nodeAction=!env.nodeInstalled?'<button data-install="node" class="secondary">'+escapeHtml(t('installCli'))+'</button>':'';
      var codexInfo=engines.find(function(item){return item.engine==='codex';})||null;
      var codexNeedsUpdate=!!(env.codexCompatible&&codexInfo&&codexInfo.updateAvailable);
      // Codex install needs npm; only show after Node is present (unlike Claude/Grok).
      var codexAction='';
      if(env.nodeInstalled&&!env.codexCompatible){
        codexAction='<button data-install="codex" class="secondary">'+(env.codexInstalled?escapeHtml(t('installCompat')):escapeHtml(t('installCli')))+'</button>';
      }else if(codexNeedsUpdate){
        codexAction='<button data-update="codex">'+escapeHtml(t('updateCli'))+'</button>';
      }
      if(env.codexInstalled&&api&&api.uninstallEnvironment){
        codexAction+='<button data-uninstall="codex" class="danger">'+escapeHtml(t('uninstallCli'))+'</button>';
      }
      if(environment){
        var engineExtra=engines.filter(function(item){return item.engine!=='codex';}).map(function(item){
          var label=item.engine==='claude'?'Claude Code':item.engine==='cursor'?'Cursor Agent':item.engine==='antigravity'?'Antigravity':item.engine==='gemini'?'Gemini CLI':item.engine==='pi'?'Pi':item.engine==='grok'?'Grok Build':'Codex';
          var versionText=item.version||item.detail||(item.ready?(locale==='en'?'Ready':'就绪'):(locale==='en'?'Not installed':'未安装'));
          if(item.ready&&item.version&&item.latestVersion){
            versionText=item.updateAvailable
              ? (versionText+' → '+item.latestVersion)
              : (versionText+(engineVersionCheckFresh(item)?(locale==='en'?' (latest)':'（已是最新）'):''));
          }
          var action=!item.ready
            ? '<button data-install="'+escapeHtml(item.engine)+'" class="secondary">'+escapeHtml(t('installCli'))+'</button>'
            : (item.updateAvailable?'<button data-update="'+escapeHtml(item.engine)+'">'+escapeHtml(t('updateCli'))+'</button>':'');
          if(item.ready&&api&&api.uninstallEnvironment){
            action+='<button data-uninstall="'+escapeHtml(item.engine)+'" class="danger">'+escapeHtml(t('uninstallCli'))+'</button>';
          }
          var sourceNote=item.ready?'<small class="check-source">'+escapeHtml(installationDescription(item))+'</small>'+engineVersionCheckNote(item):'';
          var tone=item.ready?(item.updateAvailable?'warn':'ok'):'';
          return '<div class="check '+tone+'"><b>'+escapeHtml(label)+'</b><span title="'+escapeHtml(versionText)+'">'+escapeHtml(versionText)+sourceNote+'</span><div class="check-actions">'+action+'</div></div>';
        }).join('');
        var codexVersionText=env.codexVersion||(env.codexInstalled?(locale==='en'?'Incompatible':'版本不兼容'):(locale==='en'?'Not installed':'未安装'));
        if(env.codexCompatible&&codexInfo&&codexInfo.latestVersion){
          codexVersionText=codexNeedsUpdate
            ? (codexVersionText+' → '+codexInfo.latestVersion)
            : (codexVersionText+(engineVersionCheckFresh(codexInfo)?(locale==='en'?' (latest)':'（已是最新）'):''));
        }
        var codexSourceNote=env.codexInstalled?'<small class="check-source">'+escapeHtml(installationDescription(codexInfo))+'</small>'+engineVersionCheckNote(codexInfo):'';
        environment.innerHTML='<div class="check '+(env.nodeInstalled?'ok':'')+'"><b>Node.js</b><span>'+escapeHtml(env.nodeVersion||(locale==='en'?'Not installed':'未安装'))+'</span>'+nodeAction+'</div><div class="check '+(env.codexCompatible?(codexNeedsUpdate?'warn':'ok'):'')+'"><b>Codex CLI</b><span title="'+escapeHtml(codexVersionText)+'">'+escapeHtml(codexVersionText)+codexSourceNote+'</span><div class="check-actions">'+codexAction+'</div></div>'+engineExtra;
        ['install','update','uninstall'].forEach(function(action){
          environment.querySelectorAll('button[data-'+action+']').forEach(function(button){
            var target=button.getAttribute('data-'+action);
            var engineInfo=engines.find(function(item){return item.engine===target;});
            var uninstallUnsupported=action==='uninstall'&&!(engineInfo&&engineInfo.uninstall&&engineInfo.uninstall.supported===true);
            button.disabled=maintenanceBusy||busyEngines.indexOf(target)>=0||uninstallUnsupported;
            if(uninstallUnsupported) button.title=engineInfo&&engineInfo.uninstall&&engineInfo.uninstall.reason||(locale==='en'?'Check the engine to verify uninstall support':'请检查引擎以确认卸载能力');
            else if(button.disabled) button.title=locale==='en'?'Wait for tasks and maintenance to finish':'请等待任务及维护操作结束';
            button.addEventListener('click',function(){return runEnvironmentAction(action,target);});
          });
        });
      }
      var anyEngineReady=env.codexCompatible||engines.some(function(item){return item.ready;});
      if(startPair) startPair.disabled=!anyEngineReady||!state.relayUrl;
      if(pairBox) pairBox.innerHTML=state.pairingCode?'<div class="pair">'+escapeHtml(state.pairingCode)+'</div><p class="detail">'+(locale==='en'?'Enter this code on the web. Expires in ~10 minutes.':'在 Web 端输入配对码，约 10 分钟后失效。')+'</p>':'';
      renderUpdate(state.clientUpdate||state.update||{status:'idle'});
      lastActivities=state.activities&&state.activities.length?state.activities:(state.activity?[state.activity]:[]);
      selectedActivityId=state.selectedActivityThreadId||(lastActivities[0]&&lastActivities[0].threadId)||null;
      renderActivity(lastActivities, selectedActivityId);
      renderTasks(state.tasks||[]);
      renderGuide(state);
    }catch(err){
      setStatusDetail('界面渲染异常：'+(err&&err.message?err.message:String(err)));
      console.error(err);
      try{
        if(state && state.environmentReady){
          var stuckMask=document.querySelector('#bootMask');
          if(stuckMask) stuckMask.classList.add('hidden');
        }
      }catch(e2){}
    }
  }
  function renderUpdate(update){
    if(!updateBox) return;
    update=update||{status:'idle'};
    var labels={idle:t('latest'),checking:t('checking'),available:t('available'),downloading:t('downloading'),ready:t('ready'),error:t('error'),waiting:locale==='en'?'Waiting for tasks':'等待任务结束',installing:locale==='en'?'Installing':'正在静默升级',completed:locale==='en'?'Updated':'升级完成'};
    var tone=update.status==='idle'?'ok':update.status==='error'?'err':(update.status==='available'||update.status==='downloading'||update.status==='ready')?'warn':'';
    // Prefer message (includes download percent) over bare version — version alone hid progress.
    var text=update.message
      || (update.progress!==undefined?(update.version?('v'+update.version+' · '+update.progress+'%'):(update.progress+'%')):'')
      || update.version
      || '';
    var pct=update.status==='downloading'&&update.progress!==undefined?Math.max(0,Math.min(100,Number(update.progress)||0)):null;
    var bar=pct!==null?'<div class="update-progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="'+pct+'"><i style="width:'+pct+'%"></i></div>':'';
    var busy=update.status==='checking'||update.status==='downloading'||update.status==='waiting'||update.status==='installing';
    updateBox.innerHTML='<div class="check '+tone+'"><b>'+(labels[update.status]||update.status)+'</b><span>'+escapeHtml(text)+'</span></div><button id="checkUpdate" class="secondary"'+(busy?' disabled':'')+'>'+escapeHtml(t('checkUpdate'))+'</button>'+(update.status==='ready'&&!update.installWhenIdle?'<button id="installUpdate">'+escapeHtml(t('installUpdate'))+'</button>':'')+bar;
    var checkBtn=document.querySelector('#checkUpdate');
    var installBtn=document.querySelector('#installUpdate');
    if(checkBtn&&api) checkBtn.addEventListener('click',function(){api.checkUpdate().catch(shortAlert);});
    if(installBtn&&api) installBtn.addEventListener('click',function(){api.installUpdate().catch(shortAlert);});
  }
  function renderActivity(activities, selectedId){
    if(!activityBox) return;
    activities=activities||[];
    if(!activities.length){activityBox.style.display='none';activityBox.innerHTML='';return;}
    activityBox.style.display='block';
    var labels={processing:'处理中',completed:'已完成',failed:'失败',interrupted:'已停止'};
    var selected=activities.find(function(item){return item.threadId===selectedId;})||activities[0];
    var tabs=activities.map(function(item){
      var eng=item.engine||detectEngine(item);
      var active=selected&&item.threadId===selected.threadId;
      return '<button type="button" class="activity-tab'+(active?' active':'')+'" data-activity="'+escapeHtml(item.threadId)+'">'
        +engineLogo(eng)
        +'<span class="dot-mini'+(item.status==='processing'?' run':'')+'"></span>'
        +'<span title="'+escapeHtml(item.title||'')+'">'+escapeHtml(item.title||item.threadId.slice(0,8))+'</span>'
        +'</button>';
    }).join('');
    activityBox.innerHTML='<div class="status"><h2>当前远程任务</h2><b>'+(labels[selected.status]||selected.status)+'</b></div>'
      +(activities.length>1?'<div class="activity-tabs">'+tabs+'</div>':'')
      +'<p class="detail">'+engineLogo(selected.engine||detectEngine(selected))+' <strong>'+escapeHtml(selected.title)+'</strong> · '+escapeHtml(selected.prompt)+'</p>'
      +'<pre class="activity">'+escapeHtml(selected.output||'等待引擎输出…')+'</pre>';
    var output=activityBox.querySelector('pre');
    if(output) output.scrollTop=output.scrollHeight;
    activityBox.querySelectorAll('[data-activity]').forEach(function(button){
      button.addEventListener('click',function(){
        var id=button.getAttribute('data-activity');
        if(!id) return;
        selectedActivityId=id;
        if(api&&api.selectActivity){
          api.selectActivity(id).then(function(state){ if(state) paint(state); }).catch(function(){
            renderActivity(lastActivities, id);
          });
        } else {
          renderActivity(lastActivities, id);
        }
      });
    });
  }
  function renderTasks(tasks){
    if(!taskBox) return;
    lastTasks=(tasks||[]).slice().sort(function(a,b){return (Number(b.updatedAt)||0)-(Number(a.updatedAt)||0);});
    var q=taskQuery.trim().toLowerCase();
    var filtered=lastTasks.filter(function(task){
      var eng=detectEngine(task);
      if(engineFilter&&eng!==engineFilter) return false;
      if(!q) return true;
      var hay=((task.title||'')+' '+(task.cwd||'')+' '+(task.status||'')+' '+(eng||'')).toLowerCase();
      return hay.indexOf(q)>=0;
    });
    var counts={codex:0,claude:0,grok:0,cursor:0,antigravity:0,gemini:0,pi:0};
    lastTasks.forEach(function(task){ var e=detectEngine(task); if(counts[e]!=null) counts[e]+=1; });
    var filterBar='<div class="engine-filter" role="toolbar" aria-label="engine filter">'
      +['codex','claude','grok','cursor','antigravity','pi','gemini'].map(function(eng){
        return '<button type="button" class="engine-filter-btn'+(engineFilter===eng?' active':'')+'" data-engine-filter="'+eng+'" title="'+eng+' · '+counts[eng]+'">'
          +engineLogo(eng)+'<span>'+counts[eng]+'</span></button>';
      }).join('')
      +(engineFilter?'<button type="button" class="engine-filter-clear" data-engine-filter-clear="1">'+(locale==='en'?'All':'全部')+'</button>':'')
      +'</div>';
    taskBox.innerHTML='<div class="status"><h2>'+escapeHtml(t('relay'))+'</h2><button id="toggleTasks" class="secondary">'+(tasksOpen?t('collapse'):t('expand'))+' · '+filtered.length+(q||engineFilter?'/'+lastTasks.length:'')+'</button></div>'
      +(tasksOpen?filterBar:'')
      +(tasksOpen?'<div class="stack" style="margin-top:7px"><input id="taskSearch" placeholder="'+escapeHtml(t('search'))+'" value="'+escapeHtml(taskQuery)+'"></div>':'')
      +(tasksOpen?(filtered.length?'<div class="task-rows" style="margin-top:7px">'+filtered.map(function(task){
          var engine=detectEngine(task);
          var when=formatActivityTime(task.updatedAt);
          return '<div class="task-row"><div class="task-main">'+engineLogo(engine)+'<div><strong>'+escapeHtml(task.title)+'</strong><small>'+escapeHtml(task.cwd)+(task.gitBranch?' · '+escapeHtml(task.gitBranch):'')+' · '+escapeHtml(task.status)+(when?' · '+when:'')+'</small></div></div><button data-relay="'+escapeHtml(task.threadId)+'">'+escapeHtml(t('open'))+'</button></div>';
        }).join('')+'</div>':'<div class="empty">'+(q||engineFilter?t('noMatch'):t('noTask'))+'</div>'):'');
    var toggle=document.querySelector('#toggleTasks');
    if(toggle) toggle.addEventListener('click',function(){
      tasksOpen=!tasksOpen;
      renderTasks(lastTasks);
      // Expand: re-read local Codex threads (not web-driven).
      if(tasksOpen&&api&&api.refreshTasks){
        api.refreshTasks().then(function(state){ if(state&&state.tasks) paint(state); }).catch(function(){});
      }
    });
    var search=document.querySelector('#taskSearch');
    if(search){
      search.addEventListener('input',function(){taskQuery=search.value;renderTasks(lastTasks);var el=document.querySelector('#taskSearch');if(el){el.focus();var n=el.value.length;try{el.setSelectionRange(n,n);}catch(e){}}});
    }
    taskBox.querySelectorAll('[data-engine-filter]').forEach(function(button){
      button.addEventListener('click',function(){
        var eng=button.getAttribute('data-engine-filter');
        engineFilter=engineFilter===eng?null:eng;
        renderTasks(lastTasks);
      });
    });
    var clearFilter=taskBox.querySelector('[data-engine-filter-clear]');
    if(clearFilter) clearFilter.addEventListener('click',function(){ engineFilter=null; renderTasks(lastTasks); });
    taskBox.querySelectorAll('[data-relay]').forEach(function(button){
      button.addEventListener('click',function(){
        if(!api) return;
        button.disabled=true;
        api.relayTask(button.getAttribute('data-relay')).then(function(){
          setStatusDetail('已打开接力终端。');
        }).catch(function(error){
          shortAlert(error);
        }).finally(function(){ try{ button.disabled=false; }catch(e){} });
      });
    });
  }
  var logEntries=[];
  var logStickBottom=true;
  var logView=document.querySelector('#logView');
  var logModal=document.querySelector('#logModal');
  function formatLogTs(ts){
    try{
      var d=new Date(ts);
      if(isNaN(d.getTime())) return String(ts||'');
      return d.toLocaleTimeString(undefined,{hour12:false})+'.'+String(d.getMilliseconds()).padStart(3,'0');
    }catch(e){ return String(ts||''); }
  }
  function renderLogView(){
    if(!logView) return;
    if(!logEntries.length){
      logView.innerHTML='<div class="log-line info"><span class="msg">'+escapeHtml(t('logEmpty'))+'</span></div>';
      return;
    }
    var html=logEntries.map(function(entry){
      var level=entry.level==='error'||entry.level==='warn'?entry.level:'info';
      return '<div class="log-line '+level+'"><span class="ts">'+escapeHtml(formatLogTs(entry.ts))+'</span><span class="lvl">['+escapeHtml(level)+']</span> <span class="msg">'+escapeHtml(entry.message||'')+'</span></div>';
    }).join('');
    var nearBottom=logView.scrollHeight-logView.scrollTop-logView.clientHeight<48;
    logView.innerHTML=html;
    if(logStickBottom||nearBottom) logView.scrollTop=logView.scrollHeight;
  }
  function loadLogs(){
    if(!api||!api.getLogs) return Promise.resolve();
    return api.getLogs().then(function(list){
      logEntries=Array.isArray(list)?list:[];
      renderLogView();
    }).catch(function(err){
      logEntries=[{ts:new Date().toISOString(),level:'error',message:'读取日志失败：'+(err&&err.message?err.message:String(err))}];
      renderLogView();
    });
  }
  function openLogModal(){
    if(!logModal) return;
    logModal.classList.add('open');
    logModal.setAttribute('aria-hidden','false');
    logStickBottom=true;
    loadLogs();
  }
  function closeLogModal(){
    if(!logModal) return;
    logModal.classList.remove('open');
    logModal.setAttribute('aria-hidden','true');
  }
  function bindUi(){
    var el;
    document.querySelectorAll('.nav-tabs [data-tab]').forEach(function(btn){
      btn.addEventListener('click',function(){ setActiveTab(btn.getAttribute('data-tab')||'guide'); });
    });
    setActiveTab(activeTab);
    if((el=document.querySelector('#saveRelay'))&&api) el.addEventListener('click',function(){api.setRelayUrl(relay.value);});
    if((el=document.querySelector('#saveName'))&&api) el.addEventListener('click',function(){api.setDisplayName(displayName.value);});
    if(startPair&&api) startPair.addEventListener('click',function(){api.startPairing();});
    if((el=document.querySelector('#recheck'))&&api) el.addEventListener('click',function(){
      el.disabled=true;
      detailDismissedText='';
      setStatusDetail(locale==='en'?'Detecting Node / Codex / Claude / Grok / Cursor / Antigravity / Gemini CLI / Pi…':'正在检测 Node / Codex / Claude / Grok / Cursor / Antigravity / Gemini CLI / Pi…');
      Promise.resolve(api.checkEnvironment()).then(function(state){
        if(state) paint(state);
      }).catch(function(error){
        shortAlert(error);
      }).finally(function(){ try{ el.disabled=false; }catch(e){} });
    });
    if((el=document.querySelector('#winMin'))&&api) el.addEventListener('click',function(){api.windowMinimize();});
    if((el=document.querySelector('#winClose'))&&api) el.addEventListener('click',function(){api.windowClose();});
    if((el=document.querySelector('#feedback'))&&api) el.addEventListener('click',function(){api.openFeedback();});
    if((el=document.querySelector('#starRepo'))&&api) el.addEventListener('click',function(){api.openRepo();});
    if(el=document.querySelector('#openLogs')) el.addEventListener('click',function(){ openLogModal(); });
    if(detailOpenLogs) detailOpenLogs.addEventListener('click',function(){ openLogModal(); });
    if(detailDismiss) detailDismiss.addEventListener('click',function(){
      detailDismissedText=(lastPaintState&&lastPaintState.detail)|| (detail&&detail.textContent)||'';
      setStatusDetail(locale==='en'
        ? 'Long error dismissed — open Logs if needed.'
        : '已收起长错误，需要时可点「日志」。');
    });
    if(el=document.querySelector('#logClose')) el.addEventListener('click',function(){ closeLogModal(); });
    if(logModal) logModal.addEventListener('click',function(ev){ if(ev.target===logModal) closeLogModal(); });
    if(logView) logView.addEventListener('scroll',function(){
      logStickBottom=logView.scrollHeight-logView.scrollTop-logView.clientHeight<48;
    });
    if((el=document.querySelector('#logRefresh'))&&api) el.addEventListener('click',function(){ loadLogs(); });
    if((el=document.querySelector('#logCopy'))&&api) el.addEventListener('click',function(){
      var text=logEntries.map(function(e){return (e.ts||'')+' ['+(e.level||'info')+'] '+(e.message||'');}).join('\\n');
      if(navigator.clipboard&&navigator.clipboard.writeText){
        navigator.clipboard.writeText(text).then(function(){ alert(t('logCopied')); }).catch(function(){ prompt('Copy logs:', text); });
      } else {
        prompt('Copy logs:', text);
      }
    });
    if((el=document.querySelector('#logClear'))&&api) el.addEventListener('click',function(){
      api.clearLogs().then(function(list){
        logEntries=Array.isArray(list)?list:[];
        renderLogView();
      }).catch(function(error){ alert(error&&error.message?error.message:String(error)); });
    });
    if((el=document.querySelector('#logOpenFile'))&&api) el.addEventListener('click',function(){
      api.openLogFile().catch(function(error){ alert(error&&error.message?error.message:String(error)); });
    });
    if(el=document.querySelector('#langZh')) el.addEventListener('click',function(){locale='zh-CN';try{localStorage.setItem('anytimevibe-locale',locale);}catch(e){} applyLocale(); paint(lastPaintState||initialState); refresh();});
    if(el=document.querySelector('#langEn')) el.addEventListener('click',function(){locale='en';try{localStorage.setItem('anytimevibe-locale',locale);}catch(e){} applyLocale(); paint(lastPaintState||initialState); refresh();});
  }
  function refresh(){
    if(!api||!api.getState) return;
    api.getState().then(function(state){ paint(state); }).catch(function(err){
      setStatusDetail('读取状态失败：'+(err&&err.message?err.message:String(err)));
    });
  }
  applyLocale();
  paint(initialState);
  bindUi();
  if(!api){
    setStatusDetail('预加载桥接失败：window.anytimeVibe 不可用。请重装客户端。');
  } else {
    try{ api.onState(function(state){ paint(state); }); }catch(e){ console.error(e); }
    try{
      if(api.onLog) api.onLog(function(entry){
        if(!entry) return;
        logEntries.push(entry);
        if(logEntries.length>1000) logEntries=logEntries.slice(-1000);
        if(logModal&&logModal.classList.contains('open')) renderLogView();
      });
    }catch(e){ console.error(e); }
    refresh();
  }
  })();
  </script></body></html>`;
}


async function loadConfig(): Promise<void> {
  configPath = path.join(app.getPath("userData"), "agent-config.json");
  try {
    config = JSON.parse(await fs.readFile(configPath, "utf8")) as AgentConfig;
  } catch {
    config = {
      relayUrl: process.env.ANYTIMEVIBE_RELAY_URL ?? DEFAULT_RELAY_URL,
      agentId: crypto.randomUUID(),
      displayName: os.hostname(),
      workspaces: [],
      sequence: 0
    };
  }
  let dirty = false;
  if (!config.agentId) {
    config.agentId = crypto.randomUUID();
    dirty = true;
  }
  // Local test: ANYTIMEVIBE_RELAY_URL always wins so dev:agent:local does not stick to prod.
  const envRelay = process.env.ANYTIMEVIBE_RELAY_URL?.trim().replace(/\/$/, "");
  if (envRelay && /^https?:\/\//.test(envRelay) && config.relayUrl !== envRelay) {
    config.relayUrl = envRelay;
    dirty = true;
  }
  if (!config.relayUrl) {
    config.relayUrl = envRelay || DEFAULT_RELAY_URL;
    dirty = true;
  }
  if (!config.displayName?.trim()) {
    config.displayName = os.hostname();
    dirty = true;
  }
  config.workspaces ??= [];
  config.workspaceBookmarks ??= {};
  config.directoryBookmarks ??= {};
  config.sequence ??= 0;
  config.processedCommandIds ??= {};
  const commandCutoff = Date.now() - 24 * 60 * 60 * 1000;
  config.processedCommandIds = Object.fromEntries(
    Object.entries(config.processedCommandIds).filter(([, timestamp]) => Number(timestamp) >= commandCutoff).slice(-2000)
  );
  // Sanitize offline push queue from disk (ignore corrupt entries).
  if (Array.isArray(config.pendingPushHints)) {
    config.pendingPushHints = config.pendingPushHints
      .filter((item): item is PendingPushHint =>
        Boolean(item)
        && (item.hint === "approval" || item.hint === "completed")
        && typeof item.occurredAt === "string"
      )
      .slice(-50);
  } else {
    config.pendingPushHints = [];
  }
  configureEngineUpdateNetwork({ relayUrl: config.relayUrl });
  if (dirty) await saveConfig();
  publicState = {
    ...publicState,
    relayUrl: config.relayUrl,
    displayName: resolvedDisplayName(),
    workspaces: config.workspaces,
    agentVersion: agentAppVersion(),
    environmentReady: false
  };
  activateMacWorkspaceBookmarks();
}

const macBookmarkStoppers: Array<() => void> = [];

function activateMacWorkspaceBookmarks(): void {
  if (process.platform !== "darwin") return;
  for (const stop of macBookmarkStoppers.splice(0)) {
    try { stop(); } catch { /* ignore */ }
  }
  const bookmarks = config.workspaceBookmarks || {};
  const folders = [
    ...(config.workspaces || []).map((workspace) => ({ path: workspace.path, bookmark: bookmarks[workspace.id] })),
    ...Object.entries(config.directoryBookmarks || {}).map(([folderPath, bookmark]) => ({ path: folderPath, bookmark }))
  ];
  for (const workspace of folders) {
    const bookmark = workspace.bookmark;
    if (!bookmark) continue;
    try {
      const stop = app.startAccessingSecurityScopedResource(bookmark) as (() => void) | undefined;
      if (typeof stop === "function") macBookmarkStoppers.push(stop);
      grantMacFsAccessRoot(workspace.path);
      logInfo("\u5df2\u6fc0\u6d3b\u5de5\u4f5c\u533a\u4e66\u7b7e\u8bbf\u95ee", workspace.path);
    } catch (error) {
      logWarn("\u6fc0\u6d3b\u5de5\u4f5c\u533a\u4e66\u7b7e\u5931\u8d25", `${workspace.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function rememberMacDirectoryAccess(selected: string, bookmark?: string): Promise<void> {
  if (process.platform !== "darwin") return;
  if (bookmark) {
    const stop = app.startAccessingSecurityScopedResource(bookmark) as (() => void) | undefined;
    if (typeof stop === "function") macBookmarkStoppers.push(stop);
    config.directoryBookmarks = { ...(config.directoryBookmarks || {}), [selected]: bookmark };
  }
  grantMacFsAccessRoot(selected);
  if (bookmark) await saveConfig();
}

async function ensureMacFolderAccess(targetPath: string, reason: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  if (process.platform !== "darwin" || !isMacTccProtectedPath(resolved)) return resolved;
  if (canProbePathWithoutPrompt(resolved, workspaceAllowRoots())) {
    grantMacFsAccessRoot(resolved);
    return resolved;
  }
  const result = await dialog.showOpenDialog({
    title: "\u6388\u6743\u8bbf\u95ee\u4efb\u52a1\u76ee\u5f55",
    message: reason || "\u9700\u8981\u6388\u6743\u8bbf\u95ee\u8be5\u6587\u4ef6\u5939\u540e\u624d\u80fd\u7ee7\u7eed",
    defaultPath: resolved,
    properties: ["openDirectory", "createDirectory"],
    securityScopedBookmarks: true
  });
  if (result.canceled || !result.filePaths[0]) {
    throw new Error("\u672a\u6388\u6743\u8bbf\u95ee\u8be5\u6587\u4ef6\u5939\uff0c\u5df2\u53d6\u6d88\u64cd\u4f5c");
  }
  const selected = path.resolve(result.filePaths[0]);
  const bookmark = Array.isArray(result.bookmarks) ? result.bookmarks[0] : undefined;
  const relative = path.relative(selected, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("请选择任务目录或它的上级文件夹进行授权");
  }
  await rememberMacDirectoryAccess(selected, bookmark);
  return resolved;
}

// ---------------------------------------------------------------------------
// Toolchain discovery / install — platform implementations are deliberately
// separate so Windows fixes never change macOS behavior (and vice versa).
// ---------------------------------------------------------------------------

let cachedMacLoginPath: string | null = null;
let cachedWindowsPath: string | null = null;
/** Extra dirs discovered from `npm prefix/bin -g` after install. */
let extraWindowsPathDirs: string[] = [];

async function pathExists(filePath: string): Promise<boolean> {
  return safePathExists(filePath, workspaceAllowRoots());
}

// ---- macOS PATH (login shell + Homebrew/nvm) ----

/** GUI apps on macOS often miss Homebrew/nvm PATH; rebuild from login shell + common locations. */
async function resolveMacLoginPath(): Promise<string> {
  if (cachedMacLoginPath) return cachedMacLoginPath;
  const parts = new Set(
    (process.env.PATH ?? "").split(":").filter((segment) => filterMacLoginPathSegment(segment))
  );
  const home = os.homedir();
  for (const dir of [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    path.join(home, ".local", "bin"),
    path.join(home, ".nvm", "current", "bin"),
    path.join(home, ".fnm", "current", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".asdf", "shims"),
    path.join(home, "Library", "Application Support", "fnm", "aliases", "default")
  ]) {
    parts.add(dir);
  }
  for (const shell of ["/bin/zsh", "/bin/bash"]) {
    try {
      const result = await execFileAsync(shell, ["-ilc", "printf %s \"$PATH\""], {
        env: process.env,
        timeout: 8_000,
        maxBuffer: 1024 * 1024
      });
      for (const segment of String(result.stdout).trim().split(":")) {
        if (segment && filterMacLoginPathSegment(segment)) parts.add(segment);
      }
      break;
    } catch {
      // try next shell
    }
  }
  cachedMacLoginPath = [...parts].join(":");
  return cachedMacLoginPath;
}

async function applyMacLoginPathToProcess(): Promise<void> {
  if (process.platform !== "darwin") return;
  cachedMacLoginPath = null;
  const home = os.homedir();
  const extras = [
    path.join(home, ".grok", "bin"),
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin"
  ].join(":");
  const login = await resolveMacLoginPath();
  process.env.PATH = `${extras}:${login}`;
}

async function findOnMacPath(command: string): Promise<string | null> {
  const loginPath = await resolveMacLoginPath();
  const home = os.homedir();
  const candidates: string[] = [];
  for (const dir of loginPath.split(":")) {
    if (dir) candidates.push(path.join(dir, command));
  }
  candidates.unshift(
    path.join(home, ".grok", "bin", command),
    path.join(home, ".local", "bin", command),
    path.join(home, ".claude", "local", command),
    path.join("/opt/homebrew/bin", command),
    path.join("/usr/local/bin", command),
    path.join("/usr/bin", command)
  );
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await pathExists(candidate)) return candidate;
  }
  for (const shell of ["/bin/zsh", "/bin/bash"]) {
    try {
      const result = await execFileAsync(shell, ["-ilc", `command -v ${command}`], {
        env: { ...process.env, PATH: loginPath },
        timeout: 8_000
      });
      const found = String(result.stdout).trim().split(/\r?\n/).find(Boolean);
      if (found && !found.includes("not found") && await pathExists(found)) return found;
    } catch {
      // try next shell
    }
  }
  return null;
}

async function macCommandVersion(command: string, args: string[]): Promise<string | null> {
  try {
    const loginPath = await resolveMacLoginPath();
    const result = await execFileAsync(command, args, {
      env: { ...process.env, PATH: loginPath },
      timeout: 8_000
    });
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    return text || null;
  } catch {
    return null;
  }
}

// ---- Windows PATH (registry + common Node/npm dirs) ----

function expandWindowsEnvVars(value: string): string {
  return value.replace(/%([^%]+)%/g, (_match, name: string) => process.env[name] ?? process.env[name.toUpperCase()] ?? "");
}

async function readWindowsRegistryPath(rootKey: string): Promise<string[]> {
  try {
    const result = await execFileAsync("reg.exe", ["query", rootKey, "/v", "Path"], {
      windowsHide: true,
      timeout: 5_000
    });
    const line = String(result.stdout)
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => /^Path\s+REG_/i.test(item));
    if (!line) return [];
    const value = line.replace(/^Path\s+REG_\w+\s+/i, "").trim();
    return expandWindowsEnvVars(value).split(";").map((part) => part.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** GUI apps on Windows often inherit a stripped PATH; rebuild from registry + Node install dirs. */
async function resolveWindowsPath(): Promise<string> {
  if (cachedWindowsPath) return cachedWindowsPath;
  const parts = new Set((process.env.PATH ?? "").split(";").filter(Boolean));
  const home = os.homedir();
  for (const dir of await readWindowsRegistryPath("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment")) parts.add(dir);
  for (const dir of await readWindowsRegistryPath("HKCU\\Environment")) parts.add(dir);
  for (const dir of [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "nodejs"),
    path.join(process.env.LOCALAPPDATA || "", "Programs", "nodejs"),
    path.join(process.env.APPDATA || "", "npm"),
    path.join(home, "AppData", "Roaming", "npm"),
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "bin"),
    path.join(home, ".claude", "local"),
    path.join(home, "AppData", "Local", "Claude"),
    path.join(home, "AppData", "Local", "Programs", "Claude"),
    path.join(home, "AppData", "Local", "Programs", "claude"),
    path.join(home, "AppData", "Local", "fnm"),
    path.join(home, ".fnm"),
    path.join(home, "scoop", "shims"),
    path.join(home, "AppData", "Local", "Programs", "fnm"),
    // nvm-windows keeps node/npm under NVM_HOME / NVM_SYMLINK
    process.env.NVM_HOME || "",
    process.env.NVM_SYMLINK || "",
    path.join(process.env.APPDATA || "", "nvm"),
    // Antigravity grep_search shells out to `grep`; Git for Windows ships it under usr\bin.
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "usr", "bin"),
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Git", "usr", "bin"),
    ...extraWindowsPathDirs
  ]) {
    if (dir) parts.add(dir);
  }
  // Expand nvm version dirs one level so active installs are searchable.
  const nvmHome = process.env.NVM_HOME || path.join(process.env.APPDATA || "", "nvm");
  if (nvmHome) {
    try {
      const entries = await fs.readdir(nvmHome, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && /^v?\d/.test(entry.name)) {
          parts.add(path.join(nvmHome, entry.name));
        }
      }
    } catch {
      // optional
    }
  }
  cachedWindowsPath = [...parts].join(";");
  return cachedWindowsPath;
}

async function applyWindowsPathToProcess(): Promise<void> {
  if (process.platform !== "win32") return;
  cachedWindowsPath = null;
  process.env.PATH = await resolveWindowsPath();
}

/** Ask npm where global bins live — critical on Win10 when APPDATA\\npm is not on PATH. */
async function resolveNpmGlobalDirs(npmCmd: string): Promise<string[]> {
  const dirs: string[] = [];
  const run = async (args: string[]): Promise<string> => {
    const result = await execFileAsync(process.env.ComSpec ?? "cmd.exe", windowsCmdArguments(npmCmd, args), {
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: process.env,
      timeout: 15_000,
      cwd: os.homedir()
    });
    return `${result.stdout ?? ""}`.trim().split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
  };
  try {
    const bin = await run(["bin", "-g"]);
    if (bin) dirs.push(bin);
  } catch {
    // older npm may not support bin -g the same way
  }
  try {
    const prefix = await run(["prefix", "-g"]);
    if (prefix) {
      dirs.push(prefix);
      dirs.push(path.join(prefix, "node_modules", ".bin"));
    }
  } catch {
    // ignore
  }
  try {
    const npmDir = path.dirname(normalizeWindowsCommandPath(npmCmd));
    if (npmDir) dirs.push(npmDir);
  } catch {
    // ignore
  }
  const appdataNpm = path.join(process.env.APPDATA || "", "npm");
  if (appdataNpm) dirs.push(appdataNpm);
  return [...new Set(dirs.filter(Boolean))];
}

async function rememberNpmGlobalDirs(npmCmd: string): Promise<string[]> {
  const dirs = await resolveNpmGlobalDirs(npmCmd);
  extraWindowsPathDirs = [...new Set([...extraWindowsPathDirs, ...dirs])];
  cachedWindowsPath = null;
  await applyWindowsPathToProcess();
  return extraWindowsPathDirs;
}

/** Read the same relative target that npm's read-cmd-shim validates on upgrades. */
function codexWindowsNpmShimEntry(command: string, text: string): string | null {
  const relative = /\.cmd$/i.test(command)
    ? text.match(/"%(?:~dp0|dp0%)\\([^"\r\n]+)"\s+%\*/)?.[1]
    : /\.ps1$/i.test(command)
      ? text.match(/"\$basedir\/([^"\r\n]+)"\s+\$args/)?.[1]
      : text.match(/"\$basedir\/([^"\r\n]+)"\s+"\$@"/)?.[1];
  return relative ? path.resolve(path.dirname(command), relative.replace(/[\\/]/g, path.sep)) : null;
}

/** Recognize only the complete launcher written by older AnytimeVibe clients. */
function legacyCodexWindowsShimEntry(text: string): string | null {
  const match = text.match(/^@ECHO off\r?\nSETLOCAL\r?\nSET "_CODEX_JS=([^"\r\n]+)"\r?\nIF NOT EXIST "%_CODEX_JS%" \(\r?\n  echo Codex package missing: %_CODEX_JS% 1>&2\r?\n  exit \/b 1\r?\n\)\r?\n"[^"\r\n]+" "%_CODEX_JS%" %\*\r?\n?$/i);
  const entry = match?.[1];
  return entry && path.isAbsolute(entry) && /[\\/]node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(entry)
    ? entry : null;
}

/**
 * Migrate our old non-npm cmd shim without --force or deleting a package tree.
 * npm rejects that shim with EEXIST. Leave official shims for npm to update;
 * refuse unrelated files, and keep a recoverable backup of our legacy launcher.
 */
async function withCodexWindowsNpmShimRepair(prefix: string, install: () => Promise<void>): Promise<void> {
  if (!path.isAbsolute(prefix) || path.dirname(path.resolve(prefix)) === path.resolve(prefix)) {
    throw new Error("Codex npm 安装目录无效，请重新检测 Node.js 环境。");
  }
  const entry = path.join(prefix, "node_modules", "@openai", "codex", "bin", "codex.js");
  const legacy: string[] = [];
  // Check all three shims before moving anything, including PowerShell's shim.
  for (const name of ["codex", "codex.cmd", "codex.ps1"]) {
    const command = path.join(prefix, name);
    let stat;
    try { stat = await fs.lstat(command); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const text = stat.isFile() && stat.size <= 64_000 ? await fs.readFile(command, "utf8") : "";
    const target = codexWindowsNpmShimEntry(command, text);
    if (target && target.toLowerCase() === entry.toLowerCase()) continue;
    if (name === "codex.cmd" && legacyCodexWindowsShimEntry(text)) {
      legacy.push(command);
      continue;
    }
    throw new Error(`文件 ${command} 已存在，无法确认它属于官方 Codex npm 安装。已保留原文件；请先将它改名或确认其来源后再安装。`);
  }

  const backups: Array<{ command: string; backup: string }> = [];
  try {
    for (const command of legacy) {
      const backupDir = await fs.mkdtemp(path.join(prefix, ".anytimevibe-codex-backup-"));
      const backup = path.join(backupDir, path.basename(command));
      await fs.rename(command, backup);
      backups.push({ command, backup });
      logInfo("已备份旧版 Codex 启动器，交由 npm 重新生成", backup);
    }
    await install();
  } catch (error) {
    // npm normally rolls its package tree back on failure. Restore our launcher
    // only when npm has not installed a replacement; never overwrite a new file.
    for (const { command, backup } of backups) {
      if (await pathExists(command)) continue;
      try { await fs.rename(backup, command); } catch (restoreError) {
        logWarn("恢复 Codex 启动器失败，原文件仍在备份目录", `${backup}: ${String(restoreError)}`);
      }
    }
    throw error;
  }
}

async function discoverCodexOnWindows(): Promise<string | null> {
  await applyWindowsPathToProcess();
  const home = os.homedir();
  const winPath = await resolveWindowsPath();
  const probes = [
    ...extraWindowsPathDirs.flatMap((dir) => [
      path.join(dir, "codex.cmd"),
      path.join(dir, "codex.exe")
    ]),
    await findOnWindowsPath("codex.cmd"),
    await findOnWindowsPath("codex.exe"),
    ...winPath.split(";").filter(Boolean).flatMap((dir) => [
      path.join(dir, "codex.cmd"), path.join(dir, "codex.exe")
    ]),
    path.join(process.env.APPDATA || "", "npm", "codex.cmd"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "codex.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "codex.cmd")
  ];
  let incompatible: string | null = null;
  for (const candidate of new Set(probes)) {
    if (!candidate || !(await pathExists(candidate))) continue;
    if (/\.cmd$/i.test(candidate)) {
      try {
        const text = await fs.readFile(candidate, "utf8");
        const entry = codexWindowsNpmShimEntry(candidate, text) || legacyCodexWindowsShimEntry(text);
        if (entry && !(await pathExists(entry))) continue;
      } catch { continue; }
    }
    const probe = await probeCodexVersionOutput(candidate);
    if (isCodexCompatibleVersion(probe.version)) return candidate;
    if (probe.version && !incompatible) incompatible = candidate;
  }
  return incompatible;
}

function parseNodeMajorVersion(version: string | null | undefined): number | null {
  const match = String(version || "").trim().match(/^v?(\d+)/i);
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isFinite(major) ? major : null;
}

/** Keep Node's proxy warning off the version we store and show. */
function codexVersionFromOutput(raw: string | null | undefined): string | null {
  const lines = String(raw || "")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line
      && !/^\(node:\d+\)/i.test(line)
      && !/UNDICI-EHPA|ExperimentalWarning|EnvHttpProxyAgent|trace-warnings/i.test(line));
  const text = lines.join("\n");
  const match = text.match(/codex-cli\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?)/i)
    || text.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?)\b/);
  return match?.[1] ?? null;
}

async function probeCodexVersionOutput(command: string): Promise<{ version: string | null; raw: string }> {
  try {
    const winPath = await resolveWindowsPath();
    const result = await execFileAsync(process.env.ComSpec ?? "cmd.exe", windowsCmdArguments(command, ["--version"]), {
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: { ...process.env, PATH: winPath },
      timeout: 20_000
    });
    const raw = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    return { version: codexVersionFromOutput(raw), raw };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    const raw = `${err.stdout ?? ""}${err.stderr ?? ""}${err.message ?? ""}`.trim();
    return { version: null, raw };
  }
}

async function npmGlobalCodexPlatformReady(npmCmd: string, prefix?: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const root = prefix ? path.join(prefix, "node_modules") : await npmGlobalRoot(npmCmd);
    if (!root) return { ok: false, detail: "无法读取 npm root -g" };
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const pkgRoot = path.join(root, "@openai", "codex");
    const entryJs = path.join(pkgRoot, "bin", "codex.js");
    if (!(await pathExists(entryJs))) {
      return {
        ok: false,
        detail: `全局包不完整：缺少 ${entryJs}（常见于残留的 codex.cmd 启动器，或 prefix 与 %APPDATA%\\npm 不一致）`
      };
    }
    const platformPkg = path.join(pkgRoot, "node_modules", "@openai", `codex-win32-${arch}`);
    const altPkg = path.join(root, "@openai", `codex-win32-${arch}`);
    const present = (await pathExists(platformPkg)) || (await pathExists(altPkg));
    if (present) return { ok: true, detail: platformPkg };
    return {
      ok: false,
      detail: `缺少平台包 @openai/codex-win32-${arch}（常见于 Node < 16，npm 会跳过 optionalDependencies）`
    };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function runNpmText(npmCmd: string, args: string[]): Promise<string> {
  const result = await execFileAsync(process.env.ComSpec ?? "cmd.exe", windowsCmdArguments(npmCmd, args), {
    windowsHide: true,
    windowsVerbatimArguments: true,
    env: process.env,
    timeout: 20_000,
    cwd: os.homedir()
  });
  return `${result.stdout ?? ""}`.trim().split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
}

async function npmGlobalRoot(npmCmd: string): Promise<string> {
  try {
    return await runNpmText(npmCmd, ["root", "-g"]);
  } catch {
    return "";
  }
}

async function npmGlobalPrefix(npmCmd: string): Promise<string> {
  try {
    return await runNpmText(npmCmd, ["prefix", "-g"]);
  } catch {
    return "";
  }
}

/** Absolute path to the real package entry (ignores broken AppData shims). */
async function resolveNpmGlobalCodexEntry(npmCmd: string, prefix?: string): Promise<string | null> {
  if (prefix) {
    const entry = path.join(prefix, "node_modules", "@openai", "codex", "bin", "codex.js");
    return await pathExists(entry) ? entry : null;
  }
  const root = await npmGlobalRoot(npmCmd);
  if (root) {
    const entryJs = path.join(root, "@openai", "codex", "bin", "codex.js");
    if (await pathExists(entryJs)) return entryJs;
  }
  // Some broken installs leave files only under Program Files while shim points at AppData.
  const fallbacks = [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "node_modules", "@openai", "codex", "bin", "codex.js"),
    path.join(process.env.APPDATA || "", "npm", "node_modules", "@openai", "codex", "bin", "codex.js")
  ];
  for (const candidate of fallbacks) {
    if (candidate && await pathExists(candidate)) return candidate;
  }
  return null;
}

/** True when global @openai/codex package files are actually on disk (not just an orphan shim). */
async function npmGlobalCodexPackageComplete(npmCmd: string, prefix?: string): Promise<boolean> {
  return Boolean(await resolveNpmGlobalCodexEntry(npmCmd, prefix));
}

/**
 * Use only npm's own launcher in the installed prefix. Custom absolute-path
 * launchers are not recognized by npm and cause EEXIST on the next upgrade.
 */
async function ensureCodexWindowsLauncher(npmCmd: string, prefix: string): Promise<string | null> {
  const entryJs = await resolveNpmGlobalCodexEntry(npmCmd, prefix);
  if (!entryJs) return null;
  const launcher = path.join(prefix, "codex.cmd");
  try {
    const text = await fs.readFile(launcher, "utf8");
    const entry = codexWindowsNpmShimEntry(launcher, text);
    return entry?.toLowerCase() === entryJs.toLowerCase() ? launcher : null;
  } catch { return null; }
}

async function findOnWindowsPath(command: string): Promise<string | null> {
  const winPath = await resolveWindowsPath();
  try {
    const result = await execFileAsync("where.exe", [command], {
      env: { ...process.env, PATH: winPath },
      windowsHide: true,
      timeout: 8_000
    });
    const found = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (found) return found;
  } catch {
    // fall through
  }
  const names = /\.(cmd|exe|bat)$/i.test(command)
    ? [command]
    : [command, `${command}.cmd`, `${command}.exe`, `${command}.bat`];
  for (const dir of winPath.split(";")) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await pathExists(candidate)) return candidate;
    }
  }
  return null;
}

async function windowsCommandVersion(command: string, args: string[]): Promise<string | null> {
  try {
    const winPath = await resolveWindowsPath();
    const result = await execFileAsync(process.env.ComSpec ?? "cmd.exe", windowsCmdArguments(command, args), {
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: { ...process.env, PATH: winPath },
      timeout: 15_000
    });
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    return text || null;
  } catch {
    return null;
  }
}

// ---- Shared thin dispatchers (no platform-specific logic inside) ----

/** Apply platform tool PATH for child processes. Windows and macOS implementations are independent. */
async function applyLoginPathToProcess(): Promise<void> {
  if (process.platform === "win32") {
    await applyWindowsPathToProcess();
    return;
  }
  if (process.platform === "darwin") {
    await applyMacLoginPathToProcess();
  }
}

async function findOnPath(command: string): Promise<string | null> {
  if (process.platform === "win32") return findOnWindowsPath(command);
  if (process.platform === "darwin") return findOnMacPath(command);
  return null;
}

async function commandVersion(command: string, args: string[]): Promise<string | null> {
  if (process.platform === "win32") return windowsCommandVersion(command, args);
  if (process.platform === "darwin") return macCommandVersion(command, args);
  return null;
}

async function detectEnvironment(): Promise<EnvironmentState> {
  await applyLoginPathToProcess();
  const nodeCommand = process.platform === "win32"
    ? await findOnWindowsPath("node.exe")
    : await findOnMacPath("node");
  const nodeOutput = nodeCommand ? await commandVersion(nodeCommand, ["--version"]) : null;
  const configuredCodex = process.env.CODEX_COMMAND
    ? (process.platform === "win32" ? normalizeWindowsCommandPath(process.env.CODEX_COMMAND) : process.env.CODEX_COMMAND)
    : null;
  const discoveredCodex = configuredCodex
    ?? (process.platform === "win32" ? await discoverCodexOnWindows() : await findOnMacPath("codex"));
  if (discoveredCodex) {
    codexCommand = process.platform === "win32" ? normalizeWindowsCommandPath(discoveredCodex) : discoveredCodex;
  }
  const codexOutput = discoveredCodex ? await commandVersion(codexCommand, ["--version"]) : null;
  const detectedVersion = codexVersionFromOutput(codexOutput);
  if (detectedVersion) codexVersion = detectedVersion;
  return {
    platform: initialEnvironment.platform,
    nodeInstalled: Boolean(nodeOutput),
    ...(nodeOutput ? { nodeVersion: nodeOutput } : {}),
    codexInstalled: Boolean(detectedVersion),
    ...(detectedVersion ? { codexVersion: detectedVersion } : {}),
    codexCompatible: isCodexCompatibleVersion(detectedVersion)
  };
}

/** Codex-only probe for Codex install/login helpers. Never gates the relay connection. */
async function findCodex(): Promise<void> {
  const environment = await detectEnvironment();
  updateState({ environment });
  if (!environment.nodeInstalled) throw new Error("未检测到 Node.js，请先完成环境安装。");
  if (!environment.codexInstalled) throw new Error("未检测到 Codex CLI，请点击环境检测区域的一键安装。");
  if (!environment.codexCompatible) {
    throw new Error(
      environment.codexVersion
        ? `Codex CLI 版本不兼容（需要 ${CODEX_COMPAT_LABEL}，当前 ${environment.codexVersion}）。Claude / Grok 任务不受影响。`
        : `Codex CLI 版本不兼容（需要 ${CODEX_COMPAT_LABEL}）。Claude / Grok 任务不受影响。`
    );
  }
}

/** True when at least one supported coding engine is usable for remote tasks. */
function anyCodingEngineReady(
  environment: EnvironmentState = publicState.environment,
  engines: CliEngineInfo[] = publicState.availableEngines
): boolean {
  if (environment.codexCompatible) return true;
  return engines.some((item) => item.ready);
}

/** Status for the agent panel — never mark incompatible solely because Codex is missing. */
function statusForEngineAvailability(options: {
  environment?: EnvironmentState;
  engines?: CliEngineInfo[];
  paired?: boolean;
}): PublicState["status"] {
  const environment = options.environment ?? publicState.environment;
  const engines = options.engines ?? publicState.availableEngines;
  const paired = options.paired ?? Boolean(config.hostId && config.encryptedAgentToken && config.encryptedSyncKey);
  if (!anyCodingEngineReady(environment, engines)) return "incompatible";
  if (socket?.readyState === WebSocket.OPEN) return "online";
  if (paired) return publicState.status === "connecting" ? "connecting" : "offline";
  if (config.pairing) return "pairing";
  if (config.relayUrl) return "waiting_pairing";
  return "unconfigured";
}

// ---- Windows-only Codex install (in-process npm; console only for login) ----

async function runWindowsCommand(
  command: string,
  args: string[],
  onChunk?: (text: string) => void
): Promise<void> {
  if (process.platform !== "win32") throw new Error("runWindowsCommand is Windows-only");
  await applyWindowsPathToProcess();
  // Run npm through node when possible: structured arguments preserve spaces in
  // --prefix and avoid cmd quoting/expansion on fresh Windows installations.
  let executable = command;
  let commandArgs = args;
  if (/npm\.cmd$/i.test(command)) {
    const npmDir = path.dirname(normalizeWindowsCommandPath(command));
    const npmCli = path.join(npmDir, "node_modules", "npm", "bin", "npm-cli.js");
    const node = await findOnWindowsPath("node.exe");
    if (node && await pathExists(npmCli)) {
      executable = node;
      commandArgs = [npmCli, ...args];
    }
  }
  let combined = "";
  try {
    await execFileWithTreeKill(executable, commandArgs, {
      timeoutMs: 5 * 60_000, env: process.env, cwd: os.homedir(), maxBuffer: 2 * 1024 * 1024,
      onOutput: (text) => {
        combined = `${combined}${text}`.slice(-4_000);
        onChunk?.(combined);
      }
    });
  } catch (error) {
    const result = error as { stdout?: string; stderr?: string; message?: string };
    throw new Error(combined.trim() || `${result.stdout || ""}${result.stderr || ""}`.trim() || result.message || "npm 安装失败");
  }
}

/** Keep remote client installation blocked until an external command really finishes. */
function trackExternalClientOperation(
  completionPath: string,
  release: () => void,
  onComplete?: () => void
): () => void {
  let finished = false;
  let polling = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    release();
    void fs.unlink(completionPath).catch(() => undefined);
    try { onComplete?.(); } catch (error) { logWarn("鎺ュ姏缁堢缁撴潫澶勭悊澶辫触", error); }
  };
  const timer = setInterval(() => {
    if (finished || polling) return;
    polling = true;
    void fs.readFile(completionPath, "utf8").then((value) => {
      if (value.trim() === "complete") finish();
    }).catch(() => undefined).finally(() => { polling = false; });
  }, 1000);
  timer.unref();
  return finish;
}

async function beginExternalTaskHandoff(threadId: string): Promise<void> {
  const count = retainExternalHandoff(threadId);
  if (count > 1) return;
  try {
    const stored = taskStore.get(threadId);
    if (stored) {
      stored.status = "active";
      stored.updatedAt = Date.now() / 1000;
      await taskStore.upsert(stored);
    }
    touchAgentTask(threadId, { status: "active" });
    await publishStoredTaskSnapshot(threadId).catch(() => undefined);
    await publishHostStatus({ refresh: false }).catch(() => undefined);
  } catch (error) {
    releaseExternalHandoff(threadId);
    throw error;
  }
}

function retainExternalHandoff(threadId: string): number {
  const count = (externalHandoffCountByThread.get(threadId) || 0) + 1;
  externalHandoffCountByThread.set(threadId, count);
  return count;
}

function releaseExternalHandoff(threadId: string): boolean {
  const count = externalHandoffCountByThread.get(threadId) || 0;
  if (count <= 0) return false;
  if (count > 1) {
    externalHandoffCountByThread.set(threadId, count - 1);
    return false;
  }
  externalHandoffCountByThread.delete(threadId);
  return true;
}

async function finishExternalTaskHandoff(threadId: string): Promise<void> {
  if (!releaseExternalHandoff(threadId)) return;
  const stored = taskStore.get(threadId);
  if (stored) {
    // The external TUI does not report whether the last request completed or the
    // user simply closed it. Preserve an imported terminal status; otherwise mark
    // the unobserved handoff as interrupted and leave the task easy to find.
    if (isInProgressStoredStatus(stored.status)) stored.status = "interrupted";
    stored.updatedAt = Date.now() / 1000;
    await taskStore.upsert(stored);
  }
  touchAgentTask(threadId, {
    status: stored?.status || "interrupted",
    ...(stored?.engine ? { engine: stored.engine } : {})
  });
  await publishStoredTaskSnapshot(threadId).catch(() => undefined);
  await publishHostStatus({ refresh: false }).catch(() => undefined);
}

/** Wait-on-return WScript owns the console; the receipt precedes its final pause. */
async function launchWindowsVisibleScript(
  script: string,
  extension: "cmd" | "ps1",
  onComplete?: () => void
): Promise<void> {
  const release = reserveClientOperation();
  let finish = release;
  try {
    const directory = await fs.mkdtemp(path.join(app.getPath("temp"), "anytimevibe-console-"));
    finish = trackExternalClientOperation(path.join(directory, "complete"), release, onComplete);
    await fs.writeFile(path.join(directory, `payload.${extension}`), script, "utf8");
    // Relative paths avoid CALL's second expansion of percent signs in user directories.
    const runner = [
      "@echo off", "setlocal DisableDelayedExpansion", "pushd .",
      extension === "cmd" ? "call payload.cmd" : "powershell.exe -NoLogo -ExecutionPolicy Bypass -File .\\payload.ps1",
      "popd", ">complete echo complete", "echo.", "pause", "endlocal", ""
    ].join("\r\n");
    await fs.writeFile(path.join(directory, "runner.cmd"), runner, "utf8");
    const vbsPath = path.join(directory, "launcher.vbs");
    const vbs = [
      'Set launcher = CreateObject("WScript.Shell")',
      `launcher.CurrentDirectory = "${directory.replace(/"/g, '""')}"`,
      'launcher.Run "cmd /d /c runner.cmd", 1, True'
    ].join("\r\n");
    await fs.writeFile(vbsPath, vbs, "utf8");
    const wscript = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
    const child = spawn(wscript, [vbsPath], { stdio: "ignore", windowsHide: true, cwd: directory });
    await new Promise<void>((resolve, reject) => {
      child.once("error", (error) => { finish(); reject(new Error(`无法打开控制台：${error.message}`)); });
      child.once("spawn", () => resolve());
      child.once("close", () => {
        // A killed launcher does not prove its installer children have stopped.
        void fs.readFile(path.join(directory, "complete"), "utf8").then((value) => {
          if (value.trim() === "complete") finish();
        }).catch(() => logWarn("外部终端操作未确认结束", "客户端保持在线；客户端升级将继续等待，以免中断仍在运行的安装或接力命令。"));
      });
    });
    child.unref();
  } catch (error) {
    finish();
    throw error;
  }
}

/** Visible console from Electron GUI on Windows (WScript is more reliable than cmd start). */
async function openWindowsVisibleConsole(lines: string[], onComplete?: () => void): Promise<void> {
  if (process.platform !== "win32") throw new Error("openWindowsVisibleConsole is Windows-only");
  return launchWindowsVisibleScript([
    "@echo off",
    "setlocal EnableExtensions",
    "chcp 65001 >nul",
    "title AnytimeVibe",
    "for /f \"tokens=2*\" %%A in ('reg query \"HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\" /v Path 2^>nul') do set \"SYSPATH=%%B\"",
    "for /f \"tokens=2*\" %%A in ('reg query \"HKCU\\Environment\" /v Path 2^>nul') do set \"USERPATH=%%B\"",
    "set \"PATH=%SYSPATH%;%USERPATH%;%ProgramFiles%\\nodejs;%APPDATA%\\npm;%PATH%\"",
    ...lines,
    "echo.",
    "endlocal",
    ""
  ].join("\r\n"), "cmd", onComplete);
}

/**
 * Run a visible Windows console script and wait until it exits (no pause).
 * Used for CLI upgrades so we can re-detect immediately afterward.
 */
async function runWindowsVisibleConsoleAndWait(lines: string[]): Promise<void> {
  if (process.platform !== "win32") throw new Error("runWindowsVisibleConsoleAndWait is Windows-only");
  const stamp = Date.now();
  const scriptPath = path.join(app.getPath("temp"), `anytimevibe-update-${stamp}.cmd`);
  const vbsPath = path.join(app.getPath("temp"), `anytimevibe-update-${stamp}.vbs`);
  const script = [
    "@echo off",
    "setlocal EnableExtensions",
    "chcp 65001 >nul",
    "title AnytimeVibe Update",
    "for /f \"tokens=2*\" %%A in ('reg query \"HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\" /v Path 2^>nul') do set \"SYSPATH=%%B\"",
    "for /f \"tokens=2*\" %%A in ('reg query \"HKCU\\Environment\" /v Path 2^>nul') do set \"USERPATH=%%B\"",
    "set \"PATH=%SYSPATH%;%USERPATH%;%ProgramFiles%\\nodejs;%APPDATA%\\npm;%LOCALAPPDATA%\\Microsoft\\WinGet\\Links;%PATH%\"",
    ...lines,
    "echo.",
    "echo Update finished. This window will close automatically.",
    "timeout /t 8 /nobreak >nul",
    "endlocal",
    ""
  ].join("\r\n");
  await fs.writeFile(scriptPath, script, "utf8");
  const quoted = scriptPath.replace(/"/g, '""');
  // WaitOnReturn=True so WScript blocks until cmd /c finishes.
  const vbs = `CreateObject("WScript.Shell").Run "cmd /c ""${quoted}""", 1, True`;
  await fs.writeFile(vbsPath, vbs, "utf8");
  const wscript = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(wscript, [vbsPath], {
      stdio: "ignore",
      windowsHide: true,
      cwd: os.homedir()
    });
    child.once("error", (error) => reject(new Error(`无法打开升级窗口：${error.message}`)));
    // Always continue after the window closes — individual package managers may exit non-zero
    // when already up to date (e.g. winget upgrade with nothing to do).
    child.once("close", () => resolve());
  });
}

/** Run a macOS bash update script and wait for completion. */
async function runMacScriptAndWait(scriptBody: string): Promise<void> {
  await applyMacLoginPathToProcess();
  const proxyLines = await proxyShellLines("darwin");
  const full = [
    "set +e",
    ...proxyLines,
    'export PATH="$HOME/.grok/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    "echo \"Proxy: HTTP_PROXY=${HTTP_PROXY:-none}\"",
    scriptBody,
    "echo \"\"",
    "echo \"Update finished.\""
  ].join("\n");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/bin/bash", ["-lc", full], {
      env: process.env,
      cwd: os.homedir()
    });
    child.stdout?.resume();
    child.stderr?.resume();
    child.once("error", (error) => reject(new Error(`无法执行升级脚本：${error.message}`)));
    child.once("close", () => resolve());
  });
}

async function installCodexOnWindows(): Promise<void> {
  if (process.platform !== "win32") throw new Error("installCodexOnWindows is Windows-only");
  await applyWindowsPathToProcess();
  updateState({ detail: "正在查找 npm…" });
  const npm = (await findOnWindowsPath("npm.cmd")) ?? (await findOnWindowsPath("npm"));
  if (!npm) {
    throw new Error("未找到 npm。请确认 Node.js 安装时包含 npm，然后重启随码客户端再试。");
  }

  // Codex requires Node >= 16 (optional win32 binary is skipped on older engines).
  const nodeCmd = (await findOnWindowsPath("node.exe")) ?? (await findOnWindowsPath("node"));
  const nodeVersionText = nodeCmd ? await commandVersion(nodeCmd, ["--version"]) : null;
  const nodeMajor = parseNodeMajorVersion(nodeVersionText);
  if (nodeMajor === null) throw new Error("未检测到可用的 Node.js，请先完成 Node.js 安装并点击「重新检测」。");
  if (nodeMajor < 16) {
    throw new Error(
      `当前 Node.js ${nodeVersionText || nodeMajor} 过旧。Codex CLI 需要 Node.js ≥ 16（建议 20 LTS）。\n请先点「一键安装」升级 Node，或从 https://nodejs.org 安装后再试。`
    );
  }

  await rememberNpmGlobalDirs(npm);

  const userNpmPrefix = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "npm");
  await fs.mkdir(userNpmPrefix, { recursive: true });
  // Keep package files, official shims and verification in the same user prefix.
  // Explicit flags override npmrc settings that omit the native optional binary
  // or suppress bin links; no uninstall or --force is needed for normal updates.
  const args = [
    "install", "-g", "--registry=https://registry.npmjs.org/", `--prefix=${userNpmPrefix}`,
    "--include=optional", "--bin-links=true", CODEX_INSTALL_PACKAGE
  ];
  updateState({ detail: `正在安装 ${CODEX_INSTALL_PACKAGE}…\n安装目录：${userNpmPrefix}` });
  await withCodexWindowsNpmShimRepair(userNpmPrefix, async () => {
    await runWindowsCommand(npm, args, (log) => {
      const tail = log.replace(/\r/g, "").split("\n").filter(Boolean).slice(-4).join(" | ");
      updateState({ detail: `正在安装 Codex CLI… ${tail}` });
    });
  });

  extraWindowsPathDirs = [userNpmPrefix, ...extraWindowsPathDirs.filter((dir) => dir !== userNpmPrefix)];
  clearEngineBinaryCache();
  const globalDirs = await rememberNpmGlobalDirs(npm);
  logInfo("npm 全局目录", globalDirs.join(" | ") || "(empty)");
  const npmRoot = path.join(userNpmPrefix, "node_modules");
  const packageOk = await npmGlobalCodexPackageComplete(npm, userNpmPrefix);
  const launcher = await ensureCodexWindowsLauncher(npm, userNpmPrefix);
  logInfo("Codex npm 安装目录", `root=${npmRoot} prefix=${userNpmPrefix}`);

  let versionProbe: { version: string | null; raw: string } = { version: null, raw: "" };
  for (let attempt = 0; launcher && attempt < 5; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    cachedWindowsPath = null;
    versionProbe = await probeCodexVersionOutput(launcher);
    if (versionProbe.version) break;
  }

  const environment = await detectEnvironment();
  updateState({ environment });

  if (!packageOk || !launcher || !isCodexCompatibleVersion(versionProbe.version) || !environment.codexCompatible) {
    const platform = await npmGlobalCodexPlatformReady(npm, userNpmPrefix);
    const entry = await resolveNpmGlobalCodexEntry(npm, userNpmPrefix);
    const moduleMissing = /Cannot find module|MODULE_NOT_FOUND/i.test(versionProbe.raw);
    const hintParts = [
      launcher
        ? `已找到启动器：${launcher}`
        : `未在 PATH / npm 全局目录找到 codex（已扫描：${globalDirs.join("；") || "无"}）`,
      `安装目录：${userNpmPrefix}`,
      entry ? `实际包入口：${entry}` : `安装目录下缺少 ${path.join(npmRoot, "@openai", "codex", "bin", "codex.js")}`,
      packageOk ? "" : "全局包文件缺失（bin/codex.js 不存在）",
      moduleMissing ? "codex 启动报 MODULE_NOT_FOUND：启动器指向的路径与真实安装目录不一致" : "",
      versionProbe.raw ? `codex --version 输出：${versionProbe.raw.slice(0, 280)}` : "",
      platform.ok ? "" : platform.detail,
      "请检查网络后再次点击「一键安装」。如需手动排查，在 cmd 执行：",
      `  npm install -g --registry=https://registry.npmjs.org/ --prefix "${userNpmPrefix}" --include=optional --bin-links=true ${CODEX_INSTALL_PACKAGE}`,
      `  "${path.join(userNpmPrefix, "codex.cmd")}" --version`
    ].filter(Boolean);
    throw new Error(
      versionProbe.version && !isCodexCompatibleVersion(versionProbe.version)
        ? `已安装但版本不兼容（当前 ${versionProbe.version}，需要 ${CODEX_COMPAT_LABEL}）。`
        : `npm 安装已结束，但仍未检测到可用的 codex 命令。\n${hintParts.join("\n")}`
    );
  }

  // Use the same verified CLI for app-server and login; PATH may contain an older copy.
  if (!process.env.CODEX_COMMAND) codexCommand = normalizeWindowsCommandPath(launcher);
  updateState({ environment, detail: "Codex 安装成功，正在打开登录窗口…" });
  try {
    await openWindowsVisibleConsole([
      "echo ============================================",
      "echo   AnytimeVibe - codex login",
      "echo ============================================",
      "echo.",
      `call "${normalizeWindowsCommandPath(codexCommand)}" login`,
      "echo.",
      "echo Login finished. Close this window and return to AnytimeVibe."
    ]);
    updateState({
      environment,
      detail: "Codex 已安装。请在弹出的登录窗口完成 codex login，然后点击「重新检测」。"
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateState({
      environment,
      detail: `Codex 已安装，但无法自动打开登录窗口（${message}）。请手动打开终端运行：codex login`
    });
  }
}

// ---- macOS-only Codex install (Terminal.app; unchanged from prior mac behavior) ----

async function installCodexOnMac(): Promise<void> {
  if (process.platform !== "darwin") throw new Error("installCodexOnMac is macOS-only");
  updateState({ detail: "正在打开 Terminal 安装 Codex…" });
  await openMacTerminalScript(`
echo "Installing Codex CLI ${CODEX_INSTALL_PACKAGE}…"
if ! command -v npm >/dev/null 2>&1; then
  echo "未找到 npm，请先安装 Node.js。"
else
  npm install -g ${CODEX_INSTALL_PACKAGE}
  if command -v codex >/dev/null 2>&1; then
    codex --version
    echo "安装成功，开始登录…"
    codex login || true
  else
    echo "安装结束但未找到 codex 命令，请检查 npm 全局 bin 是否在 PATH。"
  fi
fi
`);
  updateState({ detail: "已打开 Terminal 安装 Codex。完成后请点击「重新检测」。" });
}

/** Build shell export/set lines for the current machine proxy (so curl/irm work offline-LAN). */
async function proxyShellLines(platform: "win32" | "darwin" | "powershell"): Promise<string[]> {
  const proxy = await collectLocalProxyEnv();
  const merged = mergeProxyIntoEnv({}, proxy);
  const keys = [
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
    "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY"
  ] as const;
  const entries: Array<readonly [string, string]> = [];
  for (const key of keys) {
    const value = merged[key];
    if (typeof value === "string" && value) entries.push([key, value]);
  }
  if (!entries.length) return [];
  if (platform === "powershell") {
    return entries.map(([key, value]) => `$env:${key} = ${JSON.stringify(value)}`);
  }
  if (platform === "win32") {
    return entries.map(([key, value]) => `set "${key}=${value.replace(/"/g, "")}"`);
  }
  return entries.map(([key, value]) => `export ${key}=${JSON.stringify(value)}`);
}

/** Launch a `.command` file in Terminal via `open` — avoids AppleScript / System Events automation prompts. */
async function launchMacTerminalScriptFile(scriptPath: string, onComplete?: () => void): Promise<void> {
  const release = reserveClientOperation();
  let finish = release;
  try {
    const directory = await fs.mkdtemp(path.join(app.getPath("temp"), "anytimevibe-terminal-"));
    const completionPath = path.join(directory, "complete");
    finish = trackExternalClientOperation(completionPath, release, onComplete);
    const runnerPath = path.join(directory, "runner.command");
    await fs.writeFile(runnerPath, [
      "#!/bin/bash",
      // A separate bash keeps payload EXIT/early-return behavior from skipping the receipt.
      // Ignore hangups so closing Terminal cannot report completion while children still run.
      "trap '' HUP",
      `/bin/bash ${shellQuote(scriptPath)}`,
      `printf 'complete\\n' > ${shellQuote(completionPath)}`,
      ""
    ].join("\n"), "utf8");
    await fs.chmod(runnerPath, 0o755);
    const child = spawn("/usr/bin/open", ["-a", "Terminal", runnerPath], {
      detached: true, stdio: "ignore", env: process.env
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", (error) => { finish(); reject(new Error(`无法打开 Terminal：${error.message}`)); });
      child.once("spawn", () => resolve());
      // open exits as soon as Terminal launches, while the actual shell keeps running.
      child.once("close", (code) => { if (code !== 0) finish(); });
    });
    child.unref();
  } catch (error) {
    finish();
    throw error;
  }
}

/** macOS Terminal: run a multi-line bash script (proxy + PATH already injected). */
async function openMacTerminalScript(scriptBody: string): Promise<void> {
  await applyMacLoginPathToProcess();
  const proxyLines = await proxyShellLines("darwin");
  const stamp = Date.now();
  const scriptPath = path.join(os.tmpdir(), `anytimevibe-install-${stamp}.command`);
  const full = [
    "#!/bin/bash",
    "set +e",
    ...proxyLines,
    'export PATH="$HOME/.grok/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    "echo \"Proxy: HTTP_PROXY=${HTTP_PROXY:-none}\"",
    scriptBody,
    "echo \"\"",
    "echo \"---\"",
    "echo \"可关闭此窗口，回到随码客户端点击「重新检测」。\""
  ].join("\n");
  await fs.writeFile(scriptPath, full, "utf8");
  try {
    await fs.chmod(scriptPath, 0o755);
  } catch {
    // ignore
  }
  await launchMacTerminalScriptFile(scriptPath);
}

/** Windows: visible PowerShell window (never WSL/bash — those install Linux binaries). */
async function openWindowsPowerShellScript(scriptBody: string): Promise<void> {
  if (process.platform !== "win32") throw new Error("openWindowsPowerShellScript is Windows-only");
  const proxyLines = await proxyShellLines("powershell");
  const full = [
    "$ErrorActionPreference = 'Continue'",
    "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new() } catch {}",
    "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
    "$ProgressPreference = 'SilentlyContinue'",
    ...proxyLines,
    scriptBody,
    "Write-Host ''"
  ].join("\r\n");
  return launchWindowsVisibleScript(`\uFEFF${full}`, "ps1");
}

/**
 * Install or upgrade Claude Code from registry.npmjs.org into %APPDATA%\npm,
 * then copy the win32 optional binary over the placeholder claude.exe.
 * A plain `claude update` hits the npm shim and fails while that exe is missing.
 */
function windowsClaudeNpmInstallLines(): string[] {
  return [
    "echo [1] npm install @anthropic-ai/claude-code@latest",
    "echo     registry https://registry.npmjs.org/  prefix %APPDATA%\\npm",
    "set \"PREFIX=%APPDATA%\\npm\"",
    "call npm install -g --prefix \"%PREFIX%\" --registry=https://registry.npmjs.org/ @anthropic-ai/claude-code@latest",
    "if errorlevel 1 (",
    "  echo npm via proxy failed, retrying direct ...",
    "  set \"HTTP_PROXY=\"",
    "  set \"HTTPS_PROXY=\"",
    "  set \"http_proxy=\"",
    "  set \"https_proxy=\"",
    "  set \"ALL_PROXY=\"",
    "  set \"all_proxy=\"",
    "  set \"NODE_USE_ENV_PROXY=\"",
    "  call npm install -g --prefix \"%PREFIX%\" --registry=https://registry.npmjs.org/ @anthropic-ai/claude-code@latest",
    ")",
    "set \"PKG=%PREFIX%\\node_modules\\@anthropic-ai\\claude-code\"",
    "set \"CLAUDE_EXE=%PKG%\\bin\\claude.exe\"",
    "if exist \"%PKG%\\install.cjs\" (",
    "  echo [2] place native claude.exe ...",
    "  pushd \"%PKG%\"",
    "  call node install.cjs",
    "  popd",
    ")",
    "set \"EXE_SIZE=0\"",
    "if exist \"%CLAUDE_EXE%\" for %%I in (\"%CLAUDE_EXE%\") do set \"EXE_SIZE=%%~zI\"",
    "if %EXE_SIZE% LSS 4096 (",
    "  echo claude.exe missing or still a stub, reinstalling the win32 package without proxy ...",
    "  set \"HTTP_PROXY=\"",
    "  set \"HTTPS_PROXY=\"",
    "  set \"http_proxy=\"",
    "  set \"https_proxy=\"",
    "  set \"ALL_PROXY=\"",
    "  set \"all_proxy=\"",
    "  set \"NODE_USE_ENV_PROXY=\"",
    "  call npm install -g --prefix \"%PREFIX%\" --registry=https://registry.npmjs.org/ @anthropic-ai/claude-code-win32-x64@latest @anthropic-ai/claude-code@latest",
    "  if exist \"%PKG%\\install.cjs\" (",
    "    pushd \"%PKG%\"",
    "    call node install.cjs",
    "    popd",
    "  )",
    ")",
    "if exist \"%CLAUDE_EXE%\" (",
    "  > \"%PREFIX%\\claude.cmd\" echo @ECHO off",
    "  >> \"%PREFIX%\\claude.cmd\" echo \"%%~dp0node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\" %%*",
    ") else (",
    "  echo claude.exe still missing under %CLAUDE_EXE%",
    ")",
    "set \"PATH=%USERPROFILE%\\.local\\bin;%PREFIX%;%PATH%\""
  ];
}

async function installClaudeOnWindows(): Promise<void> {
  await applyWindowsPathToProcess();
  updateState({ detail: "正在打开 Claude Code 安装窗口…" });
  const proxyLines = await proxyShellLines("win32");
  await openWindowsVisibleConsole([
    "echo ============================================",
    "echo   AnytimeVibe - install Claude Code",
    "echo ============================================",
    "echo.",
    ...proxyLines,
    ...windowsClaudeNpmInstallLines(),
    "echo.",
    "where claude",
    "claude --version 2>nul",
    "echo.",
    "echo Done. Close this window and click 重新检测 in AnytimeVibe."
  ]);
  updateState({ detail: "已打开 Claude Code 安装窗口。完成后请点击「重新检测」。" });
}

async function installClaudeOnMac(): Promise<void> {
  updateState({ detail: "正在打开 Terminal 安装 Claude Code…" });
  // Prefer official install.sh (no Homebrew auto-update hang). brew as last resort with NO_AUTO_UPDATE.
  await openMacTerminalScript(`
echo "Installing Claude Code…"
export HOMEBREW_NO_AUTO_UPDATE=1
export HOMEBREW_NO_ENV_HINTS=1
OK=0
if curl -fsSL --connect-timeout 25 --max-time 300 https://claude.ai/install.sh | bash; then
  OK=1
elif command -v npm >/dev/null 2>&1; then
  echo "official installer failed, trying npm…"
  npm install -g @anthropic-ai/claude-code && OK=1
elif command -v brew >/dev/null 2>&1; then
  echo "trying brew cask (no auto-update)…"
  brew install --cask claude-code && OK=1
fi
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if command -v claude >/dev/null 2>&1; then
  claude --version
  echo "安装成功"
else
  echo "安装失败：请检查网络/代理后重试，或手动安装 Claude Code。"
  echo "  curl -fsSL https://claude.ai/install.sh | bash"
fi
`);
  updateState({ detail: "已打开 Terminal 安装 Claude Code。完成后请点击「重新检测」。" });
}

async function installGrokOnWindows(): Promise<void> {
  await applyWindowsPathToProcess();
  updateState({ detail: "正在打开安装窗口安装 Grok Build（Windows 原生，不用 WSL）…" });
  // Use cmd-visible console (same as other installers) so the window never flashes closed.
  // NEVER call bash/WSL — that installs linux-x86_64 into the WSL root.
  const proxyLines = await proxyShellLines("win32");
  const stamp = Date.now();
  const ps1Path = path.join(app.getPath("temp"), `anytimevibe-grok-install-${stamp}.ps1`);
  const ps1 = [
    "$ErrorActionPreference = 'Continue'",
    "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}",
    "$ProgressPreference = 'SilentlyContinue'",
    "Write-Host '============================================'",
    "Write-Host '  AnytimeVibe - Grok Build (Windows native)'",
    "Write-Host '============================================'",
    "Write-Host ''",
    "Write-Host ('HTTPS_PROXY=' + $(if ($env:HTTPS_PROXY) { $env:HTTPS_PROXY } else { 'none' }))",
    "$bin = Join-Path $env:USERPROFILE '.grok\\bin'",
    "$grokExe = Join-Path $bin 'grok.exe'",
    "New-Item -ItemType Directory -Force -Path $bin | Out-Null",
    "try {",
    "  Write-Host '[1] Download official install.ps1 ...'",
    "  $script = Invoke-RestMethod -Uri 'https://x.ai/cli/install.ps1' -TimeoutSec 120",
    "  Write-Host '[2] Running installer ...'",
    "  Invoke-Expression $script",
    "} catch {",
    "  Write-Host ('Installer error: ' + $_.Exception.Message)",
    "  Write-Host 'If this is a network error, configure system proxy or set HTTPS_PROXY.'",
    "}",
    "if (Test-Path $grokExe) {",
    "  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "  if (-not $userPath) { $userPath = '' }",
    "  if ($userPath -notlike ('*' + $bin + '*')) {",
    "    [Environment]::SetEnvironmentVariable('Path', ($bin + ';' + $userPath), 'User')",
    "    Write-Host ('Added user PATH: ' + $bin)",
    "  }",
    "  $env:Path = $bin + ';' + $env:Path",
    "  Write-Host ''",
    "  & $grokExe --version",
    "  Write-Host ''",
    "  Write-Host 'Install OK. Close this window and click 重新检测.'",
    "} else {",
    "  Write-Host ''",
    "  Write-Host ('FAILED: grok.exe not found at ' + $grokExe)",
    "  Write-Host 'Manual: open PowerShell and run:'",
    "  Write-Host '  irm https://x.ai/cli/install.ps1 | iex'",
    "}"
  ].join("\r\n");
  await fs.writeFile(ps1Path, ps1, "utf8");
  await openWindowsVisibleConsole([
    "echo ============================================",
    "echo   AnytimeVibe - install Grok Build (Windows)",
    "echo ============================================",
    "echo.",
    ...proxyLines,
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${ps1Path.replace(/"/g, "")}"`,
    "echo.",
    "if exist \"%USERPROFILE%\\.grok\\bin\\grok.exe\" (\"%USERPROFILE%\\.grok\\bin\\grok.exe\" --version) else (echo grok.exe not found yet)",
    "echo.",
    "echo Close this window and click 重新检测 in AnytimeVibe."
  ]);
  updateState({ detail: "已打开 Grok Build 安装窗口。完成后请点击「重新检测」。" });
}

async function installGrokOnMac(): Promise<void> {
  updateState({ detail: "正在打开 Terminal 安装 Grok Build…" });
  await openMacTerminalScript(`
echo "Installing Grok Build CLI…"
echo "If curl times out, ensure system proxy / VPN can reach x.ai"
OK=0
if curl -fsSL --connect-timeout 25 --max-time 300 https://x.ai/cli/install.sh | bash; then
  OK=1
fi
export PATH="$HOME/.grok/bin:$HOME/.local/bin:$PATH"
if command -v grok >/dev/null 2>&1 || [ -x "$HOME/.grok/bin/grok" ]; then
  if command -v grok >/dev/null 2>&1; then grok --version; else "$HOME/.grok/bin/grok" --version; fi
  echo "安装成功"
else
  echo "安装失败：无法从 x.ai 下载（常见原因：网络超时、未配置代理）。"
  echo "可手动执行："
  echo "  export https_proxy=http://127.0.0.1:端口"
  echo "  curl -fsSL https://x.ai/cli/install.sh | bash"
fi
`);
  updateState({ detail: "已打开 Terminal 安装 Grok Build。完成后请点击「重新检测」。" });
}

async function installNodeOnWindows(): Promise<void> {
  if (process.platform !== "win32") throw new Error("installNodeOnWindows is Windows-only");
  await applyWindowsPathToProcess();
  updateState({ detail: "正在打开 Node.js 一键安装窗口…" });
  const proxyLines = await proxyShellLines("win32");
  await openWindowsVisibleConsole([
    "echo ============================================",
    "echo   AnytimeVibe - install Node.js LTS",
    "echo ============================================",
    "echo.",
    ...proxyLines,
    "where node >nul 2>&1 && (",
    "  echo Node.js already on PATH:",
    "  node --version",
    "  npm --version 2>nul",
    "  goto :done",
    ")",
    "where winget >nul 2>&1 && (",
    "  echo [1] winget install OpenJS.NodeJS.LTS ...",
    "  winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements",
    "  goto :after",
    ")",
    "echo winget not found, downloading official LTS MSI ...",
    "set \"MSI=%TEMP%\\anytimevibe-nodejs-lts.msi\"",
    "powershell -NoLogo -ExecutionPolicy Bypass -Command \"try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri 'https://nodejs.org/dist/v22.14.0/node-v22.14.0-x64.msi' -OutFile $env:TEMP\\anytimevibe-nodejs-lts.msi -UseBasicParsing } catch { exit 1 }\"",
    "if exist \"%MSI%\" (",
    "  echo [2] msiexec install ...",
    "  msiexec /i \"%MSI%\" /qn /norestart",
    ") else (",
    "  echo Download failed. Opening nodejs.org ...",
    "  start \"\" \"https://nodejs.org/en/download\"",
    ")",
    ":after",
    "echo.",
    "for /f \"tokens=2*\" %%A in ('reg query \"HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\" /v Path 2^>nul') do set \"SYSPATH=%%B\"",
    "for /f \"tokens=2*\" %%A in ('reg query \"HKCU\\Environment\" /v Path 2^>nul') do set \"USERPATH=%%B\"",
    "set \"PATH=%ProgramFiles%\\nodejs;%APPDATA%\\npm;%SYSPATH%;%USERPATH%;%PATH%\"",
    "where node 2>nul",
    "node --version 2>nul",
    "npm --version 2>nul",
    ":done",
    "echo.",
    "echo Done. Close this window, restart AnytimeVibe, then click 重新检测."
  ]);
  updateState({ detail: "已打开 Node.js 安装窗口。完成后请重启随码并点击「重新检测」。" });
}

async function installNodeOnMac(): Promise<void> {
  updateState({ detail: "正在打开 Terminal 安装 Node.js…" });
  await openMacTerminalScript(`
echo "Installing Node.js LTS…"
export HOMEBREW_NO_AUTO_UPDATE=1
export HOMEBREW_NO_ENV_HINTS=1
OK=0
if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
  node --version
  npm --version
  echo "Node.js already installed"
  OK=1
elif command -v brew >/dev/null 2>&1; then
  echo "[1] brew install node@22 …"
  brew install node@22 && brew link --overwrite --force node@22 && OK=1
  if [ "$OK" != "1" ]; then
    brew install node && OK=1
  fi
fi
if [ "$OK" != "1" ]; then
  echo "[2] official pkg installer …"
  PKG="/tmp/anytimevibe-node-lts.pkg"
  if curl -fsSL --connect-timeout 25 --max-time 300 -o "$PKG" "https://nodejs.org/dist/v22.14.0/node-v22.14.0.pkg"; then
    sudo installer -pkg "$PKG" -target / && OK=1
  fi
fi
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
if command -v node >/dev/null 2>&1; then
  node --version
  npm --version 2>/dev/null || true
  echo "安装成功"
else
  echo "安装失败：请检查网络/代理，或打开 https://nodejs.org/en/download 手动安装。"
  open "https://nodejs.org/en/download" 2>/dev/null || true
fi
`);
  updateState({ detail: "已打开 Terminal 安装 Node.js。完成后请重启随码并点击「重新检测」。" });
}

function isGrokAgentPath(filePath: string): boolean {
  return /[\\/]\.grok[\\/]/i.test(filePath);
}

/**
 * Locate Cursor's CLI without ever selecting Grok's `agent` / `agent.exe`.
 * Both ship a bare `agent` name; PATH order must not decide which one updates.
 */
function windowsCursorLocateLines(resolved: string | null): string[] {
  const lines = ["set \"CURSOR_BIN=\""];
  if (resolved && !isGrokAgentPath(resolved)) {
    const file = resolved.replace(/"/g, "");
    lines.push(`if exist "${file}" set "CURSOR_BIN=${file}"`);
  }
  lines.push(
    "if not defined CURSOR_BIN if exist \"%USERPROFILE%\\.local\\bin\\cursor-agent.cmd\" set \"CURSOR_BIN=%USERPROFILE%\\.local\\bin\\cursor-agent.cmd\"",
    "if not defined CURSOR_BIN if exist \"%USERPROFILE%\\.local\\bin\\cursor-agent.exe\" set \"CURSOR_BIN=%USERPROFILE%\\.local\\bin\\cursor-agent.exe\"",
    "if not defined CURSOR_BIN if exist \"%USERPROFILE%\\.cursor\\bin\\cursor-agent.cmd\" set \"CURSOR_BIN=%USERPROFILE%\\.cursor\\bin\\cursor-agent.cmd\"",
    "if not defined CURSOR_BIN if exist \"%USERPROFILE%\\.cursor\\bin\\cursor-agent.exe\" set \"CURSOR_BIN=%USERPROFILE%\\.cursor\\bin\\cursor-agent.exe\"",
    "if not defined CURSOR_BIN if exist \"%USERPROFILE%\\.cursor\\bin\\agent.cmd\" set \"CURSOR_BIN=%USERPROFILE%\\.cursor\\bin\\agent.cmd\"",
    "if not defined CURSOR_BIN if exist \"%USERPROFILE%\\.cursor\\bin\\agent.exe\" set \"CURSOR_BIN=%USERPROFILE%\\.cursor\\bin\\agent.exe\"",
    "if not defined CURSOR_BIN if exist \"%LOCALAPPDATA%\\cursor-agent\\cursor-agent.cmd\" set \"CURSOR_BIN=%LOCALAPPDATA%\\cursor-agent\\cursor-agent.cmd\"",
    "if not defined CURSOR_BIN if exist \"%LOCALAPPDATA%\\cursor-agent\\cursor-agent.exe\" set \"CURSOR_BIN=%LOCALAPPDATA%\\cursor-agent\\cursor-agent.exe\"",
    "if not defined CURSOR_BIN if exist \"%LOCALAPPDATA%\\cursor-agent\\agent.cmd\" set \"CURSOR_BIN=%LOCALAPPDATA%\\cursor-agent\\agent.cmd\"",
    "if not defined CURSOR_BIN if exist \"%LOCALAPPDATA%\\cursor-agent\\agent.exe\" set \"CURSOR_BIN=%LOCALAPPDATA%\\cursor-agent\\agent.exe\"",
    "if not defined CURSOR_BIN if exist \"%USERPROFILE%\\.local\\bin\\agent.cmd\" set \"CURSOR_BIN=%USERPROFILE%\\.local\\bin\\agent.cmd\"",
    "if not defined CURSOR_BIN if exist \"%USERPROFILE%\\.local\\bin\\agent.exe\" set \"CURSOR_BIN=%USERPROFILE%\\.local\\bin\\agent.exe\"",
    "if not defined CURSOR_BIN for /f \"delims=\" %%A in ('where cursor-agent 2^>nul') do if not defined CURSOR_BIN set \"CURSOR_BIN=%%A\"",
    "if not defined CURSOR_BIN for /f \"delims=\" %%A in ('where cursor-agent.cmd 2^>nul') do if not defined CURSOR_BIN set \"CURSOR_BIN=%%A\""
  );
  return lines;
}

async function installCursorAgent(): Promise<void> {
  updateState({ detail: "正在打开 Cursor Agent CLI 安装窗口…" });
  if (process.platform === "win32") {
    const proxyLines = await proxyShellLines("win32");
    await openWindowsVisibleConsole([
      "echo ============================================",
      "echo   AnytimeVibe - install Cursor Agent CLI",
      "echo ============================================",
      "echo.",
      ...proxyLines,
      "echo [1] Official installer (cursor.com/install) ...",
      "powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"irm 'https://cursor.com/install?win32=true' | iex\"",
      "echo.",
      "set \"PATH=%USERPROFILE%\\.local\\bin;%USERPROFILE%\\.cursor\\bin;%LOCALAPPDATA%\\cursor-agent;%PATH%\"",
      ...windowsCursorLocateLines(null),
      "echo.",
      "if defined CURSOR_BIN (",
      "  echo Cursor binary: %CURSOR_BIN%",
      "  call \"%CURSOR_BIN%\" --version",
      ") else (",
      "  echo Cursor Agent was not found. Grok's agent.exe was not used.",
      ")",
      "echo.",
      "echo If this is Cursor CLI, run: \"%CURSOR_BIN%\" login",
      "echo.",
      "echo Done. Close this window and click 重新检测 in AnytimeVibe."
    ]);
    updateState({ detail: "已打开 Cursor Agent 安装窗口。完成后请登录（agent login）并点「重新检测」。" });
    return;
  }
  if (process.platform === "darwin") {
    await openMacTerminalScript(`
echo "Installing Cursor Agent CLI…"
curl -fsS https://cursor.com/install | bash
export PATH="$HOME/.local/bin:$HOME/.cursor/bin:$PATH"
cursor_bin=""
for candidate in "$HOME/.local/bin/cursor-agent" "$HOME/.cursor/bin/cursor-agent" "$HOME/.local/bin/agent" "$HOME/.cursor/bin/agent"; do
  if [ -z "$cursor_bin" ] && [ -e "$candidate" ]; then
    cursor_bin="$candidate"
  fi
done
if [ -n "$cursor_bin" ]; then
  echo "Cursor binary: $cursor_bin"
  "$cursor_bin" --version || true
  echo "Install finished. Run: $cursor_bin login"
else
  echo "Cursor Agent was not found. Grok's agent was not used."
fi
`);
    updateState({ detail: "已打开 Terminal 安装 Cursor Agent。完成后请执行 agent login 并点「重新检测」。" });
    return;
  }
  throw new Error("当前系统暂不支持一键安装 Cursor Agent CLI。");
}

async function installAntigravity(): Promise<void> {
  updateState({ detail: "正在打开 Antigravity CLI 安装窗口…" });
  if (process.platform === "win32") {
    const proxyLines = await proxyShellLines("win32");
    await openWindowsVisibleConsole([
      "echo ============================================",
      "echo   AnytimeVibe - install Google Antigravity CLI",
      "echo ============================================",
      "echo.",
      ...proxyLines,
      "echo [1] Official installer (antigravity.google/cli) ...",
      "powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"irm 'https://antigravity.google/cli/install.ps1' | iex\"",
      "echo.",
      "set \"PATH=%LOCALAPPDATA%\\agy\\bin;%USERPROFILE%\\.local\\bin;%PATH%\"",
      "where agy 2>nul",
      "agy --version 2>nul",
      "echo.",
      "echo If agy is installed: run  agy  once to sign in",
      "echo.",
      "echo Done. Close this window and click 重新检测 in AnytimeVibe."
    ]);
    updateState({ detail: "已打开 Antigravity 安装窗口。完成后请运行一次 agy 登录并点「重新检测」。" });
    return;
  }
  if (process.platform === "darwin") {
    await openMacTerminalScript(`
echo "Installing Google Antigravity CLI…"
curl -fsSL https://antigravity.google/cli/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
agy --version || true
echo "Install finished. Run: agy  (sign in)"
`);
    updateState({ detail: "已打开 Terminal 安装 Antigravity。完成后请运行 agy 登录并点「重新检测」。" });
    return;
  }
  throw new Error("当前系统暂不支持一键安装 Antigravity CLI。");
}

async function installPiCli(): Promise<void> {
  // Official Pi Quickstart: https://pi.dev/docs/latest/quickstart#install
  // Windows must use cmd. The previous script was cmd text (`echo.`) executed by
  // PowerShell, which treats echo. as a missing command and backticks as escapes.
  updateState({ detail: "正在打开 Pi CLI 安装窗口…" });
  if (process.platform === "win32") {
    const proxyLines = await proxyShellLines("win32");
    await openWindowsVisibleConsole([
      "echo ============================================",
      "echo   AnytimeVibe - install Pi CLI",
      "echo   https://pi.dev/docs/latest/quickstart",
      "echo ============================================",
      "echo.",
      ...proxyLines,
      "echo [1] npm install -g @earendil-works/pi-coding-agent",
      "call npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
      "if errorlevel 1 (",
      "  echo npm via proxy failed, retrying direct ...",
      "  set \"HTTP_PROXY=\"",
      "  set \"HTTPS_PROXY=\"",
      "  set \"http_proxy=\"",
      "  set \"https_proxy=\"",
      "  set \"ALL_PROXY=\"",
      "  set \"all_proxy=\"",
      "  set \"NODE_USE_ENV_PROXY=\"",
      "  call npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
      ")",
      "echo.",
      "where pi",
      "pi --version 2>nul",
      "echo.",
      "echo Done. In a terminal run: pi",
      "echo Then type /login, and click Recheck in AnytimeVibe."
    ]);
    updateState({ detail: "已打开 Pi CLI 安装窗口。完成后请运行 pi，输入 /login，再点「重新检测」。" });
    return;
  }
  const scriptBody = [
    "echo \"   AnytimeVibe - install Pi CLI\"",
    "echo \"   https://pi.dev/docs/latest/quickstart\"",
    "echo",
    "npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
    "echo",
    "echo \"Done. Run pi and /login, then click 重新检测 in AnytimeVibe.\""
  ].join("\n");
  if (process.platform === "darwin") {
    await openMacTerminalScript(scriptBody);
    return;
  }
  throw new Error("当前系统暂不支持一键安装 Pi CLI。");
}

async function installEnvironment(target: "node" | "codex" | "claude" | "grok" | "cursor" | "antigravity" | "pi" | "gemini"): Promise<void> {
  if (target === "gemini") {
    await getEngineMaintenance().execute({ type: "host.engine.install", commandId: crypto.randomUUID(), cliEngine: target });
    updateState({ detail: "请在终端运行 gemini 完成首次登录。" });
    return;
  }
  if (target === "node") {
    if (process.platform === "win32") {
      await installNodeOnWindows();
      return;
    }
    if (process.platform === "darwin") {
      await installNodeOnMac();
      return;
    }
    throw new Error("当前系统暂不支持一键安装 Node.js。");
  }
  if (target === "claude") {
    if (process.platform === "win32") {
      await installClaudeOnWindows();
      return;
    }
    if (process.platform === "darwin") {
      await installClaudeOnMac();
      return;
    }
    throw new Error("当前系统暂不支持一键安装 Claude Code。");
  }
  if (target === "grok") {
    if (process.platform === "win32") {
      await installGrokOnWindows();
      return;
    }
    if (process.platform === "darwin") {
      await installGrokOnMac();
      return;
    }
    throw new Error("当前系统暂不支持一键安装 Grok Build。");
  }
  if (target === "cursor") {
    await installCursorAgent();
    return;
  }
  if (target === "antigravity") {
    await installAntigravity();
    return;
  }
  if (target === "pi") {
    await installPiCli();
    return;
  }
  // Strict platform split: do not share install implementation across OS.
  if (process.platform === "win32") {
    await installCodexOnWindows();
    return;
  }
  if (process.platform === "darwin") {
    await installCodexOnMac();
    return;
  }
  throw new Error("当前系统暂不支持一键打开安装终端。");
}

/** Upgrade an already-installed coding CLI using the system/Clash proxy. */
async function updateEnvironment(target: "codex" | "claude" | "grok" | "cursor" | "antigravity" | "pi" | "gemini"): Promise<void> {
  const labels: Record<typeof target, string> = {
    codex: "Codex CLI",
    claude: "Claude Code",
    grok: "Grok Build",
    cursor: "Cursor Agent",
    antigravity: "Antigravity",
    gemini: "Gemini CLI", pi: "Pi CLI"
  };
  updateState({ detail: `正在升级 ${labels[target]}（已注入本机系统代理，完成后自动重新检测）…` });

  if (process.platform === "win32") {
    const proxyLines = await proxyShellLines("win32");
    const body: string[] = [
      "echo ============================================",
      `echo   AnytimeVibe - update ${labels[target]}`,
      "echo ============================================",
      "echo.",
      ...proxyLines,
      "echo HTTP_PROXY=%HTTP_PROXY%",
      "echo HTTPS_PROXY=%HTTPS_PROXY%",
      "echo."
    ];
    if (target === "codex") {
      body.push(
        `call npm install -g ${CODEX_INSTALL_PACKAGE}`,
        "where codex",
        "codex --version 2>nul"
      );
    } else if (target === "claude") {
      // The version badge is registry.npmjs.org latest, not winget and not the user's
      // npmrc mirror. `call claude update` follows the npm .cmd, which points at
      // bin\claude.exe before postinstall copies the real optional binary, so cmd
      // reports the path is not a command and the old package.json version stays.
      body.push(...windowsClaudeNpmInstallLines(), "echo.", "where claude", "claude --version 2>nul");
    } else if (target === "grok") {
      body.push(
        "where grok >nul 2>&1 && (",
        "  echo [1] grok update ...",
        "  call grok update",
        ") || (",
        "  echo grok update unavailable, re-running official installer ...",
        "  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"irm 'https://x.ai/cli/install.ps1' | iex\"",
        ")",
        "set \"PATH=%USERPROFILE%\\.grok\\bin;%PATH%\"",
        "grok --version 2>nul"
      );
    } else if (target === "cursor") {
      const resolved = await resolveEngineBinary("cursor");
      body.push(
        "set \"PATH=%USERPROFILE%\\.local\\bin;%USERPROFILE%\\.cursor\\bin;%LOCALAPPDATA%\\cursor-agent;%PATH%\"",
        ...windowsCursorLocateLines(resolved),
        "if defined CURSOR_BIN (",
        "  echo [1] Cursor update: %CURSOR_BIN%",
        "  call \"%CURSOR_BIN%\" update",
        ") else (",
        "  echo Cursor Agent not found outside Grok. Running official installer ...",
        "  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"irm 'https://cursor.com/install?win32=true' | iex\"",
        ")",
        ...windowsCursorLocateLines(null).slice(1),
        "echo.",
        "if defined CURSOR_BIN (",
        "  echo Cursor binary: %CURSOR_BIN%",
        "  call \"%CURSOR_BIN%\" --version",
        ") else (",
        "  echo Cursor Agent still not found. Grok's agent.exe was not updated.",
        ")"
      );
    } else if (target === "antigravity") {
      body.push(
        "where agy >nul 2>&1 && (",
        "  echo [1] agy update ...",
        "  call agy update",
        ") || (",
        "  echo self-update unavailable, re-running official installer ...",
        "  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"irm 'https://antigravity.google/cli/install.ps1' | iex\"",
        ")",
        "set \"PATH=%LOCALAPPDATA%\\agy\\bin;%PATH%\"",
        "agy --version 2>nul"
      );
    } else {
      body.push(
        "call npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest",
        "pi --version 2>nul"
      );
    }
    await runWindowsVisibleConsoleAndWait(body);
  } else if (process.platform === "darwin") {
    let script = "";
    if (target === "codex") {
      script = `
echo "Updating Codex CLI…"
npm install -g ${CODEX_INSTALL_PACKAGE}
codex --version || true
`;
    } else if (target === "claude") {
      script = `
echo "Updating Claude Code…"
if command -v claude >/dev/null 2>&1; then
  claude update || true
fi
npm install -g @anthropic-ai/claude-code@latest || true
if command -v brew >/dev/null 2>&1; then
  brew upgrade --cask claude-code 2>/dev/null || true
fi
claude --version || true
`;
    } else if (target === "grok") {
      script = `
echo "Updating Grok Build…"
if command -v grok >/dev/null 2>&1; then
  grok update || curl -fsSL https://x.ai/cli/install.sh | bash
else
  curl -fsSL https://x.ai/cli/install.sh | bash
fi
export PATH="$HOME/.grok/bin:$PATH"
grok --version || true
`;
    } else if (target === "cursor") {
      const resolved = await resolveEngineBinary("cursor");
      const preferred = resolved && !isGrokAgentPath(resolved) ? resolved.replace(/"/g, "") : "";
      script = `
echo "Updating Cursor Agent…"
export PATH="$HOME/.local/bin:$HOME/.cursor/bin:$PATH"
cursor_bin=""
if [ -n ${JSON.stringify(preferred)} ] && [ -e ${JSON.stringify(preferred)} ]; then
  cursor_bin=${JSON.stringify(preferred)}
fi
for candidate in "$HOME/.local/bin/cursor-agent" "$HOME/.cursor/bin/cursor-agent" "$HOME/.local/bin/agent" "$HOME/.cursor/bin/agent"; do
  if [ -z "$cursor_bin" ] && [ -e "$candidate" ]; then
    cursor_bin="$candidate"
  fi
done
if [ -z "$cursor_bin" ] && command -v cursor-agent >/dev/null 2>&1; then
  cursor_bin="$(command -v cursor-agent)"
fi
case "$cursor_bin" in
  */.grok/*) cursor_bin="" ;;
esac
if [ -n "$cursor_bin" ]; then
  echo "Cursor binary: $cursor_bin"
  "$cursor_bin" update || curl -fsS https://cursor.com/install | bash
else
  echo "Cursor Agent not found outside Grok. Running official installer…"
  curl -fsS https://cursor.com/install | bash
  for candidate in "$HOME/.local/bin/cursor-agent" "$HOME/.cursor/bin/cursor-agent" "$HOME/.local/bin/agent" "$HOME/.cursor/bin/agent"; do
    if [ -z "$cursor_bin" ] && [ -e "$candidate" ]; then
      cursor_bin="$candidate"
    fi
  done
fi
if [ -n "$cursor_bin" ]; then
  "$cursor_bin" --version || true
else
  echo "Cursor Agent still not found. Grok's agent was not updated."
fi
`;
    } else if (target === "antigravity") {
      script = `
echo "Updating Antigravity…"
if command -v agy >/dev/null 2>&1; then
  agy update || curl -fsSL https://antigravity.google/cli/install.sh | bash
else
  curl -fsSL https://antigravity.google/cli/install.sh | bash
fi
export PATH="$HOME/.local/bin:$PATH"
agy --version || true
`;
    } else {
      script = `
echo "Updating Pi CLI…"
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest
pi --version || true
`;
    }
    await runMacScriptAndWait(script);
  } else {
    throw new Error(`当前系统暂不支持一键升级 ${labels[target]}。`);
  }

  updateState({ detail: `${labels[target]} 升级命令已执行，正在重新检测…` });
}

async function ensurePairingKeys(): Promise<void> {
  if (config.encryptedPrivateKey && config.publicKey) return;
  const keyPair = await generatePairingKeyPair();
  const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
  config.publicKey = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  config.encryptedPrivateKey = encryptSecret(JSON.stringify(privateJwk));
  await saveConfig();
}

async function startPairing(): Promise<PublicState> {
  if (!config.relayUrl) throw new Error("请先配置中继地址");
  await ensurePairingKeys();
  const secret = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)));
  const response = await fetch(`${config.relayUrl}/api/agent/pairings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      secret,
      agentId: config.agentId,
      agentName: resolvedDisplayName(),
      platform: `${process.platform} ${os.release()}`,
      codexVersion,
      agentPublicKey: config.publicKey
    })
  });
  if (!response.ok) throw new Error(`中继返回 HTTP ${response.status}`);
  const result = await response.json() as { pairingId: string; code: string; expiresInSeconds: number };
  config.pairing = { id: result.pairingId, code: result.code, secret, expiresAt: Date.now() + result.expiresInSeconds * 1000 };
  await saveConfig();
  updateState({ status: "pairing", detail: "等待移动端确认并交换端到端加密密钥。", pairingCode: result.code, pairingExpiresAt: config.pairing.expiresAt });
  schedulePairingPoll();
  return publicState;
}

let pairingPollInFlight = false;

function schedulePairingPoll(): void {
  if (pairingTimer) clearTimeout(pairingTimer);
  pairingTimer = setTimeout(() => pollPairing().catch(handleError), 1800);
}

async function pollPairing(): Promise<void> {
  if (pairingPollInFlight) return;
  const pairing = config.pairing;
  if (!pairing) return;
  pairingPollInFlight = true;
  try {
    if (pairing.expiresAt <= Date.now()) {
      delete config.pairing;
      await saveConfig();
      updateState({ status: "waiting_pairing", detail: "配对码已过期，请重新生成配对码。", pairingCode: undefined, pairingExpiresAt: undefined });
      return;
    }
    const response = await fetch(`${config.relayUrl}/api/agent/pairings/${pairing.id}`, {
      headers: { authorization: `Bearer ${pairing.secret}` }
    });
    if (!response.ok) throw new Error(`配对状态查询失败：HTTP ${response.status}`);
    const result = await response.json() as Record<string, any>;
    if (result.status === "consumed") throw new Error("配对凭据已被读取但代理未完成保存，请重新生成配对码。");
    if (result.status !== "claimed") {
      schedulePairingPoll();
      return;
    }
    // Claim ownership of this pairing immediately to prevent concurrent poll races.
    delete config.pairing;
    await saveConfig();
    updateState({ pairingCode: undefined, pairingExpiresAt: undefined });

    const privateJwk = JSON.parse(decryptSecret(config.encryptedPrivateKey!)) as JsonWebKey;
    const privateKey = await crypto.subtle.importKey("jwk", privateJwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const pairingKey = await derivePairingKey(privateKey, result.clientPublicKey as JsonWebKey, pairing.id);
    const syncKeyValue = config.encryptedSyncKey
      ? decryptSecret(config.encryptedSyncKey)
      : bytesToBase64(randomKeyBytes());
    const wrappedSyncKey = await encryptPayload(pairingKey, { syncKey: syncKeyValue }, pairing.id);
    const authorization = await fetch(`${config.relayUrl}/api/agent/pairings/${pairing.id}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${pairing.secret}` },
      body: JSON.stringify({ wrappedSyncKey })
    });
    if (!authorization.ok) throw new Error(`浏览器密钥授权失败：HTTP ${authorization.status}`);
    config.hostId = String(result.hostId);
    config.encryptedAgentToken = encryptSecret(String(result.agentToken));
    config.encryptedSyncKey = encryptSecret(syncKeyValue);
    await saveConfig();
    syncKey = await importAesKey(base64ToBytes(syncKeyValue));
    updateState({ status: "connecting", detail: "新浏览器已获得主机密钥授权，正在建立连接。", hostId: config.hostId });
    await connect(true);
  } finally {
    pairingPollInFlight = false;
  }
}

function wsUrl(relayUrl: string): string {
  return relayUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
}

let connecting = false;

const FATAL_WS_CODES = new Set([
  4001, // missing_credentials
  4003 // unauthorized / revoked
]);

async function connect(force = false): Promise<void> {
  if (!config.hostId || !config.encryptedAgentToken || !config.encryptedSyncKey) {
    if (config.pairing) schedulePairingPoll();
    else updateState({ status: "waiting_pairing", detail: "等待配对连接，请生成配对码并在 Web 端完成授权。" });
    return;
  }
  if (reconnectBlockedReason && !force) {
    updateState({ status: "offline", detail: reconnectBlockedReason });
    return;
  }
  // Never hard-gate relay on Codex alone — Claude/Grok-only hosts must still connect.
  // PATH refresh is best-effort and time-bounded so a hung shell cannot freeze reconnect.
  await applyLoginPathToProcessBounded();

  if (!force && socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  // force=true always proceeds even if a previous attempt left connecting=true.
  if (connecting && !force) return;
  logInfo(force ? "开始连接中继（强制）" : "开始连接中继", config.relayUrl);
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  connecting = true;
  if (force) {
    reconnectBlockedReason = null;
    reconnectAttempt = 0;
  }
  const generation = ++connectGeneration;
  const previousSocket = socket;
  socket = null;
  safeDisposeSocket(previousSocket);
  try {
    syncKey ??= await importAesKey(base64ToBytes(decryptSecret(config.encryptedSyncKey)));
  } catch (error) {
    connecting = false;
    handleError(error);
    return;
  }
  updateState({ status: "connecting", detail: "正在连接加密中继…", hostId: config.hostId });
  let token: string;
  try {
    token = decryptSecret(config.encryptedAgentToken);
  } catch (error) {
    connecting = false;
    handleError(error);
    return;
  }
  let connection: WebSocket;
  try {
    connection = new WebSocket(`${wsUrl(config.relayUrl)}/ws/agent?hostId=${encodeURIComponent(config.hostId)}`, {
      headers: { authorization: `Bearer ${token}` }
    });
  } catch (error) {
    connecting = false;
    const message = error instanceof Error ? error.message : String(error);
    scheduleReconnect(`无法创建中继连接：${message}，正在重试。`);
    return;
  }
  socket = connection;
  let pingTimer: NodeJS.Timeout | null = null;
  let connectTimer: NodeJS.Timeout | null = null;
  const clearPing = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };
  const clearConnectTimer = () => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };
  // If open never fires (hung TCP / dead proxy), free connecting and retry.
  connectTimer = setTimeout(() => {
    if (generation !== connectGeneration || socket !== connection) return;
    if (connection.readyState === WebSocket.OPEN) return;
    clearConnectTimer();
    connecting = false;
    if (socket === connection) socket = null;
    safeDisposeSocket(connection);
    logWarn(`连接中继超时（${Math.round(WS_CONNECT_TIMEOUT_MS / 1000)}s）`, config.relayUrl);
    scheduleReconnect(`连接中继超时（${Math.round(WS_CONNECT_TIMEOUT_MS / 1000)}s），正在重试。`);
  }, WS_CONNECT_TIMEOUT_MS);
  connectTimer.unref?.();

  connection.on("open", () => {
    if (generation !== connectGeneration || socket !== connection) {
      safeDisposeSocket(connection);
      return;
    }
    clearConnectTimer();
    connecting = false;
    reconnectAttempt = 0;
    reconnectBlockedReason = null;
    hiddenCodexSubagentIds.clear();
    logInfo("中继 WebSocket 已连接", config.relayUrl);
    // Keepalive: reverse proxies often idle-drop sockets without ping frames.
    clearPing();
    pingTimer = setInterval(() => {
      if (generation !== connectGeneration || socket !== connection) {
        clearPing();
        return;
      }
      if (connection.readyState === WebSocket.OPEN) {
        try {
          connection.ping();
        } catch {
          // ignore
        }
      }
    }, 25_000);
    pingTimer.unref?.();
    // Keep the relay socket online even if Codex bootstrap fails, otherwise macOS
    // (missing GUI PATH / codex shebang) will flap between offline and reconnect.
    void (async () => {
      updateState({ status: "online", detail: "代理在线。凭据和项目文件均保留在本机。" });
      // Resume any durable follow-up prompts queued while a prior turn was running.
      scheduleDrainAllTurnQueues();
      // Push current queue state so browsers that missed turn.queue.updated while away stay in sync.
      void publishAllTurnQueues().catch(() => undefined);
      // Always push workspaces/online status — must not depend on Codex being ready.
      try {
        if (generation === connectGeneration && socket === connection) await publishHostStatus();
      } catch {
        // ignore; connect path continues
      }
      // Offline completion/approval pushes queued while the socket was down.
      try {
        if (generation === connectGeneration && socket === connection) await flushPendingPushHints();
      } catch {
        // ignore; next reconnect retries
      }
      // Codex is optional; failures must not mark the host offline or block the UI.
      // Skip ensureCodex entirely when Codex is absent so Claude/Grok-only hosts stay clean.
      const codexOk = Boolean(publicState.environment.codexCompatible || isCodexCompatibleVersion(codexVersion));
      if (!codexOk) {
        logInfo("中继已连接（未安装兼容 Codex，使用 Claude / Grok 即可）");
        updateState({
          status: "online",
          detail: "代理在线。未安装 Codex 也可使用 Claude Code / Grok Build 下发任务。"
        });
        try {
          await refreshLocalTasks();
          await publishRecentMultiCliSnapshots(DEFAULT_SYNC_LIMIT);
        } catch {
          // ignore
        }
        return;
      }
      try {
        await ensureCodex();
        if (generation !== connectGeneration || socket !== connection) return;
        // Local 接力 list reads Codex threads directly (not gated on web sync).
        await refreshLocalTasks();
        try {
          await publishRecentMultiCliSnapshots(DEFAULT_SYNC_LIMIT);
        } catch {
          // ignore; UI can refresh manually
        }
        // Do not auto syncAllThreads on every reconnect — it floods the link and can
        // look like flapping; user can sync from web when needed.
      } catch (error) {
        if (generation !== connectGeneration || socket !== connection) return;
        const message = error instanceof Error ? error.message : String(error);
        logWarn("中继已连接，但 Codex 未就绪", message);
        updateState({
          status: "online",
          detail: `中继已连接（Codex 可选未就绪：${message}）`
        });
        // Still report meta so admin sees live status even if ensureCodex failed mid-way.
        publishAgentMeta();
      }
    })();
  });
  connection.on("message", (data) => {
    if (generation !== connectGeneration || socket !== connection) return;
    handleRelayMessage(String(data)).catch(handleError);
  });
  connection.on("close", (code, reason) => {
    if (generation !== connectGeneration) return;
    clearConnectTimer();
    clearPing();
    connecting = false;
    if (socket === connection) socket = null;
    const why = reason?.toString?.() || `code ${code}`;
    logWarn("中继连接已关闭", `${why}`);
    // 4002 = replaced by a newer agent socket for the same host — do not fight it.
    if (code === 4002) {
      updateState({ status: "offline", detail: "连接已被新的代理实例替换。" });
      return;
    }
    // Normal close during intentional reconnect/shutdown.
    if (code === 1000 && (quitting || installingUpdate)) return;
    if (FATAL_WS_CODES.has(code) || /unauthorized|revoked|missing_credentials|user_deleted/i.test(why)) {
      reconnectBlockedReason = `中继拒绝连接（${why}）。请重新配对。`;
      logError("中继拒绝连接（停止自动重试）", why);
      updateState({ status: "offline", detail: reconnectBlockedReason });
      return;
    }
    scheduleReconnect(`中继连接已断开（${why}），正在重试。`);
  });
  connection.on("error", (error) => {
    if (generation !== connectGeneration) return;
    // Expected when we abort a CONNECTING socket (timeout / force reconnect).
    if (isBenignWsAbortError(error)) return;
    // Do not close here — the 'close' event will follow and owns reconnect.
    // If close never comes (rare), the connect timer still recovers us.
    logError("中继 WebSocket 错误", error.message || "网络错误");
    if (socket === connection) {
      updateState({ status: "offline", detail: `无法连接中继：${error.message || "网络错误"}，正在重试。` });
    }
  });
}

function scheduleReconnect(detail: string): void {
  if (quitting) return;
  // "incompatible" used to mean Codex-only; multi-CLI hosts should still retry relay.
  // Only skip auto-reconnect when auth is permanently blocked.
  if (reconnectBlockedReason) {
    updateState({ status: "offline", detail: reconnectBlockedReason });
    return;
  }
  if (!config.hostId || !config.encryptedAgentToken || !config.encryptedSyncKey) {
    updateState({ status: "waiting_pairing", detail: "等待配对连接，请生成配对码并在 Web 端完成授权。" });
    return;
  }
  // Ensure we never stay stuck with connecting=true after a failed attempt.
  connecting = false;
  updateState({ status: "offline", detail });
  if (reconnectTimer) return;
  reconnectAttempt += 1;
  // Exponential backoff with jitter: ~2s, 3s, 5s … capped at 30s.
  const base = Math.min(30_000, 1500 * 2 ** Math.min(reconnectAttempt - 1, 4));
  const delay = base + Math.floor(Math.random() * 800);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect().catch(handleError);
  }, delay);
  reconnectTimer.unref?.();
}

async function ensureCodex(options: { maintenance?: boolean } = {}): Promise<void> {
  return withClientOperation(() => ensureCodexImpl(options));
}

/** Only idempotent native reads may be retried after a connection replacement. */
async function requestCodexRead(method: "thread/list" | "thread/read", params: unknown): Promise<any> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (quitting || installingUpdate) throw new Error("客户端正在退出或安装更新，暂不能同步 Codex。");
    if (engineMaintenanceInstance?.isUpdating("codex")) throw new Error("Codex 正在维护，请稍后同步任务。");
    if (codexReloadInFlight) await codexReloadInFlight;
    if (!codex) await ensureCodex();
    // Startup yields too: a credential watcher can begin another reload meanwhile.
    if (codexReloadInFlight) await codexReloadInFlight;
    if (quitting || installingUpdate) throw new Error("客户端正在退出或安装更新，暂不能同步 Codex。");
    if (engineMaintenanceInstance?.isUpdating("codex")) throw new Error("Codex 正在维护，请稍后同步任务。");
    const adapter = codex;
    if (!adapter) throw new Error("Codex 连接尚未就绪，请稍后刷新任务。");
    try {
      const result = await adapter.request(method, params);
      if (codex !== adapter) throw new Error("Codex app-server reloading");
      return result;
    } catch (error) {
      if (attempt > 0 || quitting || installingUpdate || engineMaintenanceInstance?.isUpdating("codex")
        || (codex === adapter && !codexReloadInFlight)) throw error;
      // No turn/start, steer, interrupt, name/set or approval response is replayed.
    }
  }
  throw new Error("Codex 正在重载，请稍后刷新任务。");
}

async function ensureCodexImpl(options: { maintenance?: boolean } = {}): Promise<void> {
  const release = options.maintenance ? undefined : getEngineMaintenance().reserveRun("codex");
  try {
    await startCodexAppServer();
  } finally {
    release?.();
  }
}

async function startCodexAppServer(): Promise<void> {
  if (codexStopInFlight) await codexStopInFlight;
  if (quitting || installingUpdate) throw new Error("客户端正在退出，取消启动 Codex");
  if (codexStartInFlight) {
    await codexStartInFlight;
    return;
  }
  if (codex) return;
  const start = startCodexAppServerImpl();
  codexStartInFlight = start;
  try {
    await start;
  } finally {
    if (codexStartInFlight === start) codexStartInFlight = null;
  }
}

async function startCodexAppServerImpl(): Promise<void> {
  if (codex) return;
  await applyLoginPathToProcess();
  // Ensure historical Cockpit provider sections exist before app-server loads config.toml.
  noteCodexCredentialSelfWrite();
  const providerRepair = await repairCodexModelProviderConfig();
  if (providerRepair.repaired) {
    logWarn("启动 Codex 前已修复 model_provider 配置", providerRepair.detail);
    noteCodexCredentialSelfWrite();
  }
  try {
    const authRepair = await sanitizeCodexRelayAuth();
    if (authRepair.repaired) {
      logWarn("启动 Codex 前已切换为中转 API Key 登录态", authRepair.detail);
      noteCodexCredentialSelfWrite();
    }
  } catch (error) {
    logWarn("启动 Codex 前同步中转 auth 失败", String(error));
  }
  if (!isCodexCompatibleVersion(codexVersion)) {
    const environment = await detectEnvironment();
    updateState({ environment });
    if (!environment.codexCompatible) {
      // Codex is optional — callers that need Codex catch this; relay stays connected.
      throw new Error(environment.codexInstalled
        ? `Codex 版本不兼容（需要 ${CODEX_COMPAT_LABEL}，当前 ${environment.codexVersion}）；可用 Claude / Grok`
        : "未检测到 Codex CLI（可选）；可用 Claude / Grok");
    }
  }
  if (quitting || installingUpdate) throw new Error("客户端正在退出，取消启动 Codex");
  const messageGeneration = ++codexMessageGeneration;
  const adapter = new CodexAdapter(codexCommand, (message) => {
    if (quitting || installingUpdate || messageGeneration !== codexMessageGeneration) return;
    handleCodexMessage(message).catch(handleError);
  }, (detail) => {
    if (messageGeneration !== codexMessageGeneration) return;
    codex = null;
    codexLoadedCredentialFingerprint = null;
    // Ignore exit noise while shutting down for update/quit — UI may already be destroyed.
    if (quitting || installingUpdate) return;
    // Do not tear down the relay socket when Codex exits; keep online for reconnect of Codex only.
    const oom = /memory allocation|out of memory|oom/i.test(detail);
    updateState({
      status: socket?.readyState === WebSocket.OPEN ? "online" : publicState.status,
      detail: oom
        ? `Codex 因内存不足退出：${detail}。长会话请新开任务或重启客户端后再试。`
        : `Codex 已停止：${detail}（Claude / Grok 任务不受影响）`
    });
    // app-server crash (often Rust OOM on large threads) never emits turn/completed.
    // Without clearing busy state, every later turn.start is durable-queued forever and
    // drainTurnQueue refuses to run because isThreadTurnBusy stays true.
    void recoverAfterCodexAppServerExit(detail).catch(handleError);
  });
  codex = adapter;
  let started: Awaited<ReturnType<CodexAdapter["start"]>>;
  try {
    started = await adapter.start();
  } catch (error) {
    if (codex === adapter) {
      codex = null;
      codexMessageGeneration += 1;
      codexLoadedCredentialFingerprint = null;
    }
    await adapter.stop({ intentional: true });
    throw error;
  }
  if (started.relayKeySource === "auth.json") {
    logInfo("Codex 进程已注入 auth.json 中的密钥", "环境变量名由 env_key 决定，默认 OPENAI_API_KEY");
  } else if (started.relayKeySource === "config-bearer") {
    logInfo("Codex 进程已注入 config.toml 中的 bearer", "auth.json 没有 OPENAI_API_KEY");
  }
  try {
    codexLoadedCredentialFingerprint = await readCodexCredentialFingerprint();
  } catch {
    codexLoadedCredentialFingerprint = null;
  }
}

/** Never replace the app-server until its startup and owned process tree have settled. */
async function stopCodexAppServer(options?: { intentional?: boolean }): Promise<void> {
  if (codexStopInFlight) return codexStopInFlight;
  const stopping = (async () => {
    if (codexStartInFlight) await codexStartInFlight.catch(() => undefined);
    const adapter = codex;
    codex = null;
    codexMessageGeneration += 1;
    codexLoadedCredentialFingerprint = null;
    await adapter?.stop(options);
  })();
  codexStopInFlight = stopping;
  try {
    await stopping;
  } finally {
    if (codexStopInFlight === stopping) codexStopInFlight = null;
  }
}

/**
 * Codex app-server died mid-turn (OOM / crash). Mark stuck Codex turns failed, free the
 * busy flag, and re-attempt any durable follow-up queue for those threads.
 */
async function recoverAfterCodexAppServerExit(detail: string): Promise<void> {
  codexMessageGeneration += 1;
  activeNativeCodexTurns.clear();
  pendingCodexRequestOwners.clear();
  const stuckThreadIds = new Set<string>();
  for (const threadId of activeTurnByThread.keys()) {
    // Headless Claude/Grok/Cursor own their own processes — never clear them here.
    if (isHeadlessThreadActive(threadId)) continue;
    const engine = resolveActivityEngine(threadId);
    if (engine && engine !== "codex") continue;
    stuckThreadIds.add(threadId);
  }
  for (const threadId of turnStartingByThread) {
    if (isHeadlessThreadActive(threadId)) continue;
    const engine = resolveActivityEngine(threadId);
    if (engine && engine !== "codex") continue;
    stuckThreadIds.add(threadId);
  }
  for (const threadId of pendingCodexSteeringByThread.keys()) stuckThreadIds.add(threadId);
  if (!stuckThreadIds.size) return;

  const oom = /memory allocation|out of memory|oom/i.test(detail);
  const reason = oom
    ? `Codex 进程内存不足已退出（${detail}）。常见于超长会话历史；请新开任务或在本机关闭占用内存的程序后重试。`
    : `Codex app-server 异常退出（${detail}）。已解除占用，可重新发送任务。`;
  logWarn("Codex 退出，清理卡住的 turn 并尝试 drain 队列", [...stuckThreadIds].map((id) => id.slice(0, 8)).join(","));

  for (const threadId of stuckThreadIds) {
    const steering = pendingCodexSteeringByThread.get(threadId);
    const turnId = activeTurnByThread.get(threadId) || codexSteeringTransitionTurnId(threadId) || crypto.randomUUID();
    const restorePriority = steering
      && (steering.phase === "interrupting" || steering.phase === "priorityStarting")
      && !steering.priorityTurnId;
    pendingCodexSteeringByThread.delete(threadId);
    activeTurnByThread.delete(threadId);
    turnStartingByThread.delete(threadId);
    if (restorePriority) await restoreSteeringQueueItem(threadId, steering.queued).catch(() => undefined);
    finishLocalActivity(threadId, "failed");
    const stored = taskStore.get(threadId);
    if (stored) {
      const already = stored.messages.some((m) => m.role === "system" && m.text.includes(reason.slice(0, 40)));
      if (!already) {
        stored.messages.push({
          id: crypto.randomUUID(),
          role: "system",
          text: `错误：${reason}`
        });
      }
      stored.status = "failed";
      stored.updatedAt = Date.now() / 1000;
      await taskStore.upsert(stored).catch(() => undefined);
    }
    await publish({
      type: "error",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId,
      message: reason
    }, true).catch(() => undefined);
    await publish({
      type: "turn.completed",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId,
      turnId,
      status: "failed",
      errorMessage: reason
    }, true, "completed").catch(() => undefined);
    try {
      await publishThread(threadId, { touch: true });
    } catch {
      // thread may be multi-cli only
      try { await publishStoredTaskSnapshot(threadId); } catch { /* ignore */ }
    }
    // A failed priority/recovery chain needs an explicit user decision. Keep
    // unstarted items queued rather than immediately retrying after a crash.
    if (!steering) scheduleDrainTurnQueue(threadId);
  }
}

/** Write project trust, then restart app-server if config changed so the new trust is loaded. */
let pendingCodexAppServerReload: string | null = null;
/** Ignore fs-watch credential events while we ourselves rewrite ~/.codex (avoids reload storms). */
let ignoreCodexCredentialWatchUntilMs = 0;
let codexReloadInFlight: Promise<void> | null = null;

function noteCodexCredentialSelfWrite(ttlMs = 2_500): void {
  ignoreCodexCredentialWatchUntilMs = Date.now() + ttlMs;
}

function hasActiveCodexTurn(): boolean {
  if (activeNativeCodexTurns.size) return true;
  for (const threadId of activeTurnByThread.keys()) {
    if (isHeadlessThreadActive(threadId)) continue;
    const engine = resolveActivityEngine(threadId);
    if (!engine || engine === "codex") return true;
  }
  for (const threadId of turnStartingByThread) {
    if (isHeadlessThreadActive(threadId)) continue;
    const engine = resolveActivityEngine(threadId);
    if (!engine || engine === "codex") return true;
  }
  return false;
}

/** True only when a Codex turn is already streaming — excludes the turn about to start. */
function hasRunningCodexTurn(): boolean {
  if (activeNativeCodexTurns.size) return true;
  for (const threadId of activeTurnByThread.keys()) {
    if (isHeadlessThreadActive(threadId)) continue;
    const engine = resolveActivityEngine(threadId);
    if (!engine || engine === "codex") return true;
  }
  return false;
}

async function reloadCodexAppServer(reason: string, options: { maintenance?: boolean } = {}): Promise<void> {
  const release = options.maintenance ? undefined : getEngineMaintenance().reserveRun("codex");
  try {
    await performCodexAppServerReload(reason, options);
  } finally {
    release?.();
  }
}

async function performCodexAppServerReload(reason: string, options: { maintenance?: boolean }): Promise<void> {
  if (codexReloadInFlight) {
    await codexReloadInFlight;
    return;
  }
  codexReloadInFlight = (async () => {
    // CCSwitch / Cockpit rewrite config.toml on account switch — often with
    // requires_openai_auth=true on relay providers, and may preserve dead ChatGPT
    // OAuth tokens in auth.json. Repair BEFORE restart so the new app-server does
    // not keep auth_mode=Chatgpt (MCP codex_apps 401 / refresh_token_invalidated).
    try {
      noteCodexCredentialSelfWrite();
      const providerRepair = await repairCodexModelProviderConfig();
      if (providerRepair.repaired) {
        logWarn("切号重载前已修复 Codex provider 配置", providerRepair.detail);
        noteCodexCredentialSelfWrite();
      }
      const authRepair = await sanitizeCodexRelayAuth();
      if (authRepair.repaired) {
        logWarn("切号重载前已切换为中转 API Key 登录态", authRepair.detail);
        noteCodexCredentialSelfWrite();
      }
    } catch (error) {
      logWarn("切号重载前修复 Codex provider/auth 失败", String(error));
    }
    logInfo("正在重载 Codex app-server", reason);
    await stopCodexAppServer({ intentional: true });
    noteCodexCredentialSelfWrite();
    await ensureCodex(options);
  })();
  try {
    await codexReloadInFlight;
  } finally {
    codexReloadInFlight = null;
  }
}

async function maybeReloadCodexAppServerWhenIdle(): Promise<void> {
  if (!pendingCodexAppServerReload) return;
  if (engineMaintenanceInstance?.isUpdating("codex")) return;
  if (hasActiveCodexTurn()) return;
  const reason = pendingCodexAppServerReload;
  pendingCodexAppServerReload = null;
  await reloadCodexAppServer(`空闲后应用：${reason}`);
}

let delayedCredentialReconcileTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * If our own config rewrite is in the ignore window, still re-check after it expires.
 * CCSwitch often overwrites config.toml a second time (without bearer) during that
 * window; dropping the watch event left the running app-server on the old key.
 */
function scheduleCodexCredentialReload(reason: string): void {
  if (engineMaintenanceInstance?.isUpdating("codex")) {
    pendingCodexAppServerReload = reason;
    return;
  }
  const remaining = ignoreCodexCredentialWatchUntilMs - Date.now();
  if (remaining > 0) {
    if (delayedCredentialReconcileTimer) clearTimeout(delayedCredentialReconcileTimer);
    delayedCredentialReconcileTimer = setTimeout(() => {
      delayedCredentialReconcileTimer = null;
      void reconcileCodexCredentialsIfStale(reason).catch(handleError);
    }, remaining + 80);
    delayedCredentialReconcileTimer.unref?.();
    return;
  }
  queueCodexCredentialReload(reason);
}

async function reconcileCodexCredentialsIfStale(reason: string): Promise<void> {
  if (engineMaintenanceInstance?.isUpdating("codex")) {
    pendingCodexAppServerReload = reason;
    return;
  }
  let live = "";
  try {
    const synced = await syncCodexRelayConfigForTurn();
    live = synced.fingerprint;
    if (codex && live && live === codexLoadedCredentialFingerprint) return;
  } catch {
    try {
      live = await readCodexCredentialFingerprint();
      if (codex && live && live === codexLoadedCredentialFingerprint) return;
    } catch {
      // reload anyway
    }
  }
  queueCodexCredentialReload(reason);
}

function queueCodexCredentialReload(reason: string): void {
  if (engineMaintenanceInstance?.isUpdating("codex")) {
    pendingCodexAppServerReload = reason;
    return;
  }
  if (!codex && !publicState.environment.codexCompatible && !publicState.environment.codexInstalled) {
    void publishHostStatus().catch(() => undefined);
    return;
  }
  if (codexReloadInFlight) {
    pendingCodexAppServerReload = reason;
    return;
  }
  if (hasActiveCodexTurn()) {
    pendingCodexAppServerReload = reason;
    logWarn("检测到切号/配置变更，Codex 空闲后重载 app-server", reason);
    for (const threadId of activeTurnByThread.keys()) {
      if (isHeadlessThreadActive(threadId)) continue;
      const engine = resolveActivityEngine(threadId);
      if (engine && engine !== "codex") continue;
      appendLocalActivityStage(threadId, "ℹ 检测到本机切号/配置变更；当前回合不中断，空闲后自动重载 Codex");
    }
    return;
  }
  void reloadCodexAppServer(reason)
    .then(() => publishHostStatus())
    .catch(handleError);
}

let stopEngineConfigWatch: (() => void) | null = null;
let capabilityRefreshInFlight = false;

function startEngineCredentialAndCatalogWatch(): void {
  stopEngineConfigWatch?.();
  stopEngineConfigWatch = startEngineConfigWatch({
    onCodexCredentialChanged: (reason) => {
      scheduleCodexCredentialReload(`切号/凭证变更:${reason}`);
    },
    onCapabilitySourcesChanged: (reason) => {
      if (engineMaintenanceInstance?.busy || clientUpdateController?.applying) return;
      if (capabilityRefreshInFlight) return;
      capabilityRefreshInFlight = true;
      clearCodexDebugModelsCache();
      logInfo("检测到引擎目录/配置变更，刷新模型与 effort", reason);
      void publishHostStatus()
        .catch(handleError)
        .finally(() => {
          capabilityRefreshInFlight = false;
        });
    }
  });
}

async function ensureCodexTrustedAndReady(cwd: string): Promise<void> {
  const accessCwd = await ensureMacFolderAccess(cwd, "Codex 任务需要访问该工作区文件夹");
  // Old threads stick to the provider baked in at creation time. Before every turn/resume,
  // re-read ~/.codex config+auth, repair mid-proxy routing, and reload app-server when the
  // on-disk fingerprint differs from what the running process last loaded.
  let synced: Awaited<ReturnType<typeof syncCodexRelayConfigForTurn>> | null = null;
  try {
    synced = await syncCodexRelayConfigForTurn();
    if (synced.repaired) {
      logWarn("回合前已同步最新 Codex 中转配置", synced.detail);
    }
  } catch (error) {
    logWarn("回合前同步 Codex 中转配置失败", String(error));
  }
  const fingerprint = synced?.fingerprint;
  const staleAppServer = Boolean(
    codex
    && fingerprint
    && (
      !codexLoadedCredentialFingerprint
      || codexLoadedCredentialFingerprint !== fingerprint
    )
  );
  if ((synced?.repaired || staleAppServer) && codex) {
    const reason = synced?.repaired
      ? `turn-config-sync:${synced.detail}`
      : "turn-config-stale-appserver";
    // Use hasRunningCodexTurn (not hasActiveCodexTurn): turn.start marks this thread as
    // "starting" before we get here, which would otherwise forever defer the reload and
    // let the current resume still hit a stale api.openai.com base_url.
    if (hasRunningCodexTurn()) {
      pendingCodexAppServerReload = reason;
      logWarn("检测到配置已更新，有任务进行中，延后重载 Codex app-server", reason);
    } else {
      await reloadCodexAppServer(reason);
    }
  }
  await assertCodexLocalGatewayReady();
  const trustChanged = await ensureWorkspaceTrusted("codex", accessCwd);
  if (trustChanged && codex) {
    // Never kill app-server mid-stream — that aborts upstream /responses and surfaces as HTTP 499.
    // At turn.start we are only "starting", so reloading here is safe and picks up fresh trust.
    if (hasRunningCodexTurn()) {
      pendingCodexAppServerReload = accessCwd;
      logWarn("Codex 目录信任已写入，有任务进行中，延后重载 app-server", accessCwd);
      for (const threadId of activeTurnByThread.keys()) {
        if (isHeadlessThreadActive(threadId)) continue;
        const engine = resolveActivityEngine(threadId);
        if (engine && engine !== "codex") continue;
        appendLocalActivityStage(threadId, "ℹ 已写入目录信任；当前回合不中断，空闲后再重载 Codex");
      }
    } else {
      pendingCodexAppServerReload = null;
      await reloadCodexAppServer(accessCwd);
      return;
    }
  }
  await ensureCodex();
}

async function handleRelayMessage(raw: string): Promise<void> {
  const parsed = JSON.parse(raw) as Record<string, any>;
  if (parsed.type === "relay.key_authorization") {
    if (!config.encryptedSyncKey) throw new Error("Missing encrypted sync key");
    await ensurePairingKeys();
    const pairingId = String(parsed.pairingId);
    const privateJwk = JSON.parse(decryptSecret(config.encryptedPrivateKey!)) as JsonWebKey;
    const privateKey = await crypto.subtle.importKey("jwk", privateJwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const pairingKey = await derivePairingKey(privateKey, parsed.clientPublicKey as JsonWebKey, pairingId);
    const wrappedSyncKey = await encryptPayload(pairingKey, { syncKey: decryptSecret(config.encryptedSyncKey) }, pairingId);
    socket?.send(JSON.stringify({ type: "agent.key_authorization", pairingId, wrappedSyncKey }));
    return;
  }
  if (parsed.type === "relay.host_hello" || parsed.type === "relay.host_rename") {
    // Server DB is the source of truth for web-driven renames (and offline renames on reconnect).
    const name = String(parsed.name ?? "").trim().slice(0, 64);
    if (name && name !== resolvedDisplayName()) {
      config.displayName = name;
      await saveConfig();
      updateState({
        displayName: name,
        detail: parsed.type === "relay.host_rename"
          ? `Web 端已将客户端名称更新为“${name}”。`
          : `已同步服务器主机名称“${name}”。`
      });
    }
    return;
  }
  const envelope = parsed as EncryptedEnvelope;
  if (!syncKey) throw new Error("Missing sync key");
  const command = clientCommandSchema.parse(await openEnvelope<ClientCommand>(syncKey, envelope));
  await handleCommand(command);
}

/** Always persist/publish absolute task working directories (subdir under a workspace stays the full path). */
function resolveAbsoluteCwd(cwd: string | undefined | null, fallback = ""): string {
  const raw = String(cwd ?? "").trim();
  if (!raw) return fallback;
  try {
    return path.resolve(raw);
  } catch {
    return raw;
  }
}

/** Resolve symlinks for task display/execution while retaining a usable path if it disappeared. */
async function normalizeTaskCwd(cwd: string | undefined | null, fallback = ""): Promise<string> {
  const absolute = resolveAbsoluteCwd(cwd, fallback);
  if (!absolute) return "";
  if (!canProbePathWithoutPrompt(absolute, workspaceAllowRoots())) return absolute;
  return fs.realpath(absolute).catch(() => absolute);
}

const gitBranchCache = new Map<string, { value: string | undefined; checkedAt: number }>();
async function taskGitBranch(cwd: string): Promise<string | undefined> {
  const absolute = resolveAbsoluteCwd(cwd);
  if (!absolute || !canProbePathWithoutPrompt(absolute, workspaceAllowRoots())) return undefined;
  const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  const cached = gitBranchCache.get(key);
  if (cached && Date.now() - cached.checkedAt < 15_000) return cached.value;
  const value = await readGitBranch(cwd);
  gitBranchCache.set(key, { value, checkedAt: Date.now() });
  return value;
}

/** Callers pass the current/native cwd first; other paths only fill a missing value. */
function preferTaskCwd(...candidates: Array<string | undefined | null>): string {
  for (const candidate of candidates) {
    const absolute = resolveAbsoluteCwd(candidate);
    if (absolute) return absolute;
  }
  return "";
}

/** Remove credentials and query secrets before an endpoint is sent to the Web UI. */
function sanitizeRunEndpoint(raw: string | undefined | null): string | undefined {
  const value = String(raw || "").trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    const safePath = url.pathname.replace(
      /(sk-[a-z0-9_-]{8,}|(?:api[_-]?key|token|secret)[=/][^/]+)/gi,
      "<redacted>"
    );
    return `${url.origin}${safePath}`.replace(/\/+$/, "") || url.origin;
  } catch {
    return value.replace(/[?#].*$/, "").replace(/\/+$/, "") || undefined;
  }
}

async function codexRunInfo(model?: string, reasoningEffort?: ReasoningEffort, fast?: boolean): Promise<RunInfo> {
  let endpoint: string | undefined;
  try {
    const routed = await resolveCodexOpenaiBaseUrlForEnv();
    const provider = await resolveCodexProviderBaseUrl();
    endpoint = sanitizeRunEndpoint(routed || provider?.baseUrl || "https://api.openai.com/v1");
  } catch {
    endpoint = "https://api.openai.com/v1";
  }
  return {
    engine: "codex",
    ...(model?.trim() ? { model: model.trim() } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(fast !== undefined ? { fast } : {}),
    thinking: false,
    ...(endpoint ? { endpoint } : {})
  };
}

function buildCodexTurnPayload(options: {
  threadId: string;
  commandId: string;
  prompt: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  fast?: boolean;
  permissionMode?: PermissionMode;
}): Record<string, unknown> {
  return {
    threadId: options.threadId,
    clientUserMessageId: options.commandId,
    input: [{ type: "text", text: options.prompt, text_elements: [] }],
    ...(options.permissionMode ? codexPermissionParams(options.permissionMode) : {}),
    ...codexTurnConfigExtras({
      ...(options.model ? { model: options.model } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.fast !== undefined ? { fast: options.fast } : {})
    })
  };
}

async function startCodexTurn(options: {
  threadId: string;
  commandId: string;
  prompt: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  fast?: boolean;
  permissionMode?: PermissionMode;
  /** Internal handovers must not launch/retry after Stop or app-server recovery. */
  isCancelled?: () => boolean;
}): Promise<any> {
  if (options.isCancelled?.()) return null;
  const turnPayload = buildCodexTurnPayload(options);
  let result: any;
  try {
    result = await codex!.request("turn/start", turnPayload);
  } catch {
    if (options.isCancelled?.()) return null;
    result = await codex!.request("turn/start", {
      threadId: options.threadId,
      clientUserMessageId: options.commandId,
      input: [{ type: "text", text: options.prompt, text_elements: [] }]
    });
  }
  if (options.isCancelled?.()) {
    const turnId = String(result?.turn?.id || "");
    if (turnId) {
      cancelledCodexSteeringTurnIds.add(turnId);
      if (cancelledCodexSteeringTurnIds.size > 128) {
        cancelledCodexSteeringTurnIds.delete(cancelledCodexSteeringTurnIds.values().next().value!);
      }
      if (activeTurnByThread.get(options.threadId) === turnId) activeTurnByThread.delete(options.threadId);
      if (activeNativeCodexTurns.get(options.threadId) === turnId) activeNativeCodexTurns.delete(options.threadId);
      await codex?.request("turn/interrupt", { threadId: options.threadId, turnId }).catch(() => undefined);
    }
    return null;
  }
  return result;
}

async function persistAndPublishRunInfo(threadId: string, turnId: string, runInfo: RunInfo): Promise<void> {
  const task = taskStore.get(threadId);
  if (task) {
    // Preserve endpoint when a later sample only refreshes model/effort.
    const previous = task.runInfo;
    task.runInfo = {
      ...(previous ?? {}),
      ...runInfo,
      ...(runInfo.endpoint?.trim()
        ? { endpoint: runInfo.endpoint.trim() }
        : (previous?.endpoint?.trim() ? { endpoint: previous.endpoint.trim() } : {}))
    };
    task.updatedAt = Date.now() / 1000;
    await taskStore.upsert(task);
  }
  const published = taskStore.get(threadId)?.runInfo ?? runInfo;
  await publish({
    type: "turn.info",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    threadId,
    turnId,
    runInfo: published
  }, true);
}

async function handleBackendStreamEvent(event: BackendStreamEvent): Promise<void> {
  if (event.type === "delta") {
    lastProgressAtByThread.set(event.threadId, Date.now() / 1000);
    const itemId = event.kind === "assistant"
      ? event.itemId
      : event.kind === "exec"
        ? (event.itemId.startsWith("exec:") ? event.itemId : `exec:${event.itemId}`)
        : event.kind === "stage"
          ? (event.itemId.startsWith("stage:") ? event.itemId : `stage:${event.itemId}`)
          : event.kind === "thought"
            ? `stage:thought:${event.itemId}`
            : "cli-log";
    queueRemoteDelta(event.threadId, itemId, event.delta);
    appendLocalActivity(event.threadId, event.delta);
    return;
  }
  if (event.type === "turn.started") {
    activeTurnByThread.set(event.threadId, event.turnId);
    lastProgressAtByThread.set(event.threadId, Date.now() / 1000);
    turnUsageByThread.delete(event.threadId);
    clearEngineDiffChunks(event.threadId);
    // Headless path already upserts the user message + snapshot before spawning the CLI.
    // Omitting prompt here avoids the web adding a second YOU bubble for the same turn.
    const stored = taskStore.get(event.threadId);
    if (stored) {
      delete stored.turnContextUsage;
      await taskStore.upsert(stored);
    }
    await captureTurnDiffBaseline(event.threadId, stored?.cwd);
    const lastUser = stored
      ? [...stored.messages].reverse().find((message) => message.role === "user")
      : undefined;
    const promptAlreadyPersisted = Boolean(
      event.prompt
      && lastUser
      && lastUser.text.trim() === event.prompt.trim()
    );
    await publish({
      type: "turn.started",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId: event.threadId,
      turnId: event.turnId,
      ...(!promptAlreadyPersisted && event.prompt ? { prompt: event.prompt } : {})
    }, true);
    return;
  }
  if (event.type === "turn.info") {
    await persistAndPublishRunInfo(event.threadId, event.turnId, event.runInfo);
    return;
  }
  if (event.type === "session") {
    await taskStore.setProviderSession(event.threadId, event.providerSessionId);
    return;
  }
  if (event.type === "approval.requested") {
    const approvalType = event.approvalType === "plan" || event.approvalType === "question"
      ? event.approvalType
      : "input";
    pendingRequestTypes.set(String(event.requestId), approvalType);
    if (approvalType === "plan" || approvalType === "question") {
      trackCursorApproval(String(event.requestId), {
        threadId: event.threadId,
        turnId: event.turnId,
        itemId: event.itemId,
        approvalType,
        title: event.title,
        detail: event.detail,
        ...(event.plan ? { plan: event.plan } : {}),
        ...(event.questions ? { questions: event.questions } : {}),
        permissionMode: event.permissionMode || "ask-for-approval"
      });
    }
    console.log(
      `[approval] publish type=${event.approvalType} requestId=${String(event.requestId)} `
      + `questions=${event.questions?.length ?? 0} plan=${event.plan?.plan ? "yes" : "no"}`
    );
    await publish({
      type: "approval.requested",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      requestId: event.requestId,
      threadId: event.threadId,
      turnId: event.turnId,
      itemId: event.itemId,
      approvalType: event.approvalType,
      title: event.title,
      detail: event.detail,
      availableDecisions: event.availableDecisions,
      ...(event.plan ? { plan: event.plan } : {}),
      ...(event.questions ? { questions: event.questions } : {})
    }, true, "approval");
    return;
  }
  if (event.type === "usage") {
    await recordUsageUpdate(
      event.threadId,
      event.contextUsage,
      event.turnContextUsage ? { turnUsage: event.turnContextUsage } : undefined
    );
    return;
  }
  if (event.type === "error") {
    handleError(new Error(event.message));
    const threadId = event.threadId;
    if (threadId) {
      const task = taskStore.get(threadId);
      if (task) {
        const text = event.message.trim();
        const norm = normalizeSystemErrorText(text).toLowerCase();
        const already = Boolean(norm) && task.messages.some(
          (message) => message.role === "system" && normalizeSystemErrorText(message.text).toLowerCase() === norm
        );
        if (text && !already) {
          task.messages.push({
            id: crypto.randomUUID(),
            role: "system",
            text: text.startsWith("错误") || text.startsWith("Error") ? text : `错误：${text}`
          });
        }
        if (!/failed|error|interrupt|stop|cancel/i.test(task.status)) {
          task.status = "failed";
        }
        task.updatedAt = Date.now() / 1000;
        await taskStore.upsert(task);
      }
    }
    // Also surface to web clients as a persisted error event when possible.
    await publish({
      type: "error",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      message: event.message,
      ...(threadId ? { threadId } : {})
    }, true).catch(() => undefined);
    if (threadId) {
      try {
        await publishStoredTaskSnapshot(threadId);
      } catch {
        // ignore
      }
    }
    return;
  }
  if (event.type === "turn.completed") {
    await flushRemoteDeltas();
    // Only a genuine approval pause is "interrupted while a card is pending". A turn that
    // reports completed/failed has fully exited the CLI, so any lingering approval is stale
    // and must be dropped — otherwise the task stays "active" and the web UI spins forever.
    const isApprovalPause = event.status === "interrupted" && threadHasPendingCursorApproval(event.threadId);
    if (!isApprovalPause) clearThreadCursorApprovals(event.threadId);
    // Keep store status "active" while Web still needs to answer Cursor plan/question cards.
    const waitingApproval = isApprovalPause;
    const statusForStore = waitingApproval ? "active" : event.status;
    const pendingUsage = pendingUsageByThread.get(event.threadId);
    const finalTurnUsage = turnUsageByThread.get(event.threadId)
      ?? event.turnContextUsage
      ?? (event.contextUsage && resolveContextUsageTotals(event.contextUsage).totalTokens != null
        ? event.contextUsage
        : undefined);
    activeTurnByThread.delete(event.threadId);
    lastProgressAtByThread.delete(event.threadId);
    turnUsageByThread.delete(event.threadId);
    const usageTimer = usageFlushTimers.get(event.threadId);
    if (usageTimer) clearTimeout(usageTimer);
    usageFlushTimers.delete(event.threadId);
    pendingUsageByThread.delete(event.threadId);
    turnStartingByThread.delete(event.threadId);
    finishLocalActivity(event.threadId, statusForStore);
    await taskStore.setStatus(event.threadId, statusForStore);
    const failed = isTerminalTurnStatus(statusForStore) && /error|fail/i.test(statusForStore);
    if (pendingUsage || event.contextUsage || finalTurnUsage) {
      const task = taskStore.get(event.threadId);
      if (task) {
        if (event.contextUsage) {
          const withPending = pendingUsage ? mergeContextUsage(task.contextUsage, pendingUsage) : task.contextUsage;
          task.contextUsage = mergeContextUsage(withPending, event.contextUsage);
        } else if (pendingUsage) {
          task.contextUsage = mergeContextUsage(task.contextUsage, pendingUsage);
        }
        if (finalTurnUsage) task.turnContextUsage = finalTurnUsage;
        await taskStore.upsert(task);
      }
    }
    // Ensure a visible system error when the CLI only reported a failed status.
    if (failed) {
      const task = taskStore.get(event.threadId);
      if (task) {
        const hasSystem = task.messages.some((message) => message.role === "system" && message.text.trim());
        if (!hasSystem) {
          task.messages.push({
            id: crypto.randomUUID(),
            role: "system",
            text: `任务失败（${event.status}）。请在电脑端打开「任务 → 接力」查看本机 CLI 输出，或重试。`
          });
          task.updatedAt = Date.now() / 1000;
          await taskStore.upsert(task);
        }
      }
    }
    const failedSystemText = failed
      ? taskStore.get(event.threadId)?.messages
        .slice()
        .reverse()
        .find((message) => message.role === "system")
        ?.text
        ?.trim()
      : undefined;
    await publish({
      type: "turn.completed",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId: event.threadId,
      turnId: event.turnId,
      status: waitingApproval ? "active" : event.status,
      ...(event.contextUsage ? { contextUsage: event.contextUsage } : {}),
      ...(finalTurnUsage ? { turnContextUsage: finalTurnUsage } : {}),
      ...(failedSystemText ? { errorMessage: failedSystemText } : {})
    }, true, "completed");
    // Collect workspace / engine diffs for the Diff tab (Claude / Grok headless path).
    try {
      await publishTaskDiff(event.threadId, event.turnId);
    } catch {
      // ignore
    }
    // Push latest snapshot so web sees contextUsage / final status / lastDiff / system errors.
    try {
      await publishStoredTaskSnapshot(event.threadId);
    } catch {
      // ignore
    }
    void maybeReloadCodexAppServerWhenIdle().catch(handleError);
  }
}

/** Build + publish task Diff for the web Diff tab; persist on StoredTask. */
async function publishTaskDiff(threadId: string, turnId: string): Promise<void> {
  const stored = taskStore.get(threadId);
  const listed = publicState.tasks.find((item) => item.threadId === threadId);
  const cwd = preferTaskCwd(stored?.cwd, listed?.cwd);
  const diff = await buildTurnDiff(threadId, cwd);
  if (stored) {
    stored.lastDiff = diff;
    stored.updatedAt = Date.now() / 1000;
    await taskStore.upsert(stored);
  }
  await publish({
    type: "diff.updated",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    threadId,
    turnId,
    diff
  }, true);
}

async function publishStoredTaskSnapshot(
  threadId: string,
  options: { persist?: boolean; lightweight?: boolean } = {}
): Promise<void> {
  if (isThreadDeleted(threadId)) return;
  const task = taskStore.get(threadId);
  if (!task) return;
  if (task.providerSessionId && isThreadDeleted(task.providerSessionId)) return;
  if (task.engine === "codex" && isHiddenCodexSubagentTask(task.providerSessionId || threadId, task)) {
    await hideCodexSubagentTask(task.providerSessionId || threadId);
    return;
  }
  const cwd = await normalizeTaskCwd(task.cwd);
  if (cwd && task.cwd !== cwd) {
    task.cwd = cwd;
    await taskStore.upsert(task);
  }
  const gitBranch = cwd ? await taskGitBranch(cwd) : undefined;
  if (task.gitBranch !== gitBranch) {
    if (gitBranch) task.gitBranch = gitBranch;
    else delete task.gitBranch;
    await taskStore.upsert(task);
  }
  const messages = sanitizeTranscriptMessages(task.messages);
  if (messages.length !== task.messages.length) {
    task.messages = messages;
    await taskStore.upsert(task);
  }
  const windowed = windowTranscriptMessages(messages);
  // While a live turn is tracked, never publish a stale terminal status from the previous
  // turn. Usage heartbeats reuse this path and would otherwise flip the web UI to「已完成」
  // mid-stream (Codex follow-ups often leave taskStore.status as the prior completion).
  const liveTurnId = activeTurnByThread.get(task.threadId) || codexSteeringTransitionTurnId(task.threadId);
  const publishStatus = externalHandoffCountByThread.has(task.threadId)
    ? "active"
    : liveTurnId && !isInProgressStoredStatus(task.status)
      ? "active"
      : task.status;
  const agentTask: AgentTask = {
    threadId: task.threadId,
    title: task.title,
    cwd,
    status: publishStatus,
    updatedAt: task.updatedAt,
    engine: task.engine,
    ...(gitBranch ? { gitBranch } : {})
  };
  updateState({
    tasks: [agentTask, ...publicState.tasks.filter((item) => item.threadId !== task.threadId)]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, 200)
  });
  await publish({
    type: "thread.snapshot",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    threadId: task.threadId,
    title: task.title,
    cwd,
    status: publishStatus,
    gitBranch: gitBranch ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    cliEngine: task.engine,
    ...(liveTurnId ? { activeTurnId: liveTurnId } : {}),
    ...(lastProgressAtByThread.get(task.threadId) ? { lastProgressAt: lastProgressAtByThread.get(task.threadId) } : {}),
    ...(task.providerSessionId ? { providerSessionId: task.providerSessionId } : {}),
    ...(task.model ? { model: task.model } : {}),
    ...(task.reasoningEffort ? { reasoningEffort: task.reasoningEffort } : {}),
    ...(task.thinking !== undefined ? { thinking: task.thinking } : {}),
    ...(task.fast !== undefined ? { fast: task.fast } : {}),
    ...(task.runInfo ? { runInfo: task.runInfo } : {}),
    ...(task.contextUsage ? { contextUsage: task.contextUsage } : {}),
    ...(task.sessionContextUsage ? { sessionContextUsage: task.sessionContextUsage } : {}),
    ...(task.turnContextUsage ? { turnContextUsage: task.turnContextUsage } : {}),
    ...(!options.lightweight && task.lastDiff !== undefined ? { diff: task.lastDiff } : {}),
    messages: options.lightweight ? [] : windowed.messages,
    ...(!options.lightweight ? {
      messageTotal: windowed.messageTotal,
      hasOlderMessages: windowed.hasOlderMessages,
      ...(windowed.oldestMessageId ? { oldestMessageId: windowed.oldestMessageId } : {})
    } : {})
  }, options.persist ?? true);
}

async function runHeadlessTaskTurn(options: {
  engine: Exclude<CliEngine, "codex">;
  threadId: string;
  cwd: string;
  prompt: string;
  title?: string;
  permissionMode: PermissionMode;
  isNew: boolean;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  thinking?: boolean;
}): Promise<void> {
  const turnId = crypto.randomUUID();
  const now = Date.now() / 1000;
  let stored = taskStore.get(options.threadId);
  const absoluteCwd = await normalizeTaskCwd(options.cwd);
  const taskTitle = options.title?.trim() || summarizeTaskTitle(options.prompt);
  if (options.isNew || !stored) {
    stored = {
      threadId: options.threadId,
      engine: options.engine,
      providerSessionId: "",
      managedByAnytimeVibe: true,
      cwd: absoluteCwd,
      title: taskTitle,
      status: "active",
      createdAt: now,
      updatedAt: now,
      messages: [],
      permissionMode: options.permissionMode,
      ...(options.model ? { model: options.model } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.thinking !== undefined ? { thinking: options.thinking } : {})
    };
    const gitBranch = absoluteCwd ? await taskGitBranch(absoluteCwd) : undefined;
    if (gitBranch) stored.gitBranch = gitBranch;
  } else if (absoluteCwd) {
    // Keep the real absolute working dir (subdir under a workspace root stays full path).
    stored.cwd = preferTaskCwd(absoluteCwd, stored.cwd);
    const gitBranch = await taskGitBranch(stored.cwd);
    if (gitBranch) stored.gitBranch = gitBranch;
    else delete stored.gitBranch;
  }
  if (options.model) {
    if (options.engine === "cursor") {
      const { cursorPersistedModelId, isCursorAutoModel } = await import("./cli/model-catalog");
      stored.model = isCursorAutoModel(options.model)
        ? "auto"
        : (cursorPersistedModelId(options.model) || options.model);
      if (isCursorAutoModel(options.model)) {
        delete stored.reasoningEffort;
        delete stored.thinking;
      } else {
        // Explicit model without effort/thinking → do not keep prior model's flags.
        if (options.reasoningEffort) stored.reasoningEffort = options.reasoningEffort;
        else delete stored.reasoningEffort;
        if (options.thinking !== undefined) stored.thinking = options.thinking;
        else delete stored.thinking;
      }
    } else {
      stored.model = options.model;
      if (options.reasoningEffort) stored.reasoningEffort = options.reasoningEffort;
      else delete stored.reasoningEffort;
    }
  } else if (options.reasoningEffort) {
    stored.reasoningEffort = options.reasoningEffort;
  }
  // Thinking is Cursor-only; persist when model was not re-specified this turn.
  if (options.engine === "cursor" && !options.model && options.thinking !== undefined) {
    stored.thinking = options.thinking;
  }
  stored.permissionMode = options.permissionMode;
  stored.messages.push({ id: crypto.randomUUID(), role: "user", text: options.prompt });
  stored.status = "active";
  stored.updatedAt = now;
  activeTurnByThread.set(options.threadId, turnId);
  await taskStore.upsert(stored);
  await publishStoredTaskSnapshot(options.threadId);
  startLocalActivity(options.threadId, options.prompt, stored.title, options.engine);

  // Ensure GUI-spawned agent can see user-installed CLIs on PATH.
  try {
    await applyLoginPathToProcess();
  } catch {
    // ignore PATH enrichment failures
  }
  clearEngineBinaryCache();

  // Resume only when we already have a provider-native session id from a prior turn.
  let resumeId = stored.providerSessionId.trim() || undefined;
  if (options.engine === "antigravity" && resumeId) {
    const { resolveAgyConversationResumeId } = await import("./cli/headless-runner");
    resumeId = resolveAgyConversationResumeId(resumeId, options.threadId);
    // Drop a stale web-UUID masquerading as an agy conversation id.
    if (!resumeId && stored.providerSessionId) {
      stored.providerSessionId = "";
      await taskStore.upsert(stored);
    }
  }
  const result = await runHeadlessTurn(options.engine, {
    threadId: options.threadId,
    turnId,
    cwd: options.cwd,
    prompt: options.prompt,
    permissionMode: options.permissionMode,
    ...(resumeId ? { providerSessionId: resumeId } : {}),
    ...(options.model || stored.model ? { model: options.model || stored.model } : {}),
    // When this turn explicitly sets model, only apply effort/thinking from options
    // (not a stale store entry from the previous model).
    ...(options.model
      ? (options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {})
      : (options.reasoningEffort || stored.reasoningEffort
        ? { reasoningEffort: options.reasoningEffort || stored.reasoningEffort }
        : {})),
    ...(options.engine === "cursor"
      ? (options.model
        ? (options.thinking !== undefined ? { thinking: options.thinking } : {})
        : ((options.thinking ?? stored.thinking) !== undefined
          ? { thinking: options.thinking ?? stored.thinking }
          : {}))
      : {})
  }, async (event) => {
    // Must await so publish sequence numbers and delta flush stay ordered.
    await handleBackendStreamEvent(event);
  });

  const latest = taskStore.get(options.threadId) ?? stored;
  if (result.clearProviderSession) {
    latest.providerSessionId = "";
  } else if (result.providerSessionId) {
    // Never bind Antigravity/Claude/Cursor to the AnytimeVibe web thread UUID.
    if (
      (options.engine === "antigravity" || options.engine === "claude" || options.engine === "cursor")
      && result.providerSessionId === options.threadId
    ) {
      // keep prior / empty
    } else {
      latest.providerSessionId = result.providerSessionId;
    }
  }
  if (result.contextUsage) {
    // The headless parser accumulates this turn only. Merge it with the task
    // snapshot so a sparse final event cannot reset prior context metadata.
    latest.contextUsage = mergeContextUsage(latest.contextUsage, result.contextUsage);
    if (resolveContextUsageTotals(result.contextUsage).totalTokens != null) {
      latest.turnContextUsage = result.contextUsage;
    }
  }
  if (result.model) latest.model = result.model;
  // Cursor plan/question pause ends as interrupted — keep task active until Web resolves.
  if (result.status === "interrupted" && threadHasPendingCursorApproval(options.threadId)) {
    latest.status = "active";
  } else {
    latest.status = result.status;
  }
  latest.updatedAt = Date.now() / 1000;
  if (result.text.trim()) {
    // Never dump long model replies into role=system — false failure banner on web (Grok non-zero exit).
    const text = result.text.trim();
    const looksLikeErrorOnly = result.status === "failed"
      && text.length < 600
      && /失败|错误|exit|退出码|未找到|无法|not found|error|failed|login|auth|API Error/i.test(text);
    const norm = normalizeSystemErrorText(text).toLowerCase();
    const alreadySystemError = Boolean(norm) && latest.messages.some(
      (message) => message.role === "system" && normalizeSystemErrorText(message.text).toLowerCase() === norm
    );
    if (result.status === "failed" && looksLikeErrorOnly) {
      if (!alreadySystemError) {
        latest.messages.push({
          id: crypto.randomUUID(),
          role: "system",
          text: text.startsWith("错误") || text.startsWith("任务失败") ? text : ("错误：" + text)
        });
      }
    } else {
      latest.messages.push({
        id: crypto.randomUUID(),
        role: "assistant",
        text
      });
      if (result.status === "failed") {
        const fallback = options.engine === "claude"
          ? "错误：Claude 任务失败（已保留上方模型输出）。请检查登录与模型配置。"
          : options.engine === "cursor"
            ? "错误：Cursor 任务失败（已保留上方模型输出）。请确认 agent 登录 / CURSOR_API_KEY。"
            : options.engine === "gemini" ? "错误：Gemini CLI 任务失败，请检查登录、模型和权限设置。"
            : options.engine === "antigravity"
              ? "错误：Antigravity 任务失败（已保留上方模型输出）。请确认 agy 已登录。"
              : "错误：Grok 任务失败（已保留上方模型输出）。请检查本机 Grok CLI 状态。";
        const fallbackNorm = normalizeSystemErrorText(fallback).toLowerCase();
        const hasAnySystemError = latest.messages.some(
          (message) => message.role === "system" && isErrorLookingSystemText(message.text)
        );
        if (!hasAnySystemError && !latest.messages.some((m) => m.role === "system" && normalizeSystemErrorText(m.text).toLowerCase() === fallbackNorm)) {
          latest.messages.push({
            id: crypto.randomUUID(),
            role: "system",
            text: fallback
          });
        }
      }
    }
  } else if (result.status === "failed") {
    const hasAnySystemError = latest.messages.some(
      (message) => message.role === "system" && isErrorLookingSystemText(message.text)
    );
    if (!hasAnySystemError) {
      latest.messages.push({
        id: crypto.randomUUID(),
        role: "system",
        text: options.engine === "claude"
          ? "错误：Claude 任务失败。请确认本机已安装 Claude Code 并登录；若提示模型已下线，请设置环境变量 CLAUDE_MODEL（例如 claude-opus-4-7）或在 Claude CLI 中切换模型。"
          : options.engine === "cursor"
            ? "错误：Cursor 任务失败。请确认已安装 Cursor Agent CLI（agent）并登录（agent login 或设置 CURSOR_API_KEY）；勿与 Grok 的 agent 命令混淆。"
            : options.engine === "gemini" ? "错误：Gemini CLI 任务失败，请检查登录、模型和权限设置。"
            : options.engine === "antigravity"
              ? "错误：Antigravity 任务失败。请确认本机已安装 agy 并登录（先运行一次交互式 agy）。"
              : "错误：Grok 任务失败。请确认本机已安装 Grok Build 并已登录。"
      });
    }
  }
  // Defensive: unless this turn is genuinely paused on an approval card, guarantee the
  // active-turn marker and any lingering approval are cleared so the web UI cannot get
  // stuck on "远程主机正在处理" if a turn.completed event was ever missed/racy.
  const stillPausedForApproval = latest.status === "active"
    && result.status === "interrupted"
    && threadHasPendingCursorApproval(options.threadId);
  if (!stillPausedForApproval) {
    clearThreadCursorApprovals(options.threadId);
    if (activeTurnByThread.get(options.threadId) === turnId) {
      activeTurnByThread.delete(options.threadId);
    }
  }
  await taskStore.upsert(latest);
  await publishStoredTaskSnapshot(options.threadId);
  // Headless turn fully settled — run any follow-ups queued while this turn was active.
  // Skip while Cursor plan/question cards still need a Web decision.
  if (!threadHasPendingCursorApproval(options.threadId)) {
    scheduleDrainTurnQueue(options.threadId);
  }
  void maybeReloadCodexAppServerWhenIdle().catch(handleError);
}

async function publishCommandStatus(command: ClientCommand, status: "accepted" | "queued" | "duplicate" | "completed" | "failed", detail?: string): Promise<void> {
  // Optional lifecycle events were added after protocol v1 clients shipped.
  // Keep local idempotency bookkeeping, but do not send command.status because
  // old Web clients validate the encrypted event discriminator strictly.
  void command;
  void status;
  void detail;
}

async function handleCommand(command: ClientCommand): Promise<void> {
  const now = Date.now();
  const previous = config.processedCommandIds?.[command.commandId];
  if (previous && now - previous < 24 * 60 * 60 * 1000) {
    await publishCommandStatus(command, "duplicate", "命令已处理，忽略重复投递");
    return;
  }
  // Reserve at receipt, before configuration I/O can yield to the update timer.
  // Commands rejected during installation are not recorded as already processed.
  let releaseClient: (() => void) | undefined;
  let releaseEngine: (() => void) | undefined;
  try {
    releaseClient = reserveClientOperation(["host.client.update", "host.refresh", "host.directory.list"].includes(command.type));
    const engine = commandEngine(command);
    if (engine) releaseEngine = getEngineMaintenance().reserveRun(engine);
  } catch (error) {
    releaseClient?.();
    await publish({ type: "error", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(),
      commandId: command.commandId, message: error instanceof Error ? error.message : String(error),
      ...("threadId" in command ? { threadId: command.threadId } : {})
    }, true).catch(() => undefined);
    throw error;
  }
  try {
    config.processedCommandIds = { ...(config.processedCommandIds ?? {}), [command.commandId]: now };
    const entries = Object.entries(config.processedCommandIds);
    if (entries.length > 2000) {
      config.processedCommandIds = Object.fromEntries(entries.sort((a, b) => a[1] - b[1]).slice(-2000));
    }
    await saveConfig().catch(() => undefined);
    await publishCommandStatus(command, "accepted");
    try {
      await handleCommandImpl(command);
      if (queuedCommandIds.delete(command.commandId)) {
        await publishCommandStatus(command, "queued");
        return;
      }
      await publishCommandStatus(command, "completed");
    } catch (error) {
      await publishCommandStatus(command, "failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  } finally {
    releaseEngine?.();
    releaseClient?.();
    if (releaseEngine) scheduleEngineBusyStatus();
  }
}

async function recordUsageUpdate(
  threadId: string,
  usage: ContextUsage,
  options?: { raw?: unknown; turnUsage?: ContextUsage | undefined }
): Promise<void> {
  const task = taskStore.get(threadId);
  if (!task) return;

  const turnSample = options?.turnUsage
    ?? (options?.raw ? normalizeTurnContextUsage(options.raw) : undefined)
    ?? (options?.raw ? undefined : usage);
  if (turnSample && resolveContextUsageTotals(turnSample).totalTokens != null) {
    const mergedTurn = mergeContextUsage(turnUsageByThread.get(threadId), turnSample);
    turnUsageByThread.set(threadId, mergedTurn);
    task.turnContextUsage = mergedTurn;
  }

  const sessionSample = options?.raw ? normalizeSessionContextUsage(options.raw) : undefined;
  if (sessionSample && resolveContextUsageTotals(sessionSample).totalTokens != null) {
    task.sessionContextUsage = mergeContextUsage(task.sessionContextUsage, sessionSample);
  }

  // Context occupancy only — never fold session cumulative into this field.
  const merged = mergeContextUsage(pendingUsageByThread.get(threadId), usage);
  pendingUsageByThread.set(threadId, mergeContextUsage(task.contextUsage, merged));
  lastProgressAtByThread.set(threadId, Date.now() / 1000);
  if (usageFlushTimers.has(threadId)) return;
  const timer = setTimeout(() => {
    usageFlushTimers.delete(threadId);
    void (async () => {
      const current = taskStore.get(threadId);
      const latest = pendingUsageByThread.get(threadId);
      const liveTurn = turnUsageByThread.get(threadId);
      pendingUsageByThread.delete(threadId);
      if (!current || !latest) return;
      current.contextUsage = mergeContextUsage(current.contextUsage, latest);
      if (liveTurn) current.turnContextUsage = liveTurn;
      current.updatedAt = Date.now() / 1000;
      await taskStore.upsert(current);
      // thread.snapshot is understood by old v1 Web clients and carries the
      // same context usage fields without introducing a new discriminator.
      await publishStoredTaskSnapshot(threadId, { persist: false, lightweight: true }).catch(() => undefined);
    })().catch(() => undefined);
  }, 1000);
  usageFlushTimers.set(threadId, timer);
}

function commandEngine(command: ClientCommand): CliEngine | undefined {
  if (command.type === "task.create") return command.cliEngine;
  if (command.type === "sync.request") return "codex";
  if (command.type === "approval.resolve") {
    const pending = pendingCursorApprovals.get(String(command.requestId));
    return pending ? resolveActivityEngine(pending.threadId) || "cursor" : undefined;
  }
  if ("threadId" in command && [
    "thread.resume", "turn.start", "turn.steer", "turn.interrupt", "turn.queue.steer"
  ].includes(command.type)) {
    return resolveActivityEngine(command.threadId) || "codex";
  }
  return undefined;
}

async function handleCommandImpl(command: ClientCommand, steeringOwner?: PendingCodexSteering): Promise<void> {
  const engine = commandEngine(command);
  let release: (() => void) | undefined;
  const reservesClient = !["host.client.update", "host.refresh", "host.directory.list"].includes(command.type);
  try {
    if (reservesClient && clientUpdateController?.applying) {
      throw new Error("客户端正在准备安装更新，请等待更新完成后再操作。");
    }
    if (engine) release = getEngineMaintenance().reserveRun(engine);
  } catch (error) {
    await publish({
      type: "error",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      message: error instanceof Error ? error.message : "編碼引擎维护期间无法启动任务",
      commandId: command.commandId,
      ...( "threadId" in command ? { threadId: command.threadId } : {})
    }, true).catch(() => undefined);
    throw error;
  }
  if (reservesClient) clientOperations++;
  try {
    await handleCommandBody(command, steeringOwner);
  } finally {
    release?.();
    if (reservesClient) clientOperations--;
    if (engine) scheduleEngineBusyStatus();
  }
}

async function handleCommandBody(command: ClientCommand, steeringOwner?: PendingCodexSteering): Promise<void> {
  let startedCodexTurnId: string | undefined;
  const isSteeringCancelled = () => Boolean(steeringOwner
    && (command.type !== "turn.start" || pendingCodexSteeringByThread.get(command.threadId) !== steeringOwner));
  if (command.type === "host.client.update") {
    try {
      if (!clientUpdateController) throw new Error("客户端更新控制器尚未就绪。");
      await clientUpdateController.execute(command);
    } catch (error) {
      await publish({ type: "error", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(),
        commandId: command.commandId, message: error instanceof Error ? error.message : String(error)
      }, true).catch(() => undefined);
      throw error;
    }
    return;
  }
  if (command.type === "host.runtime.install" || command.type === "host.engine.install" || command.type === "host.engine.update" || command.type === "host.engine.refresh" || command.type === "host.engine.uninstall") {
    try {
      await getEngineMaintenance().execute(command);
    } catch (error) {
      const message = error instanceof Error ? error.message : "编码引擎维护失败";
      await publish({
        type: "error",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        message,
        commandId: command.commandId
      }, true).catch(() => undefined);
      throw error;
    } finally {
      scheduleDrainAllTurnQueues();
      void maybeReloadCodexAppServerWhenIdle().catch(handleError);
    }
    return;
  }
  if (command.type === "host.file.reveal") {
    let error: string | undefined;
    try {
      const task = taskStore.get(command.threadId);
      const cwd = task?.cwd || publicState.tasks.find(item => item.threadId === command.threadId)?.cwd;
      if (!cwd) throw new Error("任务目录不可用，请刷新任务。");
      const target = await resolveRevealTarget(cwd, command.path);
      if (target.directory && !(process.platform === "darwin" && path.extname(target.path))) {
        const failure = await shell.openPath(target.path);
        if (failure) throw new Error(failure);
      } else shell.showItemInFolder(target.path);
    } catch (cause) {
      error = (cause instanceof Error ? cause.message : String(cause)).slice(0, 500);
    }
    await publish({type:"host.file.revealed", commandId:command.commandId, eventId:crypto.randomUUID(),
      occurredAt:new Date().toISOString(), ...(error ? { error } : {})}, false);
    return;
  }
  if (command.type === "host.directory.pick") {
    try {
      await pickTaskDirectory(command.commandId, command.path);
    } catch (error) {
      await publish({
        type: "host.directory.selected",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        commandId: command.commandId,
        canceled: true,
        error: error instanceof Error ? error.message : String(error)
      }, false).catch(() => undefined);
    }
    return;
  }
  if (command.type === "host.directory.list") {
    try {
      const listing = command.path
        ? await listTaskDirectories(command.path, { canRead: (cwd) => canProbePathWithoutPrompt(cwd, workspaceAllowRoots()) })
        : await taskDirectoryRoots(taskStore.list(50).map((task) => task.cwd));
      await publish({
        ...listing, type: "host.directory.listed", commandId: command.commandId,
        eventId: crypto.randomUUID(), occurredAt: new Date().toISOString()
      }, false);
    } catch (error) {
      await publish({
        type: "host.directory.listed", commandId: command.commandId,
        eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(),
        directories: [], ...(command.path ? { path: command.path } : {}),
        error: (error instanceof Error ? error.message : String(error)).slice(0, 1000)
      }, false).catch(() => undefined);
    }
    return;
  }
  // host.refresh: status + re-import local Claude/Grok/Cursor sessions for web list.
  if (command.type === "host.refresh") {
    if (command.statusOnly || clientUpdateController?.applying) {
      updateState({ engineManagement: engineManagementSnapshot() });
      await publishHostStatus({ refresh: false });
      return;
    }
    gitBranchCache.clear();
    // Always re-push agentVersion first so web update banners clear quickly after client upgrade.
    publishAgentMeta({ agentVersion: agentAppVersion() });
    await publishHostStatus({ refresh: !engineMaintenanceInstance?.busy });
    if (engineMaintenanceInstance?.busy) {
      await publishAllTurnQueues().catch(() => undefined);
      return;
    }
    try {
      const imported = await importLocalCliSessions(taskStore, DEFAULT_SYNC_LIMIT, workspaceAllowRoots());
      await pruneImportedCliSessions(imported);
      await publishRecentMultiCliSnapshots(DEFAULT_SYNC_LIMIT);
    } catch {
      // optional
    }
    // Refresh durable waiting queues for open browser sessions.
    await publishAllTurnQueues().catch(() => undefined);
    return;
  }
  if (command.type === "turn.queue.steer") {
    const list = turnQueueByThread.get(command.threadId) ?? [];
    const queued = list.find((item) => item.commandId === command.queueCommandId);
    if (!queued) throw new Error("指定的排队指令已不存在或已完成，请刷新后重试");
    if (queueSteeringInFlight.has(command.queueCommandId)) {
      throw new Error("该排队指令正在处理，请勿重复点击");
    }
    const parent = pendingCodexSteeringByThread.get(command.threadId);
    if (parent && parent.phase !== "priority" && parent.phase !== "resuming") {
      throw new Error("正在切换任务，请待当前回合启动后再插队运行");
    }
    const stored = taskStore.get(command.threadId);
    if ((stored?.engine || resolveActivityEngine(command.threadId)) !== "codex") {
      throw new Error("只有 Codex 任务支持插队运行");
    }
    if (activeTurnByThread.get(command.threadId) !== command.turnId) {
      throw new Error("当前任务回合已发生变化，请刷新后重试");
    }
    const interruptedPrompt = parent
      ? (parent.phase === "priority" ? parent.queued.prompt : parent.interruptedTask?.prompt)
      : stored?.messages.filter((message) => message.role === "user").at(-1)?.text;
    // runInfo may still describe the previous turn while its relay write yields.
    // Use saved settings first, then fill unknowns from the native resume reply.
    const model = stored?.model;
    const reasoningEffort = stored?.reasoningEffort;
    const steering: PendingCodexSteering = {
      queued, ...(parent ? { parent } : {}), interruptedTurnId: command.turnId, phase: "interrupting",
      preserveDiffBaseline: true,
      interruptedTask: {
        prompt: interruptedPrompt || "", permissionMode: stored?.permissionMode ?? "ask-for-approval",
        ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}),
        fast: stored?.fast ?? false
      }
    };
    // Reserve synchronously, before persistence or relay writes yield. Requests
    // for two different queue items must not overwrite each other's stack frame.
    pendingCodexSteeringByThread.set(command.threadId, steering);
    queueSteeringInFlight.add(command.queueCommandId);
    const stillInterrupting = () => pendingCodexSteeringByThread.get(command.threadId) === steering && steering.phase === "interrupting";
    try {
      const next = list.filter((item) => item.commandId !== command.queueCommandId);
      if (next.length) turnQueueByThread.set(command.threadId, next);
      else turnQueueByThread.delete(command.threadId);
      await persistTurnQueue();
      await publishTurnQueueUpdated(command.threadId);
      if (!stillInterrupting()) return;
      await ensureCodex();
      if (!stillInterrupting()) return;
      const resumed = await codex!.request("thread/resume", { threadId: command.threadId });
      if (!stillInterrupting()) return;
      const nativeTurn = resumed?.thread?.turns?.find((turn: Record<string, any>) => String(turn.id) === command.turnId);
      const target = steering.interruptedTask!;
      const nativeModel = nativeTurn?.model || resumed?.model;
      const nativeEffort = nativeTurn?.reasoningEffort || resumed?.reasoningEffort;
      if (!target.model && typeof nativeModel === "string" && nativeModel.trim()) target.model = nativeModel.trim();
      if (!target.reasoningEffort && ["none", "minimal", "low", "medium", "high", "xhigh"].includes(nativeEffort)) {
        target.reasoningEffort = nativeEffort as ReasoningEffort;
      }
      if (!parent) {
        // Prefer the native turn's exact request for imported sessions. Stored
        // transcripts can lag behind a task that was started on the desktop.
        const prompt = nativeTurn && threadToSnapshot({ turns: [nativeTurn] }).messages
          .filter((message) => message.role === "user").map((message) => message.text).join("\n\n");
        if (prompt) target.prompt = prompt;
      }
      await codex!.request("turn/interrupt", { threadId: command.threadId, turnId: command.turnId });
      logInfo("已请求中断当前回合并准备插队运行", command.threadId.slice(0, 8));
    } catch (error) {
      // A Stop or a completed native handover may have taken ownership while
      // the RPC was pending. Never resurrect cancelled or already-started work.
      if (!stillInterrupting()) return;
      if (parent) pendingCodexSteeringByThread.set(command.threadId, parent);
      else pendingCodexSteeringByThread.delete(command.threadId);
      await restoreSteeringQueueItem(command.threadId, queued);
      throw error;
    } finally {
      queueSteeringInFlight.delete(command.queueCommandId);
    }
    return;
  }
  if (command.type === "turn.queue.cancel") {
    const result = await cancelTurnQueue(command.threadId, command.queueCommandId);
    updateState({
      detail: result.removed
        ? `已取消 ${result.removed} 条排队指令（剩余 ${result.remaining}）`
        : "没有可取消的排队指令"
    });
    return;
  }
  if (command.type === "thread.history.request") {
    const threadId = command.threadId;
    if (isThreadDeleted(threadId)) return;
    let messages: Array<{ id: string; role: "user" | "assistant" | "system"; text: string }> = [];
    const stored = taskStore.get(threadId);
    if (stored?.engine === "codex" || !stored) {
      // Codex's native transcript is authoritative for history pagination. The
      // local store intentionally keeps only a bounded recovery copy, so using
      // it after the first snapshot would make older assistant turns stale.
      try {
        await ensureCodex();
        const nativeThreadId = stored?.providerSessionId || threadId;
        const result = await requestCodexRead("thread/read", { threadId: nativeThreadId, includeTurns: true });
        const snapshot = threadToSnapshot(result.thread);
        messages = sanitizeTranscriptMessages(
          mergeSnapshotUserPrompts(snapshot.messages, stored?.messages || [])
        );
      } catch {
        messages = stored ? sanitizeTranscriptMessages(stored.messages) : [];
      }
    } else {
      messages = sanitizeTranscriptMessages(stored.messages);
    }
    const page = pageTranscriptMessagesBefore(
      messages,
      command.beforeMessageId,
      command.limit ?? TRANSCRIPT_HISTORY_PAGE_SIZE
    );
    await publish({
      type: "thread.history.page",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId,
      messages: page.messages,
      hasOlderMessages: page.hasOlderMessages,
      ...(page.oldestMessageId ? { oldestMessageId: page.oldestMessageId } : {}),
      ...(page.newestMessageId ? { newestMessageId: page.newestMessageId } : {})
    }, false);
    return;
  }
  if (command.type === "thread.delete") {
    if (isThreadTurnBusy(command.threadId)) {
      // Stop active work first so delete is clean.
      try {
        interruptHeadlessThread(command.threadId);
      } catch {
        // ignore
      }
      activeTurnByThread.delete(command.threadId);
      turnStartingByThread.delete(command.threadId);
      finishLocalActivity(command.threadId, "interrupted");
    }
    await deleteLocalThread(command.threadId);
    return;
  }
  if (command.type === "host.quota.refresh") {
    if (engineMaintenanceInstance?.busy) {
      await publish({
        type: "error", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(),
        message: "编码引擎升级或模型同步期间，暂不能查询额度。", commandId: command.commandId
      }, true);
      return;
    }
    const quotas = (await refreshEngineQuotas(command.cliEngine)).map(sanitizeEngineQuota);
    const summaryRaw = quotas
      .map((item) => {
        const head = item.label || item.engine;
        if (item.amountRemaining != null) {
          return `${head}: 剩余 ${item.currency === "USD" || !item.currency ? "$" : item.currency}${item.amountRemaining}${item.amountLimit != null ? ` / ${item.amountLimit}` : ""}`;
        }
        if (item.remainingPercent != null) return `${head}: 剩余 ${Math.round(item.remainingPercent)}%`;
        if (item.remaining != null && item.limit != null) return `${head}: ${item.remaining}/${item.limit}`;
        return `${head}: ${item.detail?.split("\n")[0] || "见详情"}`;
      })
      .join(" · ");
    const summary = summaryRaw.length > 4000 ? `${summaryRaw.slice(0, 3999)}…` : summaryRaw;
    await publish({
      type: "host.quota",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      engineQuotas: quotas,
      ...(quotas.length
        ? (summary ? { detail: summary } : {})
        : { detail: "未能从本机 CLI 读取订阅额度。请确认对应引擎已安装并登录。" })
    }, true);
    // Also attach to host.status so reconnects keep the last sample briefly.
    await publishHostStatus();
    return;
  }
  // host.set_cli_engine kept for protocol compatibility; engine is chosen per-task on web.
  if (command.type === "host.set_cli_engine") {
    publishAgentMeta({ agentVersion: agentAppVersion() });
    await publishHostStatus();
    return;
  }
  let localThreadId = "threadId" in command ? command.threadId : undefined;
  try {
    if (command.type === "task.create") {
      const accessCwd = await resolveTaskDirectory(command.cwd,
        (cwd) => ensureMacFolderAccess(cwd, "远程任务需要访问该任务目录"));
      const mode = command.permissionMode ?? "ask-for-approval";
      if (!command.cliEngine) throw new Error("请在网页端选择编码引擎后再下发任务");
      const engine = normalizeCliEngine(command.cliEngine);
      if (isHeadlessCliEngine(engine)) {
        const threadId = crypto.randomUUID();
        localThreadId = threadId;
        await ensureWorkspaceTrusted(engine, accessCwd);
        await runHeadlessTaskTurn({
          engine,
          threadId,
          cwd: accessCwd,
          prompt: command.prompt,
          ...(command.title ? { title: command.title } : {}),
          permissionMode: mode,
          isNew: true,
          ...(command.model ? { model: command.model } : {}),
          ...(command.reasoningEffort ? { reasoningEffort: command.reasoningEffort } : {}),
          ...(command.thinking !== undefined ? { thinking: command.thinking } : {})
        });
        return;
      }
      // Pre-trust project root so Codex app-server does not hang on the interactive
      // "Do you trust the contents of this directory?" prompt (no TTY in remote mode).
      const absoluteCwd = await normalizeTaskCwd(accessCwd);
      if (!absoluteCwd) throw new Error("Task working directory is invalid");
      const taskTitle = command.title?.trim() || summarizeTaskTitle(command.prompt);
      await ensureCodexTrustedAndReady(absoluteCwd);
      const startParams: Record<string, unknown> = {
        ...threadStartParams(absoluteCwd, mode),
        ...codexTurnConfigExtras({
          ...(command.model ? { model: command.model } : {}),
          ...(command.reasoningEffort ? { reasoningEffort: command.reasoningEffort } : {}),
          ...(command.fast !== undefined ? { fast: command.fast } : {})
        })
      };
      let started: any;
      try {
        started = await codex!.request("thread/start", startParams);
      } catch {
        // Older app-server builds may reject model fields — retry bare params.
        started = await codex!.request("thread/start", threadStartParams(absoluteCwd, mode));
      }
      const thread = started.thread;
      localThreadId = thread.id;
      await codex!.request("thread/name/set", { threadId: thread.id, name: taskTitle });
      const threadCwd = await normalizeTaskCwd(preferTaskCwd(thread?.cwd, absoluteCwd), absoluteCwd);
      const gitBranch = await taskGitBranch(threadCwd);
      await taskStore.upsert({
        threadId: thread.id,
        engine: "codex",
        providerSessionId: thread.id,
        managedByAnytimeVibe: true,
        cwd: threadCwd,
        title: taskTitle,
        status: "active",
        createdAt: Date.now() / 1000,
        updatedAt: Date.now() / 1000,
        messages: [],
        permissionMode: mode,
        ...(gitBranch ? { gitBranch } : {}),
        ...(command.model ? { model: command.model } : {}),
        ...(command.reasoningEffort ? { reasoningEffort: command.reasoningEffort } : {}),
        ...(command.fast !== undefined ? { fast: command.fast } : {})
      });
      await appendStoredUserPrompt(thread.id, command.prompt);
      await publishThread(thread.id);
      startLocalActivity(thread.id, command.prompt, taskTitle, "codex");
      const appliedPolicy = started?.approvalPolicy ?? started?.approval_policy;
      const appliedSandbox = started?.sandbox ?? started?.sandboxPolicy;
      logInfo(
        "Codex 会话权限",
        `mode=${mode} approval=${JSON.stringify(appliedPolicy ?? null)} sandbox=${JSON.stringify(appliedSandbox ?? null)}`
      );
      const turn = await startCodexTurn({
        threadId: thread.id,
        commandId: command.commandId,
        prompt: command.prompt,
        permissionMode: mode,
        ...(command.model ? { model: command.model } : {}),
        ...(command.reasoningEffort ? { reasoningEffort: command.reasoningEffort } : {}),
        ...(command.fast !== undefined ? { fast: command.fast } : {})
      });
      activeTurnByThread.set(thread.id, String(turn.turn.id));
      await publish({ type: "turn.started", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), threadId: thread.id, turnId: turn.turn.id, prompt: command.prompt }, true);
      await persistAndPublishRunInfo(thread.id, String(turn.turn.id), await codexRunInfo(command.model, command.reasoningEffort, command.fast));
      return;
    }
    if (command.type === "thread.resume") {
      const stored = taskStore.get(command.threadId);
      if (stored && stored.engine !== "codex") {
        await publishStoredTaskSnapshot(command.threadId);
        return;
      }
      if (stored?.cwd) await ensureCodexTrustedAndReady(stored.cwd);
      else await ensureCodex();
      await codex!.request("thread/resume", { threadId: command.threadId });
      await publishThread(command.threadId);
      return;
    }
    if (command.type === "turn.start") {
      if (isSteeringCancelled()) return;
      // If this thread already has a running turn, durable-queue the follow-up
      // so closing the browser does not drop it (web localStorage alone is not enough).
      if (isThreadTurnBusy(command.threadId)) {
        await enqueueTurnStart(command);
        queuedCommandIds.add(command.commandId);
        return;
      }
      turnStartingByThread.add(command.threadId);
      try {
        logInfo("开始执行 turn.start", `thread=${command.threadId.slice(0, 8)} prompt=${command.prompt.slice(0, 80)}`);
        const mode = command.permissionMode ?? "ask-for-approval";
        const stored = taskStore.get(command.threadId);
        if (stored && isHeadlessCliEngine(stored.engine)) {
          // Persist UI-selected model/effort/permission before the turn so handoff/refresh keep them.
          stored.permissionMode = mode;
          const outboundModel = command.model || stored.model;
          // Cursor: persist family id only (never `id[fast=false]`) so the web picker stays clean.
          // Spawn still uses outboundModel (may include [fast=…]) below.
          if (stored.engine === "cursor") {
            const { isCursorAutoModel, cursorPersistedModelId } = await import("./cli/model-catalog");
            if (command.model || outboundModel) {
              stored.model = cursorPersistedModelId(outboundModel) || "auto";
            }
            // Web omits effort/thinking when the selected model has no such options.
            // Never reuse a previous model's effort/thinking after an explicit model switch.
            let useEffort = command.model
              ? command.reasoningEffort
              : (command.reasoningEffort || stored.reasoningEffort);
            let useThinking = command.model
              ? command.thinking
              : (command.thinking ?? stored.thinking);
            if (isCursorAutoModel(outboundModel) || isCursorAutoModel(stored.model)) {
              stored.model = "auto";
              delete stored.reasoningEffort;
              delete stored.thinking;
              useEffort = undefined;
              useThinking = undefined;
            } else if (command.model) {
              if (command.reasoningEffort) stored.reasoningEffort = command.reasoningEffort;
              else delete stored.reasoningEffort;
              if (command.thinking !== undefined) stored.thinking = command.thinking;
              else delete stored.thinking;
            } else {
              if (command.reasoningEffort) stored.reasoningEffort = command.reasoningEffort;
              if (command.thinking !== undefined) stored.thinking = command.thinking;
            }
            await taskStore.upsert(stored);
            await ensureWorkspaceTrusted(stored.engine, stored.cwd);
            await runHeadlessTaskTurn({
              engine: stored.engine,
              threadId: command.threadId,
              cwd: stored.cwd,
              prompt: command.prompt,
              title: stored.title,
              permissionMode: mode,
              isNew: false,
              ...(outboundModel ? { model: isCursorAutoModel(outboundModel) ? "auto" : outboundModel } : {}),
              ...(useEffort ? { reasoningEffort: useEffort } : {}),
              ...(useThinking !== undefined ? { thinking: useThinking } : {})
            });
            return;
          }
          if (command.model) {
            stored.model = command.model;
            // Explicit model without effort → drop stale effort from the prior model
            // (Antigravity/Claude/Grok: same footgun as Cursor when UI clears the picker).
            if (command.reasoningEffort) stored.reasoningEffort = command.reasoningEffort;
            else delete stored.reasoningEffort;
          } else if (command.reasoningEffort) {
            stored.reasoningEffort = command.reasoningEffort;
          }
          const useEffort = command.model
            ? command.reasoningEffort
            : (command.reasoningEffort || stored.reasoningEffort);
          await taskStore.upsert(stored);
          await ensureWorkspaceTrusted(stored.engine, stored.cwd);
          await runHeadlessTaskTurn({
            engine: stored.engine,
            threadId: command.threadId,
            cwd: stored.cwd,
            prompt: command.prompt,
            title: stored.title,
            permissionMode: mode,
            isNew: false,
            ...(outboundModel ? { model: outboundModel } : {}),
            ...(useEffort ? { reasoningEffort: useEffort } : {})
          });
          return;
        }
        const codexCwd = stored?.cwd || "";
        if (codexCwd) await ensureCodexTrustedAndReady(codexCwd);
        else await ensureCodex();
        if (isSteeringCancelled()) return;
        if (stored) {
          stored.permissionMode = mode;
          if (command.model) {
            stored.model = command.model;
            if (command.reasoningEffort) stored.reasoningEffort = command.reasoningEffort;
            else delete stored.reasoningEffort;
          } else if (command.reasoningEffort) {
            stored.reasoningEffort = command.reasoningEffort;
          }
          if (command.fast !== undefined) stored.fast = command.fast;
          await taskStore.upsert(stored);
        }
        if (isSteeringCancelled()) return;
        await codex!.request("thread/resume", threadResumeParams(command.threadId, mode));
        if (isSteeringCancelled()) return;
        await appendStoredUserPrompt(command.threadId, command.prompt);
        startLocalActivity(command.threadId, command.prompt, "继续远程任务", "codex");
        const model = command.model || stored?.model;
        const effort = command.model
          ? command.reasoningEffort
          : (command.reasoningEffort || stored?.reasoningEffort);
        const fast = command.fast !== undefined
          ? command.fast
          : stored?.fast;
        const result = await startCodexTurn({
          threadId: command.threadId,
          commandId: command.commandId,
          prompt: command.prompt,
          permissionMode: mode,
          ...(model ? { model } : {}),
          ...(effort ? { reasoningEffort: effort } : {}),
          ...(fast !== undefined ? { fast } : {}),
          ...(steeringOwner ? { isCancelled: isSteeringCancelled } : {})
        });
        if (!result) return;
        startedCodexTurnId = String(result.turn.id);
        activeTurnByThread.set(command.threadId, String(result.turn.id));
        if (stored) {
          stored.status = "active";
          stored.updatedAt = Date.now() / 1000;
          await taskStore.upsert(stored);
        }
        if (isSteeringCancelled()) return;
        if (steeringOwner) bindCodexSteeringTurn(command.threadId, steeringOwner, String(result.turn.id));
        await publish({ type: "turn.started", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), threadId: command.threadId, turnId: result.turn.id, prompt: command.prompt }, true);
        await persistAndPublishRunInfo(command.threadId, String(result.turn.id), await codexRunInfo(model, effort, fast));
        return;
      } finally {
        turnStartingByThread.delete(command.threadId);
      }
    }
    if (command.type === "turn.steer") {
      await steerCodexTurn(command.threadId, command.turnId, command.prompt, command.commandId);
      return;
    }
    if (command.type === "turn.interrupt") {
      // Stop cancels both the active turn and any durable follow-ups for this thread.
      logWarn("收到 turn.interrupt，停止任务并清空队列", command.threadId.slice(0, 8));
      pendingCodexSteeringByThread.delete(command.threadId);
      await clearTurnQueue(command.threadId);
      const stored = taskStore.get(command.threadId);
      const listed = publicState.tasks.find((item) => item.threadId === command.threadId);
      const engine = stored?.engine || listed?.engine;
      // Claude/Grok: force-kill process tree (cmd shim leaves orphans if only child.kill()).
      if ((engine && engine !== "codex") || isHeadlessThreadActive(command.threadId)) {
        const killed = interruptHeadlessThread(command.threadId);
        finishLocalActivity(command.threadId, "interrupted");
        activeTurnByThread.delete(command.threadId);
        turnStartingByThread.delete(command.threadId);
        if (stored) await taskStore.setStatus(command.threadId, "interrupted");
        await flushRemoteDeltas();
        await publish({
          type: "turn.completed",
          eventId: crypto.randomUUID(),
          occurredAt: new Date().toISOString(),
          threadId: command.threadId,
          turnId: command.turnId,
          status: "interrupted"
        }, true, "completed");
        if (!killed) {
          await publish({
            type: "error",
            eventId: crypto.randomUUID(),
            occurredAt: new Date().toISOString(),
            threadId: command.threadId,
            message: "未找到正在运行的本地 CLI 进程（可能已结束）。已将任务标记为停止。"
          }, true);
        }
        return;
      }
      await ensureCodex();
      const interruptedTurnId = activeTurnByThread.get(command.threadId) || command.turnId;
      await Promise.race([
        codex!.request("turn/interrupt", { threadId: command.threadId, turnId: interruptedTurnId }).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 5000))
      ]);
      finishLocalActivity(command.threadId, "interrupted");
      activeTurnByThread.delete(command.threadId);
      turnStartingByThread.delete(command.threadId);
      if (stored) await taskStore.setStatus(command.threadId, "interrupted");
      await flushRemoteDeltas();
      await publish({ type: "turn.completed", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), threadId: command.threadId, turnId: command.turnId, status: "interrupted" }, true, "completed");
      return;
    }
    if (command.type === "approval.resolve") {
      const requestId = String(command.requestId);
      const cursorPending = clearCursorApproval(requestId);
      const requestType = pendingRequestTypes.get(requestId);
      pendingRequestTypes.delete(requestId);
      if (cursorPending) {
        await publish({
          type: "request.resolved",
          eventId: crypto.randomUUID(),
          occurredAt: new Date().toISOString(),
          requestId: command.requestId,
          threadId: cursorPending.threadId
        }, true);
        try {
          interruptHeadlessThread(cursorPending.threadId);
        } catch {
          // ignore
        }
        const followUp = buildCursorApprovalFollowUp(
          cursorPending,
          command.decision,
          command.answers
        );
        const stored = taskStore.get(cursorPending.threadId);
        const cwd = preferTaskCwd(stored?.cwd);
        if (!cwd) {
          handleError(new Error("Cursor 审批后续无法执行：任务工作目录缺失"));
          return;
        }
        await runHeadlessTaskTurn({
          engine: "cursor",
          threadId: cursorPending.threadId,
          cwd,
          prompt: followUp,
          permissionMode: cursorPending.permissionMode || "ask-for-approval",
          isNew: false,
          ...(stored?.model ? { model: stored.model } : {}),
          ...(stored?.reasoningEffort ? { reasoningEffort: stored.reasoningEffort } : {})
        });
        return;
      }
      await ensureCodex();
      const answerMeta = pendingAnswerMeta.get(requestId);
      pendingAnswerMeta.delete(requestId);
      if (requestType === "input") {
        // Codex requestUserInput expects answers keyed by question id → selected option label(s).
        const answers: Record<string, unknown> = {};
        const labelById = answerMeta?.kind === "input" ? answerMeta.optionLabelById : undefined;
        if (command.answers?.length) {
          for (const answer of command.answers) {
            const labels = answer.selectedOptionIds.map((oid) => labelById?.get(oid) ?? oid);
            // Single-select questions answer with a scalar; keep arrays for multi-select.
            answers[answer.questionId] = labels.length === 1 ? labels[0] : labels;
          }
        }
        codex!.respond(command.requestId, { answers });
      } else if (requestType === "elicitation") {
        // MCP elicitation → ElicitResult { action, content }.
        if (command.decision !== "accept") {
          codex!.respond(command.requestId, { action: command.decision === "decline" ? "decline" : "cancel" });
        } else {
          const content: Record<string, unknown> = {};
          const fields = answerMeta?.kind === "elicitation" ? answerMeta.fields : [];
          if (command.answers?.length) {
            for (const answer of command.answers) {
              const field = fields.find((f) => f.questionId === answer.questionId);
              if (!field) continue;
              const values = answer.selectedOptionIds.map((oid) => field.optionValueById.get(oid) ?? oid);
              content[field.propertyKey] = field.multiple ? values : values[0];
            }
          }
          codex!.respond(command.requestId, { action: "accept", content });
        }
      } else if (requestType === "permission") codex!.respondError(command.requestId, "Declined by remote user");
      else codex!.respond(command.requestId, { decision: command.decision });
      return;
    }
    if (command.type === "sync.request") {
      if (engineMaintenanceInstance?.busy) throw new Error("编码引擎升级或模型同步期间，暂不能同步会话。");
      const hasQuery = Boolean(command.query?.trim());
      // Plain sync is always the recent window (10). Search may use a larger publish/scan budget.
      const syncLimit = hasQuery
        ? Math.min(SEARCH_LIST_LIMIT, Math.max(1, command.limit ?? DEFAULT_SYNC_LIMIT))
        : DEFAULT_SYNC_LIMIT;
      // Lightweight status push (no full engine re-detect) — full detect is expensive on every sync.
      void publish({
        type: "host.status",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        online: true,
        name: resolvedDisplayName(),
        platform: `${process.platform} ${os.release()}`,
        codexVersion,
        nodeInstalled: publicState.environment.nodeInstalled,
        ...(publicState.environment.nodeVersion ? { nodeVersion: publicState.environment.nodeVersion } : {}),
        workspaces: config.workspaces,
        directoryBrowsing: true, fileReveal: true,
        cliEngine: taskStore.getDefaultEngine(),
        availableEngines: publicState.availableEngines,
        engineCapabilities: publicState.engineCapabilities,
        engineManagement: engineManagementSnapshot(),
        agentVersion: agentAppVersion(),
        ...(clientUpdateController ? { clientUpdate: clientUpdateController.state } : {}),
        ...(lastEngineQuotas.length ? { engineQuotas: lastEngineQuotas } : {})
      }, true).catch(() => undefined);
      publishAgentMeta({ agentVersion: agentAppVersion() });

      // Import multi-CLI sessions and publish snapshots in parallel with Codex path where possible.
      let multiCliCount = 0;
      const multiCliPromise = (async () => {
        try {
          const imported = await importLocalCliSessions(taskStore, syncLimit, workspaceAllowRoots());
          await pruneImportedCliSessions(imported);
          // Drop any re-imported sessions the user already deleted.
          for (const task of taskStore.list(Math.max(syncLimit * 20, 100))) {
            if (
              isThreadDeleted(task.threadId)
              || (task.providerSessionId && isThreadDeleted(task.providerSessionId))
            ) {
              await taskStore.remove(task.threadId);
            }
          }
        } catch {
          // ignore
        }
        try {
          return await publishRecentMultiCliSnapshots(syncLimit, command.query);
        } catch {
          return 0;
        }
      })();

      let result = { threadCount: 0, partial: true };
      const codexPromise = (async () => {
        try {
          await ensureCodex();
          const syncResult = await syncAllThreads({
            limit: syncLimit,
            ...(command.query !== undefined ? { query: command.query } : {})
          });
          // Keep local 接力 list aligned (non-blocking for web sync completion).
          void refreshLocalTasks(syncLimit).catch(() => undefined);
          return syncResult;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Missing Codex must not surface as a failed operation when Claude/Grok can still sync.
          if (/未检测到 Codex CLI|Codex 版本不兼容/i.test(message)) {
            logInfo("同步跳过 Codex", message);
          } else {
            handleError(error);
          }
          return { threadCount: 0, partial: true as const };
        }
      })();

      const [multi, codexResult] = await Promise.all([multiCliPromise, codexPromise]);
      multiCliCount = multi;
      result = codexResult;

      await publish({
        type: "sync.completed",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        threadCount: result.threadCount + multiCliCount,
        partial: result.partial,
        ...(command.query ? { query: command.query } : {})
      }, false);
    }
  } catch (error) {
    if (isSteeringCancelled()) return;
    if (steeringOwner && startedCodexTurnId) {
      // Native acceptance is authoritative. A relay/storage failure after it
      // must not requeue an already running priority task or lose its parent.
      logWarn("插队回合已启动，状态同步暂时失败", error instanceof Error ? error.message : String(error));
      return;
    }
    if (localThreadId) {
      finishLocalActivity(localThreadId, "failed");
      activeTurnByThread.delete(localThreadId);
      turnStartingByThread.delete(localThreadId);
    }
    if (command.type === "turn.start") {
      turnStartingByThread.delete(command.threadId);
      // Failed start should still try the next durable queued prompt.
      scheduleDrainTurnQueue(command.threadId);
    }
    await publish({
      type: "error",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      message: error instanceof Error ? error.message : "Command failed",
      commandId: command.commandId,
      ...("threadId" in command ? { threadId: command.threadId } : {})
    }, true);
    const snapshotThreadId = localThreadId || ("threadId" in command ? command.threadId : undefined);
    if (snapshotThreadId) {
      try {
        await publishThread(snapshotThreadId, { touch: true });
      } catch {
        try { await publishStoredTaskSnapshot(snapshotThreadId); } catch { /* ignore */ }
      }
    }
    throw error;
  }
}

async function hideCodexSubagentTask(threadId: string): Promise<void> {
  if (!codexThreads.isSubagent(threadId)) return;
  if (!isHiddenCodexSubagentTask(threadId)) {
    if (!reportedCodexProductTaskConflicts.has(threadId)) {
      reportedCodexProductTaskConflicts.add(threadId);
      logWarn("保留 AnytimeVibe 任务：Codex 子 Agent 元数据与产品任务冲突", threadId.slice(0, 8));
    }
    return;
  }
  if (publicState.tasks.some((task) => task.threadId === threadId)
    || publicState.activities.some((activity) => activity.threadId === threadId)) {
    updateState({
      tasks: publicState.tasks.filter((task) => task.threadId !== threadId),
      activities: publicState.activities.filter((activity) => activity.threadId !== threadId)
    });
  }
  // Remove buffered product output, but do not interrupt the native child or parent turn.
  for (const key of remoteDeltaBuffers.keys()) {
    if (key.startsWith(`${threadId}\0`)) remoteDeltaBuffers.delete(key);
  }
  activeTurnByThread.delete(threadId);
  activityOutputBuffers.delete(threadId);
  activityItemsByThread.delete(threadId);
  const activityTimer = activityFlushTimers.get(threadId);
  if (activityTimer) clearTimeout(activityTimer);
  activityFlushTimers.delete(threadId);
  if (hiddenCodexSubagentIds.has(threadId)) return;
  // Offline deletions aren't delivered; the reconnect cleanup must retry them.
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  hiddenCodexSubagentIds.add(threadId);
  try {
    await publish({
      type: "thread.deleted", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), threadId
    }, true);
  } catch (error) {
    hiddenCodexSubagentIds.delete(threadId);
    throw error;
  }
}

/** Remove old product-list pollution, without deleting local store or native CLI history. */
async function cleanupCodexSubagentTasks(): Promise<void> {
  if (!codex) return;
  if (subagentCleanupInFlight) return subagentCleanupInFlight;
  const adapter = codex;
  const work = (async () => {
    // Cached/stored tasks cover older servers that do not support sourceKinds.
    const candidates = new Set([
      ...publicState.tasks.filter((task) => task.engine === "codex").map((task) => task.threadId),
      ...taskStore.list(1_000).filter((task) => task.engine === "codex").map((task) => task.providerSessionId || task.threadId)
    ]);
    await mapPool([...candidates], 3, async (threadId) => {
      await codexThreads.ensureThread(threadId, async (id) => {
        const result = await adapter.request("thread/read", { threadId: id, includeTurns: false });
        return result.thread;
      }).catch(() => undefined);
    });
    // Newer servers exclude subagents from their default list. Explicitly discover
    // them so deletions also reach browsers that cached them before this fix.
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < SEARCH_MAX_PAGES; page += 1) {
      let response: unknown;
      try {
        response = await adapter.request("thread/list", {
          limit: SEARCH_LIST_LIMIT, sortDirection: "desc", sortKey: "updated_at", modelProviders: [],
          sourceKinds: ["subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther"],
          ...(cursor ? { cursor } : {})
        });
      } catch { break; }
      const batch = extractCodexThreadList(response);
      for (const thread of batch) codexThreads.observeThread(thread);
      cursor = extractCodexNextCursor(response);
      if (!cursor || !batch.length || seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
    }
    for (const threadId of codexThreads.subagentIds()) {
      await hideCodexSubagentTask(threadId).catch(handleError);
    }
  })();
  subagentCleanupInFlight = work;
  try { await work; }
  finally { if (subagentCleanupInFlight === work) subagentCleanupInFlight = null; }
}

async function handleCodexMessage(message: Record<string, any>): Promise<void> {
  const threadId = codexMessageThreadId(message);
  const generation = codexMessageGeneration;
  const turnId = String(message.params?.turn?.id ?? message.params?.turnId ?? "");
  if (cancelledCodexSteeringTurnIds.has(turnId)) return;
  if (threadId && message.method === "turn/started") {
    activeNativeCodexTurns.set(threadId, turnId);
    // A native start can precede its RPC reply and the serialized callback.
    // Record acceptance immediately so crash recovery never requeues that work.
    const steering = pendingCodexSteeringByThread.get(threadId);
    if (turnId && steering?.phase === "priorityStarting") steering.priorityTurnId = turnId;
    if (turnId && steering?.phase === "resumingStarting") steering.resumeTurnId = turnId;
  }
  if (threadId && message.method === "turn/completed"
    && turnId && activeNativeCodexTurns.get(threadId) === turnId) activeNativeCodexTurns.delete(threadId);
  if (threadId && message.method === "thread/closed") activeNativeCodexTurns.delete(threadId);
  // Record identity as soon as a notification arrives, including while an older
  // turn notification is still awaiting thread/read.
  if (message.params?.thread) codexThreads.observeThread(message.params.thread);
  codexThreads.observeItem(message.params?.item ?? {}, threadId);
  if (!threadId) return handleCodexMessageBody(message, generation);
  const previous = codexMessageChains.get(threadId) ?? Promise.resolve();
  const work = previous.catch(() => undefined).then(() => {
    if (generation === codexMessageGeneration) return handleCodexMessageBody(message, generation);
  });
  codexMessageChains.set(threadId, work);
  try { await work; }
  finally {
    if (codexMessageChains.get(threadId) === work) codexMessageChains.delete(threadId);
    if (["turn/started", "turn/completed", "thread/closed", "thread/status/changed"].includes(String(message.method))) {
      scheduleEngineBusyStatus();
    }
  }
}

async function handleCodexMessageBody(message: Record<string, any>, generation = codexMessageGeneration): Promise<void> {
  // A started callback can already be queued behind the handover that Stop
  // cancelled. Do not let it resurrect the native turn after the RPC returns.
  if (cancelledCodexSteeringTurnIds.has(String(message.params?.turn?.id ?? message.params?.turnId ?? ""))) return;
  const nativeThreadId = codexMessageThreadId(message);
  if (message.method === "thread/status/changed" && nativeThreadId) {
    const status = message.params?.status;
    const statusName = String(typeof status === "string" ? status : status?.type ?? status?.status ?? "").toLowerCase();
    if (/^(idle|completed|complete|done|closed)$/.test(statusName)) {
      // Status notifications can be stale or arrive while a newer turn is starting.
      // Let the durable thread snapshot, not this lightweight hint, clear a turn.
      void reconcileStaleNativeCodexTurns().catch(handleError);
    }
  }
  if (message.method === "turn/completed" && nativeThreadId) {
    const completedTurnId = String(message.params?.turn?.id ?? message.params?.turnId ?? "");
    const activeTurnId = activeTurnByThread.get(nativeThreadId) || activeNativeCodexTurns.get(nativeThreadId) || "";
    if (activeTurnId && completedTurnId && activeTurnId !== completedTurnId) {
      logWarn("忽略旧 Codex turn 的完成通知，保留当前运行任务", nativeThreadId.slice(0, 8));
      return;
    }
    if (activeTurnId && !completedTurnId) {
      try {
        if (!codex) return;
        const result = await codex.request("thread/read", { threadId: nativeThreadId, includeTurns: true });
        const snapshot = threadToSnapshot(result.thread);
        const turns = Array.isArray(result.thread?.turns) ? result.thread.turns : [];
        const latestTurn = [...turns].reverse().find((turn: Record<string, any>) => String(turn?.status || "").trim());
        const nativeTerminal = !snapshot.activeTurnId && (
          isTerminalTurnStatus(String(snapshot.status || ""))
          || isTerminalTurnStatus(String(latestTurn?.status || ""))
        );
        if (!nativeTerminal) {
          logWarn("忽略无法与当前回合关联的 Codex 完成通知", nativeThreadId.slice(0, 8));
          return;
        }
        if ((activeTurnByThread.has(nativeThreadId)
          && activeTurnByThread.get(nativeThreadId) !== activeTurnId)
          || (activeNativeCodexTurns.has(nativeThreadId)
            && activeNativeCodexTurns.get(nativeThreadId) !== activeTurnId)) return;
        if (activeNativeCodexTurns.get(nativeThreadId) === activeTurnId) {
          activeNativeCodexTurns.delete(nativeThreadId);
        }
      } catch {
        // Missing turn ids are ambiguous; a failed native read must not end live work.
        logWarn("忽略缺少 turn id 且无法复核的 Codex 完成通知", nativeThreadId.slice(0, 8));
        return;
      }
    }
  }
  if (message.params?.thread) codexThreads.observeThread(message.params.thread);
  // Spawn notifications can prove the relation before the child's first delta arrives.
  const childIds = codexThreads.observeItem(message.params?.item ?? {}, nativeThreadId);
  for (const childId of childIds) await hideCodexSubagentTask(childId);
  if (nativeThreadId) {
    await codexThreads.ensureThread(nativeThreadId, async (threadId) => {
      if (!codex) return undefined;
      const result = await codex.request("thread/read", { threadId, includeTurns: false });
      return result.thread;
    }).catch(() => undefined);
    if (generation !== codexMessageGeneration) return;
    if (isHiddenCodexSubagentTask(nativeThreadId)) {
      await hideCodexSubagentTask(nativeThreadId).catch(handleError);
      const rootThreadId = await codexThreads.ensureRootThreadId(nativeThreadId, async (threadId) => {
        if (!codex) return undefined;
        const result = await codex.request("thread/read", { threadId, includeTurns: false });
        return result.thread;
      }).catch(() => undefined);
      if (generation !== codexMessageGeneration) return;
      if (rootThreadId) noteThreadProgress(rootThreadId);
      const isRequest = message.id !== undefined;
      const isResolution = message.method === "serverRequest/resolved";
      if (!isRequest && !isResolution) {
        if (message.method === "turn/completed") void maybeReloadCodexAppServerWhenIdle().catch(handleError);
        return;
      }
      // Preserve RPC ids/turn ids for native responses; only the product owner changes.
      // Without a proven owner, retain the actionable request rather than deadlocking it.
      if (rootThreadId) {
        if (isRequest) pendingCodexRequestOwners.set(String(message.id), rootThreadId);
        message = { ...message, params: { ...message.params, threadId: rootThreadId } };
      }
    }
  }
  const methodName = String(message.method || "").toLowerCase();
  // A notification about a thread with a live turn IS proof of life, whether or
  // not it carries text we forward. Non-streaming methods (item/started with a
  // duplicate key, thread/status/changed, MCP startup) would otherwise let the
  // staleness window expire mid-turn and show「状态待确认」on a running task.
  noteThreadProgress(codexMessageThreadId(message));
  if (methodName.includes("tokenusage") || methodName.includes("token_usage")) {
    const params = message.params ?? {};
    const threadId = String(params.threadId ?? params.thread_id ?? "");
    const usage = normalizeContextUsage(
      // Keep the complete envelope: Codex may place both last_token_usage and
      // total_token_usage beside each other, with the native window alongside.
      params
    );
    if (threadId && usage) {
      await recordUsageUpdate(threadId, usage, { raw: params });
    }
  }
  if (message.method === "item/started") {
    const params = message.params ?? {};
    const item = params.item ?? {};
    const label = activityItemLabel(item);
    const key = activityItemKey(params);
    const threadId = String(params.threadId ?? "");
    const items = activityItemsByThread.get(threadId) ?? new Map<string, string>();
    if (label && key && !items.has(key)) {
      items.set(key, item.type);
      activityItemsByThread.set(threadId, items);
      appendLocalActivityStage(threadId, `▶ ${label}`);
      // Stage markers stream to web progressively (CLI-like phases).
      queueRemoteDelta(threadId, `stage:${key}`, `\n▶ ${label}\n`);
    }
  }
  if (message.method === "item/completed") {
    const params = message.params ?? {};
    const item = params.item ?? {};
    const key = activityItemKey(params);
    const threadId = String(params.threadId ?? "");
    const items = activityItemsByThread.get(threadId);
    if (key && items?.has(key)) {
      items.delete(key);
      const result = activityItemResult(item);
      if (result) {
        appendLocalActivityStage(threadId, `✓ ${result}`);
        queueRemoteDelta(threadId, `stage:${key}:done`, `\n✓ ${result}\n`);
      }
    }
    // Capture file patches for the Diff tab as Codex applies them.
    if (String(item.type ?? "") === "fileChange" && threadId) {
      const patch = extractFileChangeDiff(item);
      if (patch) appendEngineDiffChunk(threadId, patch);
    }
    if (threadId) {
      const usage = normalizeContextUsage(params);
      if (usage) {
        await recordUsageUpdate(threadId, usage, { raw: params });
      }
    }
  }
  if (message.method === "item/agentMessage/delta") {
    const threadId = String(message.params?.threadId ?? "");
    const itemId = String(message.params?.itemId ?? message.params?.item?.id ?? "assistant");
    const delta = String(message.params?.delta ?? "");
    appendLocalActivity(threadId, delta);
    queueRemoteDelta(threadId, itemId, delta);
  }
  // Command / tool output chunks when the app-server streams them.
  // Prefix exec: so web concise mode can hide process streams while keeping final replies.
  if (
    message.method === "item/commandExecution/outputDelta"
    || message.method === "item/commandExecution/delta"
    || message.method === "item/mcpToolCall/outputDelta"
  ) {
    const params = message.params ?? {};
    const threadId = String(params.threadId ?? "");
    const rawItemId = String(params.itemId ?? params.item?.id ?? "command");
    const itemId = rawItemId.startsWith("exec:") ? rawItemId : `exec:${rawItemId}`;
    const delta = String(params.delta ?? params.chunk ?? params.output ?? "");
    if (delta) {
      appendLocalActivity(threadId, delta);
      queueRemoteDelta(threadId, itemId, delta);
    }
  }
  if (message.method === "agent/log") {
    const line = String(message.params?.line ?? "").trim();
    // Codex app-server stays alive across engines; its models-refresh noise must not
    // bleed into Claude/Cursor/Grok/Antigravity transcripts.
    if (line && !isCodexModelsManagerNoise(line)) {
      for (const threadId of activeTurnByThread.keys()) {
        appendLocalActivity(threadId, `\n${line}`);
        queueRemoteDelta(threadId, "cli-log", `\n${line}\n`);
      }
    }
  }
  if (message.method === "turn/started") {
    const params = message.params ?? {};
    const threadId = String(params.threadId ?? params.turn?.threadId ?? "");
    const turnId = String(params.turnId ?? params.turn?.id ?? "");
    if (threadId && turnId) activeTurnByThread.set(threadId, turnId);
    if (threadId) {
      lastProgressAtByThread.set(threadId, Date.now() / 1000);
      turnUsageByThread.delete(threadId);
    }
    if (threadId) {
      const preserveDiffBaseline = pendingCodexSteeringByThread.get(threadId)?.preserveDiffBaseline;
      if (!preserveDiffBaseline) clearEngineDiffChunks(threadId);
      touchAgentTask(threadId, { status: "active", engine: "codex" });
      // Persist active so usage heartbeats / lightweight snapshots do not keep
      // broadcasting the previous turn's "completed" status mid-stream.
      const storedForStatus = taskStore.get(threadId);
      if (storedForStatus) {
        delete storedForStatus.turnContextUsage;
        if (storedForStatus.status !== "active") {
          storedForStatus.status = "active";
        }
        storedForStatus.updatedAt = Date.now() / 1000;
        await taskStore.upsert(storedForStatus);
      }
      const stored = taskStore.get(threadId);
      if (!preserveDiffBaseline) {
        await captureTurnDiffBaseline(
          threadId,
          preferTaskCwd(stored?.cwd, publicState.tasks.find((item) => item.threadId === threadId)?.cwd)
        );
      }
      const nativeModel = String(params.turn?.model ?? params.model ?? "").trim();
      await persistAndPublishRunInfo(
        threadId,
        turnId,
        await codexRunInfo(nativeModel || stored?.model, stored?.reasoningEffort, stored?.fast)
      );
    }
  }
  if (message.method === "turn/completed") {
    const params = message.params;
    const threadId = String(params.threadId);
    const turnId = String(params.turn?.id ?? params.turnId ?? "");
    const turnStatus = String(params.turn?.status ?? params.status ?? "unknown");
    const contextUsage = normalizeContextUsage(
      // Keep the complete envelope for last_token_usage/total_token_usage
      // precedence and the native context window alongside the usage block.
      params
    );
    const turnContextUsage = normalizeTurnContextUsage(params);
    const sessionUsage = normalizeSessionContextUsage(params);
    const errorMessage = extractCodexTurnError(params.turn) || extractCodexTurnError(params);
    const steering = pendingCodexSteeringByThread.get(threadId);
    const succeeded = /^(completed|complete|success|succeeded)$/i.test(turnStatus);
    const expectedInterruption = /^(interrupted|cancelled|canceled|stopped)$/i.test(turnStatus);
    const continuation = !errorMessage && steering && (
      steering.phase === "interrupting" && steering.interruptedTurnId === turnId && (expectedInterruption || succeeded)
        ? "priority"
        : (steering.phase === "priority" && steering.priorityTurnId === turnId && succeeded ? "resume" : undefined)
    );
    if (continuation) {
      steering.phase = continuation === "priority" ? "priorityStarting" : "resumingStarting";
      steering.preserveDiffBaseline = true;
    } else {
      // Block new insertions while terminal bookkeeping yields. Only successful
      // priority work resumes its parent; a real failure/Stop ends the chain.
      if (steering) steering.phase = "finishing";
      finishLocalActivity(threadId, turnStatus);
    }
    await flushRemoteDeltas();
    if (continuation && pendingCodexSteeringByThread.get(threadId) !== steering) return;
    const pendingUsage = pendingUsageByThread.get(threadId);
    const finalTurnUsage = turnUsageByThread.get(threadId) ?? turnContextUsage;
    if (!turnId || activeTurnByThread.get(threadId) === turnId) activeTurnByThread.delete(threadId);
    if (continuation) lastProgressAtByThread.set(threadId, Date.now() / 1000);
    else lastProgressAtByThread.delete(threadId);
    turnUsageByThread.delete(threadId);
    const usageTimer = usageFlushTimers.get(threadId);
    if (usageTimer) clearTimeout(usageTimer);
    usageFlushTimers.delete(threadId);
    pendingUsageByThread.delete(threadId);
    if (continuation) turnStartingByThread.add(threadId);
    else turnStartingByThread.delete(threadId);
    const completedStored = taskStore.get(threadId);
    if (completedStored) {
      completedStored.status = continuation ? "active" : turnStatus;
      if (pendingUsage || contextUsage || sessionUsage || finalTurnUsage) {
        const withPending = pendingUsage
          ? mergeContextUsage(completedStored.contextUsage, pendingUsage)
          : completedStored.contextUsage;
        const mergedContext = contextUsage
          ? mergeContextUsage(withPending, contextUsage)
          : withPending;
        if (mergedContext) completedStored.contextUsage = mergedContext;
        if (sessionUsage) {
          completedStored.sessionContextUsage = mergeContextUsage(completedStored.sessionContextUsage, sessionUsage);
        }
        if (finalTurnUsage) completedStored.turnContextUsage = finalTurnUsage;
      }
      completedStored.updatedAt = Date.now() / 1000;
      await taskStore.upsert(completedStored);
    }
    if (continuation && steering) {
      // A native interrupt is not a product-task failure/completion. Keep the web
      // running across this boundary, including older clients, and do not put git
      // diff or thread/read round trips on the priority/resume critical path.
      if (contextUsage || pendingUsage || sessionUsage || finalTurnUsage) {
        await publish({
          type: "usage.updated", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), threadId,
          contextUsage: contextUsage || pendingUsage || {},
          ...(completedStored?.sessionContextUsage || sessionUsage ? { sessionContextUsage: completedStored?.sessionContextUsage || sessionUsage } : {}),
          ...(finalTurnUsage ? { turnContextUsage: finalTurnUsage } : {})
        }, false).catch(() => undefined);
      }
      const detail = continuation === "priority" ? "正在切换至插队任务…"
        : steering.parent ? "插队任务已完成，正在恢复上一层任务…" : "插队任务已完成，正在继续原任务…";
      appendLocalActivityStage(threadId, detail);
      await publish({
        type: "turn.delta", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(),
        threadId, turnId, itemId: continuation === "priority" ? "stage:priority-switch"
          : steering.parent ? "stage:priority-resume" : "stage:original-resume", delta: detail
      }, false).catch(() => undefined);
      // A user stop can cancel the handover while the relay write yields.
      if (pendingCodexSteeringByThread.get(threadId) !== steering) return;
      try {
        if (continuation === "priority") await startCodexSteeringFollowUp(threadId, steering);
        else await resumeCodexOriginalTask(threadId, steering);
      } catch (error) {
        if (pendingCodexSteeringByThread.get(threadId) !== steering) return;
        pendingCodexSteeringByThread.delete(threadId);
        turnStartingByThread.delete(threadId);
        if (continuation === "priority" && !steering.priorityTurnId) await restoreSteeringQueueItem(threadId, steering.queued).catch(() => undefined);
        finishLocalActivity(threadId, "failed");
        if (taskStore.get(threadId)) await taskStore.setStatus(threadId, "failed");
        await publish({
          type: "error", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), threadId,
          message: (continuation === "priority" ? "插队任务启动失败：" : "原任务恢复失败：") + (error instanceof Error ? error.message : String(error))
        }, true).catch(() => undefined);
        await publish({
          type: "turn.completed", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(),
          threadId, turnId, status: "failed",
          errorMessage: error instanceof Error ? error.message : String(error)
        }, true, "completed").catch(() => undefined);
      }
      return;
    }
    const failed = isTerminalTurnStatus(turnStatus) && /error|fail/i.test(turnStatus);
    if (failed && errorMessage) {
      // Persist into multi-cli store when present; always publish for web UI.
      const stored = taskStore.get(threadId);
      if (stored) {
        const text = `任务失败（${turnStatus}）：${errorMessage}`;
        const already = stored.messages.some((m) => m.role === "system" && m.text.includes(errorMessage));
        if (!already) {
          stored.messages.push({ id: crypto.randomUUID(), role: "system", text });
        }
        stored.status = turnStatus;
        stored.updatedAt = Date.now() / 1000;
        await taskStore.upsert(stored);
      }
      await publish({
        type: "error",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        threadId,
        message: `任务失败（${turnStatus}）：${errorMessage}`
      }, true);
    } else if (failed) {
      await publish({
        type: "error",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        threadId,
        message: `任务失败（${turnStatus}）。本机 Codex 未返回详细错误信息，请在客户端「任务 → 接力」查看终端输出。`
      }, true);
    }
    const publishedSessionUsage = sessionUsage
      ? mergeContextUsage(completedStored?.sessionContextUsage, sessionUsage)
      : completedStored?.sessionContextUsage;
    await publish({
      type: "turn.completed",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId: params.threadId,
      turnId: params.turn?.id ?? turnId,
      status: turnStatus,
      ...(contextUsage ? { contextUsage } : {}),
      ...(publishedSessionUsage ? { sessionContextUsage: publishedSessionUsage } : {}),
      ...(finalTurnUsage ? { turnContextUsage: finalTurnUsage } : {}),
      ...(errorMessage ? { errorMessage } : {})
    }, true, "completed");
    // Workspace git diff + any fileChange patches → Diff tab.
    if (steering) steering.preserveDiffBaseline = false;
    try {
      if (turnId) await publishTaskDiff(threadId, turnId);
    } catch {
      // ignore
    }
    // Refresh snapshot so final assistant text / lastDiff / system errors are complete.
    // Touch updatedAt so web/agent lists reorder by last activity (not create time).
    try { await publishThread(threadId, { touch: true }); } catch { /* ignore */ }
    if (steering && pendingCodexSteeringByThread.get(threadId) === steering) {
      pendingCodexSteeringByThread.delete(threadId);
      if (!steering.priorityTurnId && steering.interruptedTurnId === turnId) {
        await restoreSteeringQueueItem(threadId, steering.queued).catch(() => undefined);
      }
    }
    // Codex turn finished — drain durable follow-up prompts for this thread.
    if (!steering || (succeeded && !errorMessage)) scheduleDrainTurnQueue(threadId);
    void maybeReloadCodexAppServerWhenIdle().catch(handleError);
  }
  // Reasoning streams — without these, long xhigh turns stay on「等待引擎输出…」with an empty pane.
  if (
    message.method === "item/reasoning/summaryTextDelta"
    || message.method === "item/reasoning/textDelta"
    || message.method === "item/reasoning/summaryPartAdded"
  ) {
    const params = message.params ?? {};
    const threadId = String(params.threadId ?? "");
    const itemId = String(params.itemId ?? params.item?.id ?? "thought");
    const delta = String(params.delta ?? params.text ?? "");
    if (threadId && delta) {
      appendLocalActivity(threadId, delta);
      queueRemoteDelta(threadId, `stage:thought:${itemId}`, delta);
    } else if (threadId && message.method === "item/reasoning/summaryPartAdded") {
      appendLocalActivityStage(threadId, "▶ 思考中");
      queueRemoteDelta(threadId, `stage:thought:${itemId}`, "\n▶ 思考中\n");
    }
  }
  if (message.method === "thread/status/changed") {
    const params = message.params ?? {};
    const threadId = String(params.threadId ?? "");
    const status = params.status;
    const flags = Array.isArray(status?.activeFlags) ? status.activeFlags.map(String) : [];
    if (threadId && flags.includes("waitingOnApproval") && !threadHasFullAccess(threadId)) {
      appendLocalActivityStage(threadId, "⏸ 等待审批（请在网页端确认，或检查 Codex 权限模式）");
      queueRemoteDelta(threadId, "stage:approval-wait", "\n⏸ 等待审批（请在网页端确认）\n");
    }
  }
  if (message.method === "mcpServer/startupStatus/updated") {
    const params = message.params ?? {};
    const name = String(params.name ?? "mcp");
    const status = String(params.status ?? "");
    const error = params.error ? String(params.error) : "";
    const threadId = String(params.threadId ?? "");
    const line = status === "failed"
      ? `✗ MCP ${name} 启动失败${error ? `：${error}` : ""}`
      : status === "ready"
        ? `✓ MCP ${name} 已就绪`
        : status === "starting"
          ? `… MCP ${name} 启动中`
          : `MCP ${name}：${status || "updated"}`;
    if (threadId) {
      appendLocalActivityStage(threadId, line);
      queueRemoteDelta(threadId, `stage:mcp:${name}`, `\n${line}\n`);
    } else {
      for (const id of activeTurnByThread.keys()) {
        if (isHeadlessThreadActive(id)) continue;
        appendLocalActivityStage(id, line);
      }
    }
  }
  if (message.method === "serverRequest/resolved") {
    const requestId = String(message.params.requestId);
    const owner = pendingCodexRequestOwners.get(requestId);
    pendingCodexRequestOwners.delete(requestId);
    pendingRequestTypes.delete(requestId);
    pendingAnswerMeta.delete(requestId);
    await publish({ type: "request.resolved", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), requestId: message.params.requestId, threadId: owner || message.params.threadId }, true);
  }
  if (message.id !== undefined && message.method === "item/commandExecution/requestApproval") {
    const params = message.params;
    if (await acceptFullAccessApproval(message.id, nativeThreadId || params.threadId, "命令")) return;
    pendingRequestTypes.set(String(message.id), "command");
    await publish({
      type: "approval.requested", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), requestId: message.id,
      threadId: params.threadId, turnId: params.turnId, itemId: params.itemId, approvalType: "command",
      title: "允许 Codex 执行命令？", detail: [params.command, params.cwd, params.reason].filter(Boolean).join("\n"),
      availableDecisions: ["accept", "decline", "cancel"]
    }, true, "approval");
  }
  if (message.id !== undefined && message.method === "item/fileChange/requestApproval") {
    const params = message.params;
    if (await acceptFullAccessApproval(message.id, nativeThreadId || params.threadId, "文件修改")) return;
    pendingRequestTypes.set(String(message.id), "file");
    await publish({
      type: "approval.requested", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), requestId: message.id,
      threadId: params.threadId, turnId: params.turnId, itemId: params.itemId, approvalType: "file",
      title: "允许 Codex 修改文件？", detail: params.reason || params.grantRoot || "Codex 请求写入工作区。",
      availableDecisions: ["accept", "decline", "cancel"]
    }, true, "approval");
  }
  if (message.id !== undefined && message.method === "item/tool/requestUserInput") {
    pendingRequestTypes.set(String(message.id), "input");
    const params = message.params;
    const { questions, optionLabelById } = codexInputQuestionsToApproval(params.questions);
    pendingAnswerMeta.set(String(message.id), { kind: "input", optionLabelById });
    const detail = questions.length
      ? questions.map((q) => q.prompt).join("\n\n")
      : JSON.stringify(params.questions, null, 2);
    await publish({
      type: "approval.requested", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), requestId: message.id,
      threadId: params.threadId, turnId: params.turnId, itemId: params.itemId, approvalType: "input",
      title: "Codex 需要补充信息", detail,
      availableDecisions: questions.length ? ["accept", "cancel"] : ["cancel"],
      ...(questions.length ? { questions } : {})
    }, true, "approval");
  }
  if (message.id !== undefined && message.method === "mcpServer/elicitation/request") {
    pendingRequestTypes.set(String(message.id), "elicitation");
    const params = (message.params ?? {}) as Record<string, any>;
    const { questions, fields, message: elicitMessage } = mcpElicitationToApproval(params);
    pendingAnswerMeta.set(String(message.id), { kind: "elicitation", fields });
    const serverName = String(params.serverName ?? params.server ?? params.name ?? "MCP");
    await publish({
      type: "approval.requested", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), requestId: message.id,
      threadId: String(params.threadId ?? ""), turnId: String(params.turnId ?? ""), itemId: String(params.itemId ?? params.elicitationId ?? message.id),
      approvalType: "question",
      title: `${serverName} 请求确认`,
      detail: elicitMessage || JSON.stringify(params.requestedSchema ?? {}, null, 2),
      availableDecisions: ["accept", "decline", "cancel"],
      ...(questions.length ? { questions } : {})
    }, true, "approval");
  }
  if (message.id !== undefined && message.method === "item/permissions/requestApproval") {
    pendingRequestTypes.set(String(message.id), "permission");
    const params = message.params;
    await publish({
      type: "approval.requested", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), requestId: message.id,
      threadId: params.threadId, turnId: params.turnId, itemId: params.itemId, approvalType: "permission",
      title: "Codex 请求额外权限", detail: JSON.stringify({ reason: params.reason, permissions: params.permissions }, null, 2), availableDecisions: ["cancel"]
    }, true, "approval");
  }
}

function resolveReportedEngineVersion(engine: CliEngine): string {
  if (engine === "codex") {
    const fromEnv = publicState.environment.codexVersion || codexVersion;
    if (fromEnv && fromEnv !== "unknown" && fromEnv !== PRODUCT_VERSION) return fromEnv;
    const fromList = publicState.availableEngines.find((item) => item.engine === "codex");
    if (fromList?.version?.trim() && fromList.version.trim() !== PRODUCT_VERSION) {
      return fromList.version.trim();
    }
    return publicState.environment.codexInstalled || publicState.environment.codexCompatible
      ? "unknown"
      : "not-installed";
  }
  const info = publicState.availableEngines.find((item) => item.engine === engine);
  if (!info?.ready) return "not-installed";
  const version = info.version?.trim() || "";
  // Never leak AnytimeVibe client build into CLI engine columns.
  if (!version || version === PRODUCT_VERSION || version === `v${PRODUCT_VERSION}`) {
    return info.ready ? "unknown" : "not-installed";
  }
  return version;
}

function workspaceAllowRoots(): string[] {
  return (config?.workspaces ?? publicState.workspaces ?? [])
    .map((item) => String(item.path || "").trim())
    .filter(Boolean);
}

function publishAgentMeta(fields: {
  name?: string;
  codexVersion?: string;
  claudeVersion?: string;
  grokVersion?: string;
  cursorVersion?: string;
  antigravityVersion?: string;
  geminiVersion?: string;
  piVersion?: string;
  platform?: string;
  agentVersion?: string;
} = {}): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  try {
    const hasEngineProbe = publicState.availableEngines.length > 0
      || fields.codexVersion != null
      || fields.claudeVersion != null
      || fields.grokVersion != null
      || fields.cursorVersion != null
      || fields.antigravityVersion != null
      || fields.geminiVersion != null
      || fields.piVersion != null;
    socket.send(JSON.stringify({
      type: "agent.meta",
      name: fields.name ?? resolvedDisplayName(),
      // Only push CLI versions after a real detect — avoid overwriting admin columns with
      // premature "not-installed" when availableEngines is still empty.
      ...(hasEngineProbe
        ? {
          codexVersion: fields.codexVersion ?? resolveReportedEngineVersion("codex"),
          claudeVersion: fields.claudeVersion ?? resolveReportedEngineVersion("claude"),
          grokVersion: fields.grokVersion ?? resolveReportedEngineVersion("grok"),
          cursorVersion: fields.cursorVersion ?? resolveReportedEngineVersion("cursor"),
          antigravityVersion: fields.antigravityVersion ?? resolveReportedEngineVersion("antigravity"),
          geminiVersion: fields.geminiVersion ?? resolveReportedEngineVersion("gemini"),
          piVersion: fields.piVersion ?? resolveReportedEngineVersion("pi")
        }
        : {}),
      platform: fields.platform ?? `${process.platform} ${os.release()}`,
      agentVersion: fields.agentVersion ?? agentAppVersion()
    }));
  } catch {
    // ignore
  }
}

let updateNetworkConfigCache: { relayUrl: string; checkedAt: number; value: AgentUpdateConfig } | undefined;

async function refreshAgentUpdateNetwork(force = false): Promise<AgentUpdateConfig> {
  const relayUrl = config.relayUrl;
  if (!force && updateNetworkConfigCache?.relayUrl === relayUrl && Date.now() - updateNetworkConfigCache.checkedAt < 60_000) {
    return updateNetworkConfigCache.value;
  }
  // Reset transport fields before contacting the relay. If a deployment was
  // downgraded or temporarily returns the legacy shape, stale proxy/registry
  // values must not affect this check or subsequent engine probes.
  configureEngineUpdateNetwork({ relayUrl, engineUpdateBaseUrl: null, npmRegistryUrl: null, engineUpdateProxyUrl: null });
  let token: string | undefined;
  try {
    if (config.encryptedAgentToken) token = decryptSecret(config.encryptedAgentToken);
  } catch { /* Anonymous config is sufficient for public artifact checks. */ }
  const value = await fetchAgentUpdateConfig(relayUrl, token);
  // Ignore a response from a relay that was replaced while the request was in flight.
  if (config.relayUrl !== relayUrl) throw new Error("中继地址已变化，请重试检查更新");
  configureEngineUpdateNetwork({ relayUrl, engineUpdateBaseUrl: value.engineUpdateBaseUrl ?? null,
    npmRegistryUrl: value.npmRegistryUrl ?? null, engineUpdateProxyUrl: value.engineUpdateProxyUrl ?? null });
  updateNetworkConfigCache = { relayUrl, checkedAt: Date.now(), value };
  return value;
}

async function refreshAvailableEngines(options: {
  checkUpdates?: boolean;
  engine?: CliEngine;
  forceModels?: boolean;
} = {}): Promise<void> {
  if (options.checkUpdates) await refreshAgentUpdateNetwork().catch(() => undefined);
  const codexReady = Boolean(publicState.environment.codexCompatible || codex);
  const [detectedEngines, refreshedCapabilities] = await Promise.all([
    detectAvailableEngines({
      codexReady,
      codexBinary: codexCommand,
      codexVersion: codexVersion || publicState.environment.codexVersion || "unknown"
    }),
    options.forceModels === false
      ? Promise.resolve([] as EngineCapability[])
      : discoverEngineCapabilities(
        options.engine
          ? { engine: options.engine, ...(options.forceModels ? { force: true } : {}) }
          : (options.forceModels ? { force: true } : {})
      ).catch(() => [] as EngineCapability[])
  ]);
  const engineCapabilities = refreshedCapabilities.length && options.engine
    ? [
      ...publicState.engineCapabilities.filter((item) => item.engine !== options.engine),
      ...refreshedCapabilities
    ]
    : refreshedCapabilities.length ? refreshedCapabilities : publicState.engineCapabilities;
  // Latest-version probes use the configured update transport. Skip on routine host.status publishes;
  // recheck / update flows pass checkUpdates to refresh the outdated badges.
  const restoredEngines = detectedEngines.map((item) => {
    // Preserve cached metadata and its provenance across routine detection and restarts.
    const previous = publicState.availableEngines.find((engine) => engine.engine === item.engine);
    const latestVersion = previous?.latestVersion ?? config.dailyUpdateVersions?.engines?.[item.engine];
    const versionCheck = previous?.versionCheck ?? config.dailyUpdateVersions?.checks?.[item.engine];
    return {
      ...item,
      ...(versionCheck ? { versionCheck } : {}),
      ...(latestVersion ? { latestVersion,
        updateAvailable: item.ready && isUpdateAvailable(normalizeVersionLabel(item.version), latestVersion) } : {})
    };
  });
  const availableEngines = options.checkUpdates
    ? await enrichEnginesWithLatestVersions(restoredEngines, { force: true })
    : restoredEngines;
  updateState({
    availableEngines,
    engineCapabilities,
    engineManagement: engineManagementSnapshot(),
    cliEngine: taskStore.getDefaultEngine()
  });
  if (options.checkUpdates) await rememberEngineVersionChecks();
}

async function rememberEngineVersionChecks(): Promise<void> {
  config.dailyUpdateVersions = {
    ...config.dailyUpdateVersions,
    engines: Object.fromEntries(publicState.availableEngines.flatMap((item) => item.latestVersion ? [[item.engine, item.latestVersion]] : [])),
    checks: Object.fromEntries(publicState.availableEngines.flatMap((item) => item.versionCheck ? [[item.engine, item.versionCheck]] : []))
  };
  await saveConfig();
}

/** Network metadata only: never start model probes, change binaries, or replace runtime readiness. */
async function checkInstalledEngineUpdates(engine?: CliEngine): Promise<void | false> {
  const snapshot = publicState.availableEngines.filter((item) => item.ready && (!engine || item.engine === engine));
  if (!snapshot.length) return false;
  let checked: CliEngineInfo[];
  try {
    await refreshAgentUpdateNetwork();
    checked = await enrichEnginesWithLatestVersions(snapshot, { force: true });
  } catch {
    checked = snapshot.map((item) => ({ ...item, versionCheck: {
      ...item.versionCheck, status: "error", attemptedAt: Date.now()
    } }));
  }
  updateState({ availableEngines: publicState.availableEngines.map((item) => {
    const result = checked.find((entry) => entry.engine === item.engine);
    if (!item.ready || !result) return item;
    const latest = result.latestVersion;
    return { ...item, ...(result.versionCheck ? { versionCheck: result.versionCheck } : {}),
      ...(latest && result.versionCheck?.status === "ok" ? { latestVersion: latest,
        updateAvailable: isUpdateAvailable(normalizeVersionLabel(item.version), latest) } : {}) };
  }) });
  await rememberEngineVersionChecks();
  for (const item of checked) {
    if (item.versionCheck?.status !== "ok") logWarn(`CLI version check failed: ${item.engine}; will retry after one hour`);
  }
  await publishHostStatus({ refresh: false });
  // Missing live results are not a successful daily check; retain old badges and retry later.
  if (checked.some((item) => item.versionCheck?.status !== "ok")) return false;
}

/** Last quota sample from host.quota.refresh (attached to subsequent host.status). */
let lastEngineQuotas: EngineQuota[] = [];

async function refreshEngineQuotas(filter?: CliEngine): Promise<EngineQuota[]> {
  const quotas = await queryEngineQuotas(filter, {
    codexInstalled: Boolean(
      publicState.environment.codexInstalled || publicState.environment.codexCompatible
    )
  });
  lastEngineQuotas = quotas;
  return quotas;
}

let engineBusyStatusTimer: NodeJS.Timeout | null = null;

/** Every status path must retain capability flags, including lightweight task sync. */
function engineManagementSnapshot(): import("@anytimevibe/protocol").EngineManagement {
  return {
    supported: true, uninstallSupported: true,
    busyEngines: engineMaintenanceInstance?.busyEngines() ?? busyCodingEngines(),
    ...(engineMaintenanceInstance?.operation ? { operation: engineMaintenanceInstance.operation } : {})
  };
}

/** Coalesce nested run-reservation releases and sample only after their finally blocks. */
function scheduleEngineBusyStatus(): void {
  if (engineBusyStatusTimer) return;
  engineBusyStatusTimer = setTimeout(() => {
    engineBusyStatusTimer = null;
    updateState({ engineManagement: engineManagementSnapshot() });
    void publishHostStatus({ refresh: false }).catch(handleError);
  }, 100);
  engineBusyStatusTimer.unref?.();
}

async function publishHostStatus(options: { refresh?: boolean } = {}): Promise<void> {
  // Keep encrypted host.status for workspaces/online UX; version/name also go via agent.meta for DB.
  if (options.refresh !== false && !engineMaintenanceInstance?.busy && !clientUpdateController?.applying) {
    await refreshAvailableEngines().catch(() => undefined);
  }
  // Always stamp the running build version so web banners update without waiting for a full re-pair.
  publishAgentMeta({ agentVersion: agentAppVersion() });
  await publish({
    type: "host.status", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), online: true,
    name: resolvedDisplayName(), platform: `${process.platform} ${os.release()}`, codexVersion,
    nodeInstalled: publicState.environment.nodeInstalled,
    ...(publicState.environment.nodeVersion ? { nodeVersion: publicState.environment.nodeVersion } : {}),
    workspaces: config.workspaces,
    directoryBrowsing: true, fileReveal: true,
    cliEngine: taskStore.getDefaultEngine(),
    availableEngines: publicState.availableEngines,
    engineCapabilities: publicState.engineCapabilities,
    engineManagement: engineManagementSnapshot(),
    agentVersion: agentAppVersion(),
    ...(clientUpdateController ? { clientUpdate: clientUpdateController.state } : {}),
    ...(lastEngineQuotas.length ? { engineQuotas: lastEngineQuotas } : {})
  }, true);
}

function busyCodingEngines(): CliEngine[] {
  const threads = new Set<string>([
    ...activeTurnByThread.keys(),
    ...turnStartingByThread,
    ...[...externalHandoffCountByThread]
      .filter(([, count]) => count > 0)
      .map(([threadId]) => threadId),
    ...pendingCodexSteeringByThread.keys(),
    ...[...pendingCursorApprovalsByThread]
      .filter(([, requests]) => requests.size > 0)
      .map(([threadId]) => threadId),
    ...[...turnQueueByThread]
      .filter(([, items]) => items.length > 0)
      .map(([threadId]) => threadId)
  ]);
  const engines = [...threads].map((threadId) => resolveActivityEngine(threadId) || "codex");
  if ([...activeNativeCodexTurns.values()].some(Boolean)) engines.push("codex");
  return [...new Set(engines)];
}

let nativeTurnReconcileInFlight: Promise<number> | null = null;
let nativeTurnLastReconciledAt = 0;

/**
 * A lost Codex terminal notification can leave the native turn map populated
 * forever, especially for hidden sub-agent threads. Re-read the native thread
 * before a deferred client install and clear only an explicitly terminal turn.
 * Vague/unknown snapshots remain busy because they are not proof of completion.
 */
async function reconcileStaleNativeCodexTurns(): Promise<number> {
  if (!codex || !activeNativeCodexTurns.size) return 0;
  if (nativeTurnReconcileInFlight) return nativeTurnReconcileInFlight;
  if (Date.now() - nativeTurnLastReconciledAt < 5_000) return 0;
  nativeTurnLastReconciledAt = Date.now();
  const adapter = codex;
  const work = (async () => {
    let cleared = 0;
    for (const [nativeThreadId, turnId] of [...activeNativeCodexTurns]) {
      if (codex !== adapter) break;
      try {
        const result = await Promise.race([
          adapter.request("thread/read", { threadId: nativeThreadId, includeTurns: true }),
          new Promise<undefined>((resolve) => {
            const timer = setTimeout(() => resolve(undefined), 2_500);
            timer.unref?.();
          })
        ]) as { thread?: Record<string, any> } | undefined;
        if (!result?.thread || codex !== adapter) continue;
        const snapshot = threadToSnapshot(result.thread);
        if (snapshot.activeTurnId) {
          if (activeNativeCodexTurns.get(nativeThreadId) === turnId
            && snapshot.activeTurnId !== turnId) {
            activeNativeCodexTurns.set(nativeThreadId, snapshot.activeTurnId);
          }
          continue;
        }
        const turns = Array.isArray(result.thread.turns) ? result.thread.turns : [];
        const latestTurn = [...turns].reverse().find((item: Record<string, any>) => String(item?.status || "").trim());
        const terminalStatus = isTerminalTurnStatus(String(snapshot.status || ""))
          ? String(snapshot.status)
          : String(latestTurn?.status || "");
        if (!isTerminalTurnStatus(terminalStatus)) continue;
        if (activeNativeCodexTurns.get(nativeThreadId) !== turnId) continue;
        activeNativeCodexTurns.delete(nativeThreadId);
        const stored = taskStore.findByProviderSession(nativeThreadId, "codex");
        if (activeTurnByThread.get(nativeThreadId) === turnId) activeTurnByThread.delete(nativeThreadId);
        if (stored && activeTurnByThread.get(stored.threadId) === turnId) {
          activeTurnByThread.delete(stored.threadId);
        }
        cleared += 1;
      } catch (error) {
        // A failed or incomplete read is not evidence that the turn is done.
        logWarn("Codex native turn 状态复核失败", error instanceof Error ? error.message : String(error));
      }
    }
    if (cleared > 0) logInfo("宸叉竻鐞嗘柇寮€鐨?Codex native turn", `count=${cleared}`);
    return cleared;
  })();
  nativeTurnReconcileInFlight = work;
  try { return await work; }
  finally { if (nativeTurnReconcileInFlight === work) nativeTurnReconcileInFlight = null; }
}

async function npmExecutable(hints: string[] = []): Promise<string | null> {
  if (process.platform === "win32") {
    const resolved = (await resolveCommandPath("npm.cmd")) || (await resolveCommandPath("npm.exe"));
    if (resolved) return resolved;
    // Electron-launched clients may not inherit the shell's refreshed PATH.
    // npm's Windows shims live beside the global package shim, so use the
    // resolved engine path as a bounded fallback instead of guessing globally.
    const node = await resolveCommandPath("node.exe");
    for (const hint of [...hints, ...(node ? [node] : [])]) {
      const dir = path.dirname(hint);
      for (const candidate of [path.join(dir, "npm.cmd"), path.join(dir, "npm.exe")]) {
        try {
          const stat = await fs.stat(candidate);
          if (stat.isFile()) return candidate;
        } catch {
          // Try the next sibling.
        }
      }
    }
    return null;
  }
  return (await resolveCommandPath("npm")) || null;
}

async function resolveEngineUpgradeTarget(engine: CliEngine, version: string | undefined) {
  await applyLoginPathToProcess();
  clearEngineBinaryCache();
  const binary = engine === "codex"
    ? await resolveCodexBinaryForRelay()
    : await resolveEngineBinary(engine);
  if (!binary) throw new Error(`未找到 ${engine} CLI，无法升级。`);

  const npm = await npmExecutable([binary]);
  let defaultPrefix = "";
  if (npm) {
    try {
      const proxy = await collectLocalProxyEnv();
      const env = mergeProxyIntoEnv({ ...process.env }, proxy);
      const result = await execFileWithTreeKill(npm, ["prefix", "-g"], {
        timeoutMs: 15_000, env, cwd: os.homedir(), maxBuffer: 64_000
      });
      defaultPrefix = result.stdout.trim().split(/\r?\n/).find(Boolean) || "";
    } catch {
      // A native self-updater does not require npm.
    }
  }

  let installation: import("./cli/engine-upgrade").EngineUpgradeInstallation;
  const realBinary = await fs.realpath(binary).catch(() => binary);
  const normalizedBinary = realBinary.replace(/\\/g, "/").toLowerCase();
  if (engine === "codex" && (/\/caskroom\/codex\//.test(normalizedBinary) || /\/codex\.app\/contents\/resources\//.test(normalizedBinary))) {
    const brew = await resolveCommandPath("brew");
    if (!brew) throw new Error("检测到 Codex 由 Homebrew Cask 安装，但未找到 brew 命令。");
    installation = { kind: "brew", command: brew };
  } else {
    const piManagedInstallRoot = engine === "pi"
      ? await resolvePiManagedInstallRoot(binary)
      : null;
    // Pi's managed releases also contain an npm package tree. Resolve the
    // verified marker first so they use `pi update` instead of installing a
    // second copy through npm.
    const prefix = piManagedInstallRoot
      ? null
      : (npm ? await resolveNpmEnginePrefix(binary, engine, defaultPrefix) : null);
    if (piManagedInstallRoot) {
      installation = { kind: "pi-managed", installRoot: piManagedInstallRoot };
    } else if (prefix) {
      const repairCandidates = [
        path.join(prefix, "node_modules", "@anthropic-ai", "claude-code", "install.cjs"),
        path.join(prefix, "lib", "node_modules", "@anthropic-ai", "claude-code", "install.cjs")
      ];
      let repairScript: string | undefined;
      let nodeCommand: string | undefined;
      if (engine === "claude" && process.platform === "win32") {
        for (const candidate of repairCandidates) {
          try {
            await fs.access(candidate);
            repairScript = candidate;
            break;
          } catch {
            // Try the other npm global layout.
          }
        }
        if (repairScript) nodeCommand = (await resolveCommandPath("node.exe")) || undefined;
      }
      installation = {
        kind: "npm", command: npm!, prefix,
        ...(npmUpdateRegistryCandidates()[0]
          ? { registry: npmUpdateRegistryCandidates()[0] }
          : {}),
        ...(repairScript && nodeCommand ? { repairScript, nodeCommand } : {})
      };
    } else if (engine === "claude" || engine === "cursor" || engine === "grok" || engine === "antigravity") {
      installation = { kind: "self" };
    } else {
      installation = { kind: "self" };
    }
  }
  return { engine, binary, platform: process.platform, installation, ...(version ? { version } : {}) };
}

async function resolveEngineInstallTarget(engine: CliEngine) {
  if (engine === "codex" || engine === "claude" || engine === "pi" || engine === "gemini") {
    await applyLoginPathToProcess();
    const npm = await npmExecutable();
    if (!npm) throw new Error(`${engine} 远程安装需要先安装 Node.js 和 npm。`);
    const proxy = await collectLocalProxyEnv();
    const env = mergeProxyIntoEnv({ ...process.env }, proxy);
    const result = await execFileWithTreeKill(npm, ["prefix", "-g"], {
      timeoutMs: 15_000, env, cwd: os.homedir(), maxBuffer: 64_000
    });
    const prefix = result.stdout.trim().split(/\r?\n/).find(Boolean) || "";
    const repairScript = engine === "claude" && process.platform === "win32"
      ? path.join(prefix, "node_modules", "@anthropic-ai", "claude-code", "install.cjs")
      : undefined;
    const nodeCommand = repairScript ? (await resolveCommandPath("node.exe")) || undefined : undefined;
    return { engine, platform: process.platform, npmCommand: npm, prefix,
      ...(repairScript && nodeCommand ? { repairScript, nodeCommand } : {}),
      ...(npmUpdateRegistryCandidates()[0] ? { registry: npmUpdateRegistryCandidates()[0] } : {}) };
  }
  return { engine, platform: process.platform };
}

async function executeEngineInstall(engine: CliEngine, onOutput: (text: string) => void): Promise<void> {
  await refreshAgentUpdateNetwork().catch(() => undefined);
  const target = await resolveEngineInstallTarget(engine);
  const steps = buildEngineInstallSteps(target);
  const proxy = await collectLocalProxyEnv();
  const env = buildEngineMaintenanceNetworkEnv(mergeProxyIntoEnv({ ...process.env }, proxy));
  for (const step of steps) {
    let outputTail = "";
    const redactor = createEngineUpdateOutputRedactor((chunk) => {
      outputTail = `${outputTail}${chunk}`.slice(-64_000);
      const detail = sanitizeEngineMaintenanceDetail(outputTail);
      if (detail) onOutput(detail.slice(-700));
    });
    try {
      const runStep = (args = step.args) => execFileWithTreeKill(step.command, args, {
          timeoutMs: 10 * 60_000,
          env,
          cwd: step.cwd || os.homedir(),
          maxBuffer: 2 * 1024 * 1024,
          onOutput: redactor.write
        });
      try {
        if (engine === "codex" && process.platform === "win32" && "prefix" in target && step.command === target.npmCommand) {
          await withCodexWindowsNpmShimRepair(target.prefix, async () => { await runStep(); });
        } else {
          await runStep();
        }
      } catch (firstError) {
        const registryArg = step.args.find((arg) => arg.startsWith("--registry="));
        const mirror = "https://registry.npmmirror.com";
        if (!registryArg || registryArg.toLowerCase().includes(mirror)) throw firstError;
        const retryArgs = step.args.map((arg) => arg.startsWith("--registry=") ? `${mirror}/` : arg);
        await runStep(retryArgs);
      }
    } catch (error) {
      redactor.flush();
      throw new Error(redactEngineUpdateOutput(error instanceof Error ? error.message : String(error)));
    }
    redactor.flush();
  }
}

async function installNodeRuntime(onOutput: (text: string) => void): Promise<string> {
  if (process.platform !== "win32" && process.platform !== "darwin") {
    throw new Error("远程安装 Node.js 暂不支持此系统，请在主机上手动安装。");
  }
  await applyLoginPathToProcess();
  const architecture = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : null;
  if (!architecture) throw new Error(`不支持在 ${process.arch} 架构上远程安装 Node.js。`);

  const proxy = await collectLocalProxyEnv();
  const env = buildEngineMaintenanceNetworkEnv(mergeProxyIntoEnv({ ...process.env }, proxy));
  let releaseDir = "";
  try {
    const root = path.join(app.getPath("userData"), "runtime");
    await fs.mkdir(root, { recursive: true });
    releaseDir = await fs.mkdtemp(path.join(root, ".install-"));
    const curl = process.platform === "win32" ? "curl.exe" : "curl";
    const download = async (url: string, outputPath: string): Promise<void> => {
      await execFileWithTreeKill(curl, ["--fail", "--location", "--silent", "--show-error", "--connect-timeout", "25", "--max-time", "300", "--max-filesize", String(180 * 1024 * 1024), "--output", outputPath, url], {
        timeoutMs: 5 * 60_000, env, cwd: releaseDir, maxBuffer: 128_000
      });
    };
    const indexPath = path.join(releaseDir, "index.json");
    await download("https://nodejs.org/dist/index.json", indexPath);
    const entries = JSON.parse(await fs.readFile(indexPath, "utf8")) as unknown;
    const asset = nodeRuntimeAsset(entries, process.platform, architecture);
    const archiveName = nodeRuntimeArchiveName(asset.version, process.platform, architecture);
    const sumsPath = path.join(releaseDir, "SHASUMS256.txt");
    await download(`https://nodejs.org/dist/v${asset.version}/SHASUMS256.txt`, sumsPath);
    const checksum = parseNodeRuntimeChecksum(await fs.readFile(sumsPath, "utf8"), archiveName);
    onOutput(`Downloading Node.js ${asset.version} from nodejs.org`);
    const archivePath = path.join(releaseDir, archiveName);
    await download(`https://nodejs.org/dist/v${asset.version}/${archiveName}`, archivePath);
    const archive = await fs.readFile(archivePath);
    if (archive.length > 180 * 1024 * 1024) throw new Error("Node.js archive exceeds the allowed size");
    const actualChecksum = createHash("sha256").update(archive).digest("hex");
    if (actualChecksum !== checksum) throw new Error("Node.js archive checksum verification failed");

    const versionRoot = path.join(root, `node-v${asset.version}`);
    const nodeName = process.platform === "win32" ? "node.exe" : "bin/node";
    const targetNode = path.join(versionRoot, `node-v${asset.version}-${process.platform === "win32" ? "win" : "darwin"}-${architecture}`, nodeName);
    if (await pathExists(targetNode)) {
      if (process.platform === "win32") extraWindowsPathDirs = [path.dirname(targetNode), ...extraWindowsPathDirs.filter((dir) => dir !== path.dirname(targetNode))];
      else process.env.PATH = `${path.dirname(targetNode)}:${process.env.PATH || ""}`;
      return asset.version;
    }
    await fs.mkdir(versionRoot, { recursive: true });
    onOutput("Checksum verified; extracting Node.js into the current user's application data directory");
    if (process.platform === "win32") {
      const destination = path.join(releaseDir, "expanded");
      const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
      const script = `Expand-Archive -LiteralPath ${quote(archivePath)} -DestinationPath ${quote(destination)} -Force`;
      await execFileWithTreeKill("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
        timeoutMs: 120_000, env, cwd: releaseDir, maxBuffer: 256_000
      });
      const extracted = path.join(destination, `node-v${asset.version}-win-${architecture}`);
      if (!(await pathExists(path.join(extracted, "node.exe")))) throw new Error("Extracted Node.js executable was not found");
      await fs.rename(extracted, path.join(versionRoot, path.basename(extracted)));
      extraWindowsPathDirs = [path.join(versionRoot, path.basename(extracted)), ...extraWindowsPathDirs];
      await applyWindowsPathToProcess();
    } else {
      await execFileWithTreeKill("tar", ["-xzf", archivePath, "-C", versionRoot], {
        timeoutMs: 120_000, env, cwd: releaseDir, maxBuffer: 256_000
      });
      if (!(await pathExists(targetNode))) throw new Error("Extracted Node.js executable was not found");
      await fs.chmod(targetNode, 0o755);
      process.env.PATH = `${path.dirname(targetNode)}:${process.env.PATH || ""}`;
    }
    onOutput(`Node.js ${asset.version} installed and verified`);
    return asset.version;
  } finally {
    if (releaseDir) await fs.rm(releaseDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function getEngineMaintenance(): EngineMaintenance {
  if (engineMaintenanceInstance) return engineMaintenanceInstance;
  engineMaintenanceInstance = new EngineMaintenance({
    busyEngines: busyCodingEngines,
    installedEngine: (engine) => publicState.availableEngines.find((item) => item.engine === engine),
    detect: async (checkUpdates, engine) => {
      clearEngineBinaryCache();
      if (engine === "codex") {
        await resolveCodexBinaryForRelay();
        const environment = await detectEnvironment();
        updateState({ environment, codexVersion: environment.codexVersion || codexVersion });
      } else if (engine) {
        await resolveEngineBinary(engine);
      } else {
        const environment = await detectEnvironment();
        updateState({ environment, codexVersion: environment.codexVersion || codexVersion });
      }
      await refreshAvailableEngines({ checkUpdates, forceModels: false });
      return publicState.availableEngines;
    },
    prepareUpdate: async (engine) => {
      if (engine !== "codex") return;
      clearCodexDebugModelsCache();
      pendingCodexAppServerReload = null;
      await stopCodexAppServer({ intentional: true });
    },
    upgrade: async (engine, version, onOutput) => {
      await refreshAgentUpdateNetwork().catch(() => undefined);
      const target = await resolveEngineUpgradeTarget(engine, version);
      const steps = buildEngineUpgradeSteps(target);
      const proxy = await collectLocalProxyEnv();
      const env = buildEngineMaintenanceNetworkEnv(mergeProxyIntoEnv({ ...process.env }, proxy));
      let redactedOutputTail = "";
      let lastReportedAt = 0;
      let lastReportedOutput = "";
      const reportOutput = (force = false) => {
        const outputTail = sanitizeEngineMaintenanceDetail(redactedOutputTail).slice(-700);
        const now = Date.now();
        if (!outputTail || outputTail === lastReportedOutput || (!force && now - lastReportedAt < 900)) return;
        lastReportedAt = now;
        lastReportedOutput = outputTail;
        updateState({ detail: `${engine} CLI 升级中… ${outputTail.slice(-260)}` });
        onOutput(outputTail);
      };
      for (const step of steps) {
        const runStep = async (stepToRun = step) => {
          const redactor = createEngineUpdateOutputRedactor((chunk) => {
            redactedOutputTail = `${redactedOutputTail}${chunk}`.slice(-64_000);
            reportOutput();
          });
          try {
            await execFileWithTreeKill(stepToRun.command, stepToRun.args, {
              timeoutMs: 5 * 60_000,
              env,
              cwd: stepToRun.cwd || os.homedir(),
              maxBuffer: 2 * 1024 * 1024,
              onOutput: redactor.write
            });
          } finally {
            // Flush only assembled output, including failures without a trailing newline.
            redactor.flush();
            reportOutput(true);
          }
        };
        const runWithPlatformRepair = async (stepToRun = step) => {
          if (engine === "codex" && process.platform === "win32" && target.installation.kind === "npm") {
            await withCodexWindowsNpmShimRepair(target.installation.prefix, () => runStep(stepToRun));
            return;
          }
          await runStep(stepToRun);
        };
        try {
          await runWithPlatformRepair();
        } catch (firstError) {
          // Mainland networks may reset registry.npmjs.org while the mirror remains reachable.
          // Retry only npm install steps; self-updaters and repair scripts must surface their error.
          const registryArg = step.args.find((arg) => arg.startsWith("--registry="));
          const mirror = "https://registry.npmmirror.com";
          const retryArgs = registryArg && !new RegExp(mirror.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(registryArg)
            ? step.args.map((arg) => arg.startsWith("--registry=") ? `--registry=${mirror}/` : arg)
            : null;
          if (!retryArgs) throw new Error(redactEngineUpdateOutput(firstError instanceof Error ? firstError.message : String(firstError)));
          updateState({ detail: `${engine} CLI 正在切换 npm 镜像重试…` });
          try {
            await runWithPlatformRepair({ ...step, args: retryArgs });
          } catch (retryError) {
            throw new Error(redactEngineUpdateOutput(retryError instanceof Error ? retryError.message : String(retryError)));
          }
        }
      }
    },
    install: async (engine, onOutput) => {
      await executeEngineInstall(engine, onOutput);
    },
    uninstall: async (engine, onOutput) => {
      await applyLoginPathToProcess();
      clearEngineBinaryCache();
      const binary = engine === "codex" ? await resolveCodexBinaryForRelay() : await resolveEngineBinary(engine);
      if (!binary) throw new Error(`未找到 ${engine} CLI，请重新检查引擎。`);
      const plan = await resolveEngineUninstallPlan({ engine, binary, platform: process.platform, home: os.homedir(),
        localAppData: process.env.LOCALAPPDATA, npmCommand: (await npmExecutable([binary])) || undefined,
        brewCommand: process.platform === "darwin" ? (await resolveCommandPath("brew")) || undefined : undefined });
      // Rebuild and validate the actual installation before stopping any idle process.
      if (!plan.capability.supported) throw new Error(plan.capability.reason || "当前安装无法安全卸载，请在电脑端手动处理。");
      if (engine === "codex") {
        pendingCodexAppServerReload = null;
        await stopCodexAppServer({ intentional: true });
      }
      const proxy = await collectLocalProxyEnv();
      const env = mergeProxyIntoEnv({ ...process.env }, proxy);
      for (const step of plan.steps ?? []) {
        const redactor = createEngineUpdateOutputRedactor(onOutput);
        try {
          await execFileWithTreeKill(step.command, step.args, {
            timeoutMs: 5 * 60_000, env, cwd: os.homedir(), maxBuffer: 256_000, onOutput: redactor.write
          });
        } finally { redactor.flush(); }
      }
      if (plan.nativeFiles) {
        onOutput(plan.capability.reason || "正在将 CLI 启动文件移入系统回收站…");
        await trashNativeEngineLaunchers(plan.nativeFiles, (file) => shell.trashItem(file));
      }
      clearEngineBinaryCache();
      clearCodexDebugModelsCache();
      updateState({ engineCapabilities: publicState.engineCapabilities.filter((item) => item.engine !== engine) });
    },
    installRuntime: async (onOutput) => {
      return installNodeRuntime(onOutput);
    },
    reload: async (engine) => {
      clearEngineBinaryCache();
      if (engine === "codex") await reloadCodexAppServer("CLI 升级后重载 app-server", { maintenance: true });
    },
    syncModels: async (engine) => {
      clearCodexDebugModelsCache();
      clearEngineBinaryCache();
      if (engine && !publicState.availableEngines.find((item) => item.engine === engine)?.ready) {
        updateState({ engineCapabilities: publicState.engineCapabilities.filter((item) => item.engine !== engine) });
        await publishHostStatus({ refresh: false });
        return;
      }
      await refreshAvailableEngines(engine ? { engine, forceModels: true } : { forceModels: true });
      await publishHostStatus({ refresh: false });
    },
    notify: async (_operation: EngineOperation) => {
      updateState({
        engineManagement: engineManagementSnapshot()
      });
      await publishHostStatus({ refresh: false });
    }
  });
  return engineMaintenanceInstance;
}

async function publishActiveTurnHeartbeats(): Promise<void> {
  for (const threadId of activeTurnByThread.keys()) {
    // Reuse the v1 snapshot event instead of the newer thread.heartbeat type.
    // This preserves stale-task recovery across mixed client/server versions.
    if (!taskStore.get(threadId)) continue;
    await publishStoredTaskSnapshot(threadId, { persist: false, lightweight: true }).catch(() => undefined);
  }
}

async function publishThread(threadId: string, options: { touch?: boolean } = {}): Promise<void> {
  if (isThreadDeleted(threadId)) return;
  if (isHiddenCodexSubagentTask(threadId)) {
    await hideCodexSubagentTask(threadId);
    return;
  }

  async function publishLocalFallback(): Promise<void> {
    await publishStoredTaskSnapshot(threadId, { persist: false }).catch(() => undefined);
  }

  if (!codex) {
    try {
      await ensureCodex();
    } catch {
      await publishLocalFallback();
      return;
    }
  }
  const adapter = codex;
  if (!adapter) {
    await publishLocalFallback();
    return;
  }

  let result: { thread: Record<string, unknown> };
  try {
    result = await adapter.request("thread/read", { threadId, includeTurns: true });
  } catch {
    // app-server may exit/reload mid-sync (OOM, credential reload) — keep web on local store.
    await publishLocalFallback();
    return;
  }
  codexThreads.observeThread(result.thread);
  if (isHiddenCodexSubagentTask(threadId)) {
    await hideCodexSubagentTask(threadId);
    return;
  }
  const snapshot = threadToSnapshot(result.thread);
  const stored = taskStore.get(threadId);
  const messages = mergeSnapshotUserPrompts(snapshot.messages, stored?.messages || []);
  const cwd = await normalizeTaskCwd(preferTaskCwd(snapshot.cwd, stored?.cwd));
  const gitBranch = cwd ? await taskGitBranch(cwd) : undefined;
  if (stored && cwd && stored.cwd !== cwd) {
    stored.cwd = cwd;
    stored.updatedAt = Date.now() / 1000;
    await taskStore.upsert(stored);
  }
  if (stored && stored.gitBranch !== gitBranch) {
    if (gitBranch) stored.gitBranch = gitBranch;
    else delete stored.gitBranch;
    await taskStore.upsert(stored);
  }
  const updatedAt = options.touch
    ? Math.max(normalizeUnixSeconds(snapshot.updatedAt), Date.now() / 1000)
    : normalizeUnixSeconds(snapshot.updatedAt);
  const liveTurnId = snapshot.activeTurnId || activeTurnByThread.get(threadId) || codexSteeringTransitionTurnId(threadId);
  // Prefer a live in-flight turn over a stale completed/idle snapshot status.
  const publishStatus = externalHandoffCountByThread.has(threadId)
    ? "active"
    : liveTurnId && !isInProgressStoredStatus(snapshot.status)
      ? "active"
      : snapshot.status;
  // A Codex thread can come from native history without an AnytimeVibe record.
  // Materialize it before the next command arrives so fail-fast turns still have
  // somewhere durable to append the user's prompt and error message.
  if (!stored) {
    await taskStore.upsert({
      threadId,
      engine: "codex",
      providerSessionId: threadId,
      cwd,
      title: snapshot.title,
      status: publishStatus,
      createdAt: normalizeUnixSeconds(snapshot.createdAt, updatedAt),
      updatedAt,
      messages: messages.map((message) => ({ id: message.id, role: message.role, text: message.text })),
      ...(gitBranch ? { gitBranch } : {})
    });
  }
  const task: AgentTask = {
    threadId: snapshot.threadId,
    title: snapshot.title,
    cwd,
    status: publishStatus,
    updatedAt,
    engine: "codex",
    ...(gitBranch ? { gitBranch } : {})
  };
  updateState({
    tasks: [task, ...publicState.tasks.filter((item) => item.threadId !== task.threadId)]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, 200)
  });
  // Codex app-server snapshots do not carry our UI model/effort — merge from local task store.
  const windowed = windowTranscriptMessages(messages);
  await publish({
    type: "thread.snapshot",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    ...snapshot,
    status: publishStatus,
    ...(lastProgressAtByThread.get(threadId) ? { lastProgressAt: lastProgressAtByThread.get(threadId) } : {}),
    messages: windowed.messages,
    messageTotal: windowed.messageTotal,
    hasOlderMessages: windowed.hasOlderMessages,
    ...(windowed.oldestMessageId ? { oldestMessageId: windowed.oldestMessageId } : {}),
    cwd,
    gitBranch: gitBranch ?? null,
    updatedAt,
    cliEngine: "codex",
    ...(stored?.model ? { model: stored.model } : {}),
    ...(stored?.reasoningEffort ? { reasoningEffort: stored.reasoningEffort } : {}),
    ...(stored?.contextUsage ? { contextUsage: stored.contextUsage } : {}),
    ...(stored?.sessionContextUsage ? { sessionContextUsage: stored.sessionContextUsage } : {}),
    ...(stored?.turnContextUsage ? { turnContextUsage: stored.turnContextUsage } : {}),
    ...(stored?.lastDiff !== undefined ? { diff: stored.lastDiff } : {}),
    ...(stored?.providerSessionId ? { providerSessionId: stored.providerSessionId } : { providerSessionId: threadId }),
    ...(liveTurnId ? { activeTurnId: liveTurnId } : {})
  }, true);
}

function isInProgressStoredStatus(status: string | undefined): boolean {
  const normalized = String(status || "").toLowerCase().replace(/[\s_-]/g, "");
  return ["active", "running", "inprogress", "processing"].includes(normalized);
}

/**
 * After agent restart / relay disconnect, headless turns may never emit turn.completed,
 * leaving multi-cli status=active and the web UI stuck on「远程主机正在处理」.
 * Clear orphans that have no live process and no pending Cursor approval cards.
 */
async function reconcileOrphanedActiveTasks(): Promise<number> {
  let fixed = 0;
  for (const task of taskStore.list(500)) {
    if (!isInProgressStoredStatus(task.status)) continue;
    if (threadHasPendingCursorApproval(task.threadId)) continue;
    if (isHeadlessCliEngine(task.engine)) {
      if (isThreadTurnBusy(task.threadId)) continue;
      if (isHeadlessThreadActive(task.threadId)) continue;
    } else if (task.engine === "codex") {
      const nativeThreadId = task.providerSessionId || task.threadId;
      // A live in-process turn is authoritative even when thread/read briefly
      // reports an older status during reconnect or app-server reload.
      if (activeTurnByThread.has(task.threadId)
        || turnStartingByThread.has(task.threadId)
        || pendingCodexSteeringByThread.has(task.threadId)
        || activeNativeCodexTurns.has(nativeThreadId)) continue;
      // Codex app-server may lose a notification during reconnect. Read its durable
      // thread state before deciding that the task is orphaned.
      if (!codex) continue;
      try {
        const result = await codex.request("thread/read", { threadId: nativeThreadId, includeTurns: true });
        const snapshot = threadToSnapshot(result.thread);
        if (snapshot.activeTurnId || isInProgressStoredStatus(snapshot.status)) continue;

        // `idle`/`unknown` without a terminal turn is ambiguous: the app-server
        // can return that shape while a turn is still running elsewhere. Keep the
        // durable task active instead of inventing an `interrupted` result. When
        // thread-level status is vague, use the most recent explicit turn status.
        const turns = Array.isArray(result.thread?.turns) ? result.thread.turns : [];
        const latestTurn = [...turns].reverse().find((turn: Record<string, any>) => String(turn?.status || "").trim());
        const nativeStatus = String(snapshot.status || "");
        const terminalStatus = isTerminalTurnStatus(nativeStatus)
          ? nativeStatus
          : String(latestTurn?.status || "");
        if (!isTerminalTurnStatus(terminalStatus)) continue;

        task.status = terminalStatus;
      } catch {
        // If the app-server is unavailable, leave the task untouched for the next pass.
        continue;
      }
    }

    if (task.engine === "codex") {
      // Codex status was resolved from its native terminal turn above. Do not
      // fall through to the old assistant-text heuristic: a completed turn may
      // legitimately have no assistant text (for example, a tool-only turn).
      if (!isTerminalTurnStatus(task.status)) continue;
    } else {
      const hasAssistant = task.messages.some(
        (message) => message.role === "assistant" && String(message.text || "").trim()
      );
      task.status = hasAssistant ? "completed" : "interrupted";
    }
    const nextStatus = task.status;
    const turnId = activeTurnByThread.get(task.threadId) || crypto.randomUUID();
    activeTurnByThread.delete(task.threadId);
    turnStartingByThread.delete(task.threadId);
    clearThreadCursorApprovals(task.threadId);
    finishLocalActivity(task.threadId, nextStatus);
    task.status = nextStatus;
    task.updatedAt = Date.now() / 1000;
    await taskStore.upsert(task).catch(() => undefined);
    await publish({
      type: "turn.completed",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId: task.threadId,
      turnId,
      status: nextStatus
    }, true, "completed").catch(() => undefined);
    try {
      await publishStoredTaskSnapshot(task.threadId);
    } catch {
      /* ignore */
    }
    fixed += 1;
  }
  if (fixed > 0) {
    logInfo(`已清理 ${fixed} 个断开后仍显示进行中的 headless 任务`);
  }
  return fixed;
}

/** Load 接力 task list from local Codex (thread/list) — independent of web sync. */
async function refreshLocalTasks(limit = 50): Promise<void> {
  return withClientOperation(() => refreshLocalTasksImpl(limit));
}

async function refreshLocalTasksImpl(limit = 50): Promise<void> {
  gitBranchCache.clear();
  try {
    await reconcileOrphanedActiveTasks();
  } catch {
    // ignore reconcile failures
  }
  const listLimit = Math.min(100, Math.max(1, limit));
  // Pull sessions created by local Claude/Grok CLIs into the index so web sync can see them.
  // Always the per-engine recent window (10), even when the local 接力 list asks for more rows.
  try {
    const imported = await importLocalCliSessions(taskStore, DEFAULT_SYNC_LIMIT, workspaceAllowRoots());
    await pruneImportedCliSessions(imported);
  } catch {
    // ignore import failures
  }
  let codexTasks: AgentTask[] = [];
  try {
    if (!codex) await ensureCodex();
    await cleanupCodexSubagentTasks();
    const threads = await listCodexThreadsForSync({ limit: listLimit });
    codexTasks = await Promise.all(threads.map(async (thread) => {
      const cwd = await normalizeTaskCwd(String(thread.cwd || ""));
      const gitBranch = cwd ? await taskGitBranch(cwd) : undefined;
      return {
        threadId: String(thread.id),
        title: String(thread.name || thread.preview || "未命名任务"),
        cwd,
        status: typeof thread.status === "string" ? thread.status : JSON.stringify(thread.status ?? "unknown"),
        updatedAt: normalizeUnixSeconds(thread.updatedAt),
        engine: "codex" as const,
        ...(gitBranch ? { gitBranch } : {})
      };
    }));
  } catch {
    // Codex optional when listing Claude/Grok tasks.
  }
  const allStoredTasks = taskStore.list(1_000)
    .filter((task) => task.engine !== "codex" || !isHiddenCodexSubagentTask(task.providerSessionId || task.threadId, task));
  const activeStoredTasks = allStoredTasks.filter((task) =>
    isInProgressStoredStatus(task.status)
    || turnStartingByThread.has(task.threadId)
    || activeTurnByThread.has(task.threadId)
    || externalHandoffCountByThread.has(task.threadId)
    || (task.engine === "codex" && activeNativeCodexTurns.has(task.providerSessionId || task.threadId))
  );
  const storedCandidates = new Map<string, StoredTask>();
  for (const task of [...activeStoredTasks, ...allStoredTasks.slice(0, listLimit)]) {
    if (!storedCandidates.has(task.threadId)) storedCandidates.set(task.threadId, task);
  }
  // A task can be in memory before its first durable upsert completes. Keep it
  // visible while that short write race settles, provided it is still active.
  for (const task of publicState.tasks) {
    if (!isInProgressStoredStatus(task.status)
      && !activeTurnByThread.has(task.threadId)
      && !turnStartingByThread.has(task.threadId)
      && !externalHandoffCountByThread.has(task.threadId)) continue;
    if (task.engine === "codex" && isHiddenCodexSubagentTask(task.threadId, taskStore.get(task.threadId))) continue;
    if (!storedCandidates.has(task.threadId)) {
      storedCandidates.set(task.threadId, {
        threadId: task.threadId,
        engine: task.engine || "codex",
        providerSessionId: task.threadId,
        cwd: task.cwd,
        title: task.title,
        status: task.status,
        createdAt: task.updatedAt,
        updatedAt: task.updatedAt,
        messages: []
      });
    }
  }
  const storedTasks: AgentTask[] = await Promise.all([...storedCandidates.values()].map(async (task) => {
      const cwd = await normalizeTaskCwd(task.cwd);
      const gitBranch = cwd ? await taskGitBranch(cwd) : undefined;
      return {
        threadId: task.threadId, title: task.title, cwd,
        status: task.status, updatedAt: task.updatedAt, engine: task.engine,
        ...(gitBranch ? { gitBranch } : {})
      };
    }));
  const byId = new Map<string, AgentTask>();
  // Prefer the record with the newer last-activity time when the same id appears twice.
  for (const task of [...storedTasks, ...codexTasks]) {
    const prev = byId.get(task.threadId);
    const normalized: AgentTask = {
      ...task,
      updatedAt: normalizeUnixSeconds(task.updatedAt)
    };
    if (!prev || normalized.updatedAt >= normalizeUnixSeconds(prev.updatedAt)) {
      byId.set(task.threadId, normalized);
    }
  }

  // Metadata lookups above yield to CLI callbacks. A task can become active after
  // `storedCandidates` was captured but before the replacement below. Re-read the
  // live view at the commit point so that refresh cannot erase a running task.
  const latestStoredTasks = taskStore.list(1_000)
    .filter((task) => !isThreadDeleted(task.threadId))
    .filter((task) => task.engine !== "codex" || !isHiddenCodexSubagentTask(task.providerSessionId || task.threadId, task));
  const latestActiveStoredTasks = latestStoredTasks.filter((task) =>
    isInProgressStoredStatus(task.status)
    || turnStartingByThread.has(task.threadId)
    || activeTurnByThread.has(task.threadId)
    || externalHandoffCountByThread.has(task.threadId)
    || (task.engine === "codex" && activeNativeCodexTurns.has(task.providerSessionId || task.threadId))
  );
  const latestLiveTasks = new Map<string, AgentTask>();
  for (const task of latestActiveStoredTasks) {
    const listed = publicState.tasks.find((item) => item.threadId === task.threadId);
    const gitBranch = task.gitBranch || listed?.gitBranch;
    const hasLiveExecution = turnStartingByThread.has(task.threadId)
      || activeTurnByThread.has(task.threadId)
      || externalHandoffCountByThread.has(task.threadId)
      || (task.engine === "codex" && activeNativeCodexTurns.has(task.providerSessionId || task.threadId));
    latestLiveTasks.set(task.threadId, {
      threadId: task.threadId,
      title: task.title || listed?.title || "鏈懡鍚嶄换鍔?",
      // The stored task already contains the exact native cwd. Prefer the current
      // public row when it has a more recent normalized value.
      cwd: preferTaskCwd(listed?.cwd, task.cwd),
      status: hasLiveExecution ? "active" : task.status,
      updatedAt: Math.max(normalizeUnixSeconds(task.updatedAt), normalizeUnixSeconds(listed?.updatedAt)),
      engine: task.engine,
      ...(gitBranch ? { gitBranch } : {})
    });
  }
  const latestLiveThreadIds = new Set<string>([
    ...turnStartingByThread,
    ...activeTurnByThread.keys(),
    ...externalHandoffCountByThread.keys()
  ]);
  for (const nativeThreadId of activeNativeCodexTurns.keys()) {
    if (isHiddenCodexSubagentTask(nativeThreadId)) continue;
    const stored = taskStore.findByProviderSession(nativeThreadId, "codex");
    const listed = publicState.tasks.find((item) => item.threadId === nativeThreadId);
    if (stored) latestLiveThreadIds.add(stored.threadId);
    else if (listed) latestLiveThreadIds.add(listed.threadId);
  }
  for (const threadId of latestLiveThreadIds) {
    if (latestLiveTasks.has(threadId) || isThreadDeleted(threadId)) continue;
    if (isHiddenCodexSubagentTask(threadId)) continue;
    const stored = taskStore.get(threadId);
    const listed = publicState.tasks.find((item) => item.threadId === threadId);
    if (stored?.providerSessionId && isThreadDeleted(stored.providerSessionId)) continue;
    const engine = stored?.engine || listed?.engine || "codex";
    const gitBranch = stored?.gitBranch || listed?.gitBranch;
    latestLiveTasks.set(threadId, {
      threadId,
      title: stored?.title || listed?.title || "姝ｅ湪杩愯鐨勪换鍔?",
      cwd: preferTaskCwd(listed?.cwd, stored?.cwd),
      status: "active",
      updatedAt: Math.max(normalizeUnixSeconds(stored?.updatedAt), normalizeUnixSeconds(listed?.updatedAt)),
      engine,
      ...(gitBranch ? { gitBranch } : {})
    });
  }
  for (const listed of publicState.tasks) {
    if (isThreadDeleted(listed.threadId)) continue;
    if (!isInProgressStoredStatus(listed.status)
      && !activeTurnByThread.has(listed.threadId)
      && !turnStartingByThread.has(listed.threadId)
      && !externalHandoffCountByThread.has(listed.threadId)) continue;
    if (listed.engine === "codex" && isHiddenCodexSubagentTask(listed.threadId)) continue;
    if (!latestLiveTasks.has(listed.threadId)) latestLiveTasks.set(listed.threadId, { ...listed });
  }
  for (const liveTask of latestLiveTasks.values()) {
    const existing = byId.get(liveTask.threadId);
    if (!existing || liveTask.updatedAt >= existing.updatedAt || isInProgressStoredStatus(liveTask.status)) {
      byId.set(liveTask.threadId, liveTask);
    }
  }
  const sortedTasks = [...byId.values()].sort((left, right) => right.updatedAt - left.updatedAt);
  const activeIds = new Set<string>([
    ...latestActiveStoredTasks.map((task) => task.threadId),
    ...latestLiveTasks.keys()
  ]);
  // The recent window is only a cap for idle history. A running task must stay
  // visible even when older history fills the requested page.
  const activeTasks = sortedTasks.filter((task) => activeIds.has(task.threadId));
  const recentTasks = sortedTasks
    .filter((task) => !activeIds.has(task.threadId))
    .slice(0, Math.max(0, listLimit - activeTasks.length));
  const tasks = [...activeTasks, ...recentTasks].sort((left, right) => right.updatedAt - left.updatedAt);
  updateState({ tasks });
}

/** Recent tasks to fully sync per supported coding engine. */
const DEFAULT_SYNC_LIMIT = 10;
/** Codex thread/list page size / max matches published for one search. */
const SEARCH_LIST_LIMIT = 100;
/** Max Codex list pages to walk while searching (100 × 20 = 2000 titles scanned). */
const SEARCH_MAX_PAGES = 20;

/** Run async work over items with a fixed concurrency limit. */
async function mapPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  if (!items.length) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let next = 0;
  async function run(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      await worker(items[index]!, index);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => run()));
}

function extractCodexThreadList(response: unknown): Array<Record<string, any>> {
  if (Array.isArray(response)) return response as Array<Record<string, any>>;
  if (!response || typeof response !== "object") return [];
  const row = response as Record<string, any>;
  if (Array.isArray(row.data)) return row.data as Array<Record<string, any>>;
  if (Array.isArray(row.threads)) return row.threads as Array<Record<string, any>>;
  return [];
}

function extractCodexNextCursor(response: unknown): string | undefined {
  if (!response || typeof response !== "object") return undefined;
  const cursor = (response as Record<string, any>).nextCursor;
  return typeof cursor === "string" && cursor.trim() ? cursor.trim() : undefined;
}

/**
 * List top-level Codex threads, filling the recent window after excluding children.
 * Search: walk pages so older tasks remain findable (client-side case-insensitive match).
 */
async function listCodexThreadsForSync(options: {
  limit: number;
  query?: string;
}): Promise<Array<Record<string, any>>> {
  const query = options.query?.trim() ?? "";
  const pageLimit = query
    ? SEARCH_LIST_LIMIT
    : Math.min(SEARCH_LIST_LIMIT, Math.max(1, options.limit));
  const maxPages = SEARCH_MAX_PAGES;
  const collected: Array<Record<string, any>> = [];
  const seen = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const response = await requestCodexRead("thread/list", {
      limit: pageLimit,
      sortDirection: "desc",
      sortKey: "updated_at",
      // Empty array: list across every model_provider (openai / custom / local-access, …).
      modelProviders: [],
      ...(cursor ? { cursor } : {})
    });
    const batch = extractCodexThreadList(response);
    for (const thread of batch) {
      const id = String(thread?.id || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      codexThreads.observeThread(thread);
      if (isHiddenCodexSubagentTask(id)) {
        await hideCodexSubagentTask(id);
        continue;
      }
      collected.push(thread);
    }
    if (!query && collected.length >= options.limit) break;
    cursor = extractCodexNextCursor(response);
    if (!cursor || batch.length === 0) break;
  }

  collected.sort((left, right) => Number(right.updatedAt ?? 0) - Number(left.updatedAt ?? 0));
  if (query) {
    const q = query.toLowerCase();
    return collected.filter((thread) => threadMatchesQuery(thread, q));
  }
  // Hard cap — never sync more than the requested recent window.
  return collected.slice(0, Math.max(1, options.limit));
}

/** Publish up to `limit` recent non-Codex tasks for each multi-CLI engine. */
async function publishRecentMultiCliSnapshots(limit: number, query?: string): Promise<number> {
  const q = query?.trim().toLowerCase() ?? "";
  const counts: Record<"claude" | "grok" | "cursor" | "antigravity" | "pi" | "gemini", number> = {
    claude: 0,
    grok: 0,
    cursor: 0,
    antigravity: 0,
    gemini: 0, pi: 0
  };
  const toPublish: string[] = [];
  // Scan enough of the index to fill `limit` per engine; publish still caps per engine.
  const scanWindow = q ? 1_000 : Math.max(limit * 20, 200);
  const perEngineCap = q ? SEARCH_LIST_LIMIT : limit;
  for (const task of taskStore.list(scanWindow)) {
    if (!isHeadlessCliEngine(task.engine)) continue;
    if (isThreadDeleted(task.threadId) || (task.providerSessionId && isThreadDeleted(task.providerSessionId))) {
      continue;
    }
    if (counts[task.engine] >= perEngineCap) continue;
    if (q && !`${task.title}\n${task.cwd}\n${task.status}`.toLowerCase().includes(q)) continue;
    counts[task.engine] += 1;
    toPublish.push(task.threadId);
  }
  // Parallel snapshot publish (I/O bound on encrypt + WS send).
  await mapPool(toPublish, 4, async (threadId) => {
    try {
      await publishStoredTaskSnapshot(threadId);
    } catch {
      // ignore single-task failures
    }
  });
  return toPublish.length;
}

function threadMatchesQuery(thread: Record<string, any>, query: string): boolean {
  const hay = [
    thread.name,
    thread.preview,
    thread.cwd,
    thread.id,
    thread.status
  ].map((value) => String(value ?? "").toLowerCase()).join("\n");
  return hay.includes(query);
}

/**
 * Lazy sync: by default only the most recently updated N threads (desc).
 * With query: scan/paginate Codex history and publish matches so search can find older tasks.
 */
async function syncAllThreads(options: { limit?: number; query?: string } = {}): Promise<{ threadCount: number; partial: boolean }> {
  await ensureCodex();
  await cleanupCodexSubagentTasks();
  const query = options.query?.trim() ?? "";
  const limit = Math.min(SEARCH_LIST_LIMIT, Math.max(1, options.limit ?? DEFAULT_SYNC_LIMIT));
  let threads = await listCodexThreadsForSync({
    limit,
    ...(query ? { query } : {})
  });
  // Skip user-deleted threads so they do not reappear after sync.
  threads = threads.filter((thread) => !isThreadDeleted(String(thread.id)));
  // Belt-and-suspenders: plain sync never exceeds the recent window.
  if (!query && threads.length > limit) {
    threads = threads.slice(0, limit);
  }
  const total = threads.length;
  const okFlags = new Array<boolean>(total).fill(false);
  // Parallel Codex thread reads (app-server round-trips are the main cost).
  await mapPool(threads, 3, async (thread, index) => {
    try {
      await publish({
        type: "sync.progress",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        current: index + 1,
        total,
        title: String(thread.name || thread.preview || thread.id || "")
      }, false);
      await publishThread(String(thread.id));
      okFlags[index] = true;
    } catch (error) {
      handleError(error);
    }
  });
  return {
    threadCount: okFlags.filter(Boolean).length,
    // Without a search query we only load the recent window — mark partial for the UI.
    partial: !query
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function resolveRelayTask(threadId: string): Promise<AgentTask & { providerSessionId?: string }> {
  const stored = taskStore.get(threadId);
  if (!stored || stored.engine === "codex") {
    const nativeId = stored?.providerSessionId || threadId;
    await codexThreads.ensureThread(nativeId, async (id) => {
      const result = await requestCodexRead("thread/read", { threadId: id, includeTurns: false });
      return result.thread;
    }).catch(() => undefined);
    if (isHiddenCodexSubagentTask(nativeId, stored)) {
      await hideCodexSubagentTask(nativeId);
      throw new Error("该会话属于子 agent，请从原任务进行接力。");
    }
  }
  if (stored) {
    return {
      threadId: stored.threadId,
      title: stored.title,
      cwd: stored.cwd,
      status: stored.status,
      updatedAt: stored.updatedAt,
      engine: stored.engine,
      providerSessionId: stored.providerSessionId
    };
  }
  const cached = publicState.tasks.find((item) => item.threadId === threadId);
  if (cached?.engine && cached.engine !== "codex") return cached;
  if (cached?.engine === "codex" || !cached) {
    try {
      const result = await requestCodexRead("thread/read", { threadId, includeTurns: false });
      codexThreads.observeThread(result.thread);
      if (isHiddenCodexSubagentTask(threadId)) {
        await hideCodexSubagentTask(threadId);
        throw new Error("该会话属于子 agent，请从原任务进行接力。");
      }
      const snapshot = threadToSnapshot(result.thread);
      const task: AgentTask = {
        threadId: snapshot.threadId,
        title: snapshot.title,
        cwd: snapshot.cwd,
        status: snapshot.status,
        updatedAt: snapshot.updatedAt,
        engine: "codex"
      };
      updateState({
        tasks: [task, ...publicState.tasks.filter((item) => item.threadId !== task.threadId)]
          .sort((left, right) => right.updatedAt - left.updatedAt)
          .slice(0, 200)
      });
      return task;
    } catch {
      if (isHiddenCodexSubagentTask(threadId)) throw new Error("该会话属于子 agent，请从原任务进行接力。");
      if (cached) return cached;
      throw new Error("任务不存在或会话已失效");
    }
  }
  return cached;
}

async function openExternalTerminal(
  cwd: string,
  commandLine: string,
  proxyMode: "strip" | "inject" = "strip",
  onComplete?: () => void
): Promise<void> {
  // strip  = local gateway only (Codex → localhost:3310). Clash still hijacks loopback via HTTP_PROXY.
  // inject = cloud CLIs (Cursor/Claude/Grok). Egress IP decides Cursor model catalog
  //         (China → kimi/glm; non-China → gpt/opus).
  if (process.platform === "win32") {
    const proxyLines = proxyMode === "inject"
      ? await proxyShellLines("win32")
      : proxyClearShellLines("win32");
    const workdir = cwd && cwd.trim() ? cwd : os.homedir();
    const modeLabel = proxyMode === "inject"
      ? "proxy injected for cloud CLI"
      : "proxy cleared for local Codex gateway";
    await openWindowsVisibleConsole([
      ...proxyLines,
      `cd /d ${quoteWinArg(workdir)}`,
      "echo.",
      `echo [AnytimeVibe] CLI handoff (${modeLabel})`,
      "echo [AnytimeVibe] HTTP_PROXY=%HTTP_PROXY%",
      "echo [AnytimeVibe] NO_PROXY=%NO_PROXY%",
      "echo [AnytimeVibe] NODE_USE_ENV_PROXY=%NODE_USE_ENV_PROXY%",
      "echo.",
      commandLine
    ], onComplete);
    return;
  }
  if (process.platform === "darwin") {
    const workdir = cwd && cwd.trim() ? cwd : os.homedir();
    const stamp = Date.now();
    const scriptPath = path.join(os.tmpdir(), `anytimevibe-relay-${stamp}.command`);
    const scriptLines = [
      "#!/bin/bash",
      "set +e",
      `cd ${shellQuote(workdir)} || exit 1`
    ];
    if (proxyMode === "inject") {
      scriptLines.push(...(await proxyShellLines("darwin")));
      const proxy = await collectLocalProxyEnv();
      if (Object.keys(proxy).length) {
        scriptLines.push("export NODE_USE_ENV_PROXY=1");
      }
    } else {
      scriptLines.push(...proxyClearShellLines("darwin"));
    }
    scriptLines.push(commandLine);
    await fs.writeFile(scriptPath, `${scriptLines.join("\n")}\n`, "utf8");
    try {
      await fs.chmod(scriptPath, 0o755);
    } catch {
      // ignore
    }
    await launchMacTerminalScriptFile(scriptPath, onComplete);
    return;
  }
  throw new Error("当前系统暂不支持启动接力终端。");
}

function quoteWinArg(value: string): string {
  if (!/[\s"]/g.test(value)) return value;
  return `"${value.replace(/"/g, "\\\"")}"`;
}

/**
 * Build a command line for `cmd.exe /k ...`.
 * `.cmd`/`.bat` must be invoked with `call` when chained after `set ... &&`,
 * otherwise Windows treats the batch as terminating the parent command and Codex resume never runs.
 */
function formatWinCliCommand(binary: string, args: string[]): string {
  const body = [quoteWinArg(binary), ...args.map(quoteWinArg)].join(" ");
  if (/\.(cmd|bat)$/i.test(binary)) return `call ${body}`;
  return body;
}

async function resolveCodexBinaryForRelay(): Promise<string> {
  // Always re-resolve from PATH/registry so GUI-launched shells get an absolute binary.
  try {
    await applyLoginPathToProcess();
  } catch {
    // ignore
  }
  if (process.platform === "win32") {
    const hit = await discoverCodexOnWindows();
    if (hit) {
      codexCommand = normalizeWindowsCommandPath(hit);
      return codexCommand;
    }
  } else {
    try {
      const { stdout } = await execFileAsync("which", ["codex"], { timeout: 5_000, env: process.env });
      const hit = stdout.trim().split(/\r?\n/).find(Boolean);
      if (hit) {
        codexCommand = hit;
        return codexCommand;
      }
    } catch {
      // ignore
    }
  }
  const current = (codexCommand || "").trim();
  if (current && (path.isAbsolute(current) || /[\\/]/.test(current))) return current;
  if (current) return current;
  throw new Error("未找到 Codex CLI，请先在「本机环境」中安装兼容版 Codex。");
}

async function releaseCodexThreadForHandoff(threadId: string): Promise<void> {
  // Codex only allows one live writer per thread. Agent app-server and CLI handoff
  // share ~/.codex, so resume fails with: "already has an active writer".
  const turnId = activeTurnByThread.get(threadId);
  if (codex && turnId) {
    logWarn("接力前中断进行中的 Codex turn", threadId.slice(0, 8));
    await Promise.race([
      codex.request("turn/interrupt", { threadId, turnId }).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1500))
    ]);
  }
  activeTurnByThread.delete(threadId);
  turnStartingByThread.delete(threadId);
  finishLocalActivity(threadId, "interrupted");
  if (!codex) return;
  // Unsubscribe alone keeps a 30m unload grace; stop app-server to drop the live writer now.
  logInfo("接力前释放 Codex app-server 写锁", threadId.slice(0, 8));
  try {
    await codex.request("thread/unsubscribe", { threadId }).catch(() => undefined);
  } catch {
    // ignore
  }
  await stopCodexAppServer({ intentional: true });
  pendingCodexAppServerReload = null;
  codexLoadedCredentialFingerprint = null;
}

async function relayTaskToCli(threadId: string): Promise<void> {
  const task = await resolveRelayTask(threadId);
  const stored = taskStore.get(threadId);
  const engine = task.engine ?? stored?.engine ?? "codex";
  const cwd = task.cwd || os.homedir();
  const accessCwd = await ensureMacFolderAccess(cwd, "接力终端需要访问该工作区文件夹");
  // Only resume with provider-native session ids (not our product thread UUID unless they match).
  const providerSessionId = (stored?.providerSessionId || "").trim();
  const permissionMode = normalizePermissionMode(stored?.permissionMode);
  let handoffStarted = false;
  let handoffFinished = false;
  const onHandoffComplete = () => {
    if (handoffFinished) return;
    handoffFinished = true;
    void finishExternalTaskHandoff(threadId).catch(handleError);
  };
  const openHandoffTerminal = async (
    commandCwd: string,
    commandLine: string,
    proxyMode: "strip" | "inject" = "strip"
  ): Promise<void> => {
    if (!handoffStarted) {
      await beginExternalTaskHandoff(threadId);
      handoffStarted = true;
    }
    try {
      await openExternalTerminal(commandCwd, commandLine, proxyMode, onHandoffComplete);
    } catch (error) {
      onHandoffComplete();
      throw error;
    }
  };

  // Pre-accept directory trust prompts before opening an interactive handoff terminal.
  await ensureWorkspaceTrusted(engine, accessCwd);

  // Old Codex threads may still reference codex_local_access; ensure the section exists
  // before CLI `codex resume` loads config.toml.
  if (engine === "codex") {
    const providerRepair = await repairCodexModelProviderConfig();
    if (providerRepair.repaired) {
      logWarn("接力前已修复 Codex model_provider 配置", providerRepair.detail);
    }
  }

  if (engine === "claude") {
    const binary = await resolveEngineBinary("claude");
    if (!binary) throw new Error("未找到 Claude Code CLI，无法接力");
    // Do not force --model (default "sonnet" often maps to offline proxy models and
    // drops the user into the interactive model picker). Only pass when explicitly set.
    const model = (stored?.model || process.env.CLAUDE_MODEL || process.env.ANTHROPIC_MODEL || "").trim();
    const args = [
      ...handoffPermissionArgs("claude", permissionMode),
      ...(model ? ["--model", model] : []),
      ...(providerSessionId ? ["--resume", providerSessionId] : [])
    ];
    console.log(`[relay] claude permission=${permissionMode} args=${args.join(" ")}`);
    if (process.platform === "win32") {
      await openHandoffTerminal(accessCwd, formatWinCliCommand(binary, args), "inject");
    } else {
      await openHandoffTerminal(
        accessCwd,
        [shellQuote(binary), ...args.map((part) => (part.startsWith("-") ? part : shellQuote(part)))].join(" "),
        "inject"
      );
    }
    return;
  }

  if (engine === "grok") {
    const binary = await resolveEngineBinary("grok");
    if (!binary) throw new Error("未找到 Grok Build CLI，无法接力");
    const model = (process.env.GROK_MODEL || process.env.XAI_MODEL || "").trim();
    const args = [
      ...handoffPermissionArgs("grok", permissionMode),
      ...(providerSessionId ? ["--resume", providerSessionId] : []),
      ...(model ? ["--model", model] : []),
      "--cwd", accessCwd
    ];
    console.log(`[relay] grok permission=${permissionMode}`);
    if (process.platform === "win32") {
      await openHandoffTerminal(accessCwd, formatWinCliCommand(binary, args), "inject");
    } else {
      await openHandoffTerminal(
        accessCwd,
        [
          shellQuote(binary),
          ...handoffPermissionArgs("grok", permissionMode),
          ...(providerSessionId ? ["--resume", shellQuote(providerSessionId)] : []),
          ...(model ? ["--model", shellQuote(model)] : []),
          "--cwd", shellQuote(accessCwd)
        ].join(" "),
        "inject"
      );
    }
    return;
  }

  if (engine === "cursor") {
    const binary = await resolveEngineBinary("cursor");
    if (!binary) throw new Error("未找到 Cursor Agent CLI（cursor-agent / agent），无法接力。请安装 https://cursor.com/cn/cli 并登录（agent login）");
    const { formatCursorModelArg } = await import("./cli/model-catalog");
    const model = formatCursorModelArg(stored?.model, {
      ...(stored?.reasoningEffort ? { reasoningEffort: stored.reasoningEffort } : {}),
      ...(stored?.thinking !== undefined ? { thinking: stored.thinking } : {})
    });
    const args = [
      ...handoffPermissionArgs("cursor", permissionMode),
      ...(providerSessionId ? ["--resume", providerSessionId] : []),
      ...(model ? ["--model", model] : []),
      "--workspace", accessCwd
    ];
    console.log(`[relay] cursor permission=${permissionMode}`);
    if (process.platform === "win32") {
      await openHandoffTerminal(accessCwd, formatWinCliCommand(binary, args), "inject");
    } else {
      await openHandoffTerminal(
        accessCwd,
        [
          shellQuote(binary),
          ...handoffPermissionArgs("cursor", permissionMode).map((part) => (part.startsWith("-") ? part : shellQuote(part))),
          ...(providerSessionId ? ["--resume", shellQuote(providerSessionId)] : []),
          ...(model ? ["--model", shellQuote(model)] : []),
          "--workspace", shellQuote(accessCwd)
        ].join(" "),
        "inject"
      );
    }
    return;
  }

  if (engine === "gemini") {
    const binary = await resolveEngineBinary(engine);
    if (!binary) throw new Error("请先安装 Gemini CLI 并运行 gemini 登录。");
    const args = geminiSessionArgs({ threadId, providerSessionId, model: stored?.model, permissionMode });
    await openHandoffTerminal(accessCwd, process.platform === "win32" ? formatWinCliCommand(binary, args)
      : [binary, ...args].map(shellQuote).join(" "), "inject");
    return;
  }
  if (engine === "pi") {
    const binary = await resolveEngineBinary("pi");
    if (!binary) throw new Error("未找到 Pi CLI（pi），无法接力。安装：npm install -g --ignore-scripts @earendil-works/pi-coding-agent");
    const sessionId = providerSessionId && providerSessionId !== threadId ? providerSessionId : "";
    const { resolvePiModelForCli } = await import("./cli/model-catalog");
    const { parsePiModelRef } = await import("./cli/pi-rpc-runner");
    const modelRef = parsePiModelRef(resolvePiModelForCli(stored?.model));
    const args = [
      ...handoffPermissionArgs("pi", permissionMode),
      ...(sessionId ? ["--session", sessionId] : []),
      ...(modelRef.provider ? ["--provider", modelRef.provider] : []),
      ...(modelRef.modelId ? ["--model", modelRef.modelId] : []),
      ...(stored?.reasoningEffort ? ["--thinking", stored.reasoningEffort] : [])
    ];
    console.log(`[relay] pi permission=${permissionMode} session=${sessionId || "(new)"}`);
    if (process.platform === "win32") {
      await openHandoffTerminal(accessCwd, formatWinCliCommand(binary, args), "inject");
    } else {
      await openHandoffTerminal(
        accessCwd,
        [shellQuote(binary), ...args.map((part) => (part.startsWith("-") ? part : shellQuote(part)))].join(" "),
        "inject"
      );
    }
    return;
  }

  if (engine === "antigravity") {
    const binary = await resolveEngineBinary("antigravity");
    if (!binary) throw new Error("未找到 Antigravity CLI（agy），无法接力。请安装 https://antigravity.google/docs/cli 并登录");
    const { formatAgySpawnArgs } = await import("./cli/model-catalog");
    const { resolveAgyConversationResumeId } = await import("./cli/headless-runner");
    const spawn = formatAgySpawnArgs(stored?.model || process.env.AGY_MODEL || process.env.ANTIGRAVITY_MODEL, stored?.reasoningEffort);
    const conversationId = resolveAgyConversationResumeId(providerSessionId, threadId);
    const args = [
      ...handoffPermissionArgs("antigravity", permissionMode),
      ...(conversationId ? ["--conversation", conversationId] : []),
      ...(spawn.model ? ["--model", spawn.model] : []),
      ...(spawn.effort ? ["--effort", spawn.effort] : [])
    ];
    console.log(`[relay] antigravity permission=${permissionMode} conversation=${conversationId || "(new)"}`);
    if (process.platform === "win32") {
      await openHandoffTerminal(accessCwd, formatWinCliCommand(binary, args), "inject");
    } else {
      await openHandoffTerminal(
        accessCwd,
        [shellQuote(binary), ...args.map((part) => (part.startsWith("-") ? part : shellQuote(part)))].join(" "),
        "inject"
      );
    }
    return;
  }

  // Codex session id is the product/thread id.
  await releaseCodexThreadForHandoff(threadId);
  const binary = await resolveCodexBinaryForRelay();
  const permissionArgs = handoffPermissionArgs("codex", permissionMode);
  console.log(`[relay] codex binary=${binary} thread=${threadId} cwd=${accessCwd} permission=${permissionMode}`);
  if (process.platform === "win32") {
    // Prefer invoking via `node …/codex.js` when the discovery path is a .cmd shim —
    // some environments break on nested batch files even with `call`.
    const nodeBin = (await findOnWindowsPath("node.exe")) || (await findOnWindowsPath("node"));
    const codexJs = path.join(path.dirname(binary), "node_modules", "@openai", "codex", "bin", "codex.js");
    const resumeArgs = [...permissionArgs, "resume", threadId];
    let commandLine = formatWinCliCommand(binary, resumeArgs);
    try {
      await fs.access(codexJs);
      if (nodeBin) {
        commandLine = formatWinCliCommand(nodeBin, [codexJs, ...resumeArgs]);
      }
    } catch {
      // keep call codex.cmd
    }
    await openHandoffTerminal(accessCwd, commandLine);
    return;
  }
  if (process.platform === "darwin") {
    const flagPart = permissionArgs
      .map((part) => (part.startsWith("-") ? part : shellQuote(part)))
      .join(" ");
    await openHandoffTerminal(
      accessCwd,
      `${shellQuote(binary)}${flagPart ? ` ${flagPart}` : ""} resume ${shellQuote(threadId)}`
    );
    return;
  }
  throw new Error("当前系统暂不支持启动接力终端。");
}

async function publish(event: AgentEvent, persist: boolean, hint?: "approval" | "completed"): Promise<void> {
  return publishQueue.run(async () => {
    // A queued delta/snapshot may predate discovery of a child. Block stale product
    // events here as well; actionable requests must still be delivered if unowned.
    if ("threadId" in event && event.threadId && isHiddenCodexSubagentTask(event.threadId)
      && event.type !== "thread.deleted" && event.type !== "approval.requested" && event.type !== "request.resolved") return;
    agentEventSchema.parse(event);
    if (!socket || socket.readyState !== WebSocket.OPEN || !config.hostId || !syncKey) {
      // Socket down (sleep / network flap / closed laptop). The encrypted event is lost,
      // but a completion/approval push must NOT be: persist the hint and flush on reconnect
      // so the phone still gets notified once the agent comes back online.
      if (hint) await enqueuePushHint(hint, event.occurredAt);
      return;
    }
    config.sequence += 1;
    await saveConfig();
    const envelope = await createEnvelope(config.hostId, config.sequence, syncKey, event, { persist, ...(hint ? { hint } : {}) });
    try {
      socket.send(JSON.stringify(envelope));
    } catch (error) {
      // send() can still throw if the socket died between the readyState check and here.
      if (hint) await enqueuePushHint(hint, event.occurredAt);
      throw error;
    }
  });
}

/** Cap the queue so a long offline stretch cannot grow the config file unbounded. */
const MAX_PENDING_PUSH_HINTS = 50;

async function enqueuePushHint(hint: "approval" | "completed", occurredAt: string): Promise<void> {
  const queue = config.pendingPushHints ?? [];
  queue.push({ hint, occurredAt });
  // Keep only the most recent hints; older ones are stale by the time we reconnect.
  config.pendingPushHints = queue.slice(-MAX_PENDING_PUSH_HINTS);
  await saveConfig().catch(() => undefined);
  logInfo("推送提醒已入队（离线），将于重连后补发", `hint=${hint} queue=${config.pendingPushHints.length}`);
}

/**
 * Deliver push hints that piled up while the relay socket was down. Uses a lightweight
 * unencrypted control message (like agent.meta) — the relay only needs the hint kind to
 * fan out Web Push; no task content ever leaves the agent.
 */
async function flushPendingPushHints(): Promise<void> {
  const queue = config.pendingPushHints;
  if (!queue?.length) return;
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  // Collapse to at most one push per kind: a burst of completions should not spam the phone.
  const kinds = [...new Set(queue.map((item) => item.hint))];
  config.pendingPushHints = [];
  await saveConfig().catch(() => undefined);
  const remaining: PendingPushHint[] = [];
  for (const hint of kinds) {
    try {
      socket.send(JSON.stringify({ type: "agent.push_hint", hint }));
      logInfo("已补发离线期间的推送提醒", `hint=${hint}`);
    } catch (error) {
      remaining.push({ hint, occurredAt: new Date().toISOString() });
      handleError(error);
    }
  }
  if (remaining.length) {
    config.pendingPushHints = [...(config.pendingPushHints ?? []), ...remaining].slice(-MAX_PENDING_PUSH_HINTS);
    await saveConfig().catch(() => undefined);
  }
}

async function addWorkspace(): Promise<PublicState> {
  const result = await dialog.showOpenDialog({
    properties: ["openDirectory", "createDirectory"],
    // macOS: folder picker establishes user-intent access for the selected tree.
    ...(process.platform === "darwin" ? { securityScopedBookmarks: true } : {})
  });
  const selected = result.filePaths[0];
  if (!selected) return publicState;
  const resolved = path.resolve(selected);
  if (!config.workspaces.some((workspace) => path.resolve(workspace.path).toLowerCase() === resolved.toLowerCase())) {
    const workspace = { id: crypto.randomUUID(), name: path.basename(resolved), path: resolved };
    config.workspaces.push(workspace);
    const bookmark = Array.isArray(result.bookmarks) ? result.bookmarks[0] : undefined;
    if (bookmark) {
      config.workspaceBookmarks = { ...(config.workspaceBookmarks || {}), [workspace.id]: bookmark };
      try {
        const stop = app.startAccessingSecurityScopedResource(bookmark) as (() => void) | undefined;
        if (typeof stop === "function") macBookmarkStoppers.push(stop);
      } catch {
        // The grant below still covers the current agent session.
      }
    }
    grantMacFsAccessRoot(resolved);
    await saveConfig();
    updateState({ workspaces: config.workspaces });
    // Pre-trust so first remote task in this folder is not blocked by CLI trust prompts.
    await ensureWorkspaceTrustedForAllEngines(resolved);
    await publishHostStatus();
  }
  return publicState;
}

/** Let the paired desktop choose an arbitrary task directory without manual path entry. */
async function pickTaskDirectory(commandId: string, requestedPath?: string): Promise<void> {
  const result = await dialog.showOpenDialog({
    title: "选择任务目录",
    ...(requestedPath ? { defaultPath: requestedPath } : {}),
    properties: ["openDirectory", "createDirectory"],
    ...(process.platform === "darwin" ? { securityScopedBookmarks: true } : {})
  });
  const selected = result.filePaths[0];
  if (result.canceled || !selected) {
    await publish({
      type: "host.directory.selected",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      commandId,
      canceled: true
    }, false);
    return;
  }
  const bookmark = Array.isArray(result.bookmarks) ? result.bookmarks[0] : undefined;
  const resolved = await resolveTaskDirectory(selected, async (absolute) => {
    await rememberMacDirectoryAccess(absolute, bookmark);
    return absolute;
  });
  grantMacFsAccessRoot(resolved);
  await publish({
    type: "host.directory.selected",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    commandId,
    path: resolved
  }, false);
}

function handleError(error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  // Intentional app-server recycle must not flash as a user-facing failure.
  if (/Codex app-server reloading/i.test(detail)) {
    logInfo("Codex app-server 热重载中", detail);
    return;
  }
  logError("操作失败", error instanceof Error ? error : detail);
  if (quitting || installingUpdate) return;
  const connected = socket?.readyState === WebSocket.OPEN;
  // Never stick on "incompatible" just because a Codex-only op failed while Claude/Grok work.
  // Only use incompatible when no coding engine is ready at all.
  const status = connected
    ? "online"
    : anyCodingEngineReady()
      ? (publicState.status === "connecting" ? "connecting" : "offline")
      : "incompatible";
  updateState({
    status,
    detail: connected ? `代理在线，但有一项操作失败：${detail}` : detail
  });
}

let updateListenersRegistered = false;
/** Path to the zip/installer finished by electron-updater (needed for macOS shell fallback). */
let pendingDownloadedUpdateFile: string | null = null;
/** Version string of the package currently sitting in the updater pending cache. */
let pendingDownloadedVersion: string | null = null;
/** Avoid overlapping check+download sequences from UI spam / interval. */
let updateCheckInFlight: Promise<void> | null = null;

function reserveClientOperation(allowDuringUpdate = false): () => void {
  if (!allowDuringUpdate && clientUpdateController?.applying) throw new Error("客户端正在准备安装更新，请等待更新完成后再操作。");
  clientOperations++;
  let released = false;
  return () => { if (!released) { released = true; clientOperations--; } };
}

async function withClientOperation<T>(operation: () => Promise<T>): Promise<T> {
  const release = reserveClientOperation();
  try { return await operation(); }
  finally { release(); }
}

async function initializeClientUpdate(): Promise<void> {
  const userDataPath = app.getPath("userData");
  const intent = config.clientUpdateIntent;
  if (intent?.phase === "installing" && process.argv.includes("--updated")) hideWindowForUpdateRestart = true;
  let recoveryFailure: string | undefined;
  let installerResultConfirmed = false;
  try {
    const result = JSON.parse(await fs.readFile(path.join(userDataPath, "client-update-result.json"), "utf8"));
    if (intent?.phase === "installing" && result.operationId === intent.commandId && typeof result.success === "boolean") {
      installerResultConfirmed = true;
      if (!result.success) recoveryFailure = String(result.message || "静默安装未完成，已尝试重新启动客户端。").slice(0, 1000);
    }
  } catch { /* no prior installer result */ }
  clientUpdateController = new ClientUpdateController({
    supported: app.isPackaged && (process.platform === "win32" || process.platform === "darwin"),
    currentVersion: agentAppVersion(), intent,
    awaitingInstallerResult: intent?.phase === "installing" && !installerResultConfirmed,
    ...(recoveryFailure ? { recoveryFailure } : {}),
    busy: () => isClientUpdateBusy({
      clientOperations,
      engineMaintenanceBusy: Boolean(engineMaintenanceInstance?.busy),
      busyEngines: engineMaintenanceInstance?.busyEngines() ?? busyCodingEngines(),
      // Keep these fields for diagnostics and backwards-compatible snapshots;
      // they are internal housekeeping and must not block a client install.
      codexMessageChains: codexMessageChains.size,
      codexReloadInFlight: Boolean(codexReloadInFlight),
      capabilityRefreshInFlight
    }),
    busyMessage: () => {
      const engines = engineMaintenanceInstance?.busyEngines() ?? busyCodingEngines();
      const reasons: string[] = [];
      if (clientOperations > 0) reasons.push(`本机操作 ${clientOperations} 项`);
      if (engineMaintenanceInstance?.busy) {
        const operation = engineMaintenanceInstance.operation;
        reasons.push(operation?.cliEngine
          ? `${operation.cliEngine} 引擎维护${operation.phase === "failed" ? "收尾" : ""}`
          : "编码引擎维护");
      }
      if (engines.length) reasons.push(`活跃引擎任务：${engines.join("、")}`);
      return reasons.length
        ? `更新包已下载，正在等待 ${reasons.join("；")} 结束后安装。`
        : undefined;
    },
    persist: async (next) => {
      const previous = config.clientUpdateIntent;
      if (next) config.clientUpdateIntent = next;
      else delete config.clientUpdateIntent;
      try { await saveConfig(); }
      catch (error) {
        if (previous) config.clientUpdateIntent = previous;
        else delete config.clientUpdateIntent;
        throw error;
      }
    },
    check: checkForAgentUpdate,
    prepare: async (installIntent) => {
      const update = clientUpdateController!.state;
      if (!pendingDownloadedUpdateFile || !pendingDownloadedVersion || !update.version
        || pendingDownloadedVersion !== update.version || !update.commandId) {
        throw new Error("未找到匹配版本的已下载更新包，请重新检查更新。");
      }
      if (process.platform !== "win32" && process.platform !== "darwin") throw new Error("当前平台不支持静默升级。");
      return prepareSilentClientUpdate({
        platform: process.platform,
        installerPath: pendingDownloadedUpdateFile,
        appPath: process.platform === "darwin" ? getDarwinAppBundlePath() : path.dirname(process.execPath),
        executablePath: process.execPath, userDataPath, currentPid: process.pid,
        currentVersion: agentAppVersion(), targetVersion: update.version, operationId: installIntent.commandId
      });
    },
    quit: () => {
      // The helper has acknowledged readiness; only now release the relay and current process.
      void prepareForUpdateQuit().then(() => {
        app.quit();
        setTimeout(() => app.exit(0), 5000).unref();
      }).catch(handleError);
    },
    notify: async (update) => {
      updateState({ clientUpdate: update });
      if (!clientUpdateController?.applying) scheduleDrainAllTurnQueues();
      await publish({ type: "host.client.update.status", eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(), update }, true);
    }
  });
  updateState({ clientUpdate: clientUpdateController.state });
  // Clear a previous installing intent before connecting; keep its visible outcome in memory.
  await clientUpdateController.tick();
  const recoveryStartedAt = Date.now();
  let polling = false;
  setInterval(() => {
    if (quitting || polling) return;
    polling = true;
    void (async () => {
      if (intent?.phase === "installing" && clientUpdateController?.state.status === "installing") {
        let confirmed = false;
        try {
          const result = JSON.parse(await fs.readFile(path.join(userDataPath, "client-update-result.json"), "utf8"));
          if (result.operationId === intent.commandId && typeof result.success === "boolean") {
            await clientUpdateController.confirmRestart({ success: result.success, message: String(result.message || "").slice(0, 1000) });
            confirmed = true;
          }
        } catch { /* helper has not published its result yet */ }
        if (!confirmed && Date.now() - recoveryStartedAt > 120_000) {
          await clientUpdateController.confirmRestart({ success: false, message: "客户端已重新启动，但未收到安装辅助进程的最终确认。请检查更新结果后再重试。" });
        }
      }
      if (clientUpdateController?.state.installWhenIdle && activeNativeCodexTurns.size) {
        const cleared = await reconcileStaleNativeCodexTurns();
        if (cleared > 0) await reconcileOrphanedActiveTasks().catch(() => undefined);
      }
      await clientUpdateController?.tick();
      if (!clientUpdateController?.applying) scheduleDrainAllTurnQueues();
    })().catch((error) => logWarn("客户端升级检查失败", String(error))).finally(() => { polling = false; });
  }, 2000).unref();
}

let clientHealthWriteInFlight = false;
async function writeClientUpdateHealth(): Promise<void> {
  if (quitting || clientHealthWriteInFlight || !app.isPackaged) return;
  clientHealthWriteInFlight = true;
  const destination = path.join(app.getPath("userData"), "client-update-health.json");
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ version: agentAppVersion(), pid: process.pid, updatedAt: Date.now() }), "utf8");
    await fs.rename(temporary, destination);
  } catch (error) {
    logWarn("升级启动心跳写入失败", error instanceof Error ? error.message : String(error));
  } finally { clientHealthWriteInFlight = false; }
}

/** Drop a stale pending installer so a newer feed version can download cleanly. */
async function clearPendingUpdaterCache(reason: string): Promise<void> {
  logInfo("清除本地更新缓存", reason);
  pendingDownloadedUpdateFile = null;
  pendingDownloadedVersion = null;
  try {
    const helper = (autoUpdater as unknown as {
      downloadedUpdateHelper?: { clear?: () => Promise<void> };
    }).downloadedUpdateHelper;
    if (helper?.clear) await helper.clear();
  } catch (error) {
    logWarn("清除更新缓存失败", error instanceof Error ? error.message : String(error));
  }
}

function compareSemverLike(left: string, right: string): number {
  const parse = (value: string): number[] => value
    .replace(/^v/i, "")
    .split(/[.-]/)
    .map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });
  const a = parse(left);
  const b = parse(right);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** True when the packaged app is still running from a mounted DMG (read-only, cannot self-update). */
function isRunningFromDmgOrReadOnlyVolume(): boolean {
  if (process.platform !== "darwin") return false;
  const exe = process.execPath || "";
  return exe.startsWith("/Volumes/") || exe.includes("/Volumes/");
}

/** Path to Foo.app for the running packaged binary. */
function getDarwinAppBundlePath(): string {
  // …/Foo.app/Contents/MacOS/<binary> → …/Foo.app
  return path.resolve(process.execPath, "..", "..", "..");
}

function registerUpdateListeners(): void {
  if (updateListenersRegistered) return;
  updateListenersRegistered = true;
  // Manual download from checkForAgentUpdate — avoids racing autoDownload + downloadUpdate().
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.autoRunAppAfterInstall = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.on("checking-for-update", () => {
    if (publicState.update.status === "downloading") return;
    updateState({ update: { status: "checking" } });
  });
  autoUpdater.on("update-available", (info) => {
    const version = String(info.version || "");
    // Same package already on disk — keep "ready", do not leave UI stuck on "available".
    if (
      version
      && pendingDownloadedVersion
      && compareSemverLike(version, pendingDownloadedVersion) === 0
      && pendingDownloadedUpdateFile
    ) {
      updateState({
        update: {
          status: "ready",
          version,
          message: process.platform === "darwin"
            ? "更新已下载。点击「重启更新」将替换应用并自动重新打开。"
            : "更新已在后台下载完成"
        }
      });
      return;
    }
    if (publicState.update.status === "downloading") return;
    updateState({
      update: {
        status: "available",
        version,
        message: "发现新版本，可手动升级。"
      }
    });
  });
  autoUpdater.on("update-not-available", () => updateState({ update: { status: "idle", message: "当前已是最新版本" } }));
  autoUpdater.on("download-progress", (progress) => {
    const percent = Math.max(0, Math.min(100, Math.round(Number(progress.percent) || 0)));
    const version = publicState.update.version;
    updateState({
      update: {
        status: "downloading",
        ...(version ? { version } : {}),
        progress: percent,
        message: version
          ? `正在下载 v${version}… ${percent}%`
          : `正在下载更新… ${percent}%`
      }
    });
  });
  autoUpdater.on("update-downloaded", (info) => {
    const downloadedFile = typeof (info as { downloadedFile?: string }).downloadedFile === "string"
      ? (info as { downloadedFile: string }).downloadedFile
      : null;
    if (downloadedFile) pendingDownloadedUpdateFile = downloadedFile;
    pendingDownloadedVersion = String(info.version || pendingDownloadedVersion || "");

    if (process.platform === "darwin" && isRunningFromDmgOrReadOnlyVolume()) {
      updateState({
        update: {
          status: "error",
          version: info.version,
          message: "当前从 DMG 直接运行，无法就地更新。请将「随码」拖入「应用程序」后再检查更新。"
        }
      });
      return;
    }

    updateState({
      update: {
        status: "ready",
        version: info.version,
        message: process.platform === "darwin"
          ? "更新已下载。点击「重启更新」将替换应用并自动重新打开。"
          : "更新已在后台下载完成"
      }
    });
  });
  autoUpdater.on("error", (error) => {
    // Do not clear flags mid-install; that re-enables tray-hide and races with quit.
    if (installingUpdate) {
      console.error("update install error:", error);
      return;
    }
    // A failed proxy attempt may still succeed through the direct transfer retry.
    // The check's final catch reports failure only after those alternatives finish.
    if (updateCheckInFlight) return;
    if (quitting) quitting = false;
    updateState({ update: { status: "error", message: error.message } });
  });
}

/** Tear down sockets/codex/UI before the updater replaces the app bundle. */
async function prepareForUpdateQuit(): Promise<void> {
  quitting = true;
  installingUpdate = true;
  reconnectBlockedReason = "updating";
  connectGeneration += 1;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pairingTimer) {
    clearTimeout(pairingTimer);
    pairingTimer = null;
  }
  for (const timer of activityFlushTimers.values()) clearTimeout(timer);
  activityFlushTimers.clear();
  activityOutputBuffers.clear();
  activityItemsByThread.clear();
  const updateSocket = socket;
  socket = null;
  safeDisposeSocket(updateSocket);
  await stopCodexAppServer({ intentional: true });
  try {
    if (tray) {
      tray.destroy();
      tray = null;
    }
  } catch {
    // ignore
  }
  try {
    if (windowRef && !windowRef.isDestroyed()) {
      windowRef.removeAllListeners("close");
      windowRef.destroy();
    }
  } catch {
    // ignore
  }
  windowRef = null;
}

async function installDownloadedUpdate(): Promise<void> {
  if (!clientUpdateController) throw new Error("客户端更新控制器尚未就绪。");
  await clientUpdateController.execute({ commandId: crypto.randomUUID(), action: "upgrade" });
  await clientUpdateController.tick();
}

function toElectronProxyRules(proxyUrl: string): string {
  const raw = String(proxyUrl || "").trim();
  if (!raw) return raw;
  try {
    const parsed = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`);
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    const hostPort = `${parsed.hostname}:${port}`;
    if (parsed.protocol.startsWith("socks")) return `socks5://${hostPort}`;
    return `http=${hostPort};https=${hostPort}`;
  } catch {
    return raw.replace(/^https?:\/\//i, "");
  }
}

async function applyLocalProxyToElectronSessions(mode: "auto" | "direct" = "auto"): Promise<void> {
  const targets = [session.defaultSession];
  try {
    targets.push(session.fromPartition("electron-updater"));
  } catch {
    // optional
  }
  if (windowRef && !windowRef.isDestroyed()) targets.push(windowRef.webContents.session);
  if (mode === "direct") {
    await Promise.all(targets.map((target) => target.setProxy({ mode: "direct" })));
    return;
  }
  const localProxy = await collectLocalProxyEnv();
  const proxyUrl = localProxy.HTTPS_PROXY || localProxy.HTTP_PROXY || localProxy.ALL_PROXY
    || localProxy.https_proxy || localProxy.http_proxy || localProxy.all_proxy;
  if (!proxyUrl) {
    // Reset a session left in direct/relay mode by a previous source attempt.
    await Promise.all(targets.map((target) => target.setProxy({ mode: "direct" })));
    return;
  }
  const bypass = [
    ...LOCAL_PROXY_BYPASS_RULES,
    localProxy.NO_PROXY,
    localProxy.no_proxy
  ]
    .filter(Boolean)
    .join(",");
  const proxyConfig = {
    proxyRules: toElectronProxyRules(proxyUrl),
    proxyBypassRules: bypass
  };
  await Promise.all(targets.map((target) => target.setProxy(proxyConfig)));
  // Keep Electron updater / fetch on proxy, but never route LAN/loopback through it.
  await applyProcessProxyEnv();
  logInfo("更新检查已启用本机代理", proxyConfig.proxyRules);
}

function restoreDailyClientUpdateNotice(): void {
  const version = config.dailyUpdateVersions?.client;
  if (!version || compareSemverLike(version, agentAppVersion()) <= 0
    || !["idle", "available"].includes(publicState.update.status)) return;
  updateState({ update: { status: "available", version,
    message: `上次检查发现新版本 v${version}，可手动升级；后台将按计划重新检查。` } });
}

async function checkForAgentUpdate(options: { download?: boolean } = {}): Promise<void> {
  if (clientUpdateController?.applying) return;
  if (updateCheckInFlight) {
    await updateCheckInFlight;
    if (options.download === false || pendingDownloadedUpdateFile) return;
    // An explicit upgrade arriving during a notice-only check still needs its download.
    return checkForAgentUpdate(options);
  }
  if (publicState.update.status === "downloading") return;
  if (options.download === false && ["ready", "waiting", "installing"].includes(publicState.update.status)) return;
  updateCheckInFlight = (async () => {
    if (!app.isPackaged) {
      updateState({ update: { status: "idle", message: "开发模式不检查更新" } });
      return;
    }
    if (!config.relayUrl || installingUpdate) return;
    registerUpdateListeners();
    const localVersion = agentAppVersion();
    updateState({ update: { status: "checking", message: `正在获取更新配置…（当前 v${localVersion}）` } });
    // Configuration has its own abortable deadline. Fetch once: switching artifact
    // sources must not repeat the same failed config request or change its routes.
    const remoteConfig = await refreshAgentUpdateNetwork(true);
    const sources = resolveUpdateSources(remoteConfig, config.relayUrl,
      typeof remoteConfig.engineUpdateBaseUrl === "string" && remoteConfig.engineUpdateBaseUrl.length > 0);
    if (!sources.length) throw new Error(`服务端未配置有效更新源（本地 v${localVersion}）`);
    const runCheck = async (source: (typeof sources)[number]) => {
      await applyLocalProxyToElectronSessions(source.mode);
      updateState({ update: { status: "checking", message: source.kind === "relay"
        ? `正在通过中转源检查更新…（当前 v${localVersion}）`
        : `正在检查更新…（当前 v${localVersion}，超时后自动尝试备用源）` } });
      autoUpdater.setFeedURL(boundedUpdateFeed(source.url));
      autoUpdater.requestHeaders = { "Cache-Control": "no-cache", Pragma: "no-cache" };
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = false;
      // The custom silent installer replaces the complete installation tree.
      // Differential downloads can inspect a stale/missing local package and
      // surface ENOENT for resources\\app.asar, so always fetch the full package.
      autoUpdater.disableDifferentialDownload = true;
      const checked = await autoUpdater.checkForUpdates();
      if (!checked?.updateInfo || !String(checked.updateInfo.version || "").trim()) {
        throw new Error("更新源未返回有效版本信息，请稍后重试。");
      }
      return checked;
    };

    let result: Awaited<ReturnType<typeof runCheck>> | undefined;
    let sourceIndex = 0;
    for (; sourceIndex < sources.length; sourceIndex++) {
      try {
        result = await runCheck(sources[sourceIndex]!);
        break;
      } catch (error) {
        if (sourceIndex + 1 >= sources.length) throw error;
        logWarn("更新检查失败，切换备用源", redactEngineUpdateOutput(error instanceof Error ? error.message : String(error)));
      }
    }
    if (!result) throw new Error("未能完成更新检查，请稍后重试。");

    const remoteVersion = String(result.updateInfo.version || "").trim();
    if (!result.isUpdateAvailable) {
      const comparison = compareSemverLike(remoteVersion, agentAppVersion());
      if (comparison > 0) {
        updateState({
          update: {
            status: "available",
            version: remoteVersion,
            message: `发现新版本 ${remoteVersion}（当前 ${localVersion}）。自动下载未就绪，请到 GitHub Releases 手动安装`
          }
        });
      } else {
        updateState({
          update: {
            status: "idle",
            version: remoteVersion,
            message: `当前已是最新（本地 ${localVersion}，源 ${remoteVersion}）`
          }
        });
      }
      return;
    }

    if (
      pendingDownloadedVersion
      && compareSemverLike(pendingDownloadedVersion, remoteVersion) === 0
      && pendingDownloadedUpdateFile
    ) {
      updateState({
        update: {
          status: "ready",
          version: remoteVersion,
          message: `更新已下载完成（v${remoteVersion}，当前 v${localVersion}）`
        }
      });
      return;
    }
    if (options.download === false) {
      updateState({ update: { status: "available", version: remoteVersion,
        message: `发现新版本 v${remoteVersion}（当前 v${localVersion}），可在客户端或 Web 端手动升级。` } });
      return;
    }
    if (pendingDownloadedVersion && compareSemverLike(remoteVersion, pendingDownloadedVersion) > 0) {
      await clearPendingUpdaterCache(`${pendingDownloadedVersion} ? ${remoteVersion}`);
      autoUpdater.disableDifferentialDownload = true;
    }
    updateState({
      update: {
        status: "available",
        version: remoteVersion,
        message: `Downloading v${remoteVersion} (current v${localVersion})?`
      }
    });
    const rememberDownloadedFile = (files: unknown, version: string): void => {
      const downloadedFile = Array.isArray(files) && typeof files[0] === "string" ? files[0] : null;
      if (!downloadedFile) throw new Error("Updater completed without returning the downloaded installer path");
      pendingDownloadedUpdateFile = downloadedFile;
      pendingDownloadedVersion = version;
    };
    try {
      rememberDownloadedFile(await autoUpdater.downloadUpdate(), remoteVersion);
      updateState({ update: {
        status: "ready", version: remoteVersion, progress: 100,
        message: `Update downloaded (v${remoteVersion}, current v${localVersion})`
      } });
    } catch (error) {
      if (installingUpdate) return;
      const fallbackSource = sources[sourceIndex + 1];
      if (!fallbackSource) throw error;
      logWarn("GitHub update download failed; trying the server relay", redactEngineUpdateOutput(error instanceof Error ? error.message : String(error)));
      await clearPendingUpdaterCache("primary update source download failed");
      const fallback = await runCheck(fallbackSource);
      if (!fallback.isUpdateAvailable) throw error;
      const fallbackVersion = String(fallback.updateInfo.version || remoteVersion).trim();
      autoUpdater.disableDifferentialDownload = true;
      rememberDownloadedFile(await autoUpdater.downloadUpdate(), fallbackVersion);
      updateState({ update: {
        status: "ready", version: fallbackVersion, progress: 100,
        message: `Update downloaded from the server relay (v${fallbackVersion}, current v${localVersion})`
      } });
    }
  })().catch((error) => {
    const detail = redactEngineUpdateOutput(error instanceof Error ? error.message : String(error));
    updateState({ update: { status: "error", message: `更新失败，可点击「检查更新」重试：${detail}` } });
    throw error;
  }).finally(() => {
    updateCheckInFlight = null;
  });
  return updateCheckInFlight;
}

async function recheckLocalEnvironment(): Promise<typeof publicState> {
  try {
    await applyLoginPathToProcess();
  } catch {
    // ignore
  }
  clearEngineBinaryCache();
  clearEngineLatestCache();
  clearCodexDebugModelsCache();
  const environment = await detectEnvironment();
  updateState({ environment, codexVersion: environment.codexVersion || publicState.codexVersion });
  await refreshAvailableEngines({ checkUpdates: true });
  const availableEngines = publicState.availableEngines;
  const ready = anyCodingEngineReady(environment, availableEngines);
  const paired = Boolean(config.hostId && config.encryptedAgentToken && config.encryptedSyncKey);
  const readyLabels = availableEngines
    .filter((item) => item.ready)
    .map((item) => `${item.engine}${item.version ? ` ${item.version}` : ""}`)
    .join(" · ");
  updateState({
    environment,
    availableEngines,
    engineCapabilities: publicState.engineCapabilities,
    environmentReady: true,
    agentVersion: agentAppVersion(),
    codexVersion: environment.codexVersion || publicState.codexVersion,
    status: statusForEngineAvailability({ environment, engines: availableEngines, paired }),
    detail: !ready
      ? "未检测到可用编码引擎。请安装 Codex / Claude Code / Grok Build / Cursor / Antigravity / Gemini CLI / Pi 任意一种后重试。"
      : `环境检测完成：${readyLabels || "就绪"}${paired ? "。主机引擎能力已同步到网页。" : "。"}${
        !environment.codexCompatible ? "（未安装 Codex 也可连接中继）" : ""
      }`
  });
  if (paired && socket?.readyState !== WebSocket.OPEN && ready) {
    void connect(true).catch(handleError);
  }
  if (socket?.readyState === WebSocket.OPEN) {
    try {
      await publishHostStatus();
    } catch {
      // ignore publish failures during local recheck
    }
  }
  return publicState;
}

async function uninstallEnvironment(target: CliEngine, locale: string = "zh-CN"): Promise<typeof publicState> {
  if (!["codex", "claude", "grok", "cursor", "antigravity", "pi", "gemini"].includes(target)) {
    throw new Error("未知的卸载目标");
  }
  const release = reserveClientOperation();
  let confirmed = false;
  try {
    const english = locale === "en";
    const labels: Record<CliEngine, string> = { codex: "Codex CLI", claude: "Claude Code", grok: "Grok Build", cursor: "Cursor Agent", antigravity: "Antigravity", gemini: "Gemini CLI", pi: "Pi" };
    const options: Electron.MessageBoxOptions = {
      type: "warning",
      title: english ? "Uninstall coding engine" : "卸载编码引擎",
      message: english ? `Uninstall ${labels[target]}?` : `确认卸载 ${labels[target]}？`,
      detail: english
        ? "Only a verified CLI installation will be removed. Native launch files go to the recycle bin; version caches remain. Configuration, credentials, history and project files will be kept. Running, queued or approval-pending tasks prevent removal. Unsupported sources require manual removal."
        : "仅卸载已验证归属的 CLI。原生启动文件移入系统回收站，保留版本缓存。保留配置、登录凭据、历史记录和项目文件。有运行、排队或待审批任务时不能卸载；不支持的安装来源需手动处理。",
      buttons: english ? ["Cancel", "Uninstall CLI"] : ["取消", "卸载 CLI"],
      defaultId: 0, cancelId: 0, noLink: true
    };
    const result = isWindowAlive()
      ? await dialog.showMessageBox(windowRef!, options)
      : await dialog.showMessageBox(options);
    if (result.response !== 1) return publicState;
    confirmed = true;
    await getEngineMaintenance().execute({
      type: "host.engine.uninstall", commandId: crypto.randomUUID(), cliEngine: target, confirmed: true
    });
    return await recheckLocalEnvironment();
  } catch (error) {
    handleError(error);
    throw error;
  } finally {
    if (confirmed) scheduleDrainAllTurnQueues();
    release();
  }
}

function registerIpc(): void {
  ipcMain.handle("agent:get-state", () => publicState);
  ipcMain.handle("agent:set-relay-url", async (_event, relayUrl: string) => {
    const normalized = relayUrl.trim().replace(/\/$/, "");
    if (!/^https?:\/\//.test(normalized)) throw new Error("中继地址必须以 http:// 或 https:// 开头");
    config.relayUrl = normalized;
    configureEngineUpdateNetwork({ relayUrl: normalized });
    await saveConfig();
    const paired = Boolean(config.hostId && config.encryptedAgentToken && config.encryptedSyncKey);
    updateState({ relayUrl: normalized, status: paired ? "offline" : "waiting_pairing", detail: paired ? "中继地址已更新，请重新连接。" : "中继地址已保存，正在等待配对连接。" });
    void checkForAgentUpdate().catch((error) => updateState({ update: { status: "error", message: error.message } }));
    return publicState;
  });
  ipcMain.handle("agent:set-display-name", async (_event, displayName: string) => {
    const normalized = String(displayName ?? "").trim().slice(0, 64);
    if (!normalized) throw new Error("客户端名称不能为空");
    config.displayName = normalized;
    await saveConfig();
    updateState({ displayName: normalized, detail: `客户端名称已更新为“${normalized}”。` });
    // Update DB + other browsers via unencrypted meta (avoids host.status rename loops).
    publishAgentMeta({ name: normalized });
    if (socket?.readyState === WebSocket.OPEN) await publishHostStatus();
    return publicState;
  });
  ipcMain.handle("agent:start-pairing", () => startPairing());
  ipcMain.handle("agent:add-workspace", () => addWorkspace());
  ipcMain.handle("agent:remove-workspace", async (_event, id: string) => {
    config.workspaces = config.workspaces.filter((workspace) => workspace.id !== id);
    if (config.workspaceBookmarks?.[id]) {
      delete config.workspaceBookmarks[id];
    }
    await saveConfig();
    updateState({ workspaces: config.workspaces });
    await publishHostStatus();
    return publicState;
  });
  // Do not await connect — hung TCP must never freeze the agent UI/IPC.
  ipcMain.handle("agent:reconnect", async () => {
    logInfo("用户触发重新连接");
    updateState({ status: "connecting", detail: "正在重新连接加密中继…" });
    void connect(true).catch(handleError);
    return publicState;
  });
  ipcMain.handle("agent:get-logs", async () => agentLogs.slice());
  ipcMain.handle("agent:clear-logs", async () => {
    agentLogs.length = 0;
    logInfo("用户清空了内存日志（磁盘 agent.log 仍保留历史）");
    return agentLogs.slice();
  });
  ipcMain.handle("agent:open-log-file", async () => {
    if (!agentLogFilePath) throw new Error("日志文件尚未初始化");
    try {
      await fs.mkdir(path.dirname(agentLogFilePath), { recursive: true });
      await fs.appendFile(agentLogFilePath, "", "utf8");
    } catch {
      // ignore create failures — still try open
    }
    const result = await shell.openPath(agentLogFilePath);
    if (result) {
      // openPath returns empty string on success; non-empty is error message
      await shell.showItemInFolder(agentLogFilePath);
    }
    logInfo("已打开日志文件", agentLogFilePath);
    return { path: agentLogFilePath };
  });
  ipcMain.handle("agent:check-environment", async () => withClientOperation(recheckLocalEnvironment));
  ipcMain.handle("agent:uninstall-environment", async (_event, target: CliEngine, locale?: string) => uninstallEnvironment(target, locale));
  ipcMain.handle("agent:install-environment", async (_event, target: "node" | "codex" | "claude" | "grok" | "cursor" | "antigravity" | "pi" | "gemini") => {
    if (target !== "node" && target !== "codex" && target !== "claude" && target !== "grok" && target !== "cursor" && target !== "antigravity" && target !== "pi" && target !== "gemini") {
      throw new Error("未知的安装目标");
    }
    const release = reserveClientOperation();
    try {
      await installEnvironment(target);
      // Re-detect after install window is launched (user may finish later; still refresh now for partial hits).
      try {
        await applyLoginPathToProcess();
        const environment = await detectEnvironment();
        const availableEngines = await detectAvailableEngines({
          codexReady: environment.codexCompatible,
          codexVersion: environment.codexVersion || "unknown"
        }).then((engines) => enrichEnginesWithLatestVersions(engines).catch(() => engines));
        updateState({ environment, availableEngines, codexVersion: environment.codexVersion || publicState.codexVersion });
      } catch {
        // optional
      }
    } catch (error) {
      handleError(error);
      throw error;
    } finally {
      release();
    }
    return publicState;
  });
  ipcMain.handle("agent:update-environment", async (_event, target: "codex" | "claude" | "grok" | "cursor" | "antigravity" | "pi" | "gemini") => {
    if (target !== "codex" && target !== "claude" && target !== "grok" && target !== "cursor" && target !== "antigravity" && target !== "pi" && target !== "gemini") {
      throw new Error("未知的升级目标");
    }
    const release = reserveClientOperation();
    try {
      await getEngineMaintenance().execute({
        type: "host.engine.update",
        commandId: crypto.randomUUID(),
        cliEngine: target
      });
      scheduleDrainAllTurnQueues();
      return await recheckLocalEnvironment();
    } catch (error) {
      handleError(error);
      throw error;
    } finally {
      release();
    }
  });
  ipcMain.handle("agent:check-update", async () => {
    if (clientUpdateController) await clientUpdateController.execute({ commandId: crypto.randomUUID(), action: "check" });
    return publicState;
  });
  ipcMain.handle("agent:install-update", async () => {
    try {
      await installDownloadedUpdate();
    } catch (error) {
      installingUpdate = false;
      quitting = false;
      const message = error instanceof Error ? error.message : String(error);
      updateState({ update: { status: "error", message: `安装更新失败：${message}` } });
    }
    return publicState;
  });
  ipcMain.handle("agent:relay-task", async (_event, threadId: string) => {
    const release = reserveClientOperation();
    try {
      await relayTaskToCli(threadId);
      updateState({ detail: `已打开任务接力终端：${threadId.slice(0, 8)}…` });
    } catch (error) {
      handleError(error);
      throw error;
    } finally {
      release();
    }
    // After handoff, re-import CLI sessions a bit later so local work can appear on web sync.
    setTimeout(() => {
      void importLocalCliSessions(taskStore, DEFAULT_SYNC_LIMIT, workspaceAllowRoots())
        .then(async (imported) => {
          await pruneImportedCliSessions(imported);
          await publishRecentMultiCliSnapshots(DEFAULT_SYNC_LIMIT);
        })
        .catch(() => undefined);
    }, 15_000);
    return publicState;
  });
  ipcMain.handle("agent:refresh-tasks", async () => {
    const release = reserveClientOperation();
    try {
      await refreshLocalTasks();
      // Also push multi-CLI tasks to the web when the agent window refreshes.
      try {
        await publishRecentMultiCliSnapshots(DEFAULT_SYNC_LIMIT);
      } catch {
        // ignore
      }
      return publicState;
    } finally { release(); }
  });
  ipcMain.handle("agent:select-activity", async (_event, threadId: string) => {
    const id = String(threadId || "");
    if (!id || !publicState.activities.some((item) => item.threadId === id)) return publicState;
    syncActivitiesState(publicState.activities, id);
    return publicState;
  });
  ipcMain.handle("agent:refresh-engines", async () => {
    await withClientOperation(() => refreshAvailableEngines());
    return publicState;
  });
  ipcMain.handle("agent:window-minimize", () => {
    windowRef?.minimize();
  });
  ipcMain.handle("agent:window-close", () => {
    // Match tray behavior: hide instead of quitting unless already exiting.
    if (quitting || installingUpdate) {
      windowRef?.close();
      return;
    }
    windowRef?.hide();
  });
  ipcMain.handle("agent:open-feedback", async () => {
    await shell.openExternal("https://github.com/demonrain/anytimevibe/issues");
  });
  ipcMain.handle("agent:open-repo", async () => {
    await shell.openExternal("https://github.com/demonrain/anytimevibe");
  });
}

// Windows taskbar title/icon rely on AppUserModelID + embedded exe resources.
if (process.platform === "win32") {
  app.setAppUserModelId("com.anytimevibe.agent");
}

// One running agent per userData directory. A second launch focuses the existing window
// (including when it is only in the tray) instead of starting another process.
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on("second-instance", () => {
    showWindow();
  });
}

// Keep the tray agent alive: a CONNECTING WebSocket abort used to surface as an
// uncaught main-process exception and leave the UI unable to reopen.
process.on("uncaughtException", (error) => {
  if (isBenignWsAbortError(error)) {
    try {
      logWarn("忽略预期的 WebSocket 中止", error.message);
    } catch {
      // logging may not be ready yet
    }
    return;
  }
  try {
    logError("未捕获异常（主进程继续运行）", error);
  } catch {
    console.error("[uncaughtException]", error);
  }
});
process.on("unhandledRejection", (reason) => {
  if (isBenignWsAbortError(reason)) return;
  try {
    logError("未处理的 Promise 拒绝", reason instanceof Error ? reason : String(reason));
  } catch {
    console.error("[unhandledRejection]", reason);
  }
});

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return;
  await loadConfig();
  // Apply Clash/system proxy BEFORE env detect / Cursor model list —
  // Cursor catalogs models by egress IP (China → kimi/glm; proxy → gpt/opus).
  try {
    await applyProcessProxyEnv();
  } catch (error) {
    console.warn("[proxy] applyProcessProxyEnv failed:", error);
  }
  await taskStore.load(app.getPath("userData"));
  await loadTurnQueue(app.getPath("userData"));
  try {
    await reconcileOrphanedActiveTasks();
  } catch {
    // ignore
  }
  await loadDeletedThreads(app.getPath("userData"));
  await initAgentLogFile(app.getPath("userData"));
  updateState({ cliEngine: taskStore.getDefaultEngine(), agentVersion: agentAppVersion() });
  await initializeClientUpdate();
  restoreDailyClientUpdateNotice();
  registerIpc();
  if (process.platform === "darwin") {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: "appMenu" }]));
  } else {
    Menu.setApplicationMenu(null);
  }
  app.setLoginItemSettings({ openAtLogin: true });
  tray = new Tray(loadTrayIcon());
  tray.setToolTip("随码");
  tray.on("double-click", showWindow);
  tray.on("click", () => {
    if (process.platform === "win32") showWindow();
  });
  createWindow();
  if (hideWindowForUpdateRestart && process.platform === "darwin") app.dock?.hide();
  setInterval(() => void publishActiveTurnHeartbeats(), 15_000).unref();
  startEngineCredentialAndCatalogWatch();
  // Persist successes across restarts. A short tick also catches up after sleep/offline periods.
  const dailyUpdates = new DailyUpdateCheck({
    now: Date.now,
    allowed: () => Boolean(config.relayUrl && publicState.environmentReady
      && !quitting && !installingUpdate && !clientUpdateController?.applying && !engineMaintenanceInstance?.busy),
    lastChecked: config.dailyUpdateChecks ?? {},
    checks: () => ({
      client: async () => {
        if (!app.isPackaged || updateCheckInFlight || ["downloading", "ready", "waiting", "installing"].includes(publicState.update.status)) return false;
        await checkForAgentUpdate({ download: false });
      },
      ...Object.fromEntries(publicState.availableEngines.filter((item) => item.ready).map((item) => [
        `engine:${item.engine}`, () => checkInstalledEngineUpdates(item.engine)
      ]))
    }),
    save: async (state) => {
      config.dailyUpdateChecks = state;
      config.dailyUpdateVersions = {
        ...config.dailyUpdateVersions,
        ...(publicState.update.version ? { client: publicState.update.version } : {}),
        engines: Object.fromEntries(publicState.availableEngines.flatMap((item) => item.latestVersion ? [[item.engine, item.latestVersion]] : []))
      };
      await saveConfig();
    }
  });
  setInterval(() => void dailyUpdates.tick(), 15 * 60 * 1000).unref();

  const paired = Boolean(config.hostId && config.encryptedAgentToken && config.encryptedSyncKey);
  updateState({
    status: !config.relayUrl
      ? "unconfigured"
      : config.pairing
        ? "pairing"
        : paired
          ? "offline"
          : "waiting_pairing",
    detail: !config.relayUrl
      ? "请先配置中继地址。"
      : config.pairing
        ? "等待 Web 端确认配对。"
        : paired
          ? "正在连接中继…"
          : "等待配对连接。"
  });
  if (config.pairing) schedulePairingPoll();
  // Connect immediately when paired — never wait on Codex/env probes (those can hang PATH shells).
  // Any supported coding engine is enough; missing Codex must not prevent relay.
  if (config.hostId) void connect().catch(handleError);
  await writeClientUpdateHealth();
  setInterval(() => void writeClientUpdateHealth(), 5000).unref();
  // Background env detect (Codex optional; failures must not block relay).
  void (async () => {
    // Version probes (especially hidden `claude --version`) can hang past their own
    // timers on Windows. Lift the boot mask on a budget so the window stays usable.
    const bootUnblock = setTimeout(() => {
      if (publicState.environmentReady) return;
      logWarn("启动环境检测超过 10 秒，先结束加载遮罩");
      updateState({
        environmentReady: true,
        agentVersion: agentAppVersion(),
        detail: publicState.status === "online"
          ? publicState.detail
          : "环境检测仍在后台进行，界面已先打开。"
      });
    }, 10_000);
    try {
      logInfo("开始检测本机编码环境");
      await applyLoginPathToProcessBounded();
      const environment = await detectEnvironment();
      updateState({ environment, codexVersion: environment.codexVersion || codexVersion });
      await refreshAvailableEngines().catch(() => undefined);
      const availableEngines = publicState.availableEngines;
      const ready = anyCodingEngineReady(environment, availableEngines);
      const readyLabels = availableEngines
        .filter((item) => item.ready)
        .map((item) => `${item.engine}${item.version ? ` ${item.version}` : ""}`)
        .join(" · ");
      updateState({
        environment,
        availableEngines,
        engineCapabilities: publicState.engineCapabilities,
        environmentReady: true,
        agentVersion: agentAppVersion(),
        codexVersion: environment.codexVersion || codexVersion,
        // Do not overwrite online/connecting with incompatible when engines not yet found on PATH.
        ...(publicState.status === "online" || publicState.status === "connecting"
          ? {}
          : { status: statusForEngineAvailability({ environment, engines: availableEngines }) }),
        detail: publicState.status === "online"
          ? publicState.detail
          : ready
            ? (environment.codexCompatible
              ? `环境已就绪（${readyLabels || "Codex"}），正在连接中继。`
              : `环境已就绪（${readyLabels}），正在连接中继（无需 Codex）。`)
            : "正在连接中继…安装任意编码引擎后即可下发任务。"
      });
      if (environment.codexCompatible) {
        void ensureCodex().then(() => refreshLocalTasks()).catch(() => undefined);
      }
      if (socket?.readyState === WebSocket.OPEN) {
        void publishHostStatus().catch(() => undefined);
      }
      logInfo("本机编码环境检测完成", readyLabels || "无可用引擎");
    } catch (error) {
      // Env probe failures must never force offline/incompatible over a live socket.
      logWarn("启动环境检测失败", error instanceof Error ? error.message : String(error));
      updateState({ environmentReady: true, agentVersion: agentAppVersion() });
    } finally {
      clearTimeout(bootUnblock);
      void dailyUpdates.tick();
    }
  })();
});

app.on("window-all-closed", () => undefined);
app.on("before-quit", (event) => {
  quitting = true;
  for (const stop of macBookmarkStoppers.splice(0)) {
    try { stop(); } catch { /* ignore */ }
  }
  stopEngineConfigWatch?.();
  stopEngineConfigWatch = null;
  if (installingUpdate) {
    // prepareForUpdateQuit already cleaned resources; avoid double-kill races.
    return;
  }
  reconnectTimer && clearTimeout(reconnectTimer);
  pairingTimer && clearTimeout(pairingTimer);
  const closingSocket = socket;
  socket = null;
  safeDisposeSocket(closingSocket);
  if (codex || codexStartInFlight || codexStopInFlight || codexQuitInFlight) {
    // Electron does not await an async event handler: explicitly defer quitting
    // until taskkill/process-group termination has finished.
    event.preventDefault();
    if (!codexQuitInFlight) {
      codexQuitInFlight = stopCodexAppServer({ intentional: true }).finally(() => {
        codexQuitInFlight = null;
        app.quit();
      });
    }
  }
});
