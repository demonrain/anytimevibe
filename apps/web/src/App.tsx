import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  isValidElement,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  type TouchEvent as ReactTouchEvent
} from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  base64ToBytes,
  CLI_ENGINES,
  clientCommandSchema,
  createEnvelope,
  decryptPayload,
  derivePairingKey,
  generatePairingKeyPair,
  importAesKey,
  isInProgressTaskStatus as isInProgressTaskStatusShared,
  isTaskStale,
  isRelayControlMessage,
  mergeContextUsage,
  openEnvelope,
  parseAgentEventCompat,
  parseEncryptedEnvelope,
  pairingClaimResponseSchema,
  randomUuid,
  resolveContextUsageTotals,
  SerialPromiseQueue,
  TRANSCRIPT_HISTORY_PAGE_SIZE,
  type AgentEvent,
  type CliEngine,
  type CliEngineInfo,
  type ClientCommand,
  type ClientUpdateState,
  type ContextUsage,
  type EncryptedEnvelope,
  type EngineCapability,
  type EngineManagement,
  type EngineModelOption,
  type EngineQuota,
  type PairingPublicInfo,
  type PermissionMode,
  type ReasoningEffort,
  type RunInfo,
  type Workspace,
  PRODUCT_VERSION
} from "@anytimevibe/protocol";
import { api, isApiConnectionError, retryApiRequest, websocketUrl } from "./api";
import { useI18n } from "./i18n/I18nProvider";
import { TaskDirectoryPicker } from "./TaskDirectoryPicker";
import { MermaidDiagram, normalizeAssistantMarkdown } from "./markdown-display";
import { RevealName, RevealProvider, remarkLocalPaths, pathFromLink } from "./file-reveal";
import { FileCitationCard, fileCitationFromHref } from "./file-citation";
import { copyText } from "./clipboard";
import { buildSyncReplayUrl, startLiveSync } from "./sync-replay";
import {
  ClientUpdateNotice,
  clientUpdateAvailable,
  clientUpdateButtonClassName,
  shouldRecommendManualClientInstall
} from "./ClientUpdateNotice";
import {
  ClientUpdatePanel,
  clientUpdateActions,
  clientUpdateCommandCanSend,
  clientUpdateIsActive,
  clientUpdateStatusLabel,
  reconcileClientUpdateRequest,
  type ClientUpdateAction,
  type ClientUpdateRequest
} from "./ClientUpdatePanel";
import {
  normalizePermissionMode,
  normalizeReplyDetail,
  REPLY_DETAIL_STORAGE_KEY,
  type ReplyDetail
} from "./i18n/locales";
import { getHostKey, removeHostKey, saveHostKey } from "./key-store";
import { syncPushSubscription } from "./push";

/**
 * Subscription quota query is temporarily disabled:
 * - CLI usage probes (e.g. `claude -p /usage`) can create real remote task records
 * - returned numbers are often session-cost only, not plan remaining
 * Flip to true when a reliable per-engine quota API is ready.
 */
const QUOTA_QUERY_ENABLED = false;

type Health = {
  ok: boolean;
  needsSetup: boolean;
  registrationEnabled: boolean;
  vapidPublicKey: string | null;
  clientDownloads: { windows: string | null; mac: string | null };
  /** Latest published desktop agent version (from GitHub / env); soft update only. */
  latestClientVersion?: string | null;
};
type User = { id: string; username: string; isAdmin?: boolean };
type Host = {
  id: string;
  name: string;
  platform: string;
  codexVersion: string;
  lastSeenAt: string | null;
  online: boolean;
};

const HOST_ORDER_STORAGE_KEY = "host-order";

function loadHostOrder(): string[] {
  try {
    const raw = localStorage.getItem(HOST_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function saveHostOrder(order: string[]): void {
  try {
    localStorage.setItem(HOST_ORDER_STORAGE_KEY, JSON.stringify(order));
  } catch {
    // ignore quota / private mode
  }
}

function mergeHostOrder(order: string[], hostIds: string[]): string[] {
  const known = new Set(hostIds);
  const next = order.filter((id) => known.has(id));
  for (const id of hostIds) {
    if (!next.includes(id)) next.push(id);
  }
  return next;
}

function sortHostsByOrder(hosts: Host[], order: string[]): Host[] {
  if (!order.length) return hosts;
  const index = new Map(order.map((id, position) => [id, position]));
  return [...hosts].sort((left, right) => {
    const leftIndex = index.get(left.id);
    const rightIndex = index.get(right.id);
    if (leftIndex === undefined && rightIndex === undefined) return left.name.localeCompare(right.name);
    if (leftIndex === undefined) return 1;
    if (rightIndex === undefined) return -1;
    return leftIndex - rightIndex;
  });
}

function moveHostInOrder(order: string[], fromId: string, beforeId: string): string[] {
  if (fromId === beforeId) return order;
  const without = order.filter((id) => id !== fromId);
  const targetIndex = without.indexOf(beforeId);
  if (targetIndex < 0) return [...without, fromId];
  const next = [...without];
  next.splice(targetIndex, 0, fromId);
  return next;
}

function shiftHostInOrder(order: string[], hostId: string, direction: -1 | 1): string[] {
  const index = order.indexOf(hostId);
  if (index < 0) return order;
  const target = index + direction;
  if (target < 0 || target >= order.length) return order;
  const next = [...order];
  const currentId = next[index];
  const swapId = next[target];
  if (!currentId || !swapId) return order;
  next[index] = swapId;
  next[target] = currentId;
  return next;
}
type Approval = Extract<AgentEvent, { type: "approval.requested" }>;
type QueuedTurnItem = { commandId: string; prompt: string };

type Task = {
  threadId: string;
  title: string;
  cwd: string;
  gitBranch?: string;
  status: string;
  updatedAt: number;
  activeTurnId?: string;
  lastProgressAt?: number;
  diff: string;
  messages: Array<{ id: string; role: "user" | "assistant" | "system"; text: string }>;
  approvals: Approval[];
  cliEngine?: CliEngine;
  /** Native Claude/Grok session id when known — used to hide import duplicates. */
  providerSessionId?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  /** Cursor: extended-thinking variant active for this thread. */
  thinking?: boolean;
  /** Codex: priority (fast) service tier active for this thread. */
  fast?: boolean;
  /** Last effective coding-engine runtime configuration. */
  runInfo?: RunInfo;
  contextUsage?: ContextUsage;
  /** Provider session cumulative consumption (Codex total_token_usage). */
  sessionContextUsage?: ContextUsage | undefined;
  /** Current-turn token consumption when reported separately from session cumulative. */
  turnContextUsage?: ContextUsage | undefined;
  /** Follow-up prompts waiting on the agent (not yet started). */
  queuedTurns?: QueuedTurnItem[];
  /** Agent index has turns older than the current in-memory tip. */
  hasOlderMessages?: boolean;
  /** Total messages known to the agent (may exceed local `messages.length`). */
  messageTotal?: number;
  /** True while a thread.history.request is in flight. */
  historyLoading?: boolean;
};

function capabilityForEngine(
  capabilities: EngineCapability[] | undefined,
  engine: CliEngine
): EngineCapability | undefined {
  return capabilities?.find((item) => item.engine === engine);
}

/**
 * Picker value. Cursor slugs drop effort/fast suffixes.
 * Pi ids are `provider/model` and must stay intact — spacing or a trailing
 * `-high` is part of the id Pi accepts, not a Cursor effort suffix.
 */
function pickerModelId(engine: CliEngine, modelId?: string): string {
  const raw = (modelId || "").trim();
  if (!raw) return "";
  const withoutWire = (raw.split("[")[0] || raw).trim();
  if (engine === "pi" || engine === "gemini") return withoutWire;
  return cursorModelBaseId(withoutWire) || withoutWire;
}

/** Strip wire params (`id[fast=…]`) / effort-fast slugs → family id for the picker. */
function cursorModelBaseId(modelId?: string): string {
  let raw = (modelId || "").trim();
  if (!raw) return "";
  raw = (raw.split("[")[0] || raw).trim();
  if (/^auto$/i.test(raw)) return "auto";
  // Legacy humanized display strings (e.g. "Cursor Grok 4.5 High") — drop trailing effort word,
  // lowercase + hyphenate so they collapse back to a family id.
  if (/\s/.test(raw)) {
    raw = raw
      .replace(/\s+(fast)$/i, "")
      .replace(/\s+(none|low|medium|high|xhigh|extra[- ]?high|max)$/i, "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "-");
  }
  // Live slugs: composer-2.5-fast / cursor-grok-4.5-high-fast → family id
  if (/-fast$/i.test(raw)) raw = raw.slice(0, -5);
  raw = raw.replace(/-(?:thinking-)?(?:none|low|medium|high|xhigh|extra-high|max)$/i, "");
  return raw;
}

/** Match a stored/legacy model value to a known catalog family (by id or label). */
function resolveCursorModelFamily(
  models: EngineModelOption[],
  rawModel?: string
): EngineModelOption | undefined {
  if (!rawModel) return undefined;
  const base = cursorModelBaseId(rawModel);
  const byId = models.find((item) => item.id === base);
  if (byId) return byId;
  // Fallback: match by label (handles legacy humanized values like "Cursor Grok 4.5 High").
  const wanted = base.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return models.find((item) => item.label.replace(/[^a-z0-9]/gi, "").toLowerCase() === wanted);
}

/** Prefer host-reported models; always include the task's current model if missing. */
function modelOptionsFromHost(
  capabilities: EngineCapability[] | undefined,
  engine: CliEngine,
  currentModel?: string
): EngineModelOption[] {
  const cap = capabilityForEngine(capabilities, engine);
  const models = [...(cap?.models ?? [])];
  const seen = new Set(models.map((item) => item.id));
  // Never inject wire forms like `cursor-grok-4.5[fast=false]` as a fake first option.
  const base = pickerModelId(engine, currentModel);
  if (base && !seen.has(base)) {
    // If the stored value maps to a known family (by id or legacy label), don't inject a dup.
    const known = resolveCursorModelFamily(cap?.models ?? [], currentModel);
    if (!known) {
      models.unshift({ id: base, label: base });
    }
  }
  return models;
}

function GeminiModelCatalogNotice({ capability }: { capability: EngineCapability | undefined }) {
  const { t } = useI18n();
  if (capability?.engine !== "gemini" || capability.modelCatalogSource === "cli") return null;
  return <p className="model-catalog-notice" role="status">{t(capability.modelCatalogSource === "config"
    ? "geminiModelCatalogConfiguredOnly" : "geminiModelCatalogUnavailable")}</p>;
}

function engineVersionCheckFresh(info: CliEngineInfo | undefined): boolean {
  const checkedAt = info?.versionCheck?.checkedAt;
  const now = Date.now();
  return info?.versionCheck?.status === "ok" && checkedAt !== undefined && checkedAt <= now && now - checkedAt < 24 * 60 * 60 * 1000;
}

function EngineVersionCheckNotice({ info }: { info: CliEngineInfo | undefined }) {
  const { t, locale } = useI18n();
  if (!info?.ready) return null;
  const check = info.versionCheck;
  const time = (value: number) => new Date(value).toLocaleString(locale, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  return <p className={`engine-version-check ${check?.status === "error" ? "failed" : ""}`} role="status">
    {!check ? t("engineCheckUnknown") : <>
      {check.status === "error" ? t("engineCheckFailed") : engineVersionCheckFresh(info) ? t("engineCheckSucceeded") : t("engineCheckStale")}
      {` · ${t("engineCheckAttempted")}: ${time(check.attemptedAt)}`}
      {check.checkedAt !== undefined && ` · ${t("engineCheckLastSuccess")}: ${time(check.checkedAt)}`}
    </>}
  </p>;
}

function usesPerModelEffort(engine: CliEngine): boolean {
  // Cursor / Antigravity / Grok / Codex expose per-model effort lists.
  // Claude keeps a shared engine-level effort dropdown.
  return engine === "cursor" || engine === "antigravity" || engine === "grok" || engine === "codex" || engine === "pi" || engine === "gemini";
}

function effortOptionsFromHost(
  capabilities: EngineCapability[] | undefined,
  engine: CliEngine,
  currentEffort?: ReasoningEffort,
  modelId?: string,
  thinking?: boolean
): ReasoningEffort[] {
  const cap = capabilityForEngine(capabilities, engine);
  const baseId = pickerModelId(engine, modelId);
  const modelMeta = baseId
    ? cap?.models.find((item) => item.id === baseId)
    : undefined;
  // Cursor / Antigravity / Grok / Codex: per-model effort. Models without a list → no dropdown.
  if (usesPerModelEffort(engine)) {
    // Cursor thinking has its own effort set (differs from non-thinking).
    const perModel = engine === "cursor" && thinking && modelMeta?.thinkingEfforts?.length
      ? modelMeta.thinkingEfforts
      : modelMeta?.reasoningEfforts;
    if (perModel?.length) {
      const base = [...perModel];
      if (currentEffort && !base.includes(currentEffort)) base.unshift(currentEffort);
      return base;
    }
    return [];
  }
  const base = cap?.reasoningEfforts?.length
    ? [...cap.reasoningEfforts]
    : engine === "claude"
      ? (["low", "medium", "high", "xhigh", "max"] as ReasoningEffort[])
        : engine === "grok"
          ? (["low", "medium", "high", "xhigh"] as ReasoningEffort[])
          : (["low", "medium", "high", "xhigh", "max"] as ReasoningEffort[]);
  if (currentEffort && !base.includes(currentEffort)) base.unshift(currentEffort);
  return base;
}

function modelOptionMeta(
  capabilities: EngineCapability[] | undefined,
  engine: CliEngine,
  modelId?: string
): EngineModelOption | undefined {
  const baseId = pickerModelId(engine, modelId);
  if (!baseId) return undefined;
  return capabilityForEngine(capabilities, engine)?.models.find((item) => item.id === baseId);
}

/** Cursor: does the selected model base expose an extended-thinking variant? */
function modelSupportsThinking(
  capabilities: EngineCapability[] | undefined,
  engine: CliEngine,
  modelId?: string
): boolean {
  if (engine !== "cursor") return false;
  return Boolean(modelOptionMeta(capabilities, engine, modelId)?.supportsThinking);
}

/**
 * Encode Cursor Fast for the wire as legacy `base[fast=…]`.
 * Agent always rewrites to CLI slugs (`gpt-5.6-sol-medium-fast`) before spawn.
 */
function composeCursorModelId(baseModel: string, fast: boolean | undefined, supportsFast: boolean): string {
  const base = (baseModel || "composer-2.5").split("[")[0]!.trim() || "composer-2.5";
  if (!supportsFast || fast === undefined) return base;
  return `${base}[fast=${fast ? "true" : "false"}]`;
}

function parseFastFromModelId(modelId?: string): boolean | undefined {
  if (!modelId) return undefined;
  if (modelId.includes("[")) {
    const m = modelId.match(/\[([^\]]+)\]/);
    const body = m?.[1];
    if (!body) return undefined;
    for (const part of body.split(",")) {
      const [k, v] = part.split("=").map((s) => s.trim());
      if (k === "fast") return v === "true" || v === "1";
    }
    return undefined;
  }
  // Live slug: gpt-5.6-sol-medium-fast
  if (/-fast$/i.test(modelId)) return true;
  return undefined;
}

function draftStorageKey(threadId: string): string {
  return `task-draft:${threadId}`;
}

function loadTaskDraft(threadId: string): string {
  try {
    return sessionStorage.getItem(draftStorageKey(threadId)) ?? "";
  } catch {
    return "";
  }
}

function saveTaskDraft(threadId: string, text: string): void {
  try {
    if (!text.trim()) sessionStorage.removeItem(draftStorageKey(threadId));
    else sessionStorage.setItem(draftStorageKey(threadId), text);
  } catch {
    // ignore quota / private mode
  }
}

/** Per-task model / reasoning prefs so the UI survives refresh before the next host snapshot. */
function taskPrefsKey(threadId: string): string {
  return `task-prefs:${threadId}`;
}

type TaskUiPrefs = { model?: string; reasoningEffort?: ReasoningEffort; fast?: boolean; thinking?: boolean };

function loadTaskUiPrefs(threadId: string): TaskUiPrefs {
  try {
    const raw = localStorage.getItem(taskPrefsKey(threadId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as TaskUiPrefs;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveTaskUiPrefs(threadId: string, prefs: Omit<TaskUiPrefs, "reasoningEffort"> & { reasoningEffort?: ReasoningEffort | null }): void {
  try {
    const current = loadTaskUiPrefs(threadId);
    const next: TaskUiPrefs = { ...current };
    if (prefs.model !== undefined) {
      if (prefs.model) next.model = prefs.model;
      else delete next.model;
    }
    if ("reasoningEffort" in prefs) {
      if (prefs.reasoningEffort) next.reasoningEffort = prefs.reasoningEffort;
      else delete next.reasoningEffort;
    }
    if (prefs.fast !== undefined) next.fast = prefs.fast;
    if (prefs.thinking !== undefined) next.thinking = prefs.thinking;
    if (!next.model && !next.reasoningEffort && next.fast === undefined && next.thinking === undefined) {
      localStorage.removeItem(taskPrefsKey(threadId));
    } else {
      localStorage.setItem(taskPrefsKey(threadId), JSON.stringify(next));
    }
  } catch {
    // ignore quota / private mode
  }
}

function compactTokenCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

type ContextUsageView = {
  usedPercent: number | null;
  remainingTokens: number | null;
  contextWindow: number | null;
  totalTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  planLabel: string | null;
  planRemaining: number | null;
  planLimit: number | null;
  planUsedPercent: number | null;
};

function parseContextUsageView(usage?: ContextUsage): ContextUsageView | null {
  if (!usage) return null;
  // Derived numbers come from the shared protocol helper so the gauge agrees with
  // what the agent computed — cache-inclusive prompt size, reasoning not counted
  // twice. Never re-derive the total here.
  const totals = resolveContextUsageTotals(usage);
  const { totalTokens } = totals;
  // Context occupancy is shown only for snapshots tagged as a native provider
  // report. Older persisted snapshots may contain guessed windows.
  const { contextWindow, remainingTokens, usedPercent } = usage.contextWindowSource === "provider"
    ? totals
    : { contextWindow: null, remainingTokens: null, usedPercent: null };
  const planRemaining = usage.planRemaining ?? null;
  const planLimit = usage.planLimit ?? null;
  const planUsedPercent = planLimit != null && planLimit > 0 && planRemaining != null
    ? Math.max(0, Math.min(100, Math.round(((planLimit - planRemaining) / planLimit) * 100)))
    : null;
  const planLabel = usage.planLabel?.trim() || null;
  // `== null` rather than falsy: a genuine 0 (fresh turn, exhausted quota) is
  // information worth showing, not a reason to hide the chip.
  if (usedPercent == null && remainingTokens == null && totalTokens == null && !planLabel && planRemaining == null) {
    return null;
  }
  return {
    usedPercent,
    remainingTokens,
    contextWindow,
    totalTokens,
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cachedInputTokens: usage.cachedInputTokens ?? null,
    reasoningTokens: usage.reasoningTokens ?? null,
    planLabel,
    planRemaining,
    planLimit,
    planUsedPercent
  };
}

/** Token consumption chip only — no context-window percentage. */
function parseTokenUsageView(usage?: ContextUsage): ContextUsageView | null {
  if (!usage) return null;
  const { totalTokens } = resolveContextUsageTotals(usage);
  if (totalTokens == null) return null;
  return {
    usedPercent: null,
    remainingTokens: null,
    contextWindow: null,
    totalTokens,
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cachedInputTokens: usage.cachedInputTokens ?? null,
    reasoningTokens: usage.reasoningTokens ?? null,
    planLabel: null,
    planRemaining: null,
    planLimit: null,
    planUsedPercent: null
  };
}

/** Context window gauge only — never reuse session cumulative totals. */
function parseContextGaugeView(usage?: ContextUsage): ContextUsageView | null {
  if (!usage || usage.contextWindowSource !== "provider") return null;
  const totals = resolveContextUsageTotals(usage);
  const planRemaining = usage.planRemaining ?? null;
  const planLimit = usage.planLimit ?? null;
  const planUsedPercent = planLimit != null && planLimit > 0 && planRemaining != null
    ? Math.max(0, Math.min(100, Math.round(((planLimit - planRemaining) / planLimit) * 100)))
    : null;
  const planLabel = usage.planLabel?.trim() || null;
  if (totals.usedPercent == null && totals.remainingTokens == null && !planLabel && planRemaining == null) {
    return null;
  }
  return {
    usedPercent: totals.usedPercent,
    remainingTokens: totals.remainingTokens,
    contextWindow: totals.contextWindow,
    totalTokens: totals.totalTokens,
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cachedInputTokens: usage.cachedInputTokens ?? null,
    reasoningTokens: usage.reasoningTokens ?? null,
    planLabel,
    planRemaining,
    planLimit,
    planUsedPercent
  };
}

/** Compact title/tooltip for context window gauge. */
function contextGaugeTitle(view: ContextUsageView): string {
  const parts: string[] = [];
  if (view.usedPercent != null && view.contextWindow != null) {
    parts.push(
      `上下文已用 ${view.usedPercent}%（${compactTokenCount(view.totalTokens || 0)} / ${compactTokenCount(view.contextWindow)}）`
    );
  }
  if (view.remainingTokens != null && view.contextWindow != null) {
    parts.push(`上下文剩余 ${compactTokenCount(view.remainingTokens)}`);
  }
  if (view.planLabel || view.planRemaining != null) {
    const plan = view.planLabel || "订阅额度";
    if (view.planRemaining != null && view.planLimit != null) {
      parts.push(`${plan} 剩余 ${compactTokenCount(view.planRemaining)} / ${compactTokenCount(view.planLimit)}`);
    } else if (view.planRemaining != null) {
      parts.push(`${plan} 剩余 ${compactTokenCount(view.planRemaining)}`);
    } else {
      parts.push(plan);
    }
  }
  return parts.join(" · ");
}

function contextSessionUsageTitle(view: ContextUsageView): string {
  const parts: string[] = [];
  if (view.totalTokens != null) {
    parts.push(`会话累计约 ${compactTokenCount(view.totalTokens)} tokens`);
  }
  if (view.inputTokens != null) parts.push(`输入 ${compactTokenCount(view.inputTokens)}`);
  if (view.outputTokens != null) parts.push(`输出 ${compactTokenCount(view.outputTokens)}`);
  if (view.cachedInputTokens != null) parts.push(`缓存 ${compactTokenCount(view.cachedInputTokens)}`);
  if (view.reasoningTokens != null) parts.push(`思考 ${compactTokenCount(view.reasoningTokens)}`);
  return parts.join(" · ");
}

function contextTurnUsageTitle(view: ContextUsageView): string {
  const parts: string[] = [];
  if (view.totalTokens != null) {
    parts.push(`本次运行约 ${compactTokenCount(view.totalTokens)} tokens`);
  }
  if (view.inputTokens != null) parts.push(`输入 ${compactTokenCount(view.inputTokens)}`);
  if (view.outputTokens != null) parts.push(`输出 ${compactTokenCount(view.outputTokens)}`);
  if (view.cachedInputTokens != null) parts.push(`缓存 ${compactTokenCount(view.cachedInputTokens)}`);
  if (view.reasoningTokens != null) parts.push(`思考 ${compactTokenCount(view.reasoningTokens)}`);
  return parts.join(" · ");
}

function contextUsageTitleCombined(
  sessionView: ContextUsageView | null,
  turnView: ContextUsageView | null,
  gaugeView: ContextUsageView | null,
  legacyTokenView: ContextUsageView | null
): string {
  const parts: string[] = [];
  if (sessionView) parts.push(contextSessionUsageTitle(sessionView));
  if (turnView) parts.push(contextTurnUsageTitle(turnView));
  if (gaugeView) parts.push(contextGaugeTitle(gaugeView));
  if (legacyTokenView) parts.push(contextSessionUsageTitle(legacyTokenView));
  if (parts.length) return parts.join(" · ");
  return "上下文用量";
}

function contextUsageSummary(
  sessionView: ContextUsageView | null,
  turnView: ContextUsageView | null,
  gaugeView: ContextUsageView | null,
  legacyTokenView: ContextUsageView | null
): string {
  const sessionToken = sessionView?.totalTokens ?? legacyTokenView?.totalTokens;
  const turnToken = turnView?.totalTokens;
  if (sessionToken != null && turnToken != null) {
    return `${compactTokenCount(sessionToken)} / ${compactTokenCount(turnToken)}`;
  }
  if (turnToken != null) return compactTokenCount(turnToken);
  if (sessionToken != null) return compactTokenCount(sessionToken);
  if (gaugeView?.usedPercent != null) return `${gaugeView.usedPercent}%`;
  return "—";
}

type HostRuntime = {
  online: boolean | null;
  nodeInstalled?: boolean;
  nodeVersion?: string;
  workspaces: Workspace[];
  tasks: Record<string, Task>;
  availableEngines?: CliEngineInfo[];
  engineCapabilities?: EngineCapability[];
  engineManagement?: EngineManagement;
  hostStatusAt?: string;
  engineCommandErrors?: Record<string, string>;
  clientUpdate?: ClientUpdateState;
  clientUpdateEventAt?: string;
  clientUpdateCommandErrors?: Record<string, string>;
  clientUpdateOfflineAt?: number;
  /** Desktop agent version reported by host.status.agentVersion / relay.host_meta */
  agentVersion?: string;
  /** Last subscription / plan quota sample from host.quota.refresh */
  engineQuotas?: EngineQuota[];
  quotaDetail?: string;
  quotaLoading?: boolean;
  directoryPick?: {
    commandId: string;
    path?: string;
    canceled?: boolean;
    error?: string;
  };
  directoryBrowsing?: boolean;
  fileReveal?: boolean;
  revealResult?: Extract<AgentEvent,{type:"host.file.revealed"}>;
  directoryListing?: Extract<AgentEvent, { type: "host.directory.listed" }>;
};

type EngineMaintenanceRequest = {
  commandId: string;
  action: "install" | "runtime-install" | "update" | "refresh" | "uninstall";
  cliEngine?: CliEngine;
  state: "sending" | "waiting" | "running" | "completed" | "failed";
  error?: string;
};

export function shouldFailMissingEngineOperation(request: EngineMaintenanceRequest, runtime: HostRuntime | undefined): boolean {
  return request.state === "running"
    && Boolean(runtime?.hostStatusAt)
    && runtime?.engineManagement?.operation?.commandId !== request.commandId;
}

function taskStatusMeta(status: string): { label: string; tone: string } {
  let statusType = status;
  try {
    const parsed = JSON.parse(status) as { type?: unknown };
    if (typeof parsed.type === "string") statusType = parsed.type;
  } catch {
    // Plain string statuses are expected for turn events.
  }
  const normalized = statusType.toLowerCase().replace(/[\s_-]/g, "");
  if (normalized === "stale") return { label: "状态待确认", tone: "stale" };
  if (["active", "running", "inprogress", "processing"].includes(normalized)) return { label: "进行中", tone: "active" };
  if (["completed", "complete", "success", "succeeded"].includes(normalized)) return { label: "已完成", tone: "completed" };
  // systemerror / rate_limit_error / failed etc.
  if (normalized.includes("fail") || normalized.includes("error")) return { label: "失败", tone: "failed" };
  if (["interrupted", "cancelled", "canceled", "stopped"].includes(normalized)) return { label: "已停止", tone: "stopped" };
  if (normalized === "idle") return { label: "空闲", tone: "idle" };
  if (normalized === "notloaded") return { label: "未加载", tone: "not-loaded" };
  if (["pending", "queued", "notstarted"].includes(normalized)) return { label: "待处理", tone: "pending" };
  return { label: statusType || "未知状态", tone: "unknown" };
}

function isInProgressTaskStatus(status: string | undefined): boolean {
  return isInProgressTaskStatusShared(status);
}

function isStaleTask(task: Pick<Task, "status" | "activeTurnId" | "lastProgressAt" | "updatedAt" | "approvals">): boolean {
  // Shared with the agent via the protocol package: the agent's obligation to
  // refresh lastProgressAt is documented against the same threshold used here.
  return isTaskStale({
    activeTurnId: task.activeTurnId,
    status: task.status,
    lastProgressAt: task.lastProgressAt,
    updatedAt: task.updatedAt,
    openApprovalCount: task.approvals.length
  });
}

function isFailedTaskStatus(status: string | undefined): boolean {
  const normalized = String(status || "").toLowerCase().replace(/[\s_-]/g, "");
  if (!normalized) return false;
  // Successful completions must never match (e.g. avoid false positives).
  if (["completed", "complete", "success", "succeeded", "idle", "active", "running", "processing", "inprogress"].includes(normalized)) {
    return false;
  }
  return (
    normalized.includes("fail")
    || normalized.includes("error")
    || ["interrupted", "cancelled", "canceled", "stopped"].includes(normalized)
  );
}

/** Stopped turns remain eligible for resend, but are not execution errors. */
export function isTaskExecutionFailure(status: string | undefined): boolean {
  return taskStatusMeta(String(status || "")).tone === "failed";
}

export function codexTransitionHint(messages: Task["messages"], activeTurnId: string | undefined, locale: string): string | undefined {
  if (!activeTurnId) return undefined;
  if (messages.some((message) => message.id === "assistant:" + activeTurnId + ":stage:priority-switch")) {
    return locale === "en" ? "Switching to the priority task…" : "正在切换至插队任务…";
  }
  if (messages.some((message) => message.id === "assistant:" + activeTurnId + ":stage:priority-resume")) {
    return locale === "en" ? "Priority task completed. Resuming the previous task…" : "插队任务已完成，正在恢复上一层任务…";
  }
  if (messages.some((message) => message.id === "assistant:" + activeTurnId + ":stage:original-resume")) {
    return locale === "en" ? "Priority task completed. Resuming the original task…" : "插队任务已完成，正在继续原任务…";
  }
  return undefined;
}

/** Only treat short, explicit failure notes as error text — not long assistant dumps mis-tagged as system. */
function isErrorSystemMessage(text: string | undefined): boolean {
  const value = String(text || "").trim();
  if (!value) return false;
  // Long narratives are almost never the structured error we emit.
  if (value.length > 800 || value.split(/\n/).length > 12) return false;
  return /^(错误|任务失败|Error|Failed|失败)[:：\s（(]/i.test(value)
    || /任务失败（/.test(value)
    || /退出码|systemerror|未找到.*CLI|无法连接|not logged in|auth|API Error/i.test(value);
}

/** Strip UI prefixes so "错误：API Error" and "API Error" dedupe as one. */
function normalizeSystemErrorText(text: string): string {
  return text
    .trim()
    .replace(/^(错误|任务失败|Error|Failed)[:：\s]*/i, "")
    .trim();
}

function findLastSystemErrorText(messages: Array<{ role: string; text: string }>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === "system" && isErrorSystemMessage(message.text)) {
      return message.text.trim();
    }
  }
  return "";
}

function emptyRuntime(online: boolean | null = null): HostRuntime {
  return { online, workspaces: [], tasks: {}, availableEngines: [] };
}

export function applyHostConnection(runtime: HostRuntime, online: boolean, now = Date.now()): HostRuntime {
  const next = { ...runtime, online };
  if (online) delete next.clientUpdateOfflineAt;
  else next.clientUpdateOfflineAt = runtime.clientUpdateOfflineAt ?? now;
  return next;
}

/** Track `(max-width: 700px)` for mobile conversation chrome. */
function useIsMobileConversation(): boolean {
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 700px)").matches
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia("(max-width: 700px)");
    const update = () => setIsMobile(media.matches);
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);
  return isMobile;
}

/**
 * Bottom sheet portaled to document.body so conversation-head / composer stacking
 * contexts cannot clip or cover it on mobile.
 */
function MobileBottomSheet({
  open,
  title,
  onClose,
  closeLabel,
  className = "",
  children
}: {
  open: boolean;
  title: string;
  onClose(): void;
  closeLabel: string;
  className?: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [open]);

  if (!open || typeof document === "undefined") return null;
  return createPortal(
    <div className="mobile-sheet-root" role="presentation">
      <button
        type="button"
        className="sheet-backdrop"
        aria-label={closeLabel}
        onClick={onClose}
      />
      <div className={`mobile-sheet ${className}`.trim()} role="dialog" aria-modal="true" aria-label={title}>
        <div className="mobile-sheet-head">
          <strong>{title}</strong>
          <button type="button" className="mobile-sheet-close" onClick={onClose}>
            {closeLabel}
          </button>
        </div>
        <div className="mobile-sheet-body">{children}</div>
      </div>
    </div>,
    document.body
  );
}

/** Deep-clone host runtime without `structuredClone` (missing on Safari < 15.4). */
function cloneRuntime(runtime: HostRuntime): HostRuntime {
  return JSON.parse(JSON.stringify(runtime)) as HostRuntime;
}

function lastItem<T>(items: T[]): T | undefined {
  return items.length ? items[items.length - 1] : undefined;
}

function scrollWindowTop(): void {
  // Prefer "auto" — Safari rejects/ignores unsupported `behavior: "instant"`.
  try {
    window.scrollTo({ top: 0, behavior: "auto" });
  } catch {
    window.scrollTo(0, 0);
  }
}

function normalizeCliEngine(value: string | null | undefined): CliEngine {
  if (value === "claude" || value === "grok" || value === "codex" || value === "cursor" || value === "antigravity" || value === "pi" || value === "gemini") {
    return value;
  }
  return "codex";
}

function cliEngineLabel(engine: CliEngine): string {
  if (engine === "claude") return "Claude Code";
  if (engine === "grok") return "Grok Build";
  if (engine === "cursor") return "Cursor";
  if (engine === "antigravity") return "Antigravity";
  if (engine === "gemini") return "Gemini CLI";
  if (engine === "pi") return "Pi";
  return "Codex";
}

/** Short badge label for assistant bubbles (matches YOU / SYSTEM style). */
function assistantEngineBadge(engine: CliEngine): string {
  if (engine === "claude") return "CLAUDE";
  if (engine === "grok") return "GROK";
  if (engine === "cursor") return "CURSOR";
  if (engine === "antigravity") return "AGY";
  if (engine === "gemini") return "GEM";
  if (engine === "pi") return "PI";
  return "CODEX";
}

function EngineLogo({ engine, size = 14, className = "" }: { engine: CliEngine; size?: number; className?: string }) {
  const extension = engine === "pi" || engine === "gemini" ? "svg" : "png";
  return (
    <img
      className={`engine-logo ${className}`.trim()}
      src={`/vendors/${engine}.${extension}`}
      alt={cliEngineLabel(engine)}
      title={cliEngineLabel(engine)}
      width={size}
      height={size}
      draggable={false}
    />
  );
}

function readyEngines(engines: CliEngineInfo[] | undefined): CliEngineInfo[] {
  return (engines ?? []).filter((item) => item.ready);
}

type PermissionOption = { value: PermissionMode; label: string };

function permissionOptionsForEngine(engine: CliEngine, locale: "zh-CN" | "en"): PermissionOption[] {
  if (engine === "claude") {
    return locale === "en"
      ? [
          { value: "read-only", label: "Read-only tools" },
          { value: "ask-for-approval", label: "Accept edits" },
          { value: "full-access", label: "Bypass permissions" }
        ]
      : [
          { value: "read-only", label: "只读工具" },
          { value: "ask-for-approval", label: "接受文件编辑" },
          { value: "full-access", label: "跳过权限确认" }
        ];
  }
  if (engine === "grok") {
    return locale === "en"
      ? [
          { value: "read-only", label: "Read-only tools" },
          { value: "ask-for-approval", label: "Accept edits" },
          { value: "full-access", label: "Always approve (YOLO)" }
        ]
      : [
          { value: "read-only", label: "只读工具" },
          { value: "ask-for-approval", label: "接受文件编辑" },
          { value: "full-access", label: "全自动批准" }
        ];
  }
  if (engine === "cursor") {
    return locale === "en"
      ? [
          { value: "read-only", label: "Propose only (no --force)" },
          { value: "ask-for-approval", label: "Apply changes (--force)" },
          { value: "full-access", label: "Full auto (--force)" }
        ]
      : [
          { value: "read-only", label: "仅提议（不写盘）" },
          { value: "ask-for-approval", label: "允许改文件 (--force)" },
          { value: "full-access", label: "全自动写盘 (--force)" }
        ];
  }
  if (engine === "antigravity") {
    // Session execution modes (CLI flags) — not /permissions Project|Shared|Global scopes.
    return locale === "en"
      ? [
          { value: "read-only", label: "Sandbox (--sandbox)" },
          { value: "ask-for-approval", label: "Plan (--mode plan)" },
          { value: "approve-for-me", label: "Accept edits (--mode accept-edits)" },
          { value: "full-access", label: "Skip permissions (--dangerously-skip-permissions)" }
        ]
      : [
          { value: "read-only", label: "沙箱 (--sandbox)" },
          { value: "ask-for-approval", label: "计划模式 (--mode plan)" },
          { value: "approve-for-me", label: "接受编辑 (--mode accept-edits)" },
          { value: "full-access", label: "跳过权限确认 (--dangerously-skip-permissions)" }
        ];
  }
  if (engine === "gemini") return [
    { value: "read-only", label: locale === "en" ? "Plan (read only)" : "计划模式（只读）" },
    { value: "ask-for-approval", label: locale === "en" ? "Default (no interactive approvals)" : "默认（不支持远程交互审批）" },
    { value: "approve-for-me", label: locale === "en" ? "Auto-edit" : "自动批准编辑" },
    { value: "full-access", label: locale === "en" ? "Full access (YOLO)" : "完全访问（YOLO）" }
  ];
  if (engine === "pi") {
    return locale === "en"
      ? [
          { value: "read-only", label: "Read-only tools (read,grep,find,ls)" },
          { value: "ask-for-approval", label: "Standard tools (incl. bash/edit/write)" },
          { value: "full-access", label: "All built-in tools (--approve)" }
        ]
      : [
          { value: "read-only", label: "只读工具 (read,grep,find,ls)" },
          { value: "ask-for-approval", label: "标准工具（含 bash/edit/write）" },
          { value: "full-access", label: "全部内置工具 (--approve)" }
        ];
  }
  // codex
  return locale === "en"
    ? [
        { value: "read-only", label: "Read Only" },
        { value: "ask-for-approval", label: "Ask for approval" },
        { value: "approve-for-me", label: "Approve for me" },
        { value: "full-access", label: "Full Access" }
      ]
    : [
        { value: "read-only", label: "Read Only" },
        { value: "ask-for-approval", label: "Ask for approval" },
        { value: "approve-for-me", label: "Approve for me" },
        { value: "full-access", label: "Full Access" }
      ];
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || "") || /Mac OS/i.test(navigator.userAgent || "");
}

function workspacesCacheKey(hostId: string): string {
  return `workspaces:${hostId}`;
}

function loadCachedWorkspaces(hostId: string): Workspace[] {
  try {
    const raw = localStorage.getItem(workspacesCacheKey(hostId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is Workspace => (
      Boolean(item)
      && typeof item === "object"
      && typeof (item as Workspace).id === "string"
      && typeof (item as Workspace).name === "string"
      && typeof (item as Workspace).path === "string"
      && (item as Workspace).path.length > 0
    ));
  } catch {
    return [];
  }
}

function cacheWorkspaces(hostId: string, workspaces: Workspace[]): void {
  try {
    localStorage.setItem(workspacesCacheKey(hostId), JSON.stringify(workspaces));
  } catch {
    // ignore quota / private mode
  }
}

/** Message ids from turn.delta are `assistant:${turnId}:${itemId}`. */
function assistantStreamItemId(messageId: string): string | null {
  if (!messageId.startsWith("assistant:")) return null;
  const rest = messageId.slice("assistant:".length);
  const sep = rest.indexOf(":");
  if (sep < 0) return null;
  return rest.slice(sep + 1);
}

/**
 * Verbose process streams — hidden in concise reply mode from the first paint
 * (not only after the final snapshot). Final model text uses itemId "assistant"
 * (Claude/Grok) or a plain Codex item id (not stage:/exec:/cli-log).
 */
function isProcessStreamMessage(message: { id: string; role: string }): boolean {
  if (message.role !== "assistant") return false;
  const itemId = assistantStreamItemId(message.id);
  if (!itemId) return false;
  return itemId === "cli-log"
    || itemId === "thought"
    || itemId.startsWith("thought:")
    || itemId.startsWith("exec:")
    || itemId.startsWith("process:")
    || itemId.startsWith("stage:");
}

/** Strip control characters that can break layout engines while keeping newlines/tabs. */
function sanitizeDisplayText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u2028\u2029]/g, "");
}

/** Wait for a visible body without discarding stream chunks or code indentation. */
function hasAssistantDisplayContent(text: string): boolean {
  const clean = sanitizeDisplayText(text);
  if (!clean.trim()) return false;
  const start = clean.replace(/^(?:[ \t]*\r?\n)+/, "");
  const opening = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/.exec(start);
  if (!opening || (opening[1]!.startsWith("`") && opening[2]!.includes("`"))) return true;
  const body = start.slice(opening[0].length).replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  if (!body.trim()) return false;
  const fence = opening[1]!;
  return !new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`).test(body);
}

/**
 * Claude stores Edit/Read tool_result as role=user. Those must not render as YOU / 我的.
 * Keep this in sync with apps/agent/src/cli/import-sessions.ts looksLikeToolIoUserText.
 */
function looksLikeToolIoUserText(text: string | undefined | null): boolean {
  const t = String(text || "").trim();
  if (!t) return true;
  if (/has been updated successfully/i.test(t)) return true;
  if (/file state is current in your context/i.test(t)) return true;
  if (/^The file .+ has been (updated|written|created)/i.test(t)) return true;
  if (/^●\s*(Update|Write|Read|Edit|Bash|Deleted|Create|NotebookEdit)\(/m.test(t)) return true;
  if (/^Added \d+ lines, removed \d+/m.test(t)) return true;
  if (/^\[tool_result\]/i.test(t) || /^tool_use_id\b/i.test(t)) return true;
  const lines = t.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length >= 8) {
    const numbered = lines.filter((line) => /^\d+\t/.test(line)).length;
    if (numbered / lines.length >= 0.7) return true;
  }
  return false;
}

function isCursorIdeAgentTranscriptNoise(text: string | undefined | null): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  if (/<agent_transcripts>/i.test(t)) return true;
  if (/Agent transcripts\s*\(\s*past chats\s*\)\s*live in/i.test(t)) return true;
  return false;
}

function sanitizeTranscriptMessages<T extends { role: string; text: string }>(messages: T[]): T[] {
  return messages.filter((message) => {
    if (message.role !== "user") return true;
    if (looksLikeToolIoUserText(message.text)) return false;
    if (isCursorIdeAgentTranscriptNoise(message.text)) return false;
    return true;
  });
}

/**
 * Keep the latest live YOU bubble when a later snapshot omitted the failed turn's user item.
 * Only restore the most recent missing user prompt — merging *all* missing users from
 * `extra` re-injected older task prompts after Cursor completion snapshots landed clean.
 */
function mergeSnapshotUserPrompts<T extends { id: string; role: string; text: string }>(
  incoming: T[],
  extra: Array<{ id?: string; role: string; text: string }>
): T[] {
  if (!extra.length) return incoming;
  const lastExtraUser = [...extra]
    .reverse()
    .find((message) => message.role === "user" && message.text.trim());
  if (!lastExtraUser) return incoming;
  const text = lastExtraUser.text.trim();
  const already = incoming.some(
    (message) => message.role === "user" && message.text.trim() === text
  );
  if (already) return incoming;
  const out: T[] = [...incoming];
  let insertAt = out.length;
  while (insertAt > 0 && out[insertAt - 1]?.role === "system") insertAt -= 1;
  out.splice(insertAt, 0, {
    id: lastExtraUser.id || `user:${insertAt}`,
    role: "user",
    text: lastExtraUser.text
  } as T);
  return out;
}

/**
 * Prefer the longer transcript when a snapshot/import is truncated.
 * Append any brand-new tip messages from the shorter incoming list.
 */
function preferLongerTranscriptMessages<T extends { id: string; role: string; text: string }>(
  incoming: T[],
  existing: T[] | undefined
): T[] {
  if (!incoming.length) return existing ?? [];
  if (!existing?.length) return incoming;
  if (existing.length <= incoming.length) {
    return mergeSnapshotUserPrompts(incoming, existing);
  }
  const existingKeys = new Set(
    existing.map((message) => `${message.role}\0${message.text.trim()}`)
  );
  const extras = incoming.filter(
    (message) => !existingKeys.has(`${message.role}\0${message.text.trim()}`)
  );
  if (!extras.length) return existing;
  return [...existing, ...extras];
}

function messageIdentityKey(message: { role: string; text: string }): string {
  return `${message.role}\0${message.text.trim()}`;
}

/**
 * Merge a windowed snapshot tip with older pages already loaded in the browser.
 * Aligns on role+text so re-imported UUID churn does not duplicate the tip.
 */
function mergeRecentWindowSnapshot<T extends { id: string; role: string; text: string }>(
  incoming: T[],
  existing: T[] | undefined,
  hasOlderMessages: boolean
): T[] {
  if (!incoming.length) return existing ?? [];
  if (!existing?.length) return incoming;
  if (!hasOlderMessages) {
    return preferLongerTranscriptMessages(incoming, existing);
  }
  const firstKey = messageIdentityKey(incoming[0]!);
  let alignAt = -1;
  for (let i = existing.length - 1; i >= 0; i -= 1) {
    if (messageIdentityKey(existing[i]!) === firstKey) {
      alignAt = i;
      break;
    }
  }
  if (alignAt < 0) {
    if (existing.length > incoming.length) {
      const existingKeys = new Set(existing.map(messageIdentityKey));
      const extras = incoming.filter((message) => !existingKeys.has(messageIdentityKey(message)));
      return extras.length ? [...existing, ...extras] : existing;
    }
    return mergeSnapshotUserPrompts(incoming, existing);
  }
  return [...existing.slice(0, alignAt), ...incoming];
}

/**
 * Local / host filesystem paths must not become <a href> on the web UI.
 * Markdown often emits [text](H:/git/foo.md); browsers then treat `H:` as a URL scheme or
 * resolve a bare `/git/...` against the site origin (e.g. https://vibe.demonrain.top/).
 */
function isLocalFilesystemHref(href: string | undefined | null): boolean {
  const raw = String(href ?? "").trim();
  if (!raw) return false;
  // Windows drive: H:/path, H:\path, file:///H:/path
  if (/^file:\/\//i.test(raw)) return true;
  if (/^[A-Za-z]:[\\/]/.test(raw)) return true;
  // UNC: \\server\share or //server/share
  if (/^\\\\[^\\]/.test(raw) || /^\/\/[^/]/.test(raw)) return true;
  // Single-letter "scheme" from drive letter (mdast may keep H:/foo as href)
  if (/^[A-Za-z]:(\/|\\|$)/.test(raw)) return true;
  // Absolute POSIX home/project paths that models link as markdown
  if (/^\/(Users|home|var|tmp|opt|usr|etc|mnt|Volumes)\//i.test(raw)) return true;
  return false;
}

function isSafeWebHref(href: string | undefined | null): boolean {
  const raw = String(href ?? "").trim();
  if (!raw || isLocalFilesystemHref(raw)) return false;
  if (raw.startsWith("#")) return true;
  if (raw.startsWith("mailto:") || raw.startsWith("tel:")) return true;
  try {
    // Absolute http(s) only — reject relative paths that would hit our SPA origin.
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function childrenToPlainText(children: ReactNode): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(childrenToPlainText).join("");
  if (isValidElement(children)) {
    const props = children.props as { children?: ReactNode };
    return childrenToPlainText(props.children);
  }
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const { locale } = useI18n();
  const [copied, setCopied] = useState(false);
  const copiedLabel = locale === "en" ? "Copied" : "已复制";
  const copyLabel = locale === "en" ? "Copy" : "复制";
  const copiedAriaLabel = locale === "en" ? "Code copied" : "已复制代码";
  const copyAriaLabel = locale === "en" ? "Copy code" : "复制代码";

  const copy = async () => {
    const text = childrenToPlainText(children);
    const success = await copyText(text);
    if (success) {
      setCopied(true);
      if (typeof window !== "undefined") window.setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="md-pre">
      <button
        type="button"
        className="md-code-copy"
        aria-label={copied ? copiedAriaLabel : copyAriaLabel}
        title={copied ? copiedLabel : copyAriaLabel}
        onClick={() => void copy()}
      >
        {copied ? copiedLabel : copyLabel}
      </button>
      <pre className="md-code-block">{children}</pre>
    </div>
  );
}

/** Stable markdown config — recreating these every render forces ReactMarkdown to re-walk the tree. */
const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkLocalPaths];
function singleMarkdownChild(children: ReactNode): ReactNode {
  return Array.isArray(children) && children.length === 1 ? children[0] : children;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- react-markdown Components typing is overly strict with exactOptionalPropertyTypes
const MARKDOWN_COMPONENTS: any = {
  a: ({ href, children }: { href?: string; children?: ReactNode }) => {
    const rawHref = String(href ?? "").trim();
    const fileCitation = fileCitationFromHref(rawHref);
    if (fileCitation) return <FileCitationCard {...fileCitation} />;
    const target = pathFromLink(rawHref);
    if (target) return <RevealName path={target}>{children}</RevealName>;
    const label = childrenToPlainText(children).trim();
    // Local path as href, or link text that is clearly a filesystem path with a bad/relative href.
    if (
      isLocalFilesystemHref(rawHref)
      || isLocalFilesystemHref(label)
      || (!isSafeWebHref(rawHref) && /^[A-Za-z]:[\\/]/.test(label))
    ) {
      const display = label || rawHref;
      const title = rawHref && rawHref !== display ? `${display}\n${rawHref}` : display;
      return (
        <code className="md-local-path" title={title || undefined}>
          {children ?? rawHref}
        </code>
      );
    }
    if (!isSafeWebHref(rawHref)) {
      // Relative markdown links (./x, /x) would open on vibe.demonrain.top — show as text.
      return <span className="md-link-plain" title={rawHref || undefined}>{children}</span>;
    }
    return (
      <a href={rawHref} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    );
  },
  // The Markdown pre node identifies a block even when its language tag is absent.
  pre: ({ children }: { children?: ReactNode }) => {
    const child = singleMarkdownChild(children);
    if (isValidElement(child) && child.type === MermaidDiagram) return child;
    return <CodeBlock>{children}</CodeBlock>;
  },
  table: ({ children }: { children?: ReactNode }) => (
    <div className="md-table-wrap"><table>{children}</table></div>
  ),
  code: ({ className, children }: { className?: string; children?: ReactNode }) => {
    if (/\blanguage-mermaid\b/i.test(className || "")) {
      const chart = childrenToPlainText(children).replace(/\r\n?/g, "\n").replace(/\n$/, "");
      return <MermaidDiagram chart={chart} />;
    }
    return <code className={className || "md-code-inline"}>{children}</code>;
  }
};

/** Assistant reply: header (engine label + view toggle) and markdown/source body. */
const AssistantMessageCard = memo(function AssistantMessageCard({ label, text }: { label: string; text: string }) {
  const { locale } = useI18n();
  // Sanitize once per text change; memo keeps markdown parse off the composer keystroke path.
  const source = useMemo(() => sanitizeDisplayText(text), [text]);
  const clean = useMemo(
    () => normalizeAssistantMarkdown(source),
    [source]
  );
  const [mode, setMode] = useState<"preview" | "source">("preview");
  return (
    <>
      <div className="message-head">
        <span className="message-label">{label}</span>
        <div className="message-view-toggle" role="group" aria-label={locale === "en" ? "View mode" : "显示模式"}>
          <button
            type="button"
            className={mode === "preview" ? "active" : ""}
            onClick={() => setMode("preview")}
          >
            {locale === "en" ? "Preview" : "预览"}
          </button>
          <button
            type="button"
            className={mode === "source" ? "active" : ""}
            onClick={() => setMode("source")}
          >
            {locale === "en" ? "Source" : "源码"}
          </button>
        </div>
      </div>
      {mode === "source" ? (
        <pre className="message-source">{source}</pre>
      ) : (
        <div className="message-markdown">
          <ReactMarkdown
            remarkPlugins={MARKDOWN_REMARK_PLUGINS}
            components={MARKDOWN_COMPONENTS}
          >
            {clean}
          </ReactMarkdown>
        </div>
      )}
    </>
  );
});

type ChatMessage = { id: string; role: "user" | "assistant" | "system"; text: string };

/** One transcript bubble — memoized so long histories do not re-render on unrelated parent updates. */
const ChatMessageRow = memo(function ChatMessageRow({
  message,
  processLabel,
  assistantLabel
}: {
  message: ChatMessage;
  processLabel: string;
  assistantLabel: string;
}) {
  const process = isProcessStreamMessage(message);
  const label = message.role === "user"
    ? "YOU"
    : message.role === "system"
      ? "SYSTEM"
      : process
        ? processLabel
        : assistantLabel;
  const isAssistantReply = message.role === "assistant" && !process;
  return (
    <article className={`message ${message.role}${process ? " process" : ""}`}>
      {isAssistantReply
        ? <AssistantMessageCard label={label} text={message.text} />
        : <>
            <span>{label}</span>
            <pre>{sanitizeDisplayText(message.text)}</pre>
          </>}
    </article>
  );
});

/**
 * Message list isolated from the composer. Typing must not re-render this tree —
 * with long transcripts ReactMarkdown cost dominates keystroke latency.
 */
export const ChatMessageStream = memo(function ChatMessageStream({
  messages,
  replyDetail,
  taskEngine,
  processLabel,
  pendingPrompt,
  showPendingBubble,
  pendingFailed,
  running,
  processingLabel,
  processingHint,
  showFailureBanner,
  failureTitle,
  failureBody,
  canResend,
  resendTitle,
  resendHint,
  resendLabel,
  onResend,
  commandQueue,
  queueLabel,
  cancelQueueLabel,
  cancelQueueAllLabel,
  steerQueueLabel,
  canSteerQueuedItem,
  online,
  onCancelQueuedItem,
  onCancelAllQueued,
  onSteerQueuedItem,
  approvals,
  actionRequiredLabel,
  declineLabel,
  allowOnceLabel,
  onCommand,
  stickToBottomRef,
  messageStreamRef,
  messageEndRef,
  hasOlderMessages,
  historyLoading,
  onLoadOlder,
  loadOlderLabel,
  loadingOlderLabel
}: {
  messages: ChatMessage[];
  replyDetail: ReplyDetail;
  taskEngine: CliEngine;
  processLabel: string;
  pendingPrompt: string;
  showPendingBubble: boolean;
  pendingFailed: boolean;
  running: boolean;
  processingLabel: string;
  processingHint: string;
  showFailureBanner: boolean;
  failureTitle: string;
  failureBody: string;
  canResend: boolean;
  resendTitle: string;
  resendHint: string;
  resendLabel: string;
  onResend(): void;
  commandQueue: QueuedTurnItem[];
  queueLabel: string;
  cancelQueueLabel: string;
  cancelQueueAllLabel: string;
  steerQueueLabel: string;
  canSteerQueuedItem: boolean;
  online: boolean | null;
  onCancelQueuedItem(queueCommandId: string): void;
  onCancelAllQueued(): void;
  onSteerQueuedItem(queueCommandId: string): void;
  approvals: Approval[];
  actionRequiredLabel: string;
  declineLabel: string;
  allowOnceLabel: string;
  onCommand(command: ClientCommand): void;
  stickToBottomRef: MutableRefObject<boolean>;
  messageStreamRef: RefObject<HTMLDivElement | null>;
  messageEndRef: RefObject<HTMLDivElement | null>;
  hasOlderMessages: boolean;
  historyLoading: boolean;
  onLoadOlder(): void;
  loadOlderLabel: string;
  loadingOlderLabel: string;
}) {
  const visibleMessages = useMemo(
    () => dedupeAdjacentUserMessages(
      (replyDetail === "detailed"
        ? messages
        : messages.filter((message) => !isProcessStreamMessage(message))
      ).filter(
        (message) => (message.role !== "assistant" || hasAssistantDisplayContent(message.text))
          && (message.role !== "user" || (!looksLikeToolIoUserText(message.text) && !isCursorIdeAgentTranscriptNoise(message.text)))
      )
    ),
    [messages, replyDetail]
  );
  const assistantLabel = assistantEngineBadge(taskEngine);

  return (
    <div
      className="message-stream"
      ref={messageStreamRef}
      onScroll={(event) => {
        const stream = event.currentTarget;
        stickToBottomRef.current = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 90;
        if (
          stream.scrollTop < 56
          && hasOlderMessages
          && !historyLoading
          && online === true
        ) {
          onLoadOlder();
        }
      }}
    >
      {(hasOlderMessages || historyLoading) && (
        <button
          type="button"
          className="load-older"
          disabled={historyLoading || online !== true}
          onClick={onLoadOlder}
        >
          {historyLoading ? loadingOlderLabel : loadOlderLabel}
        </button>
      )}
      {visibleMessages.map((message) => (
        <ChatMessageRow
          key={message.id}
          message={message}
          processLabel={processLabel}
          assistantLabel={assistantLabel}
        />
      ))}
      {showPendingBubble && (
        <article className={`message user${pendingFailed ? "" : " pending"}`}>
          <span>{pendingFailed ? "YOU" : "YOU · 发送中"}</span>
          <pre>{sanitizeDisplayText(pendingPrompt)}</pre>
        </article>
      )}
      {(running || (showPendingBubble && !pendingFailed)) && (
        <article className="processing-card">
          <span className="processing-spinner" />
          <div>
            <strong>{processingLabel}</strong>
            <p>{processingHint}</p>
          </div>
        </article>
      )}
      {showFailureBanner && (
        <article className="failure-card" role="alert">
          <div>
            <strong>{failureTitle}</strong>
            <p>{sanitizeDisplayText(failureBody)}</p>
          </div>
        </article>
      )}
      {canResend && (
        <article className="resend-card">
          <div>
            <strong>{resendTitle}</strong>
            <p>{resendHint}</p>
          </div>
          <button type="button" className="resend" onClick={onResend}>{resendLabel}</button>
        </article>
      )}
      {commandQueue.length > 0 && (
        <section className="command-queue">
          <div>
            <strong>{queueLabel}</strong>
            <span>{commandQueue.length}</span>
            {online === true && (
              <button type="button" className="queue-clear" onClick={onCancelAllQueued}>{cancelQueueAllLabel}</button>
            )}
          </div>
          {commandQueue.map((item, index) => (
            <article key={item.commandId}>
              <b>{index + 1}</b>
              <p>{sanitizeDisplayText(item.prompt)}</p>
              {online === true && (
                <span className="queue-actions">
                  {canSteerQueuedItem && (
                    <button
                      type="button"
                      className="queue-steer"
                      title={steerQueueLabel}
                      onClick={() => onSteerQueuedItem(item.commandId)}
                    >
                      {steerQueueLabel}
                    </button>
                  )}
                  <button
                    type="button"
                    className="queue-cancel"
                    title={cancelQueueLabel}
                    onClick={() => onCancelQueuedItem(item.commandId)}
                  >
                    {cancelQueueLabel}
                  </button>
                </span>
              )}
            </article>
          ))}
        </section>
      )}
      {approvals.map((approval) => (
        <ApprovalActionCard
          key={String(approval.requestId)}
          approval={approval}
          actionRequiredLabel={actionRequiredLabel}
          declineLabel={declineLabel}
          allowOnceLabel={allowOnceLabel}
          onCommand={onCommand}
        />
      ))}
      <div className="message-end" ref={messageEndRef} />
    </div>
  );
});

const ApprovalActionCard = memo(function ApprovalActionCard({
  approval,
  actionRequiredLabel,
  declineLabel,
  allowOnceLabel,
  onCommand
}: {
  approval: Approval;
  actionRequiredLabel: string;
  declineLabel: string;
  allowOnceLabel: string;
  onCommand(command: ClientCommand): void;
}) {
  const questions = approval.questions ?? [];
  const plan = approval.plan;
  const hasPlan = Boolean(plan?.plan?.trim());
  const renderableQuestions = questions.filter((question) =>
    Boolean(question.prompt?.trim()) && (question.options?.length ?? 0) > 0
  );
  const [selected, setSelected] = useState<Record<string, string[]>>(() => {
    const init: Record<string, string[]> = {};
    for (const question of renderableQuestions) {
      init[question.id] = [];
    }
    return init;
  });

  const allAnswered = renderableQuestions.length === 0 || renderableQuestions.every((question) => {
    const picks = selected[question.id] || [];
    return picks.length > 0;
  });

  function toggleOption(questionId: string, optionId: string, allowMultiple?: boolean) {
    setSelected((prev) => {
      const current = prev[questionId] || [];
      if (allowMultiple) {
        const next = current.includes(optionId)
          ? current.filter((id) => id !== optionId)
          : [...current, optionId];
        return { ...prev, [questionId]: next };
      }
      return { ...prev, [questionId]: [optionId] };
    });
  }

  function resolve(decision: "accept" | "decline" | "cancel") {
    const answers = renderableQuestions.map((question) => ({
      questionId: question.id,
      selectedOptionIds: selected[question.id] || []
    })).filter((item) => item.selectedOptionIds.length > 0);
    onCommand({
      type: "approval.resolve",
      commandId: randomUuid(),
      requestId: approval.requestId,
      decision,
      ...(decision === "accept" && answers.length ? { answers } : {})
    });
  }

  const acceptLabel = hasPlan
    ? "批准并执行"
    : renderableQuestions.length
      ? "确认选择"
      : allowOnceLabel;
  const detailText = sanitizeDisplayText(approval.detail || "");
  const showDetailFallback = !hasPlan && renderableQuestions.length === 0;

  return (
    <article className="approval-card">
      <div className="approval-label">{actionRequiredLabel}</div>
      <h3>{approval.title || "需要确认"}</h3>
      {hasPlan ? (
        <div className="approval-plan">
          {plan?.name ? <strong className="approval-plan-name">{plan.name}</strong> : null}
          {plan?.overview ? <p className="approval-plan-overview">{sanitizeDisplayText(plan.overview)}</p> : null}
          <pre>{sanitizeDisplayText(plan?.plan || approval.detail)}</pre>
          {plan?.todos && plan.todos.length > 0 ? (
            <ul className="approval-todos">
              {plan.todos.map((todo) => (
                <li key={todo.id}>
                  <span className="approval-todo-status">{todo.status || "pending"}</span>
                  {sanitizeDisplayText(todo.content)}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {renderableQuestions.length > 0 && (
        <div className="approval-questions">
          {renderableQuestions.map((question) => (
            <div className="approval-question" key={question.id}>
              <p>{sanitizeDisplayText(question.prompt)}</p>
              <div className="approval-options">
                {question.options.map((option) => {
                  const active = (selected[question.id] || []).includes(option.id);
                  return (
                    <button
                      type="button"
                      key={option.id}
                      className={active ? "approval-option active" : "approval-option"}
                      onClick={() => toggleOption(question.id, option.id, question.allowMultiple)}
                    >
                      {sanitizeDisplayText(option.label)}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
      {showDetailFallback ? (
        <pre>{detailText || "未解析到可选项。请拒绝后重试，或在电脑端终端中确认。"}</pre>
      ) : null}
      <div className="approval-actions">
        <button type="button" onClick={() => resolve("decline")}>{declineLabel}</button>
        <button
          type="button"
          className="approve"
          disabled={renderableQuestions.length > 0 && !allAnswered}
          onClick={() => resolve("accept")}
        >
          {acceptLabel}
        </button>
      </div>
    </article>
  );
});

/**
 * Composer owns the draft text so keystrokes do not re-render the message stream.
 * draftClearNonce increments when the parent force-clears (stop / successful send path).
 */
const ConversationComposer = memo(function ConversationComposer({
  threadId,
  online,
  running,
  pendingPrompt,
  draftClearNonce,
  model,
  modelOptions,
  modelMeta,
  modelCapability,
  taskEngine,
  reasoningEffort,
  effortOptions,
  fastMode,
  thinkingMode,
  supportsThinking,
  permissionMode,
  permissionOptions,
  replyDetail,
  canResend,
  isMac,
  sendLabel,
  stopLabel,
  resendLabel,
  currentPermissionLabel,
  agentReplyDetailLabel,
  replyConciseLabel,
  replyDetailedLabel,
  sendShortcutLabel,
  onModelChange,
  onReasoningEffortChange,
  onFastModeChange,
  onThinkingModeChange,
  onPermissionModeChange,
  onReplyDetailChange,
  onSubmitPrompt,
  onStop,
  onResend
}: {
  threadId: string;
  online: boolean | null;
  running: boolean;
  pendingPrompt: string;
  draftClearNonce: number;
  model: string;
  modelOptions: Array<{ id: string; label: string }>;
  modelMeta: ReturnType<typeof modelOptionMeta>;
  modelCapability: EngineCapability | undefined;
  taskEngine: CliEngine;
  reasoningEffort: ReasoningEffort | "";
  effortOptions: ReasoningEffort[];
  fastMode: boolean;
  thinkingMode: boolean;
  supportsThinking: boolean;
  permissionMode: PermissionMode;
  permissionOptions: Array<{ value: PermissionMode; label: string }>;
  replyDetail: ReplyDetail;
  canResend: boolean;
  isMac: boolean;
  sendLabel: string;
  stopLabel: string;
  resendLabel: string;
  currentPermissionLabel: string;
  agentReplyDetailLabel: string;
  replyConciseLabel: string;
  replyDetailedLabel: string;
  sendShortcutLabel: string;
  onModelChange(model: string): void;
  onReasoningEffortChange(effort: ReasoningEffort): void;
  onFastModeChange(fast: boolean): void;
  onThinkingModeChange(thinking: boolean): void;
  onPermissionModeChange(mode: PermissionMode): void;
  onReplyDetailChange(detail: ReplyDetail): void;
  onSubmitPrompt(text: string): void;
  onStop(): void;
  onResend(): void;
}) {
  const { t, locale } = useI18n();
  const isMobile = useIsMobileConversation();
  const [prompt, setPrompt] = useState(() => loadTaskDraft(threadId));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftTimerRef = useRef<number | null>(null);

  // Parent forces clear after stop / send handled outside (nonce bump).
  useEffect(() => {
    if (draftClearNonce === 0) return;
    setPrompt("");
    saveTaskDraft(threadId, "");
  }, [draftClearNonce, threadId]);

  // Debounced draft persist — avoid sessionStorage writes on every keypress.
  useEffect(() => {
    if (draftTimerRef.current) window.clearTimeout(draftTimerRef.current);
    draftTimerRef.current = window.setTimeout(() => {
      saveTaskDraft(threadId, prompt);
      draftTimerRef.current = null;
    }, 300);
    return () => {
      if (draftTimerRef.current) window.clearTimeout(draftTimerRef.current);
    };
  }, [threadId, prompt]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`;
    textarea.style.overflowY = textarea.scrollHeight > 220 ? "auto" : "hidden";
  }, [prompt]);

  useEffect(() => {
    if (!isMobile) setSettingsOpen(false);
  }, [isMobile, threadId]);

  function submit() {
    if (!prompt.trim() || online !== true) return;
    const text = prompt.trim();
    setPrompt("");
    saveTaskDraft(threadId, "");
    onSubmitPrompt(text);
  }

  const modelLabel = modelOptions.find((option) => option.id === model)?.label
    || model
    || (locale === "en" ? "Model" : "模型");
  const settingsSummary = [
    modelLabel,
    reasoningEffort || null,
    (taskEngine === "cursor" || taskEngine === "codex") && modelMeta?.supportsFast && fastMode ? "Fast" : null,
    taskEngine === "cursor" && supportsThinking ? `Thinking ${thinkingMode ? "On" : "Off"}` : null,
    permissionOptions.find((option) => option.value === permissionMode)?.label || null
  ].filter(Boolean).join(" · ");
  const compactModeLabel = (taskEngine === "cursor" || taskEngine === "codex") && modelMeta?.supportsFast && fastMode
    ? "Fast"
    : taskEngine === "cursor" && supportsThinking
      ? `Think ${thinkingMode ? "On" : "Off"}`
      : "";

  const controls = (
    <>
      <label className="composer-permission">
        {locale === "en" ? "Model" : "模型"}
        <select
          value={model}
          onChange={(event) => {
            const next = event.target.value.split("[")[0] || event.target.value;
            onModelChange(next);
          }}
          disabled={!modelOptions.length}
        >
          {!modelOptions.length && <option value="">{locale === "en" ? "Host has not reported models" : "主机未上报模型列表"}</option>}
          {modelOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
      </label>
      {(taskEngine === "cursor" || taskEngine === "codex") && modelMeta?.supportsFast && (
        <label className="composer-permission composer-fast-toggle">
          Fast
          <input
            type="checkbox"
            checked={fastMode}
            onChange={(event) => onFastModeChange(event.target.checked)}
          />
        </label>
      )}
      {taskEngine === "cursor" && supportsThinking && (
        <label className="composer-permission composer-fast-toggle">
          Thinking
          <input
            type="checkbox"
            checked={thinkingMode}
            onChange={(event) => onThinkingModeChange(event.target.checked)}
          />
        </label>
      )}
      {taskEngine !== "gemini" && <label className="composer-permission">
        {taskEngine === "cursor" || taskEngine === "antigravity" || taskEngine === "pi" ? "Effort" : (locale === "en" ? "Effort" : "推理强度")}
        <select
          value={reasoningEffort}
          onChange={(event) => onReasoningEffortChange(event.target.value as ReasoningEffort)}
          disabled={!effortOptions.length}
          title={usesPerModelEffort(taskEngine) && !effortOptions.length ? "当前模型不支持 --effort" : undefined}
        >
          {!effortOptions.length && <option value="">—</option>}
          {effortOptions.map((option) => <option key={option} value={option}>{option}</option>)}
        </select>
      </label>}
      <label className="composer-permission">
        {currentPermissionLabel}
        <select value={permissionMode} onChange={(event) => onPermissionModeChange(normalizePermissionMode(event.target.value))}>
          {permissionOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      <label className="composer-reply-detail">
        {agentReplyDetailLabel}
        <select value={replyDetail} onChange={(event) => onReplyDetailChange(normalizeReplyDetail(event.target.value))}>
          <option value="concise">{replyConciseLabel}</option>
          <option value="detailed">{replyDetailedLabel}</option>
        </select>
      </label>
      {!isMobile && (
        <span className="send-shortcut">
          {isMac ? <><kbd>⌘</kbd> + <kbd>Enter</kbd></> : <><kbd>Ctrl</kbd> + <kbd>Enter</kbd></>}
          {" "}{sendShortcutLabel}
        </span>
      )}
    </>
  );

  return (
    <form className="composer" onSubmit={(event) => {
      event.preventDefault();
      submit();
    }}>
      <textarea
        ref={textareaRef}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={(event) => {
          const sendHotkey = isMac ? event.metaKey : event.ctrlKey;
          if (sendHotkey && event.key === "Enter") {
            event.preventDefault();
            submit();
          }
        }}
        placeholder={online === false
          ? "主机离线，可先编辑，恢复在线后再发送"
          : running
              ? "当前回合结束后执行…"
              : "继续这个任务…"}
      />
      <div className="composer-toolbar">
        {isMobile ? (
          <button
            type="button"
            className="composer-settings-btn"
            aria-expanded={settingsOpen}
            title={settingsSummary}
            onClick={() => setSettingsOpen(true)}
          >
            <span className="composer-settings-summary" aria-hidden="true">
              <span className="composer-settings-summary-item composer-settings-summary-model" title={modelLabel}>
                {modelLabel}
              </span>
              {reasoningEffort ? (
                <span className="composer-settings-summary-item composer-settings-summary-effort">
                  Effort {reasoningEffort}
                </span>
              ) : null}
              {compactModeLabel ? (
                <span className="composer-settings-summary-item composer-settings-summary-mode">
                  {compactModeLabel}
                </span>
              ) : null}
            </span>
            <span className="composer-settings-label">{t("composerSettings")}</span>
          </button>
        ) : (
          <small className="composer-controls">{controls}</small>
        )}
        <div className="composer-actions">
          {(running || pendingPrompt) && (
            <button type="button" className="stop" onClick={onStop} disabled={online !== true}>
              {stopLabel}
            </button>
          )}
          {canResend && !running && !pendingPrompt && (
            <button type="button" className="resend" onClick={onResend} disabled={online !== true}>
              {resendLabel}
            </button>
          )}
          <button
            className="send"
            disabled={online !== true || !prompt.trim()}
          >{sendLabel}</button>
        </div>
      </div>
      <GeminiModelCatalogNotice capability={modelCapability} />
      <MobileBottomSheet
        open={isMobile && settingsOpen}
        title={t("composerSettings")}
        onClose={() => setSettingsOpen(false)}
        closeLabel={t("composerSettingsClose")}
        className="composer-settings-sheet"
      >
        <div className="composer-settings-body">{controls}</div>
      </MobileBottomSheet>
    </form>
  );
});

/** Drop consecutive identical user bubbles (snapshot + turn.started race / queue drain). */
function dedupeAdjacentUserMessages<T extends { id: string; role: string; text: string }>(messages: T[]): T[] {
  if (messages.length < 2) return messages;
  const out: T[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text = message.text.trim();
      // Skip if the previous message is the same user text, or the last user bubble
      // (process/stage lines may sit between two identical YOU entries after races).
      const prev = out[out.length - 1];
      if (prev?.role === "user" && prev.text.trim() === text) continue;
      // indexOf(object) is reference-based; find last user by scanning instead.
      let lastUserIndex = -1;
      for (let i = out.length - 1; i >= 0; i -= 1) {
        if (out[i]?.role === "user") {
          lastUserIndex = i;
          break;
        }
      }
      if (lastUserIndex >= 0 && out[lastUserIndex]!.text.trim() === text) {
        // Only collapse when nothing but process/system noise sits between the two YOU bubbles.
        const between = out.slice(lastUserIndex + 1);
        const onlyNoise = between.every(
          (item) => item.role === "system" || isProcessStreamMessage(item)
        );
        if (onlyNoise && between.length > 0) continue;
        if (between.length === 0) continue;
      }
    }
    out.push(message);
  }
  return out;
}

/** Remove a waiting-queue item once the agent has actually started that prompt. */
function dropQueuedPrompt(
  queue: QueuedTurnItem[] | undefined,
  prompt: string
): QueuedTurnItem[] {
  if (!queue?.length) return queue ?? [];
  const text = prompt.trim();
  if (!text) return queue;
  const idx = queue.findIndex((item) => item.prompt.trim() === text);
  if (idx < 0) return queue;
  if (idx === 0) return queue.slice(1);
  return [...queue.slice(0, idx), ...queue.slice(idx + 1)];
}

/**
 * When the conversation was unmounted, localStorage / a missed empty queue event can leave
 * ghost waiting items that already appear as YOU bubbles. Drop FIFO heads that match the latest
 * YOU; if idle and every remaining item already appears in the transcript, clear the whole list.
 */
function pruneStaleQueueAgainstMessages(
  queue: QueuedTurnItem[],
  messages: Array<{ role: string; text: string }>,
  options?: { idle?: boolean }
): QueuedTurnItem[] {
  if (!queue.length) return queue;
  const userTexts = messages
    .filter((message) => message.role === "user")
    .map((message) => message.text.trim())
    .filter(Boolean);
  if (!userTexts.length) return queue;
  let next = [...queue];
  // Drop FIFO heads that already landed as the latest YOU (started while we were away).
  const lastUser = userTexts[userTexts.length - 1]!;
  while (next.length && next[0]!.prompt.trim() === lastUser) {
    next = next.slice(1);
  }
  // Idle + every waiting prompt already exists as a YOU bubble ⇒ ghosts from a finished run
  // (missed turn.queue.updated while unmounted). Keep queues that still have brand-new prompts.
  if (options?.idle && next.length && next.every((item) => userTexts.includes(item.prompt.trim()))) {
    return [];
  }
  return next;
}

function clientUpdateSnapshotIsFresh(runtime: HostRuntime, update: ClientUpdateState, occurredAt: string): boolean {
  const currentAt = Date.parse(runtime.clientUpdate?.updatedAt || "") || 0;
  const incomingAt = Date.parse(update.updatedAt) || 0;
  const currentEventAt = Date.parse(runtime.clientUpdateEventAt || "") || 0;
  const incomingEventAt = Date.parse(occurredAt) || 0;
  return incomingAt >= currentAt && incomingEventAt >= currentEventAt;
}

export function reduceEvent(
  runtime: HostRuntime,
  event: AgentEvent,
  maintenanceCommandIds?: ReadonlySet<string>,
  clientUpdateCommandIds?: ReadonlySet<string>
): HostRuntime {
  if (event.type === "turn.delta" && !event.delta) return runtime;
  const next = cloneRuntime(runtime);
  if (event.type === "host.status") {
    const currentAt = Date.parse(next.hostStatusAt || "") || 0;
    const incomingAt = Date.parse(event.occurredAt) || 0;
    const clientUpdateAt = Math.max(
      Date.parse(next.clientUpdateEventAt || "") || 0,
      Date.parse(next.clientUpdate?.updatedAt || "") || 0
    );
    if (incomingAt && Math.max(currentAt, clientUpdateAt) > incomingAt) return next;
    next.online = event.online;
    if (event.nodeInstalled === undefined) delete next.nodeInstalled;
    else next.nodeInstalled = event.nodeInstalled;
    if (event.nodeVersion) next.nodeVersion = event.nodeVersion;
    else delete next.nodeVersion;
    next.workspaces = event.workspaces;
    next.directoryBrowsing = event.directoryBrowsing === true;
    next.fileReveal = event.fileReveal === true;
    next.hostStatusAt = event.occurredAt;
    if (event.availableEngines) next.availableEngines = event.availableEngines;
    if (event.engineCapabilities) next.engineCapabilities = event.engineCapabilities;
    if (event.engineManagement) next.engineManagement = event.engineManagement;
    else delete next.engineManagement;
    const freshClientUpdate = event.clientUpdate && clientUpdateSnapshotIsFresh(next, event.clientUpdate, event.occurredAt);
    if (freshClientUpdate && event.clientUpdate) {
      next.clientUpdate = event.clientUpdate;
      next.clientUpdateEventAt = event.occurredAt;
    } else if (event.online && !event.clientUpdate && incomingAt > clientUpdateAt) {
      delete next.clientUpdate;
      next.clientUpdateEventAt = event.occurredAt;
    }
    if (event.agentVersion && (!event.clientUpdate || freshClientUpdate)) next.agentVersion = event.agentVersion;
    if (event.online) delete next.clientUpdateOfflineAt;
    else next.clientUpdateOfflineAt ??= Date.now();
    if (event.engineQuotas?.length) {
      next.engineQuotas = event.engineQuotas;
      next.quotaLoading = false;
    }
    return next;
  }
  if (event.type === "host.client.update.status") {
    if (clientUpdateSnapshotIsFresh(next, event.update, event.occurredAt)) {
      next.clientUpdate = event.update;
      next.clientUpdateEventAt = event.occurredAt;
    }
    return next;
  }
  if (event.type === "error" && event.commandId && !event.threadId) {
    const isMaintenanceError = event.commandId === next.engineManagement?.operation?.commandId
      || maintenanceCommandIds?.has(event.commandId) === true;
    if (isMaintenanceError) {
      next.engineCommandErrors = { ...(next.engineCommandErrors ?? {}), [event.commandId]: event.message };
      const errors = Object.entries(next.engineCommandErrors);
      if (errors.length > 20) next.engineCommandErrors = Object.fromEntries(errors.slice(-20));
    }
    const isClientUpdateError = event.commandId === next.clientUpdate?.commandId
      || clientUpdateCommandIds?.has(event.commandId) === true;
    if (isClientUpdateError) {
      next.clientUpdateCommandErrors = { ...(next.clientUpdateCommandErrors ?? {}), [event.commandId]: event.message };
      const errors = Object.entries(next.clientUpdateCommandErrors);
      if (errors.length > 20) next.clientUpdateCommandErrors = Object.fromEntries(errors.slice(-20));
    }
    return next;
  }
  if (event.type === "host.quota") {
    next.engineQuotas = event.engineQuotas;
    if (event.detail) next.quotaDetail = event.detail;
    else delete next.quotaDetail;
    next.quotaLoading = false;
    return next;
  }
  if (event.type === "host.file.revealed") {
    next.revealResult = event;
    return next;
  }
  if (event.type === "host.directory.selected") {
    next.directoryPick = {
      commandId: event.commandId,
      ...(event.path ? { path: event.path } : {}),
      ...(event.canceled !== undefined ? { canceled: event.canceled } : {}),
      ...(event.error ? { error: event.error } : {})
    };
    return next;
  }
  if (event.type === "host.directory.listed") {
    next.directoryListing = event;
    return next;
  }
  if (event.type === "thread.deleted") {
    delete next.tasks[event.threadId];
    return next;
  }
  if (event.type === "turn.queue.updated") {
    const task = next.tasks[event.threadId];
    if (task) {
      task.queuedTurns = event.items.map((item) => ({
        commandId: item.commandId,
        prompt: item.prompt
      }));
      task.updatedAt = Date.now() / 1000;
    }
    return next;
  }
  if (event.type === "sync.completed" || event.type === "sync.progress") return next;
  if (event.type === "usage.updated") {
    const task = next.tasks[event.threadId];
    // Merge, don't replace: a sample that omits the window size or input count
    // must not erase what we already learned, or the context chip blanks out.
    if (task) {
      task.contextUsage = mergeContextUsage(task.contextUsage, event.contextUsage);
      if (event.sessionContextUsage) {
        task.sessionContextUsage = mergeContextUsage(task.sessionContextUsage, event.sessionContextUsage);
      }
      if (event.turnContextUsage) {
        task.turnContextUsage = mergeContextUsage(task.turnContextUsage, event.turnContextUsage);
      }
    }
    return next;
  }
  if (event.type === "thread.heartbeat") {
    const task = next.tasks[event.threadId];
    if (task) {
      if (!task.activeTurnId && !isInProgressTaskStatus(task.status)) return next;
      if (task.activeTurnId && event.turnId && task.activeTurnId !== event.turnId) return next;
      if (typeof event.lastProgressAt === "number") task.lastProgressAt = event.lastProgressAt;
      if (event.turnId) task.activeTurnId = event.turnId;
      task.status = event.status;
    }
    return next;
  }
  if (event.type === "command.status") return next;
  if (event.type === "thread.history.page") {
    const existing = next.tasks[event.threadId];
    if (!existing) return next;
    existing.historyLoading = false;
    existing.hasOlderMessages = event.hasOlderMessages;
    const knownIds = new Set(existing.messages.map((message) => message.id));
    const knownText = new Set(existing.messages.map(messageIdentityKey));
    const older = sanitizeTranscriptMessages(event.messages).filter(
      (message) => !knownIds.has(message.id) && !knownText.has(messageIdentityKey(message))
    );
    if (older.length) {
      existing.messages = dedupeAdjacentUserMessages([...older, ...existing.messages]);
    }
    return next;
  }
  if (event.type === "thread.snapshot") {
    // Never resurrect a task the user already deleted in this session if event races.
    // (Agent also tombstones; this is a local guard.)
    const existing = next.tasks[event.threadId];
    const engine = event.cliEngine ?? existing?.cliEngine;
    const model = event.model ?? existing?.model;
    const reasoningEffort = event.reasoningEffort ?? existing?.reasoningEffort;
    const fast = event.fast ?? existing?.fast;
    const incomingRunInfo = event.runInfo;
    const existingRunInfo = existing?.runInfo;
    const runInfo = incomingRunInfo
      ? {
          ...(existingRunInfo ?? {}),
          ...incomingRunInfo,
          ...(incomingRunInfo.endpoint?.trim()
            ? { endpoint: incomingRunInfo.endpoint.trim() }
            : (existingRunInfo?.endpoint?.trim() ? { endpoint: existingRunInfo.endpoint.trim() } : {}))
        }
      : existingRunInfo;
    // Snapshots can race a live usage.updated event. Merge instead of replacing
    // so an older lightweight snapshot cannot roll the gauge back.
    const contextUsage = event.contextUsage
      ? mergeContextUsage(existing?.contextUsage, event.contextUsage)
      : existing?.contextUsage;
    const turnContextUsage = event.turnContextUsage
      ? mergeContextUsage(existing?.turnContextUsage, event.turnContextUsage)
      : existing?.turnContextUsage;
    const sessionContextUsage = event.sessionContextUsage
      ? mergeContextUsage(existing?.sessionContextUsage, event.sessionContextUsage)
      : existing?.sessionContextUsage;
    const providerSessionId = event.providerSessionId ?? existing?.providerSessionId;
    // Never let a stale snapshot push a recently active task down the list.
    const updatedAt = Math.max(
      Number(event.updatedAt) || 0,
      existing?.updatedAt ?? 0
    );
    // Prefer failed/interrupted over a later import that marked the same session "completed".
    const incomingStatus = String(event.status || "");
    const existingStatus = String(existing?.status || "");
    const preferExistingStatus = existing
      && /failed|error|interrupt|stop|cancel/i.test(existingStatus)
      && /completed|idle|unknown/i.test(incomingStatus);
    const hasLiveTurn = Boolean(event.activeTurnId?.trim());
    // A live activeTurnId means the agent still has a turn in flight. Do not let a
    // stale "completed"/"idle" status (common on Codex usage heartbeats) wipe it or
    // flip the list badge to「已完成」while deltas keep streaming.
    const rawStatus = preferExistingStatus ? existingStatus : (incomingStatus || existingStatus || "unknown");
    const status = hasLiveTurn && /^(completed|complete|success|succeeded|idle|unknown)$/i.test(rawStatus)
      ? "active"
      : rawStatus;
    const terminalStatus = !hasLiveTurn
      && (isFailedTaskStatus(status) || /^(completed|complete|success|succeeded|idle)$/i.test(status));
    // A snapshot without activeTurnId is authoritative unless an approval card is
    // still open. This lets reconnect/sync clear stale "processing" state.
    const activeTurnId = hasLiveTurn
      ? event.activeTurnId
      : (terminalStatus
        ? undefined
        : (existing?.approvals.length ? existing.activeTurnId : undefined));
    const incomingMessages = event.messages?.length ? event.messages : [];
    const hasOlderMessages = Boolean(event.hasOlderMessages);
    const rawMessages = sanitizeTranscriptMessages(
      incomingMessages.length
        ? mergeRecentWindowSnapshot(incomingMessages, existing?.messages, hasOlderMessages)
        : (existing?.messages ?? [])
    );
    // The agent reports the native cwd; path length cannot identify the real directory.
    const nextCwd = String(event.cwd || "").trim() || existing?.cwd || "";
    next.tasks[event.threadId] = {
      threadId: event.threadId,
      title: event.title || existing?.title || "未命名任务",
      cwd: nextCwd,
      ...(event.gitBranch
        ? { gitBranch: event.gitBranch }
        : (event.gitBranch === undefined && existing?.gitBranch ? { gitBranch: existing.gitBranch } : {})),
      status,
      updatedAt: updatedAt || Date.now() / 1000,
      // Prefer snapshot-persisted diff (survives reconnect); keep existing if absent.
      diff: ("diff" in event && typeof event.diff === "string")
        ? event.diff
        : (existing?.diff ?? ""),
      messages: dedupeAdjacentUserMessages(rawMessages),
      approvals: existing?.approvals ?? [],
      // Windowed tip: keep true if we already know there are older pages locally,
      // unless the agent says the snapshot is complete (hasOlderMessages === false).
      hasOlderMessages: event.hasOlderMessages === false
        ? false
        : Boolean(event.hasOlderMessages || existing?.hasOlderMessages),
      ...(typeof event.messageTotal === "number"
        ? { messageTotal: event.messageTotal }
        : (existing?.messageTotal != null ? { messageTotal: existing.messageTotal } : {})),
      ...(engine ? { cliEngine: engine } : {}),
      ...(activeTurnId ? { activeTurnId } : {}),
      ...(typeof event.lastProgressAt === "number" ? { lastProgressAt: event.lastProgressAt } : (existing?.lastProgressAt != null ? { lastProgressAt: existing.lastProgressAt } : {})),
      ...(providerSessionId ? { providerSessionId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(event.thinking !== undefined ? { thinking: event.thinking } : (existing?.thinking !== undefined ? { thinking: existing.thinking } : {})),
      ...(fast !== undefined ? { fast } : {}),
      ...(runInfo ? { runInfo } : {}),
      ...(contextUsage ? { contextUsage } : {}),
      ...(sessionContextUsage ? { sessionContextUsage } : {}),
      ...(turnContextUsage ? { turnContextUsage } : {}),
      // Preserve agent queue state — snapshots do not carry it and must not wipe it.
      // Use !== undefined so an empty [] (queue finished) is kept and not treated as "missing".
      ...(existing?.queuedTurns !== undefined ? { queuedTurns: existing.queuedTurns } : {})
    };
    // Collapse Claude/Grok import clones: same engine + native session id → keep one task.
    if (engine && engine !== "codex" && providerSessionId) {
      for (const [id, task] of Object.entries(next.tasks)) {
        if (id === event.threadId) continue;
        if (task.cliEngine !== engine) continue;
        const sameNative = task.providerSessionId === providerSessionId
          || task.threadId === providerSessionId
          || (providerSessionId && event.threadId === task.providerSessionId);
        if (!sameNative) continue;
        // Prefer AnytimeVibe UUID task (threadId !== providerSessionId) over native-keyed import.
        const keepIncoming = event.threadId !== providerSessionId || task.threadId === providerSessionId;
        if (keepIncoming) {
          // Merge useful fields from the clone before drop.
          const kept = next.tasks[event.threadId]!;
          if (/failed|error|interrupt|stop|cancel/i.test(task.status) && /completed|idle|unknown/i.test(kept.status)) {
            kept.status = task.status;
          }
          kept.updatedAt = Math.max(kept.updatedAt, task.updatedAt);
          if (!kept.messages.length && task.messages.length) kept.messages = task.messages;
          delete next.tasks[id];
        } else {
          const kept = task;
          if (/failed|error|interrupt|stop|cancel/i.test(status) && /completed|idle|unknown/i.test(kept.status)) {
            kept.status = status;
          }
          kept.updatedAt = Math.max(kept.updatedAt, updatedAt);
          if (providerSessionId) kept.providerSessionId = providerSessionId;
          delete next.tasks[event.threadId];
        }
      }
    }
    return next;
  }
  if (event.type === "error") {
    if (event.threadId && next.tasks[event.threadId]) {
      const task = next.tasks[event.threadId]!;
      if (!isFailedTaskStatus(task.status)) task.status = "failed";
      delete task.activeTurnId;
      if (event.message) {
        const text = event.message.trim();
        const norm = normalizeSystemErrorText(text).toLowerCase();
        const already = Boolean(norm) && task.messages.some(
          (message) => message.role === "system" && normalizeSystemErrorText(message.text).toLowerCase() === norm
        );
        if (text && !already) {
          task.messages.push({
            id: event.eventId,
            role: "system",
            text: text.startsWith("错误") || text.startsWith("任务失败") || text.startsWith("Error")
              ? text
              : `错误：${text}`
          });
        }
      }
    }
    return next;
  }
  if (event.type === "request.resolved") {
    if (event.threadId) {
      const task = next.tasks[event.threadId];
      if (task) task.approvals = task.approvals.filter((approval: Approval) => approval.requestId !== event.requestId);
    } else {
      for (const task of Object.values(next.tasks)) {
        task.approvals = task.approvals.filter((approval: Approval) => approval.requestId !== event.requestId);
      }
    }
    return next;
  }
  const task = next.tasks[event.threadId] ?? {
    threadId: event.threadId,
    title: "进行中的任务",
    cwd: "",
    status: "active",
    updatedAt: Date.now() / 1000,
    diff: "",
    messages: [],
    approvals: []
  };
  next.tasks[event.threadId] = task;
  task.updatedAt = Date.now() / 1000;
  if (event.type === "turn.info") {
    // Merge so a later model-only turn.info does not wipe endpoint from the first sample.
    task.runInfo = {
      ...(task.runInfo ?? {}),
      ...event.runInfo,
      ...(event.runInfo.endpoint?.trim()
        ? { endpoint: event.runInfo.endpoint.trim() }
        : (task.runInfo?.endpoint?.trim() ? { endpoint: task.runInfo.endpoint.trim() } : {}))
    };
    task.cliEngine = event.runInfo.engine;
    if (event.runInfo.model) task.model = event.runInfo.model;
    if (event.runInfo.reasoningEffort) task.reasoningEffort = event.runInfo.reasoningEffort;
    if (event.runInfo.thinking !== undefined) task.thinking = event.runInfo.thinking;
    if (event.runInfo.fast !== undefined) task.fast = event.runInfo.fast;
    return next;
  }
  if (event.type === "turn.started") {
    task.status = "active";
    task.activeTurnId = event.turnId;
    task.turnContextUsage = undefined;
    // Snapshot / prior turn.started may already include the user turn. Avoid duplicate YOU bubbles
    // (especially when a durable-queued follow-up starts right after the previous turn).
    // Headless path often omits prompt when the user message was already snapshotted — still drop
    // the matching waiting-queue item using the last YOU bubble.
    const promptFromEvent = event.prompt?.trim() || "";
    if (promptFromEvent) {
      const already = task.messages.some(
        (item: Task["messages"][number]) => item.role === "user" && item.text.trim() === promptFromEvent
      );
      if (!already) {
        task.messages.push({ id: event.eventId, role: "user", text: promptFromEvent });
      }
    }
    const lastUserText = [...task.messages]
      .reverse()
      .find((item: Task["messages"][number]) => item.role === "user")
      ?.text
      ?.trim() || "";
    const queuePrompt = promptFromEvent || lastUserText;
    if (queuePrompt && task.queuedTurns !== undefined) {
      task.queuedTurns = dropQueuedPrompt(task.queuedTurns, queuePrompt);
    }
    task.messages = dedupeAdjacentUserMessages(task.messages);
  }
  if (event.type === "turn.delta") {
    const id = `assistant:${event.turnId}:${event.itemId}`;
    const message = task.messages.find((item: Task["messages"][number]) => item.id === id);
    if (message) message.text += event.delta;
    else task.messages.push({ id, role: "assistant", text: event.delta });
  }
  if (event.type === "turn.completed") {
    task.status = event.status;
    delete task.activeTurnId;
    // Finished turns should not linger in the waiting list (missed turn.queue.updated / headless
    // turn.started without prompt while the conversation was unmounted).
    const lastUserText = [...task.messages]
      .reverse()
      .find((item: Task["messages"][number]) => item.role === "user")
      ?.text
      ?.trim() || "";
    if (lastUserText && task.queuedTurns?.length) {
      task.queuedTurns = dropQueuedPrompt(task.queuedTurns, lastUserText);
    }
    // Materialize empty queue after completion so remount does not resurrect localStorage ghosts.
    if (!task.queuedTurns?.length) {
      task.queuedTurns = [];
    }
    if (event.contextUsage) task.contextUsage = mergeContextUsage(task.contextUsage, event.contextUsage);
    if (event.sessionContextUsage) {
      task.sessionContextUsage = mergeContextUsage(task.sessionContextUsage, event.sessionContextUsage);
    }
    if (event.turnContextUsage) task.turnContextUsage = mergeContextUsage(task.turnContextUsage, event.turnContextUsage);
    const errText = event.errorMessage?.trim();
    if (errText) {
      const norm = normalizeSystemErrorText(errText).toLowerCase();
      const already = Boolean(norm) && task.messages.some(
        (message: Task["messages"][number]) => message.role === "system" && normalizeSystemErrorText(message.text).toLowerCase() === norm
      );
      if (!already) {
        task.messages.push({
          id: event.eventId,
          role: "system",
          text: errText.startsWith("错误") || errText.startsWith("任务失败") ? errText : `错误：${errText}`
        });
      }
    } else if (isTaskExecutionFailure(event.status)) {
      const hasSystem = task.messages.some((message: Task["messages"][number]) => message.role === "system" && isErrorSystemMessage(message.text));
      if (!hasSystem) {
        task.messages.push({
          id: event.eventId,
          role: "system",
          text: `任务失败（${event.status}）。请查看下方错误说明，或在电脑端客户端「任务 → 接力」查看 CLI 输出。`
        });
      }
    }
  }
  if (event.type === "diff.updated") task.diff = event.diff;
  if (event.type === "approval.requested") {
    // Replace same requestId so a richer completed payload can upgrade a sparse started card.
    task.approvals = task.approvals.filter((item: Approval) => item.requestId !== event.requestId);
    task.approvals.push(event);
  }
  return next;
}

function ErrorBanner({ message, clear }: { message: string; clear(): void }) {
  return (
    <button type="button" className="error-banner" onClick={clear}>
      <span className="error-banner-text">{message}</span>
      <span className="error-banner-close">关闭</span>
    </button>
  );
}

function ClientDownloads({ downloads }: { downloads: Health["clientDownloads"] }) {
  if (!downloads.windows && !downloads.mac) {
    return <div className="client-downloads"><span>桌面客户端</span><button type="button" className="client-download-soon" onClick={() => window.alert("macOS 客户端正在准备中，敬请期待。")}>macOS · 敬请期待</button></div>;
  }
  return <div className="client-downloads">
    <span>桌面客户端</span>
    {downloads.windows && <a href={downloads.windows}>Windows</a>}
    {downloads.mac
      ? <a href={downloads.mac}>macOS</a>
      : <button type="button" className="client-download-soon" title="敬请期待" onClick={() => window.alert("macOS 客户端正在准备中，敬请期待。当前可先使用 Windows 版随码。")}>macOS · 敬请期待</button>}
  </div>;
}

const featuredEngines: Array<{ engine: CliEngine; vendor: string; product: string }> = [
  { engine: "codex", vendor: "OpenAI", product: "Codex" },
  { engine: "claude", vendor: "Anthropic", product: "Claude Code" },
  { engine: "grok", vendor: "xAI", product: "Grok Build" },
  { engine: "cursor", vendor: "Cursor", product: "Cursor Agent" },
  { engine: "antigravity", vendor: "Google", product: "Antigravity" },
  { engine: "gemini", vendor: "Google", product: "Gemini CLI" },
  { engine: "pi", vendor: "Pi", product: "Coding Agent" }
];

function FeaturedEngines() {
  return <section className="featured-engines" aria-label="支持的 AI 编程引擎">
    <div className="featured-engines-head">
      <span>主流模型厂商</span>
      <strong>七款均已支持 · 一台主机自由选择</strong>
    </div>
    <div className="featured-engine-grid" role="list">
      {featuredEngines.map((item) => <article className={`featured-engine featured-engine-${item.engine}`} role="listitem" key={item.engine}>
        <span className="featured-engine-logo"><EngineLogo engine={item.engine} size={38} /></span>
        <span className="featured-engine-copy">
          <strong>{item.vendor}</strong>
          <small>{item.product}</small>
        </span>
      </article>)}
    </div>
  </section>;
}

function AuthScreen({ health, onAuthenticated }: { health: Health; onAuthenticated(user: User): void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [registering, setRegistering] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      const endpoint = health.needsSetup ? "/api/setup" : registering ? "/api/auth/register" : "/api/auth/login";
      const response = await api<{ user: User }>(endpoint, {
        method: "POST",
        body: JSON.stringify(health.needsSetup ? { username, password, setupToken } : { username, password })
      });
      onAuthenticated(response.user);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "登录失败");
    } finally {
      setLoading(false);
    }
  }

  return <main className="auth-shell">
    <section className="auth-story">
      <p className="eyebrow">随码 · 随时续码</p>
      <h1><span>随时随地，</span><span>灵感不断。</span></h1>
      <p>随时从手机发起或继续电脑上的 AI 编程任务。Codex、Claude Code、Grok Build、Cursor Agent、Google Antigravity、Gemini CLI 与 Pi 在你的 Windows 或 macOS 主机上运行；云端仅转发加密消息，源码、凭据与工作区始终留在本机。</p>
      <FeaturedEngines />
      <div className="signal-line"><span />端到端加密 · 本机执行</div>
      <ClientDownloads downloads={health.clientDownloads} />
    </section>
    <form className="auth-card" onSubmit={submit}>
      <div className="mark" aria-hidden="true"><img src="/icon.svg" alt="" /></div>
      <h2>{health.needsSetup ? "初始化服务" : registering ? "创建个人空间" : "进入随码"}</h2>
      <p>{health.needsSetup ? "创建首个管理员账号，开启你的随码服务。" : registering ? "注册后即可配对自己的电脑，数据与其他用户隔离。" : "登录后随时接住本机 AI 编程任务。"}</p>
      {health.needsSetup && <label>设置令牌<input value={setupToken} onChange={(event) => setSetupToken(event.target.value)} required /></label>}
      <label>
        用户名 / 邮箱
        <input
          autoComplete="username"
          inputMode="email"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          required
          placeholder={registering || health.needsSetup ? "用户名或邮箱" : undefined}
        />
      </label>
      <label>密码<input type="password" autoComplete={health.needsSetup || registering ? "new-password" : "current-password"} minLength={health.needsSetup || registering ? 6 : undefined} value={password} onChange={(event) => setPassword(event.target.value)} required placeholder={health.needsSetup || registering ? "至少 6 位" : undefined} /></label>
      {error && <p className="form-error">{error}</p>}
      <button className="primary" disabled={loading}>{loading ? "处理中…" : health.needsSetup ? "创建管理员" : registering ? "注册并登录" : "登录"}</button>
      {!health.needsSetup && health.registrationEnabled && <button type="button" className="auth-switch" onClick={() => { setRegistering((value) => !value); setError(""); }}>{registering ? "已有账号？返回登录" : "没有账号？立即注册"}</button>}
    </form>
  </main>;
}

export function App() {
  const mobileConversation = useIsMobileConversation();
  const [health, setHealth] = useState<Health | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [hosts, setHosts] = useState<Host[]>([]);
  const [hostOrder, setHostOrder] = useState<string[]>(() => loadHostOrder());
  const [draggingHostId, setDraggingHostId] = useState<string | null>(null);
  const [dropTargetHostId, setDropTargetHostId] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<Record<string, HostRuntime>>({});
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<"hosts" | "tasks" | "conversation">("hosts");
  const socketRef = useRef<WebSocket | null>(null);
  const relayHostOnlineRef = useRef(new Map<string, boolean>());
  const maintenanceCommandIdsRef = useRef(new Map<string, Set<string>>());
  const clientUpdateCommandIdsRef = useRef(new Map<string, Set<string>>());
  const reconnectTimerRef = useRef<number | null>(null);
  const hostOfflineTimersRef = useRef(new Map<string, number>());
  const [error, setError] = useState("");
  const [pairingOpen, setPairingOpen] = useState(false);
  const [renameHostTarget, setRenameHostTarget] = useState<Host | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [engineManagementOpen, setEngineManagementOpen] = useState(false);
  const [engineMaintenanceRequests, setEngineMaintenanceRequests] = useState<Record<string, EngineMaintenanceRequest>>({});
  const [clientUpdateOpen, setClientUpdateOpen] = useState(false);
  const [clientUpdateRequests, setClientUpdateRequests] = useState<Record<string, ClientUpdateRequest>>({});
  const clientUpdateRequestsRef = useRef(clientUpdateRequests);
  clientUpdateRequestsRef.current = clientUpdateRequests;
  const [clientUpdateTick, setClientUpdateTick] = useState(Date.now);
  const [accountOpen, setAccountOpen] = useState(false);
  const [pushStatus, setPushStatus] = useState<"idle" | "syncing" | "enabled">("idle");
  const [syncStatus, setSyncStatus] = useState<Record<string, string>>({});
  const { locale, setLocale, t } = useI18n();
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() => normalizePermissionMode(localStorage.getItem("permission-mode")));
  const [replyDetail, setReplyDetail] = useState<ReplyDetail>(() => normalizeReplyDetail(localStorage.getItem(REPLY_DETAIL_STORAGE_KEY)));
  const [taskQuery, setTaskQuery] = useState("");
  /** Quick filter task list by coding engine; null = all engines. */
  const [engineFilter, setEngineFilter] = useState<CliEngine | null>(null);
  const taskSearchTimerRef = useRef<number | null>(null);
  const autoSyncedHostsRef = useRef(new Set<string>());
  const knownHostIdsRef = useRef<string[]>([]);
  const replayingHostIdsRef = useRef(new Set<string>());
  const replayRequiredHostIdsRef = useRef(new Set<string>());
  const replayRetryTimersRef = useRef(new Map<string, number>());
  const replayPromisesRef = useRef(new Map<string, Promise<void>>());
  const bufferedEnvelopesRef = useRef(new Map<string, EncryptedEnvelope[]>());
  const [keyAuthorizationStatus, setKeyAuthorizationStatus] = useState<Record<string, "missing" | "authorizing">>({});
  /** In-flight key authorization; shared so concurrent callers can await the same run. */
  const keyAuthorizationPromisesRef = useRef(new Map<string, Promise<void>>());
  /** After task.create, auto-select the first new threadId not in this set. */
  const pendingNewTaskRef = useRef<{
    hostId: string;
    knownIds: Set<string>;
    expiresAt: number;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  } | null>(null);
  /** In-page only: refresh shows the tip again if the client is still outdated. */
  const [clientUpdateDismissed, setClientUpdateDismissed] = useState(false);

  const clientUpdateNeedsClock = Object.values(clientUpdateRequests).some((request) => request.state === "sending" || request.state === "waiting")
    || Object.values(runtime).some((hostRuntime) => {
      const offlineAt = hostRuntime.clientUpdateOfflineAt ?? (Date.parse(hostRuntime.clientUpdate?.updatedAt || "") || Date.now());
      return hostRuntime.online !== true && clientUpdateIsActive(hostRuntime.clientUpdate) && Date.now() - offlineAt < 5 * 60_000;
    });
  useEffect(() => {
    if (!clientUpdateNeedsClock) return;
    setClientUpdateTick(Date.now());
    const timer = window.setInterval(() => setClientUpdateTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [clientUpdateNeedsClock]);
  useEffect(() => {
    setClientUpdateRequests((current) => {
      let changed = false;
      const next = { ...current };
      for (const [hostId, request] of Object.entries(current)) {
        const hostRuntime = runtime[hostId];
        const reconciled = reconcileClientUpdateRequest(request, hostRuntime?.clientUpdate,
          hostRuntime?.clientUpdateCommandErrors?.[request.commandId], Date.now());
        if (reconciled === request) continue;
        next[hostId] = reconciled;
        changed = true;
      }
      return changed ? next : current;
    });
  }, [runtime, clientUpdateRequests, clientUpdateTick]);

  useEffect(() => {
    setEngineMaintenanceRequests((current) => {
      let changed = false;
      const next = { ...current };
      for (const [hostId, request] of Object.entries(current)) {
        const hostRuntime = runtime[hostId];
        const operation = hostRuntime?.engineManagement?.operation;
        const operationMatches = operation?.commandId === request.commandId;
        const error = hostRuntime?.engineCommandErrors?.[request.commandId]
          || (shouldFailMissingEngineOperation(request, hostRuntime) ? t("engineOperationLost") : undefined);
        if (operationMatches) {
          const state = operation.phase === "completed" || operation.phase === "failed"
            ? operation.phase
            : "running";
          const detail = operation.phase === "failed" ? (error || operation.detail) : undefined;
          if (request.state !== state || request.error !== detail) {
            next[hostId] = { ...request, state, ...(detail ? { error: detail } : {}) };
            if (!detail && request.error) delete next[hostId]!.error;
            changed = true;
          }
          if (state === "completed" || state === "failed") {
            maintenanceCommandIdsRef.current.get(hostId)?.delete(request.commandId);
          }
          continue;
        }
        if (error && (request.state !== "failed" || request.error !== error)) {
          next[hostId] = { ...request, state: "failed", error };
          maintenanceCommandIdsRef.current.get(hostId)?.delete(request.commandId);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [runtime, t]);
  useEffect(() => {
    // Drop legacy session dismiss so "稍后" from older builds cannot hide tips forever.
    try { sessionStorage.removeItem("client-update-dismissed"); } catch { /* ignore */ }
  }, []);
  function selectTask(threadId: string) {
    setSelectedTaskId(threadId);
    setMobilePane("conversation");
    scrollWindowTop();
  }

  function markExpectingNewTask(
    hostId: string,
    knownIds: Iterable<string>,
    prefs?: { model?: string; reasoningEffort?: ReasoningEffort }
  ) {
    pendingNewTaskRef.current = {
      hostId,
      knownIds: new Set(knownIds),
      expiresAt: Date.now() + 90_000,
      ...(prefs?.model ? { model: prefs.model } : {}),
      ...(prefs?.reasoningEffort ? { reasoningEffort: prefs.reasoningEffort } : {})
    };
  }

  function maybeSelectNewTask(hostId: string, threadId: string | undefined) {
    if (!threadId) return;
    const pending = pendingNewTaskRef.current;
    if (!pending || pending.hostId !== hostId) return;
    if (Date.now() > pending.expiresAt) {
      pendingNewTaskRef.current = null;
      return;
    }
    if (pending.knownIds.has(threadId)) return;
    pendingNewTaskRef.current = null;
    // Bind create-dialog model/effort before conversation mounts (snapshot may lag).
    if (pending.model || pending.reasoningEffort) {
      saveTaskUiPrefs(threadId, {
        ...(pending.model ? { model: pending.model } : {}),
        ...(pending.reasoningEffort ? { reasoningEffort: pending.reasoningEffort } : {})
      });
    }
    selectTask(threadId);
  }

  useEffect(() => {
    let active = true;
    let retryTimer: number | null = null;
    const loadHealth = async () => {
      try {
        const value = await retryApiRequest(() => api<Health>("/api/health"), { attempts: 3, delayMs: 700 });
        if (!active) return;
        setHealth(value);
        setError((current) => isApiConnectionError(current) ? "" : current);
        if (!value.needsSetup) {
          const session = await api<{ user: User }>("/api/auth/session").catch(() => null);
          if (active && session) setUser(session.user);
        }
      } catch (loadError) {
        if (!active) return;
        setError(loadError instanceof Error ? loadError.message : String(loadError));
        retryTimer = window.setTimeout(() => { void loadHealth(); }, 5000);
      }
    };
    void loadHealth();
    return () => {
      active = false;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, []);

  useEffect(() => {
    if (!user || !health?.vapidPublicKey) {
      setPushStatus("idle");
      return;
    }
    let active = true;
    syncPushSubscription(health.vapidPublicKey).then((status) => {
      if (active) setPushStatus(status === "enabled" ? "enabled" : "idle");
    }).catch(() => {
      if (active) setPushStatus("idle");
    });
    return () => { active = false; };
  }, [user, health?.vapidPublicKey]);

  const applyEnvelope = useEffectEvent(async (envelope: EncryptedEnvelope) => {
    // A live envelope may also be returned by durable replay. Persisted
    // sequences are the relay's cursor; ignore a replay duplicate before it
    // can append a delta or roll a snapshot back.
    if (envelope.persist) {
      const lastApplied = Number(localStorage.getItem(`sync:${envelope.hostId}`) ?? 0);
      if (Number.isFinite(lastApplied) && envelope.sequence <= lastApplied) return;
    }
    const key = await getHostKey(envelope.hostId);
    if (!key) return;
    const decrypted = await openEnvelope<unknown>(key, envelope);
    const event = parseAgentEventCompat(decrypted);
    if (!event) {
      const eventType = decrypted && typeof decrypted === "object" && "type" in decrypted
        ? String((decrypted as { type?: unknown }).type ?? "unknown")
        : "unknown";
      console.warn(`[protocol] ignored unknown agent event type: ${eventType}`);
      return;
    }
    if (event.type === "sync.progress") {
      setSyncStatus((current) => ({
        ...current,
        [envelope.hostId]: `${t("syncing")} ${event.current}/${event.total}`
      }));
      return;
    }
    if (event.type === "sync.completed") {
      const label = event.partial
        ? (locale === "en" ? `Synced recent ${event.threadCount}` : `已同步最近 ${event.threadCount} 个`)
        : (locale === "en" ? `Synced ${event.threadCount}` : `已同步 ${event.threadCount} 个任务`);
      setSyncStatus((current) => ({ ...current, [envelope.hostId]: label }));
      window.setTimeout(() => {
        setSyncStatus((current) => {
          const value = current[envelope.hostId];
          if (!value || value.startsWith(t("syncing"))) return current;
          const next = { ...current };
          delete next[envelope.hostId];
          return next;
        });
      }, 3000);
    } else {
      // host.status is encrypted live state — update local UI only.
      // Never PATCH name from here: agent may still hold a stale name and would overwrite web renames.
      if (event.type === "host.status") {
        cacheWorkspaces(envelope.hostId, event.workspaces);
        setHosts((current) => current.map((item) => {
          if (item.id !== envelope.hostId) return item;
          return {
            ...item,
            ...(event.name ? { name: event.name } : {}),
            ...(event.codexVersion ? { codexVersion: event.codexVersion } : {}),
            ...(event.platform ? { platform: event.platform } : {})
          };
        }));
      }
      setRuntime((current) => {
        let hostRuntime = reduceEvent(
          current[envelope.hostId] ?? emptyRuntime(),
          event,
          maintenanceCommandIdsRef.current.get(envelope.hostId),
          clientUpdateCommandIdsRef.current.get(envelope.hostId)
        );
        // Decryption can finish after a disconnect; an old snapshot must not revive presence.
        if (socketRef.current?.readyState !== WebSocket.OPEN || relayHostOnlineRef.current.get(envelope.hostId) === false) {
          hostRuntime = applyHostConnection(hostRuntime, false);
        }
        return { ...current, [envelope.hostId]: hostRuntime };
      });
      // Auto-open the task just created via the new-task dialog.
      if ("threadId" in event && typeof event.threadId === "string") {
        maybeSelectNewTask(envelope.hostId, event.threadId);
      }
    }
    if (envelope.persist) localStorage.setItem(`sync:${envelope.hostId}`, String(envelope.sequence));
  });

  // Replay and live WebSocket delivery share the same state store. Serialize
  // both paths per host so an older snapshot cannot finish decrypting after a
  // newer error/completion event and roll the conversation back.
  const envelopeQueuesRef = useRef(new Map<string, SerialPromiseQueue>());
  const handleEnvelope = useEffectEvent((envelope: EncryptedEnvelope) => {
    if (replayingHostIdsRef.current.has(envelope.hostId) || replayRequiredHostIdsRef.current.has(envelope.hostId)) {
      const buffered = bufferedEnvelopesRef.current.get(envelope.hostId) ?? [];
      buffered.push(envelope);
      bufferedEnvelopesRef.current.set(envelope.hostId, buffered);
      return Promise.resolve();
    }
    let queue = envelopeQueuesRef.current.get(envelope.hostId);
    if (!queue) {
      queue = new SerialPromiseQueue();
      envelopeQueuesRef.current.set(envelope.hostId, queue);
    }
    return queue.run(() => applyEnvelope(envelope));
  });

  // Keep durable replay behind the same host queue as live envelopes. This is
  // important when key authorization or a manual refresh runs while the live
  // socket is already open: replaying an older snapshot must finish first.
  const replayHostEvents = useEffectEvent((hostId: string, initialAfter: number): Promise<void> => {
    const existing = replayPromisesRef.current.get(hostId);
    if (existing) return existing;

    let queue = envelopeQueuesRef.current.get(hostId);
    if (!queue) {
      queue = new SerialPromiseQueue();
      envelopeQueuesRef.current.set(hostId, queue);
    }

    // Mark the host before the first await. Messages arriving while the HTTP
    // replay is in flight are held until the durable cursor has caught up.
    replayingHostIdsRef.current.add(hostId);
    const promise = (async () => {
      let canDecrypt = false;
      let replayFailed = false;
      try {
        // A host without a browser key cannot be decrypted yet. Its durable
        // events will be replayed again after authorization completes.
        if (!await getHostKey(hostId)) return;
        canDecrypt = true;
        await queue.run(async () => {
          let after = Math.max(
            initialAfter,
            Number(localStorage.getItem(`sync:${hostId}`) ?? 0) || 0
          );
          let bootstrap = after === 0;
          for (let page = 0; page < 100; page += 1) {
            const sync = await api<{ events: EncryptedEnvelope[]; nextSequence: number; hasMore?: boolean }>(
              buildSyncReplayUrl(hostId, after, bootstrap)
            );
            for (const envelope of sync.events) {
              const parsed = parseEncryptedEnvelope(envelope);
              if (parsed) await applyEnvelope(parsed);
            }
            bootstrap = false;
            const next = Number(sync.nextSequence);
            if (!sync.hasMore || !Number.isFinite(next) || next <= after) break;
            after = next;
          }
        });

        // The relay preserves host sequence order, but the browser may receive
        // live frames while replay is awaiting the database. Flush those frames
        // in sequence order after replay; applyEnvelope de-duplicates frames
        // already included in the durable pages.
        for (;;) {
          const buffered = bufferedEnvelopesRef.current.get(hostId) ?? [];
          bufferedEnvelopesRef.current.delete(hostId);
          if (!buffered.length) break;
          buffered.sort((left, right) => left.sequence - right.sequence);
          await queue.run(async () => {
            for (const envelope of buffered) await applyEnvelope(envelope);
          });
        }
        replayRequiredHostIdsRef.current.delete(hostId);
        const retryTimer = replayRetryTimersRef.current.get(hostId);
        if (retryTimer !== undefined) {
          window.clearTimeout(retryTimer);
          replayRetryTimersRef.current.delete(hostId);
        }
      } catch (replayError) {
        replayFailed = true;
        replayRequiredHostIdsRef.current.add(hostId);
        // A transient replay failure must not strand frames received during
        // the barrier. Apply only the non-persisted live tail now; persisted
        // frames remain buffered until the durable gap can be replayed.
        if (canDecrypt) {
          const buffered = bufferedEnvelopesRef.current.get(hostId) ?? [];
          bufferedEnvelopesRef.current.delete(hostId);
          const transient = buffered.filter((envelope) => !envelope.persist);
          const durable = buffered.filter((envelope) => envelope.persist);
          if (durable.length) bufferedEnvelopesRef.current.set(hostId, durable);
          transient.sort((left, right) => left.sequence - right.sequence);
          if (transient.length) {
            await queue.run(async () => {
              for (const envelope of transient) await applyEnvelope(envelope);
            }).catch(() => undefined);
          }
        }
        if (!replayRetryTimersRef.current.has(hostId)) {
          const retryTimer = window.setTimeout(() => {
            replayRetryTimersRef.current.delete(hostId);
            const after = Number(localStorage.getItem(`sync:${hostId}`) ?? 0);
            void replayHostEvents(hostId, after).catch((retryError) => setError(retryError.message));
          }, 2000);
          replayRetryTimersRef.current.set(hostId, retryTimer);
        }
        throw replayError;
      } finally {
        replayingHostIdsRef.current.delete(hostId);
        // Frames received before key authorization cannot be decrypted and are
        // superseded by the next durable replay after the key is available.
        if (!canDecrypt) {
          replayRequiredHostIdsRef.current.delete(hostId);
          bufferedEnvelopesRef.current.delete(hostId);
        } else if (!replayFailed) {
          bufferedEnvelopesRef.current.delete(hostId);
        }
        replayPromisesRef.current.delete(hostId);
      }
    })();
    replayPromisesRef.current.set(hostId, promise);
    return promise;
  });

  const updateHostStatus = useEffectEvent((hostId: string, online: boolean) => {
    relayHostOnlineRef.current.set(hostId, online);
    const pendingTimer = hostOfflineTimersRef.current.get(hostId);
    if (pendingTimer) window.clearTimeout(pendingTimer);
    hostOfflineTimersRef.current.delete(hostId);
    if (online) {
      setRuntime((current) => ({ ...current, [hostId]: applyHostConnection(current[hostId] ?? emptyRuntime(), true) }));
      return;
    }
    const timer = window.setTimeout(() => {
      hostOfflineTimersRef.current.delete(hostId);
      setRuntime((current) => ({
        ...current,
        [hostId]: applyHostConnection(current[hostId] ?? emptyRuntime(), false)
      }));
    }, 1500);
    hostOfflineTimersRef.current.set(hostId, timer);
  });

  async function authorizeExistingHost(hostId: string): Promise<void> {
    const inFlight = keyAuthorizationPromisesRef.current.get(hostId);
    if (inFlight) return inFlight;

    const promise = (async () => {
      setKeyAuthorizationStatus((current) => ({ ...current, [hostId]: "authorizing" }));
      try {
        const keyPair = await generatePairingKeyPair();
        const clientPublicKey = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
        const authorization = await api<{ pairingId: string; agentPublicKey: JsonWebKey }>(`/api/hosts/${hostId}/key-authorizations`, {
          method: "POST",
          body: JSON.stringify({ clientPublicKey })
        });
        const pairingKey = await derivePairingKey(keyPair.privateKey, authorization.agentPublicKey, authorization.pairingId);
        let wrappedSyncKey: { nonce: string; ciphertext: string } | null = null;
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const status = await api<{ status: string; wrappedSyncKey?: { nonce: string; ciphertext: string } }>(`/api/pairings/${authorization.pairingId}/status`);
          if (status.status === "authorized" && status.wrappedSyncKey) {
            wrappedSyncKey = status.wrappedSyncKey;
            break;
          }
          await new Promise((resolve) => window.setTimeout(resolve, 1000));
        }
        if (!wrappedSyncKey) throw new Error("客户端密钥授权超时，请确认电脑端保持在线。");
        const unwrapped = await decryptPayload<{ syncKey: string }>(pairingKey, wrappedSyncKey, authorization.pairingId);
        await saveHostKey(hostId, await importAesKey(base64ToBytes(unwrapped.syncKey)));
        setKeyAuthorizationStatus((current) => {
          const next = { ...current };
          delete next[hostId];
          return next;
        });
        localStorage.removeItem(`sync:${hostId}`);
        await loadHosts();
      } catch (authorizationError) {
        setKeyAuthorizationStatus((current) => ({ ...current, [hostId]: "missing" }));
        throw authorizationError;
      }
    })();

    keyAuthorizationPromisesRef.current.set(hostId, promise);
    void promise.finally(() => {
      if (keyAuthorizationPromisesRef.current.get(hostId) === promise) {
        keyAuthorizationPromisesRef.current.delete(hostId);
      }
    });
    return promise;
  }

  async function ensureHostKey(hostId: string): Promise<CryptoKey> {
    let key = await getHostKey(hostId);
    if (key) return key;

    const pending = keyAuthorizationPromisesRef.current.get(hostId);
    if (pending) {
      try {
        await pending;
      } catch {
        // Authorization failed; re-check below before surfacing an error.
      }
      key = await getHostKey(hostId);
      if (key) return key;
    }

    const online = runtime[hostId]?.online === true
      || hosts.some((host) => host.id === hostId && host.online);

    if (online && !keyAuthorizationPromisesRef.current.has(hostId)) {
      try {
        await authorizeExistingHost(hostId);
      } catch {
        // Fall through to a precise error message below.
      }
      key = await getHostKey(hostId);
      if (key) return key;
    }

    if (keyAuthorizationPromisesRef.current.has(hostId)) {
      throw new Error("正在为此浏览器授权密钥，请稍候…");
    }
    if (!online) {
      throw new Error("此浏览器尚未取得主机密钥，请先让电脑端客户端上线后再试。");
    }
    throw new Error("无法取得主机解密密钥，请点击「授权此浏览器」或重新配对。");
  }

  const loadHosts = useEffectEvent(async () => {
    const response = await api<{ hosts: Host[] }>("/api/hosts");
    knownHostIdsRef.current = response.hosts.map((host) => host.id);
    const mergedOrder = mergeHostOrder(loadHostOrder(), response.hosts.map((host) => host.id));
    saveHostOrder(mergedOrder);
    setHostOrder(mergedOrder);
    setHosts(sortHostsByOrder(response.hosts, mergedOrder));
    setRuntime((current) => {
      const next = { ...current };
      for (const host of response.hosts) {
        const existing = next[host.id];
        const cachedWorkspaces = loadCachedWorkspaces(host.id);
        next[host.id] = {
          ...(existing ?? emptyRuntime(host.online ? true : null)),
          online: host.online ? true : existing?.online ?? null,
          // Prefer live state; fall back to last known allowlist so New Task works offline of host.status replay.
          workspaces: existing?.workspaces?.length ? existing.workspaces : cachedWorkspaces
        };
      }
      return next;
    });
    setSelectedHostId((current) => current ?? mergedOrder[0] ?? response.hosts[0]?.id ?? null);
    for (const host of response.hosts) {
      const after = Number(localStorage.getItem(`sync:${host.id}`) ?? 0);
      const replay = replayHostEvents(host.id, after);
      const key = await getHostKey(host.id);
      if (!key) {
        setKeyAuthorizationStatus((current) => ({ ...current, [host.id]: current[host.id] ?? "missing" }));
        if (host.online) void authorizeExistingHost(host.id).catch((authorizationError) => setError(authorizationError.message));
        void replay.catch((replayError) => setError(replayError.message));
        continue;
      }
      setKeyAuthorizationStatus((current) => {
        if (!current[host.id]) return current;
        const next = { ...current };
        delete next[host.id];
        return next;
      });
      await replay;
    }
  });

  useEffect(() => {
    if (!user) return;
    let stopped = false;
    const connect = () => {
      if (stopped) return;
      const connection = new WebSocket(websocketUrl("/ws/client"));
      socketRef.current = connection;
      connection.onopen = () => {
        // Every reconnect has a small gap between the last HTTP replay and
        // WebSocket registration. Replay again from the durable cursor; the
        // per-host barrier buffers live frames during that catch-up window.
        for (const hostId of knownHostIdsRef.current) {
          const after = Number(localStorage.getItem(`sync:${hostId}`) ?? 0);
          void replayHostEvents(hostId, after).catch((syncError) => setError(syncError.message));
        }
      };
      connection.onmessage = (message) => {
        try {
          const parsed = JSON.parse(String(message.data)) as Record<string, unknown>;
          if (isRelayControlMessage(parsed)) {
            if (parsed.type === "relay.host_status") {
              const hostId = String(parsed.hostId);
              const online = Boolean(parsed.online);
              updateHostStatus(hostId, online);
              if (online) void getHostKey(hostId).then((key) => {
                if (!key) return authorizeExistingHost(hostId);
              }).catch((authorizationError) => setError(authorizationError.message));
              if (online) {
                // Re-pull allowlisted workspaces when the host comes online (waits for key auth if needed).
                void sendCommand(hostId, { type: "host.refresh", commandId: randomUuid() }).catch(() => undefined);
              }
              if (online && !autoSyncedHostsRef.current.has(hostId)) {
                autoSyncedHostsRef.current.add(hostId);
                syncHostTasks(hostId, { limit: 10 }).catch((syncError) => {
                  autoSyncedHostsRef.current.delete(hostId);
                  setError(syncError.message);
                });
              }
              return;
            }
            if (parsed.type === "relay.host_meta") {
              const hostId = String(parsed.hostId);
              const agentVersion = typeof parsed.agentVersion === "string" ? parsed.agentVersion.trim().replace(/^v/i, "") : "";
              setHosts((current) => current.map((host) => host.id !== hostId ? host : {
                ...host,
                ...(typeof parsed.name === "string" && parsed.name.trim() ? { name: parsed.name.trim() } : {}),
                ...(typeof parsed.codexVersion === "string" && parsed.codexVersion.trim() ? { codexVersion: parsed.codexVersion.trim() } : {}),
                ...(typeof parsed.platform === "string" && parsed.platform.trim() ? { platform: parsed.platform.trim() } : {})
              }));
              // agent.meta arrives unencrypted and often sooner/more often than host.status —
              // update runtime.agentVersion immediately so update banners clear after client upgrade.
              if (agentVersion) {
                setRuntime((current) => {
                  const prev = current[hostId] ?? emptyRuntime(true);
                  if (prev.agentVersion === agentVersion) return current;
                  return {
                    ...current,
                    [hostId]: { ...prev, agentVersion, online: prev.online ?? true }
                  };
                });
              }
              return;
            }
            if (parsed.type === "relay.error") {
              setError(parsed.error === "host_offline" ? "远程主机当前离线。" : "中继拒绝了这条消息。");
              return;
            }
            // e.g. relay.key_authorized after agent wraps sync key for a new browser
            return;
          }
          const envelope = parseEncryptedEnvelope(parsed);
          if (!envelope) return;
          handleEnvelope(envelope).catch((openError) => setError(`无法解密远程事件：${openError.message}`));
        } catch {
          setError("收到无法识别的中继消息。");
        }
      };
      connection.onclose = () => {
        if (socketRef.current !== connection || stopped) return;
        socketRef.current = null;
        for (const hostId of relayHostOnlineRef.current.keys()) relayHostOnlineRef.current.set(hostId, false);
        setRuntime((current) => Object.fromEntries(Object.entries(current).map(([hostId, hostRuntime]) => [hostId, applyHostConnection(hostRuntime, false)])));
        autoSyncedHostsRef.current.clear();
        reconnectTimerRef.current = window.setTimeout(connect, 1800);
      };
      connection.onerror = () => connection.close();
    };
    // Establish live delivery immediately. Durable replay runs in the background
    // behind the per-host barrier, so a new device can send/receive a sync request
    // without waiting for the host's complete event history to be decrypted.
    startLiveSync(connect, loadHosts, (loadError) => setError(loadError instanceof Error ? loadError.message : String(loadError)));
    return () => {
      stopped = true;
      if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
      for (const timer of hostOfflineTimersRef.current.values()) window.clearTimeout(timer);
      hostOfflineTimersRef.current.clear();
      for (const timer of replayRetryTimersRef.current.values()) window.clearTimeout(timer);
      replayRetryTimersRef.current.clear();
      replayRequiredHostIdsRef.current.clear();
      replayingHostIdsRef.current.clear();
      bufferedEnvelopesRef.current.clear();
      const connection = socketRef.current;
      socketRef.current = null;
      connection?.close();
    };
  }, [user]);

  async function sendCommand(hostId: string, command: ClientCommand) {
    const parsed = clientCommandSchema.parse(command);
    const isClientUpdateCommand = parsed.type === "host.client.update";
    if (isClientUpdateCommand && (runtimeRef.current[hostId]?.online !== true || relayHostOnlineRef.current.get(hostId) === false)) {
      throw new Error(locale === "en" ? "The client is offline. Reconnect before sending an update request." : "客户端当前离线，请重新连接后再发送更新请求。");
    }
    const key = await ensureHostKey(hostId);
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error(isClientUpdateCommand && locale === "en" ? "The live connection is not ready. Please reconnect and try again." : "实时连接尚未建立，请稍后重试。");
    const sequence = Number(localStorage.getItem(`command:${hostId}`) ?? 0) + 1;
    localStorage.setItem(`command:${hostId}`, String(sequence));
    const isMaintenanceCommand = parsed.type === "host.runtime.install" || parsed.type === "host.engine.install" || parsed.type === "host.engine.update" || parsed.type === "host.engine.refresh" || parsed.type === "host.engine.uninstall";
    if (isMaintenanceCommand) {
      const commandIds = maintenanceCommandIdsRef.current.get(hostId) ?? new Set<string>();
      commandIds.add(parsed.commandId);
      // Keep only recent command ids; operation state remains authoritative after delivery.
      while (commandIds.size > 20) commandIds.delete(commandIds.values().next().value as string);
      maintenanceCommandIdsRef.current.set(hostId, commandIds);
    }
    if (isClientUpdateCommand) {
      const commandIds = clientUpdateCommandIdsRef.current.get(hostId) ?? new Set<string>();
      commandIds.add(parsed.commandId);
      while (commandIds.size > 20) commandIds.delete(commandIds.values().next().value as string);
      clientUpdateCommandIdsRef.current.set(hostId, commandIds);
    }
    try {
      const envelope = await createEnvelope(hostId, sequence, key, parsed);
      if (isClientUpdateCommand && (!clientUpdateCommandCanSend(parsed.commandId,
        clientUpdateRequestsRef.current[hostId], runtimeRef.current[hostId]?.online === true && relayHostOnlineRef.current.get(hostId) !== false, Date.now())
        || runtimeRef.current[hostId]?.clientUpdate?.supported !== true)) {
        throw new Error(locale === "en" ? "The update request was not sent because the client disconnected, the request expired, or a newer request replaced it. Check the client status and try again." : "客户端已断线、更新请求已超时或已被新的请求替代，因此未发送。请检查客户端状态后重试。");
      }
      if (socketRef.current !== socket || socket.readyState !== WebSocket.OPEN) {
        throw new Error(locale === "en" ? "The connection changed before the command could be sent. Please retry." : "发送命令前连接已变化，请重新连接后重试。");
      }
      socket.send(JSON.stringify(envelope));
    } catch (sendError) {
      if (isMaintenanceCommand) maintenanceCommandIdsRef.current.get(hostId)?.delete(parsed.commandId);
      if (isClientUpdateCommand) clientUpdateCommandIdsRef.current.get(hostId)?.delete(parsed.commandId);
      throw sendError;
    }
  }

  async function sendClientUpdate(action: ClientUpdateAction): Promise<void> {
    if (!selectedHostId) return;
    const hostId = selectedHostId;
    const hostRuntime = runtimeRef.current[hostId];
    const previousRequest = clientUpdateRequestsRef.current[hostId];
    if (!clientUpdateActions(hostRuntime?.clientUpdate, hostRuntime?.online === true && relayHostOnlineRef.current.get(hostId) !== false, previousRequest, Date.now())[action]) return;
    const commandId = randomUuid();
    const request: ClientUpdateRequest = { commandId, action, state: "sending", sentAt: Date.now() };
    clientUpdateRequestsRef.current = { ...clientUpdateRequestsRef.current, [hostId]: request };
    setClientUpdateRequests((current) => ({ ...current, [hostId]: request }));
    try {
      await sendCommand(hostId, { type: "host.client.update", commandId, action });
      setClientUpdateRequests((current) => {
        const pending = current[hostId];
        if (pending?.commandId !== commandId || pending.state !== "sending") return current;
        return { ...current, [hostId]: { ...pending, state: "waiting" } };
      });
    } catch (sendError) {
      setClientUpdateRequests((current) => {
        const pending = current[hostId];
        if (pending?.commandId !== commandId || (pending.state !== "sending" && pending.state !== "waiting")) return current;
        return { ...current, [hostId]: { ...pending, state: "failed",
          error: sendError instanceof Error ? sendError.message : String(sendError) } };
      });
    }
  }

  async function sendEngineMaintenance(action: "install" | "update" | "refresh" | "uninstall", cliEngine?: CliEngine): Promise<void> {
    if (!activeHost) return;
    const hostId = activeHost.id;
    const management = activeRuntime.engineManagement;
    const engineInfo = cliEngine
      ? activeRuntime.availableEngines?.find((engine) => engine.engine === cliEngine)
      : undefined;
    if (activeRuntime.online !== true) {
      setEngineMaintenanceRequests((current) => ({
        ...current,
        [hostId]: { commandId: randomUuid(), action, ...(cliEngine ? { cliEngine } : {}), state: "failed", error: t("engineMaintenanceOffline") }
      }));
      return;
    }
    if (management?.supported !== true) {
      setEngineMaintenanceRequests((current) => ({
        ...current,
        [hostId]: { commandId: randomUuid(), action, ...(cliEngine ? { cliEngine } : {}), state: "failed", error: t("engineMaintenanceUnsupported") }
      }));
      return;
    }
    if (action === "uninstall" && (management.uninstallSupported !== true || engineInfo?.uninstall?.supported !== true)) return;
    if ((action === "update" || action === "uninstall") && cliEngine && !engineInfo?.ready) {
      setEngineMaintenanceRequests((current) => ({
        ...current,
        [hostId]: { commandId: randomUuid(), action, cliEngine, state: "failed", error: t("engineMaintenanceNoEngine") }
      }));
      return;
    }
    if (management.operation && !["completed", "failed"].includes(management.operation.phase)) return;
    if ((action === "update" || action === "install" || action === "uninstall") && cliEngine && management.busyEngines.includes(cliEngine)) {
      setEngineMaintenanceRequests((current) => ({
        ...current,
        [hostId]: { commandId: randomUuid(), action, cliEngine, state: "failed", error: t("engineBusy") }
      }));
      return;
    }

    const commandId = randomUuid();
    setEngineMaintenanceRequests((current) => ({
      ...current,
      [hostId]: { commandId, action, ...(cliEngine ? { cliEngine } : {}), state: "sending" }
    }));
    const command: ClientCommand = action === "uninstall"
      ? { type: "host.engine.uninstall", commandId, cliEngine: cliEngine!, confirmed: true }
      : action === "install"
      ? { type: "host.engine.install", commandId, cliEngine: cliEngine! }
      : action === "update"
      ? { type: "host.engine.update", commandId, cliEngine: cliEngine! }
      : { type: "host.engine.refresh", commandId, ...(cliEngine ? { cliEngine } : {}), ...(!cliEngine ? { checkUpdates: true } : {}) };
    try {
      await sendCommand(hostId, command);
      setEngineMaintenanceRequests((current) => {
        const request = current[hostId];
        if (!request || request.commandId !== commandId || request.state !== "sending") return current;
        return { ...current, [hostId]: { ...request, state: "waiting" } };
      });
      window.setTimeout(() => {
        setEngineMaintenanceRequests((current) => {
          const request = current[hostId];
          if (!request || request.commandId !== commandId || request.state !== "waiting") return current;
          return { ...current, [hostId]: { ...request, state: "failed", error: t("engineNoConfirmation") } };
        });
      }, 30_000);
    } catch (sendError) {
      maintenanceCommandIdsRef.current.get(hostId)?.delete(commandId);
      setEngineMaintenanceRequests((current) => {
        const request = current[hostId];
        if (!request || request.commandId !== commandId || request.state !== "sending") return current;
        return {
          ...current,
          [hostId]: {
            ...request,
            state: "failed",
            error: sendError instanceof Error ? sendError.message : String(sendError)
          }
        };
      });
    }
  }

  async function sendRuntimeInstall(): Promise<void> {
    if (!activeHost || activeRuntime.online !== true) return;
    if (activeRuntime.engineManagement?.supported !== true || activeRuntime.engineManagement.operation && !["completed", "failed"].includes(activeRuntime.engineManagement.operation.phase)) return;
    const hostId = activeHost.id;
    const commandId = randomUuid();
    setEngineMaintenanceRequests((current) => ({ ...current, [hostId]: { commandId, action: "runtime-install", state: "sending" } }));
    try {
      await sendCommand(hostId, { type: "host.runtime.install", commandId });
      setEngineMaintenanceRequests((current) => current[hostId]?.commandId === commandId
        ? { ...current, [hostId]: { commandId, action: "runtime-install", state: "waiting" } } : current);
      window.setTimeout(() => {
        setEngineMaintenanceRequests((current) => {
          const request = current[hostId];
          if (!request || request.commandId !== commandId || request.state !== "waiting") return current;
          return { ...current, [hostId]: { ...request, state: "failed", error: t("engineNoConfirmation") } };
        });
      }, 30_000);
    } catch (error) {
      maintenanceCommandIdsRef.current.get(hostId)?.delete(commandId);
      setEngineMaintenanceRequests((current) => ({ ...current, [hostId]: {
        commandId, action: "runtime-install", state: "failed", error: error instanceof Error ? error.message : String(error)
      } }));
      setError(error instanceof Error ? error.message : String(error));
    }
  }

  async function logout() {
    await api("/api/auth/logout", { method: "POST" });
    location.reload();
  }

  async function enablePush(): Promise<void> {
    if (!health?.vapidPublicKey || pushStatus !== "idle") return;
    setPushStatus("syncing");
    try {
      const status = await syncPushSubscription(health.vapidPublicKey, { requestPermission: true });
      if (status !== "enabled") throw new Error("通知订阅未能启用。");
      const delivery = await api<{ delivered: number }>("/api/push/test", { method: "POST" });
      if (delivery.delivered < 1) throw new Error("通知订阅已保存，但测试消息未能发送，请稍后重试。");
      setPushStatus("enabled");
    } catch (pushError) {
      setPushStatus("idle");
      throw pushError;
    }
  }

  const orderedHosts = useMemo(
    () => sortHostsByOrder(hosts, mergeHostOrder(hostOrder, hosts.map((host) => host.id))),
    [hosts, hostOrder]
  );

  const reorderHosts = useCallback((fromId: string, beforeId: string) => {
    setHosts((current) => {
      const merged = mergeHostOrder(loadHostOrder(), current.map((host) => host.id));
      const next = moveHostInOrder(merged, fromId, beforeId);
      saveHostOrder(next);
      setHostOrder(next);
      return sortHostsByOrder(current, next);
    });
  }, []);

  const shiftHost = useCallback((hostId: string, direction: -1 | 1) => {
    setHosts((current) => {
      const merged = mergeHostOrder(loadHostOrder(), current.map((host) => host.id));
      const next = shiftHostInOrder(merged, hostId, direction);
      saveHostOrder(next);
      setHostOrder(next);
      return sortHostsByOrder(current, next);
    });
  }, []);

  async function deleteHost(host: Host) {
    if (!window.confirm(`确定删除设备“${host.name}”吗？该设备的云端加密同步记录也会被删除。`)) return;
    await api(`/api/hosts/${host.id}`, { method: "DELETE" });
    await removeHostKey(host.id);
    setHostOrder((current) => {
      const next = current.filter((item) => item !== host.id);
      saveHostOrder(next);
      return next;
    });
    setHosts((current) => current.filter((item) => item.id !== host.id));
    setRuntime((current) => {
      const next = { ...current };
      delete next[host.id];
      return next;
    });
    setSelectedHostId((current) => current === host.id ? hosts.find((item) => item.id !== host.id)?.id ?? null : current);
    setSelectedTaskId(null);
    setMobilePane("hosts");
  }

  async function renameHost(host: Host) {
    const nextName = window.prompt("为这台客户端设置一个好记的名称", host.name)?.trim();
    if (!nextName || nextName === host.name) return;
    if (nextName.length > 64) throw new Error("名称最多 64 个字符");
    const response = await api<{ host: { id: string; name: string } }>(`/api/hosts/${host.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: nextName })
    });
    setHosts((current) => current.map((item) => item.id === host.id ? { ...item, name: response.host.name } : item));
  }

  async function syncHostTasks(hostId: string, options: { limit?: number; query?: string } = {}) {
    setSyncStatus((current) => ({ ...current, [hostId]: t("syncing") }));
    const timeout = window.setTimeout(() => {
      setSyncStatus((current) => {
        if (current[hostId] !== t("syncing") && !String(current[hostId] ?? "").startsWith(t("syncing"))) return current;
        const next = { ...current };
        delete next[hostId];
        return next;
      });
    }, 90_000);
    try {
      const query = options.query?.trim() || undefined;
      await sendCommand(hostId, {
        type: "sync.request",
        commandId: randomUuid(),
        // Sync button: recent 10 only. Search: same per-engine recent default; agent expands Codex scan via query.
        limit: options.limit ?? 10,
        ...(query ? { query } : {})
      });
    } catch (syncError) {
      setSyncStatus((current) => {
        const next = { ...current };
        delete next[hostId];
        return next;
      });
      throw syncError;
    } finally {
      window.clearTimeout(timeout);
    }
  }

  useEffect(() => {
    if (!selectedHostId || !taskQuery.trim()) return;
    if (taskSearchTimerRef.current) window.clearTimeout(taskSearchTimerRef.current);
    taskSearchTimerRef.current = window.setTimeout(() => {
      const hostId = selectedHostId;
      const online = runtime[hostId]?.online;
      if (online !== true) return;
      void syncHostTasks(hostId, { query: taskQuery.trim() }).catch((error) => setError(error.message));
    }, 450);
    return () => {
      if (taskSearchTimerRef.current) window.clearTimeout(taskSearchTimerRef.current);
    };
  }, [taskQuery, selectedHostId]);

  if (!health) return <main className="loading-screen"><div className="pulse" /><p>正在进入随码安全工作区…</p>{error && <ErrorBanner message={error} clear={() => setError("")} />}</main>;
  if (!user) return <AuthScreen health={health} onAuthenticated={setUser} />;

  const activeHost = hosts.find((host) => host.id === selectedHostId) ?? null;
  const activeRuntime = selectedHostId ? runtime[selectedHostId] ?? emptyRuntime() : emptyRuntime();
  const tasks = Object.values(activeRuntime.tasks).sort((left, right) => right.updatedAt - left.updatedAt);
  const normalizedTaskQuery = taskQuery.trim().toLowerCase();
  const filteredTasks = tasks.filter((task) => {
    if (engineFilter) {
      const engine = task.cliEngine ? normalizeCliEngine(task.cliEngine) : "codex";
      if (engine !== engineFilter) return false;
    }
    if (!normalizedTaskQuery) return true;
    const messageText = task.messages.map((message) => message.text).join("\n");
    const haystack = `${task.title}\n${task.cwd}\n${task.status}\n${messageText}`.toLowerCase();
    return haystack.includes(normalizedTaskQuery);
  });
  const activeTask = filteredTasks.find((task) => task.threadId === selectedTaskId)
    ?? tasks.find((task) => task.threadId === selectedTaskId)
    ?? (selectedTaskId ? null : filteredTasks[0])
    ?? null;

  const clientVersion = activeRuntime.agentVersion;
  const latestClientVersion = health.latestClientVersion?.replace(/^v/i, "") || null;
  // Compare the last reported host version to the latest desktop release, even while the host is offline.
  const clientOutdated = Boolean(
    activeHost
    && clientUpdateAvailable(clientVersion, latestClientVersion)
  );
  const clientVersionUnknown = Boolean(
    activeHost
    && activeRuntime.online === true
    && !clientVersion
  );
  const manualClientInstallRequired = Boolean(
    activeHost
    && clientVersion
    && latestClientVersion
    && shouldRecommendManualClientInstall(clientVersion, latestClientVersion)
  );
  const versionWarn = clientOutdated || clientVersionUnknown;
  const versionTitle = clientOutdated
    ? (locale === "en"
      ? `Desktop client v${clientVersion} is behind latest v${latestClientVersion}. Update for best compatibility.`
      : `客户端 v${clientVersion} 低于线上最新 v${latestClientVersion}，建议尽快更新以确保功能正常。`)
    : clientVersionUnknown
      ? (locale === "en"
        ? `Client did not report a version. Latest release is v${latestClientVersion ?? "—"}.`
        : `客户端未上报版本。线上最新客户端为 v${latestClientVersion ?? "—"}。`)
      : (locale === "en"
        ? `Web v${PRODUCT_VERSION}${clientVersion ? ` · Client v${clientVersion}` : ""}${latestClientVersion ? ` · Latest client v${latestClientVersion}` : ""}`
        : `网页 v${PRODUCT_VERSION}${clientVersion ? ` · 客户端 v${clientVersion}` : ""}${latestClientVersion ? ` · 最新客户端 v${latestClientVersion}` : ""}`);
  const showClientUpdateBanner = (versionWarn || manualClientInstallRequired) && !clientUpdateDismissed;

  return <div className="app-shell">
    {error && <ErrorBanner message={error} clear={() => setError("")} />}
    <header className="topbar">
      <div className="brand"><span className="brand-mark" aria-hidden="true"><img src="/icon.svg" alt="" /></span><div><strong>{t("brand")}</strong><small>{t("brandTag")}</small></div></div>
      <div className="top-actions">
        <button
          type="button"
          className={clientUpdateButtonClassName(
            versionWarn,
            clientOutdated,
            clientUpdateOpen,
            clientUpdateIsActive(activeRuntime.clientUpdate)
          )}
          title={`${versionTitle}${activeHost ? ` · ${clientUpdateStatusLabel(activeRuntime.clientUpdate, locale, clientVersion)}` : ""}`}
          aria-label={activeHost
            ? `${locale === "en" ? `Client updates for ${activeHost.name}` : `${activeHost.name} 的客户端升级`}${clientOutdated && latestClientVersion
              ? (locale === "en" ? `, update available: v${latestClientVersion}` : `，有新版本 v${latestClientVersion}`)
              : ""}`
            : (locale === "en" ? "Select a computer to manage client updates" : "选择电脑后管理客户端更新")}
          aria-expanded={clientUpdateOpen && Boolean(activeHost)}
          disabled={!activeHost}
          onClick={() => setClientUpdateOpen(true)}
        >
          <span className="version-chip-line">Web v{PRODUCT_VERSION}{activeHost && <span className="version-chip-action"> · {locale === "en" ? "Updates" : "客户端升级"}</span>}</span>
          <span className="version-chip-line">
            {activeHost
              ? `${locale === "en" ? "Client" : "客户端"} ${clientVersion ? `v${clientVersion}` : (locale === "en" ? "unknown" : "未知")}${activeRuntime.clientUpdate?.status === "downloading" && activeRuntime.clientUpdate.progress != null ? ` · ${Math.round(activeRuntime.clientUpdate.progress)}%` : ""}`
              : latestClientVersion
                ? `${locale === "en" ? "Client" : "客户端"} ${locale === "en" ? "latest" : "最新"} v${latestClientVersion}`
                : `${locale === "en" ? "Client" : "客户端"} —`}
          </span>
        </button>
        <ClientDownloads downloads={health.clientDownloads} />
        <div className="lang-switch" role="group" aria-label={t("lang")}>
          <button type="button" className={locale === "zh-CN" ? "active" : ""} onClick={() => setLocale("zh-CN")}>中文</button>
          <button type="button" className={locale === "en" ? "active" : ""} onClick={() => setLocale("en")}>EN</button>
        </div>
        <button
          className={`quiet push-toggle${pushStatus === "enabled" ? " enabled" : ""}`}
          disabled={pushStatus !== "idle"}
          onClick={() => enablePush().catch((pushError) => setError(pushError.message))}
        >{pushStatus === "syncing" ? t("notifyEnabling") : pushStatus === "enabled" ? t("notifyEnabled") : t("notify")}</button>
        <div className="account-menu">
          <button className="avatar" title={user.username} aria-expanded={accountOpen} onClick={() => setAccountOpen((open) => !open)}>{user.username.slice(0, 1).toUpperCase()}</button>
          {accountOpen && <div className="account-popover">
            <div><strong>{user.username}</strong><small>{user.isAdmin ? t("administrator") : t("personalSpace")}</small></div>
            {user.isAdmin && <a className="account-link" href="/admin">{t("admin")}</a>}
            <button
              className={`account-push${pushStatus === "enabled" ? " enabled" : ""}`}
              disabled={pushStatus !== "idle"}
              onClick={() => enablePush().catch((pushError) => setError(pushError.message))}
            >{pushStatus === "syncing" ? t("notifyEnabling") : pushStatus === "enabled" ? t("notifyEnabled") : t("notify")}</button>
            <button onClick={() => logout().catch((logoutError) => setError(logoutError.message))}>{t("logout")}</button>
          </div>}
        </div>
      </div>
    </header>

    {showClientUpdateBanner && manualClientInstallRequired && activeHost && clientVersion && latestClientVersion && (
      <ClientUpdateNotice
        locale={locale}
        clientVersion={clientVersion}
        latestVersion={latestClientVersion}
        platform={activeHost.platform}
        downloads={health.clientDownloads}
        onDismiss={() => setClientUpdateDismissed(true)}
      />
    )}

    {showClientUpdateBanner && !manualClientInstallRequired && (
      <div className="client-update-banner" role="status">
        <div className="client-update-banner-copy">
          <strong>{locale === "en" ? "Client update available" : "客户端有新版本"}</strong>
          <span>
            {clientOutdated
              ? (locale === "en"
                  ? `Client v${clientVersion} is behind latest v${latestClientVersion}. Please update when convenient.`
                : `当前客户端 v${clientVersion}，线上最新 v${latestClientVersion}，建议及时更新以确保功能正常。`)
              : (locale === "en"
                ? `Latest client is v${latestClientVersion ?? "—"}. This host did not report a version.`
                : `线上最新客户端 v${latestClientVersion ?? "—"}。当前主机未上报版本，请确认客户端已更新。`)}
          </span>
        </div>
        <button
          type="button"
          className="client-update-banner-close"
          aria-label={locale === "en" ? "Dismiss" : "关闭"}
          title={locale === "en" ? "Dismiss" : "关闭"}
          onClick={() => setClientUpdateDismissed(true)}
        >
          ×
        </button>
      </div>
    )}

    <aside className="rail">
      <div className="rail-heading"><span>{t("remoteHosts")}</span><button onClick={() => setPairingOpen(true)}>＋</button></div>
      <div className="host-list">
        <button className="host-add-mobile" onClick={() => setPairingOpen(true)}>{t("addComputer")}</button>
        {orderedHosts.map((host, index) => {
          const hostEngines = readyEngines(runtime[host.id]?.availableEngines);
          // Fallback: older agents only report codexVersion
          const engineChips = hostEngines.length
            ? hostEngines
            : (host.codexVersion && host.codexVersion !== "unknown"
              ? [{ engine: "codex" as const, ready: true, version: host.codexVersion }]
              : []);
          return (
            <HostListRow
              key={host.id}
              host={host}
              active={host.id === selectedHostId}
              engineChips={engineChips}
              online={runtime[host.id]?.online ?? host.online}
              canMove={orderedHosts.length > 1}
              canMoveUp={index > 0}
              canMoveDown={index < orderedHosts.length - 1}
              dragging={draggingHostId === host.id}
              dropTarget={dropTargetHostId === host.id && draggingHostId !== host.id}
              onSelect={() => { setSelectedHostId(host.id); setSelectedTaskId(null); setMobilePane("tasks"); }}
              onRename={() => setRenameHostTarget(host)}
              onDelete={() => deleteHost(host).catch((deleteError) => setError(deleteError.message))}
              onMoveUp={() => shiftHost(host.id, -1)}
              onMoveDown={() => shiftHost(host.id, 1)}
              onDragStart={() => setDraggingHostId(host.id)}
              onDragEnd={() => { setDraggingHostId(null); setDropTargetHostId(null); }}
              onDragEnter={() => setDropTargetHostId(host.id)}
              onDragLeave={() => setDropTargetHostId((current) => (current === host.id ? null : current))}
              onDrop={() => {
                if (draggingHostId && draggingHostId !== host.id) reorderHosts(draggingHostId, host.id);
                setDraggingHostId(null);
                setDropTargetHostId(null);
              }}
            />
          );
        })}
        {!orderedHosts.length && <button className="empty-host" onClick={() => setPairingOpen(true)}>{t("connectFirst")}</button>}
      </div>
    </aside>

    <main className={`workspace mobile-${mobilePane}`}>
      <section className="task-column">
        <div className="task-column-head">
          <button className="mobile-level-back" type="button" onClick={() => setMobilePane("hosts")}>{t("clients")}</button>
          <div className="section-title">
            <div><p className="eyebrow">{t("taskStream")}</p><h1 className="host-title">{activeHost?.name ?? t("noHost")}</h1></div>
            <div className="section-actions">
              <button className="sync-tasks" disabled={!activeHost || activeRuntime.online !== true || String(syncStatus[activeHost.id] ?? "").startsWith(t("syncing"))} onClick={() => activeHost && syncHostTasks(activeHost.id, { limit: 10 }).catch((syncError) => setError(syncError.message))}>{activeHost ? syncStatus[activeHost.id] ?? t("syncTasks") : t("syncTasks")}</button>
              <button
                type="button"
                className="engine-manage"
                disabled={!activeHost}
                aria-label={t("engineMaintenance")}
                title={t("engineMaintenance")}
                onClick={() => {
                  setEngineManagementOpen(true);
                  if (activeHost && activeRuntime.online === true) {
                    void sendCommand(activeHost.id, { type: "host.refresh", commandId: randomUuid(), statusOnly: true })
                      .catch((refreshError) => setError(refreshError.message));
                  }
                }}
              >{t("engineMaintenance")}</button>
              <button className="new-task" disabled={!activeHost || activeRuntime.online !== true} onClick={() => setComposerOpen(true)}>{t("newTask")}</button>
            </div>
          </div>
          <div className="connection-note"><span className={`status-dot ${activeRuntime.online ? "online" : ""}`} />{activeRuntime.online === true ? t("hostOnline") : activeRuntime.online === false ? t("hostOffline") : t("hostChecking")}</div>
          {activeHost && keyAuthorizationStatus[activeHost.id] && <div className="key-authorization-note"><div><strong>{keyAuthorizationStatus[activeHost.id] === "authorizing" ? "正在授权此浏览器" : "此浏览器尚未取得主机密钥"}</strong><span>{activeRuntime.online === true ? "电脑端会自动完成端到端密钥授权。" : "请先让电脑端客户端上线，再重新授权。"}</span></div><button disabled={keyAuthorizationStatus[activeHost.id] === "authorizing" || activeRuntime.online !== true} onClick={() => authorizeExistingHost(activeHost.id).catch((authorizationError) => setError(authorizationError.message))}>{keyAuthorizationStatus[activeHost.id] === "authorizing" ? "授权中…" : "授权此浏览器"}</button></div>}
          <div className="engine-filter" role="toolbar" aria-label="按编码引擎筛选任务">
            {(["codex", "claude", "grok", "cursor", "antigravity", "pi", "gemini"] as CliEngine[]).map((engine) => {
              const count = tasks.filter((task) => normalizeCliEngine(task.cliEngine) === engine).length;
              const active = engineFilter === engine;
              return (
                <button
                  key={engine}
                  type="button"
                  className={`engine-filter-btn ${active ? "active" : ""}`}
                  title={`${cliEngineLabel(engine)} · ${count}`}
                  aria-pressed={active}
                  onClick={() => setEngineFilter((current) => (current === engine ? null : engine))}
                >
                  <EngineLogo engine={engine} size={18} />
                  <span className="engine-filter-count">{count}</span>
                </button>
              );
            })}
            {engineFilter && (
              <button type="button" className="engine-filter-clear" onClick={() => setEngineFilter(null)}>{t("filterAll")}</button>
            )}
          </div>
        </div>
        <div className="task-search">
          <input
            value={taskQuery}
            onChange={(event) => setTaskQuery(event.target.value)}
            placeholder={t("searchTasks")}
            aria-label={t("searchTasks")}
          />
          {(normalizedTaskQuery || engineFilter) && <small>{filteredTasks.length}/{tasks.length}</small>}
        </div>
        <div className="task-list">
          {filteredTasks.map((task) => (
            <TaskListRow
              key={task.threadId}
              task={task}
              active={activeTask?.threadId === task.threadId}
              online={activeRuntime.online}
              onSelect={() => selectTask(task.threadId)}
              onDelete={() => {
                if (!activeHost) return;
                const ok = window.confirm(t("deleteTaskConfirm"));
                if (!ok) return;
                // Optimistic local remove
                setRuntime((current) => {
                  const hostId = activeHost.id;
                  const prev = current[hostId] ?? emptyRuntime();
                  const nextTasks = { ...prev.tasks };
                  delete nextTasks[task.threadId];
                  return { ...current, [hostId]: { ...prev, tasks: nextTasks } };
                });
                if (selectedTaskId === task.threadId) {
                  setSelectedTaskId(null);
                  setMobilePane("tasks");
                }
                try { localStorage.removeItem(`command-queue:${task.threadId}`); } catch { /* ignore */ }
                try { localStorage.removeItem(taskPrefsKey(task.threadId)); } catch { /* ignore */ }
                if (activeRuntime.online === true) {
                  void sendCommand(activeHost.id, {
                    type: "thread.delete",
                    commandId: randomUuid(),
                    threadId: task.threadId
                  }).catch((err) => setError(err.message));
                }
              }}
            />
          ))}
          {!tasks.length && <div className="empty-state"><span>&gt;_</span><h3>{t("noTasks")}</h3><p>{t("noTasksHint")}</p></div>}
          {Boolean(tasks.length && !filteredTasks.length) && <div className="empty-state"><span>?</span><h3>{t("noMatch")}</h3><p>{t("noMatchHint")}</p></div>}
        </div>
      </section>

      <section className="conversation-column">
        {activeTask && activeHost ? <RevealProvider key={activeHost.id + activeTask.threadId}
          hostId={activeHost.id} hostName={activeHost.name} result={activeRuntime.revealResult}
          enabled={!mobileConversation && !!activeRuntime.online && !!activeRuntime.fileReveal}
          send={async path => {
            const commandId = randomUuid();
            await sendCommand(activeHost.id, {type:"host.file.reveal", threadId:activeTask.threadId, commandId, path});
            return commandId;
          }}><TaskConversation key={activeTask.threadId} task={activeTask} online={activeRuntime.online} visible={mobilePane === "conversation"} permissionMode={permissionMode} replyDetail={replyDetail} engineCapabilities={activeRuntime.engineCapabilities ?? []} engineQuotas={QUOTA_QUERY_ENABLED ? (activeRuntime.engineQuotas ?? []) : []} {...(QUOTA_QUERY_ENABLED && activeRuntime.quotaDetail ? { quotaDetail: activeRuntime.quotaDetail } : {})} quotaLoading={QUOTA_QUERY_ENABLED && Boolean(activeRuntime.quotaLoading)} onPermissionModeChange={(mode) => { const next = normalizePermissionMode(mode); setPermissionMode(next); localStorage.setItem("permission-mode", next); }} onReplyDetailChange={(detail) => { const next = normalizeReplyDetail(detail); setReplyDetail(next); localStorage.setItem(REPLY_DETAIL_STORAGE_KEY, next); }} onBack={() => { setMobilePane("tasks"); scrollWindowTop(); }} onCommand={(command) => sendCommand(activeHost!.id, command).catch((sendError) => setError(sendError.message))} onQuotaRefresh={QUOTA_QUERY_ENABLED ? () => {
          setRuntime((current) => {
            const hostId = activeHost!.id;
            const prev = current[hostId] ?? emptyRuntime(true);
            return { ...current, [hostId]: { ...prev, quotaLoading: true } };
          });
          return sendCommand(activeHost!.id, {
            type: "host.quota.refresh",
            commandId: randomUuid(),
            cliEngine: normalizeCliEngine(activeTask.cliEngine)
          }).catch((sendError) => {
            setError(sendError.message);
            setRuntime((current) => {
              const hostId = activeHost!.id;
              const prev = current[hostId] ?? emptyRuntime();
              return { ...current, [hostId]: { ...prev, quotaLoading: false } };
            });
          });
        } : () => undefined} /></RevealProvider> : <div className="conversation-empty"><div className="orbit" /><h2>{t("pickTask")}</h2><p>{t("pickTaskHint")}</p></div>}
      </section>
    </main>

    {pairingOpen && <PairingDialog onClose={() => setPairingOpen(false)} onPaired={async () => { setPairingOpen(false); await loadHosts(); }} />}
    {renameHostTarget && <RenameHostDialog host={renameHostTarget} onClose={() => setRenameHostTarget(null)} onSave={async (name) => {
      try {
        const nextName = name.trim();
        if (!nextName || nextName === renameHostTarget.name) { setRenameHostTarget(null); return; }
        if (nextName.length > 64) throw new Error("名称最多 64 个字符");
        const response = await api<{ host: { id: string; name: string } }>(`/api/hosts/${renameHostTarget.id}`, {
          method: "PATCH", body: JSON.stringify({ name: nextName })
        });
        setHosts((current) => current.map((item) => item.id === renameHostTarget.id ? { ...item, name: response.host.name } : item));
        setRenameHostTarget(null);
      } catch (renameError) { setError(renameError instanceof Error ? renameError.message : String(renameError)); }
    }} />}
    {clientUpdateOpen && activeHost && <ClientUpdatePanel
      key={activeHost.id}
      hostName={activeHost.name}
      locale={locale}
      online={activeRuntime.online === true}
      update={activeRuntime.clientUpdate}
      agentVersion={clientVersion}
      latestVersion={latestClientVersion}
      downloads={health.clientDownloads}
      request={clientUpdateRequests[activeHost.id]}
      offlineAt={activeRuntime.clientUpdateOfflineAt}
      now={Date.now()}
      onClose={() => setClientUpdateOpen(false)}
      onAction={sendClientUpdate}
    />}
    {engineManagementOpen && activeHost && <EngineManagementDialog
      key={activeHost.id}
      host={activeHost}
      online={activeRuntime.online === true}
      supported={activeRuntime.engineManagement?.supported === true}
      nodeInstalled={activeRuntime.nodeInstalled === true}
      {...(activeRuntime.nodeVersion ? { nodeVersion: activeRuntime.nodeVersion } : {})}
      {...(activeRuntime.engineManagement ? { management: activeRuntime.engineManagement } : {})}
      availableEngines={activeRuntime.availableEngines ?? []}
      engineCapabilities={activeRuntime.engineCapabilities ?? []}
      {...(engineMaintenanceRequests[activeHost.id] ? { request: engineMaintenanceRequests[activeHost.id] } : {})}
      {...(() => {
        const pending = engineMaintenanceRequests[activeHost.id];
        const message = pending?.error ?? (pending ? activeRuntime.engineCommandErrors?.[pending.commandId] : undefined);
        return message ? { requestError: message } : {};
      })()}
      onClose={() => setEngineManagementOpen(false)}
      onInstall={(engine) => sendEngineMaintenance("install", engine)}
      onInstallRuntime={sendRuntimeInstall}
      onUpdate={(engine) => sendEngineMaintenance("update", engine)}
      onUninstall={(engine) => sendEngineMaintenance("uninstall", engine)}
      onRefresh={(engine) => sendEngineMaintenance("refresh", engine)}
      onRefreshAll={() => sendEngineMaintenance("refresh")}
    />}
    {composerOpen && activeHost && <NewTaskDialog
      key={activeHost.id}
      host={activeHost}
      online={activeRuntime.online}
      availableEngines={activeRuntime.availableEngines ?? []}
      engineCapabilities={activeRuntime.engineCapabilities ?? []}
      onClose={() => setComposerOpen(false)}
      directoryBrowsing={activeRuntime.directoryBrowsing === true}
      workspaces={activeRuntime.workspaces}
      onDirectoryCommand={(command) => sendCommand(activeHost.id, command)}
      directoryListing={activeRuntime.directoryListing}
      directorySelection={activeRuntime.directoryPick}
      onCreate={async (cwd, prompt, title, engine, mode, model, reasoningEffort, thinking, fast) => {
        setPermissionMode(mode);
        localStorage.setItem("permission-mode", mode);
        // Remember existing threads so the first new threadId from the host is selected.
        markExpectingNewTask(activeHost.id, Object.keys(activeRuntime.tasks), {
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(fast !== undefined ? { fast } : {})
        });
        // Clear engine filter so the new task is visible in the list immediately.
        setEngineFilter(null);
        setMobilePane("conversation");
        await sendCommand(activeHost.id, {
          type: "task.create",
          commandId: randomUuid(),
          cwd,
          prompt,
          permissionMode: mode,
          cliEngine: engine,
          ...(title ? { title } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(thinking !== undefined ? { thinking } : {}),
          ...(fast !== undefined ? { fast } : {})
        });
        setComposerOpen(false);
      }}
    />}
  </div>;
}

function HostListRow({
  host,
  active,
  engineChips,
  online,
  canMove,
  canMoveUp,
  canMoveDown,
  dragging,
  dropTarget,
  onSelect,
  onRename,
  onDelete,
  onMoveUp,
  onMoveDown,
  onDragStart,
  onDragEnd,
  onDragEnter,
  onDragLeave,
  onDrop
}: {
  host: Host;
  active: boolean;
  engineChips: CliEngineInfo[];
  online: boolean;
  canMove: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  dragging: boolean;
  dropTarget: boolean;
  onSelect(): void;
  onRename(): void;
  onDelete(): void;
  onMoveUp(): void;
  onMoveDown(): void;
  onDragStart(): void;
  onDragEnd(): void;
  onDragEnter(): void;
  onDragLeave(): void;
  onDrop(): void;
}) {
  const { t } = useI18n();

  return (
    <div
      className={`host-row ${active ? "active" : ""} ${dragging ? "dragging" : ""} ${dropTarget ? "drop-target" : ""}`}
      onDragOver={(event) => {
        if (!canMove) return;
        event.preventDefault();
        onDragEnter();
      }}
      onDragLeave={onDragLeave}
      onDrop={(event) => {
        if (!canMove) return;
        event.preventDefault();
        onDrop();
      }}
    >
      {canMove ? (
        <button
          type="button"
          className="host-drag-handle"
          draggable
          aria-label={`${t("dragHost")} ${host.name}`}
          title={t("dragHost")}
          onDragStart={(event) => {
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", host.id);
            onDragStart();
          }}
          onDragEnd={onDragEnd}
          onClick={(event) => event.stopPropagation()}
        >
          ⋮⋮
        </button>
      ) : (
        <span className="host-drag-spacer" aria-hidden="true" />
      )}
      <button type="button" className="host-pill" onClick={onSelect}>
        <span className={`status-dot ${online ? "online" : ""}`} />
        <span className="host-pill-body">
          <strong className="host-name">{host.name}</strong>
          {engineChips.length > 0 && (
            <span className="host-engine-rail" aria-label="installed engines">
              {engineChips.map((item) => (
                <span
                  key={item.engine}
                  className="host-engine-item"
                  title={`${cliEngineLabel(item.engine)}${item.version ? ` · ${item.version}` : ""}`}
                >
                  <EngineLogo engine={item.engine} size={16} />
                  <span className="host-engine-ver">{item.version || "—"}</span>
                </span>
              ))}
            </span>
          )}
        </span>
      </button>
      <div className="host-row-actions">
        {canMove && (
          <div className="host-move-group">
            <button
              type="button"
              className="host-move"
              disabled={!canMoveUp}
              aria-label={`${t("moveHostUp")} ${host.name}`}
              title={t("moveHostUp")}
              onClick={(event) => { event.stopPropagation(); onMoveUp(); }}
            >
              ↑
            </button>
            <button
              type="button"
              className="host-move"
              disabled={!canMoveDown}
              aria-label={`${t("moveHostDown")} ${host.name}`}
              title={t("moveHostDown")}
              onClick={(event) => { event.stopPropagation(); onMoveDown(); }}
            >
              ↓
            </button>
          </div>
        )}
        <button
          type="button"
          className="host-rename"
          title={`${t("renameHost")} ${host.name}`}
          aria-label={`${t("renameHost")} ${host.name}`}
          onClick={(event) => { event.stopPropagation(); onRename(); }}
        >
          ✎
        </button>
        <button
          type="button"
          className="host-delete"
          title={`${t("deleteHost")} ${host.name}`}
          aria-label={`${t("deleteHost")} ${host.name}`}
          onClick={(event) => { event.stopPropagation(); onDelete(); }}
        >
          ×
        </button>
      </div>
    </div>
  );
}

/** Task row with desktop hover-delete + mobile swipe-to-delete. */
function TaskListRow({
  task,
  active,
  onSelect,
  onDelete
}: {
  task: Task;
  active: boolean;
  online: boolean | null;
  onSelect(): void;
  onDelete(): void;
}) {
  const { t } = useI18n();
  const effectiveStatus = isStaleTask(task)
    ? "stale"
    : isInProgressTaskStatus(task.status) && !task.activeTurnId && task.approvals.length === 0
      ? "idle"
      : task.status;
  const status = taskStatusMeta(effectiveStatus);
  const [, setStaleClock] = useState(0);
  useEffect(() => {
    if (!task.activeTurnId) return;
    const timer = window.setInterval(() => setStaleClock((value) => value + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [task.activeTurnId]);
  const engine = task.cliEngine ? normalizeCliEngine(task.cliEngine) : undefined;
  const updated = new Date(task.updatedAt * 1000);
  const timeLabel = Number.isFinite(updated.getTime())
    ? updated.toLocaleString(undefined, {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit"
      })
    : "";
  const preview = (lastItem(task.messages)?.text || task.cwd || "").replace(/\s+/g, " ").trim();
  const [swipeX, setSwipeX] = useState(0);
  const startX = useRef<number | null>(null);
  const swiping = useRef(false);
  const DELETE_REVEAL = 72;

  function onTouchStart(event: ReactTouchEvent) {
    startX.current = event.touches[0]?.clientX ?? null;
    swiping.current = false;
  }
  function onTouchMove(event: ReactTouchEvent) {
    if (startX.current == null) return;
    const x = event.touches[0]?.clientX ?? startX.current;
    const delta = x - startX.current;
    if (delta < -8) swiping.current = true;
    // Only left swipe reveals delete
    setSwipeX(Math.max(-DELETE_REVEAL, Math.min(0, delta)));
  }
  function onTouchEnd() {
    startX.current = null;
    setSwipeX((current) => (current < -DELETE_REVEAL / 2 ? -DELETE_REVEAL : 0));
  }

  return (
    <div className={`task-row ${active ? "active" : ""} ${swipeX < 0 ? "swiping" : ""}`}>
      <button
        type="button"
        className="task-row-delete"
        aria-label={t("deleteTask")}
        title={t("deleteTask")}
        onClick={(event) => {
          event.stopPropagation();
          onDelete();
          setSwipeX(0);
        }}
      >
        {t("deleteTask")}
      </button>
      <div
        role="button"
        tabIndex={0}
        className={`task-card ${active ? "active" : ""}`}
        style={{ transform: `translateX(${swipeX}px)` }}
        onClick={() => {
          if (swiping.current || swipeX < -8) {
            setSwipeX(0);
            return;
          }
          onSelect();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect();
          }
        }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
      >
        <div className="task-meta">
          <span className="task-meta-left">
            {engine && <EngineLogo engine={engine} size={14} className="task-engine-logo" />}
            <span className={`task-status ${status.tone}`}>{status.label}</span>
          </span>
          <span className="task-meta-right">
            {timeLabel && <time dateTime={updated.toISOString()}>{timeLabel}</time>}
            <button
              type="button"
              className="task-delete-desktop"
              title={t("deleteTask")}
              aria-label={t("deleteTask")}
              onClick={(event) => {
                event.stopPropagation();
                onDelete();
              }}
            >
              ×
            </button>
          </span>
        </div>
        <h3 title={task.title}>{task.title}</h3>
        <p title={preview}>{preview}</p>
        <div className="task-foot">
          <code className="task-cwd" title={formatTaskCwd(task.cwd)} dir="ltr">{formatTaskCwd(task.cwd)}</code>
          {task.gitBranch && <small className="task-branch" title={task.gitBranch}>⎇ {task.gitBranch}</small>}
          {task.approvals.length > 0 && <b>{task.approvals.length}</b>}
        </div>
      </div>
    </div>
  );
}

function formatEngineQuotaChip(quota: EngineQuota): string {
  if (quota.amountRemaining != null) {
    const cur = quota.currency || "";
    const amount = Number.isFinite(quota.amountRemaining)
      ? (Math.abs(quota.amountRemaining) >= 100
        ? String(Math.round(quota.amountRemaining))
        : quota.amountRemaining.toFixed(2).replace(/\.?0+$/, ""))
      : "—";
    const limitPart = quota.amountLimit != null
      ? `/${Math.abs(quota.amountLimit) >= 100 ? Math.round(quota.amountLimit) : quota.amountLimit.toFixed(2).replace(/\.?0+$/, "")}`
      : "";
    if (cur === "USD" || cur === "$" || !cur) return `$${amount}${limitPart}`;
    if (cur === "CNY" || cur === "¥") return `¥${amount}${limitPart}`;
    if (cur === "EUR" || cur === "€") return `€${amount}${limitPart}`;
    return `${amount}${limitPart} ${cur}`;
  }
  if (quota.remainingPercent != null) return `余 ${Math.round(quota.remainingPercent)}%`;
  if (quota.usedPercent != null) return `余 ${Math.max(0, 100 - Math.round(quota.usedPercent))}%`;
  if (quota.remaining != null && quota.limit != null) {
    return `${compactTokenCount(quota.remaining)}/${compactTokenCount(quota.limit)}`;
  }
  if (quota.remaining != null) return compactTokenCount(quota.remaining);
  // Fall back to first non-empty detail line so users always see CLI output
  const line = (quota.detail || "").split(/\n/).map((item) => item.trim()).find(Boolean);
  return line ? (line.length > 28 ? `${line.slice(0, 26)}…` : line) : "—";
}

/** Render consumed tokens, and a context gauge only when the CLI reported it. */
function ContextUsagePanel({
  gaugeView,
  sessionView,
  turnView,
  legacyTokenView
}: {
  gaugeView: ContextUsageView | null;
  sessionView: ContextUsageView | null;
  turnView: ContextUsageView | null;
  legacyTokenView: ContextUsageView | null;
}) {
  const { locale } = useI18n();
  const isEnglish = locale === "en";
  const isMobile = useIsMobileConversation();
  const [expanded, setExpanded] = useState(false);
  const hasSessionToken = sessionView?.totalTokens != null;
  const hasLegacyToken = legacyTokenView?.totalTokens != null;
  const hasTurnToken = turnView?.totalTokens != null;
  const hasContext = gaugeView?.usedPercent != null && gaugeView.contextWindow != null;
  const hasBreakdown = gaugeView?.inputTokens != null
    || gaugeView?.outputTokens != null
    || gaugeView?.cachedInputTokens != null
    || gaugeView?.reasoningTokens != null;
  const hasTurnBreakdown = turnView?.inputTokens != null
    || turnView?.outputTokens != null
    || turnView?.cachedInputTokens != null
    || turnView?.reasoningTokens != null;
  const hasSessionBreakdown = sessionView?.inputTokens != null
    || sessionView?.outputTokens != null
    || sessionView?.cachedInputTokens != null
    || sessionView?.reasoningTokens != null;
  const hasUsage = hasSessionToken || hasLegacyToken || hasTurnToken || hasContext
    || hasBreakdown || hasTurnBreakdown || hasSessionBreakdown;

  useEffect(() => {
    if (!isMobile) setExpanded(false);
  }, [isMobile]);

  if (!hasUsage) return null;

  const title = isEnglish ? "Usage" : "用量";
  const turnTitle = isEnglish ? "This run" : "本次";
  const sessionTitle = isEnglish ? "Session" : "累计";
  const tooltip = contextUsageTitleCombined(sessionView, turnView, gaugeView, legacyTokenView);
  const summary = contextUsageSummary(sessionView, turnView, gaugeView, legacyTokenView);
  const summaryHot = hasContext && gaugeView!.usedPercent! >= 85
    ? " hot"
    : hasContext && gaugeView!.usedPercent! >= 60
      ? " warm"
      : "";
  const detailChips = (
    <div className="run-info-chips context-usage-chips">
      {hasSessionToken ? <span className="run-info-chip"><em>{sessionTitle}</em><strong>{compactTokenCount(sessionView!.totalTokens!)}</strong></span> : null}
      {hasLegacyToken ? <span className="run-info-chip"><em>Token</em><strong>{compactTokenCount(legacyTokenView!.totalTokens!)}</strong></span> : null}
      {hasTurnToken ? <span className="run-info-chip"><em>{turnTitle}</em><strong>{compactTokenCount(turnView!.totalTokens!)}</strong></span> : null}
      {hasContext ? <span className="run-info-chip"><em>{isEnglish ? "Context" : "上下文"}</em><strong>{gaugeView!.usedPercent}%</strong></span> : null}
      {gaugeView?.remainingTokens != null && hasContext ? (
        <span className="run-info-chip"><em>{isEnglish ? "Remaining" : "余窗"}</em><strong>{compactTokenCount(gaugeView.remainingTokens)}</strong></span>
      ) : null}
      {sessionView?.inputTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Session in" : "累计输入"}</em><strong>{compactTokenCount(sessionView.inputTokens)}</strong></span> : null}
      {sessionView?.outputTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Session out" : "累计输出"}</em><strong>{compactTokenCount(sessionView.outputTokens)}</strong></span> : null}
      {gaugeView?.inputTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Prompt" : "上下文输入"}</em><strong>{compactTokenCount(gaugeView.inputTokens)}</strong></span> : null}
      {gaugeView?.outputTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Completion" : "上下文输出"}</em><strong>{compactTokenCount(gaugeView.outputTokens)}</strong></span> : null}
      {gaugeView?.cachedInputTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Cached" : "缓存"}</em><strong>{compactTokenCount(gaugeView.cachedInputTokens)}</strong></span> : null}
      {gaugeView?.reasoningTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Thinking" : "思考"}</em><strong>{compactTokenCount(gaugeView.reasoningTokens)}</strong></span> : null}
      {turnView?.inputTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Run input" : "本次输入"}</em><strong>{compactTokenCount(turnView.inputTokens)}</strong></span> : null}
      {turnView?.outputTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Run output" : "本次输出"}</em><strong>{compactTokenCount(turnView.outputTokens)}</strong></span> : null}
      {turnView?.cachedInputTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Run cached" : "本次缓存"}</em><strong>{compactTokenCount(turnView.cachedInputTokens)}</strong></span> : null}
      {turnView?.reasoningTokens != null ? <span className="run-info-chip"><em>{isEnglish ? "Run thinking" : "本次思考"}</em><strong>{compactTokenCount(turnView.reasoningTokens)}</strong></span> : null}
    </div>
  );

  if (isMobile) {
    return (
      <>
        <button
          type="button"
          className={`meta-chip meta-chip-action run-info-chip-btn context-usage-chip-btn${summaryHot}`}
          aria-expanded={expanded}
          aria-label={title}
          title={tooltip}
          onClick={() => setExpanded((current) => !current)}
        >
          <em>{title}</em>
          <strong>{summary}</strong>
        </button>
        <MobileBottomSheet
          open={expanded}
          title={title}
          onClose={() => setExpanded(false)}
          closeLabel={isEnglish ? "Done" : "完成"}
          className="run-info-sheet context-usage-sheet"
        >
          {detailChips}
        </MobileBottomSheet>
      </>
    );
  }

  return (
    <>
      {hasSessionToken ? <span className="meta-chip meta-chip-context" title={contextSessionUsageTitle(sessionView!)}><em>{sessionTitle}</em><strong>{compactTokenCount(sessionView!.totalTokens!)}</strong></span> : null}
      {hasLegacyToken ? <span className="meta-chip meta-chip-context" title={contextSessionUsageTitle(legacyTokenView!)}><em>Token</em><strong>{compactTokenCount(legacyTokenView!.totalTokens!)}</strong></span> : null}
      {hasTurnToken ? <span className="meta-chip meta-chip-context" title={contextTurnUsageTitle(turnView!)}><em>{turnTitle}</em><strong>{compactTokenCount(turnView!.totalTokens!)}</strong></span> : null}
      {hasContext ? (
        <span className={`meta-chip meta-chip-context${gaugeView!.usedPercent! >= 85 ? " hot" : gaugeView!.usedPercent! >= 60 ? " warm" : ""}`} title={contextGaugeTitle(gaugeView!)}>
          <em>{isEnglish ? "Context" : "上下文"}</em>
          <span className="ctx-bar" aria-hidden="true"><span style={{ width: `${gaugeView!.usedPercent}%` }} /></span>
          <strong>{gaugeView!.usedPercent}%</strong>
        </span>
      ) : null}
    </>
  );
}

function RunInfoPanel({ info }: { info: RunInfo }) {
  const { locale } = useI18n();
  const isEnglish = locale === "en";
  const isMobile = useIsMobileConversation();
  const [expanded, setExpanded] = useState(false);
  const missing = isEnglish ? "Not reported" : "未上报";
  const notApplicable = isEnglish ? "N/A" : "不适用";
  const value = (item: string | undefined, fallback = missing) => item?.trim() || fallback;
  const effort = value(info.reasoningEffort, info.engine === "cursor" ? missing : notApplicable);
  const thinking = info.thinking === true
    ? (isEnglish ? "On" : "开启")
    : info.thinking === false
      ? (isEnglish ? "Off" : "关闭")
      : info.engine === "cursor" ? missing : notApplicable;
  const fast = info.fast === true
    ? (isEnglish ? "On" : "开启")
    : info.fast === false
      ? (isEnglish ? "Off" : "关闭")
      : (info.engine === "codex" || info.engine === "cursor") ? missing : notApplicable;
  const title = isEnglish ? "Runtime" : "本轮运行";
  const endpoint = value(info.endpoint);
  const chips = (
    <div className="run-info-chips">
      <span className="run-info-chip"><em>{isEnglish ? "Engine" : "引擎"}</em><strong>{cliEngineLabel(info.engine)}</strong></span>
      <span className="run-info-chip"><em>{isEnglish ? "Model" : "模型"}</em><strong>{value(info.model)}</strong></span>
      <span className="run-info-chip"><em>Effort</em><strong>{effort}</strong></span>
      <span className="run-info-chip"><em>Thinking</em><strong>{thinking}</strong></span>
      {(info.engine === "codex" || info.engine === "cursor") ? (
        <span className="run-info-chip"><em>Fast</em><strong>{fast}</strong></span>
      ) : null}
      <span className="run-info-chip">
        <em>Endpoint</em>
        <strong
          className={info.endpoint?.trim() ? "run-info-endpoint-value" : undefined}
          title={info.endpoint?.trim() || endpoint}
        >
          {endpoint}
        </strong>
      </span>
    </div>
  );

  useEffect(() => {
    if (!isMobile) setExpanded(false);
  }, [isMobile]);

  if (isMobile) {
    return (
      <>
        <button
          type="button"
          className="meta-chip meta-chip-action run-info-chip-btn"
          aria-expanded={expanded}
          aria-label={title}
          title={`${cliEngineLabel(info.engine)} · ${value(info.model)}`}
          onClick={() => setExpanded((current) => !current)}
        >
          <em>{title}</em>
          <strong>{cliEngineLabel(info.engine)}</strong>
        </button>
        <MobileBottomSheet
          open={expanded}
          title={title}
          onClose={() => setExpanded(false)}
          closeLabel={isEnglish ? "Done" : "完成"}
          className="run-info-sheet"
        >
          {chips}
        </MobileBottomSheet>
      </>
    );
  }

  return (
    <section className="run-info-panel" aria-label={isEnglish ? "Current engine runtime" : "当前代码引擎运行信息"}>
      <div className="run-info-header">
        <span className="run-info-title">{title}</span>
      </div>
      {chips}
    </section>
  );
}

function TaskConversation({
  task,
  online,
  visible,
  permissionMode,
  replyDetail,
  engineCapabilities,
  engineQuotas,
  quotaDetail,
  quotaLoading,
  onPermissionModeChange,
  onReplyDetailChange,
  onBack,
  onCommand,
  onQuotaRefresh
}: {
  task: Task;
  online: boolean | null;
  visible: boolean;
  permissionMode: PermissionMode;
  replyDetail: ReplyDetail;
  engineCapabilities: EngineCapability[];
  engineQuotas: EngineQuota[];
  quotaDetail?: string;
  quotaLoading: boolean;
  onPermissionModeChange(mode: PermissionMode): void;
  onReplyDetailChange(detail: ReplyDetail): void;
  onBack(): void;
  onCommand(command: ClientCommand): void;
  onQuotaRefresh(): void;
}) {
  const { t, locale } = useI18n();
  const isMobile = useIsMobileConversation();
  const [pendingPrompt, setPendingPrompt] = useState("");
  const [draftClearNonce, setDraftClearNonce] = useState(0);
  const submittingRef = useRef(false);
  const [commandQueue, setCommandQueue] = useState<QueuedTurnItem[]>(() => {
    // Agent-reported queue wins (including explicit []). Avoid restoring stale localStorage
    // when the task is idle — the queue often finished while this conversation was unmounted.
    const fromAgent = task.queuedTurns !== undefined
      ? task.queuedTurns
        .map((item) => ({ commandId: item.commandId, prompt: item.prompt }))
        .filter((item) => item.prompt.trim())
      : null;
    let restored: QueuedTurnItem[] = fromAgent ?? [];
    if (fromAgent === null) {
      if (!task.activeTurnId) {
        restored = [];
      } else {
        try {
          const raw = JSON.parse(localStorage.getItem(`command-queue:${task.threadId}`) ?? "[]") as unknown;
          if (Array.isArray(raw)) {
            restored = raw.map((item) => {
              if (typeof item === "string") {
                return { commandId: randomUuid(), prompt: item };
              }
              const row = item as Partial<QueuedTurnItem>;
              return {
                commandId: String(row.commandId || randomUuid()),
                prompt: String(row.prompt || "")
              };
            }).filter((item) => item.prompt.trim());
          }
        } catch {
          restored = [];
        }
      }
    }
    return pruneStaleQueueAgainstMessages(restored, task.messages, {
      idle: !task.activeTurnId
    });
  });
  const [tab, setTab] = useState<"chat" | "diff">("chat");
  const taskEngine = normalizeCliEngine(task.cliEngine);
  // Older snapshots can contain a partial runInfo object alongside the task's
  // persisted model/effort/thinking fields. Merge them so the panel never
  // replaces a real value with a generic default label.
  const runInfo: RunInfo = {
    ...(task.runInfo ?? {}),
    engine: task.runInfo?.engine ?? taskEngine,
    ...(task.runInfo?.model || task.model
      ? { model: task.runInfo?.model || task.model }
      : {}),
    ...(task.runInfo?.reasoningEffort || task.reasoningEffort
      ? { reasoningEffort: task.runInfo?.reasoningEffort || task.reasoningEffort }
      : {}),
    ...(task.runInfo?.thinking !== undefined || task.thinking !== undefined
      ? { thinking: task.runInfo?.thinking ?? task.thinking }
      : {}),
    ...(task.runInfo?.fast !== undefined || task.fast !== undefined
      ? { fast: task.runInfo?.fast ?? task.fast }
      : {}),
    // Keep endpoint even when later snapshots omit it.
    ...(task.runInfo?.endpoint?.trim() ? { endpoint: task.runInfo.endpoint.trim() } : {})
  };
  const cap = capabilityForEngine(engineCapabilities, taskEngine);
  // Avoid localStorage prefs reads on every parent re-render (streaming deltas).
  const uiPrefs = useMemo(() => loadTaskUiPrefs(task.threadId), [task.threadId]);
  const modelOptions = useMemo(
    () => modelOptionsFromHost(
      engineCapabilities,
      taskEngine,
      task.model || uiPrefs.model || cap?.currentModel
    ),
    [engineCapabilities, taskEngine, task.model, uiPrefs.model, cap?.currentModel]
  );
  const [model, setModel] = useState(
    () => {
      const raw = task.model || uiPrefs.model || cap?.currentModel || modelOptions[0]?.id || "";
      return pickerModelId(taskEngine, raw);
    }
  );
  const modelMeta = useMemo(
    () => modelOptionMeta(engineCapabilities, taskEngine, model),
    [engineCapabilities, taskEngine, model]
  );
  const supportsThinking = Boolean(taskEngine === "cursor" && modelMeta?.supportsThinking);
  const [thinkingMode, setThinkingMode] = useState<boolean>(() => {
    if (taskEngine !== "cursor") return false;
    if (task.thinking !== undefined) return task.thinking;
    if (uiPrefs.thinking !== undefined) return uiPrefs.thinking;
    return Boolean(cap?.currentThinking);
  });
  const effortOptions = useMemo(
    () => effortOptionsFromHost(
      engineCapabilities,
      taskEngine,
      task.reasoningEffort || uiPrefs.reasoningEffort || cap?.currentReasoningEffort,
      model,
      thinkingMode
    ),
    [engineCapabilities, taskEngine, task.reasoningEffort, uiPrefs.reasoningEffort, cap?.currentReasoningEffort, model, thinkingMode]
  );
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | "">(
    () => task.reasoningEffort || uiPrefs.reasoningEffort || cap?.currentReasoningEffort || effortOptions[0] || ""
  );
  const [fastMode, setFastMode] = useState<boolean>(() => {
    const fromModel = parseFastFromModelId(task.model || uiPrefs.model);
    if (fromModel !== undefined) return fromModel;
    if (task.fast !== undefined) return task.fast;
    if (uiPrefs.fast !== undefined) return uiPrefs.fast;
    if (taskEngine === "codex" && cap?.currentFast !== undefined) return cap.currentFast;
    // Composer defaults to Fast on Cursor CLI; other models default off.
    const base = (task.model || uiPrefs.model || cap?.currentModel || "").split("[")[0] || "";
    return /composer/i.test(base);
  });
  const messageStreamRef = useRef<HTMLDivElement | null>(null);
  const messageEndRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const previousThreadRef = useRef(task.threadId);
  const pendingHistoryScrollRef = useRef<{ height: number; top: number } | null>(null);
  const historyRequestTokenRef = useRef(0);
  const historyInFlightRef = useRef(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [, setStaleClock] = useState(0);
  useEffect(() => {
    if (!task.activeTurnId) return;
    const timer = window.setInterval(() => setStaleClock((value) => value + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [task.activeTurnId]);
  // A persisted "active" status can outlive a dropped relay notification. Treat a
  // task as running only while the agent exposes a live turn or an approval card.
  // This prevents an idle Codex thread from blocking the composer forever.
  const running = (Boolean(task.activeTurnId) && !isStaleTask(task)) || task.approvals.length > 0;
  const transitionHint = codexTransitionHint(task.messages, task.activeTurnId, locale);
  const canSteerQueuedItem = taskEngine === "codex"
    && Boolean(task.activeTurnId)
    && !isStaleTask(task)
    && !transitionHint
    && task.approvals.length === 0;
  const permissionOptions = useMemo(
    () => permissionOptionsForEngine(taskEngine, locale),
    [taskEngine, locale]
  );
  const gaugeView = useMemo(
    () => parseContextGaugeView(task.contextUsage),
    [task.contextUsage]
  );
  const sessionView = useMemo(
    () => parseTokenUsageView(task.sessionContextUsage),
    [task.sessionContextUsage]
  );
  const turnView = useMemo(
    () => parseTokenUsageView(task.turnContextUsage),
    [task.turnContextUsage]
  );
  const legacyTokenView = useMemo(() => {
    if (sessionView || turnView) return null;
    return parseTokenUsageView(task.contextUsage);
  }, [sessionView, turnView, task.contextUsage]);
  const taskQuota = useMemo(
    () => engineQuotas.find((item) => item.engine === taskEngine),
    [engineQuotas, taskEngine]
  );
  const isMac = isMacPlatform();
  // Cheap scroll metrics without re-filtering the full transcript on every parent render path.
  const lastMessageLength = lastItem(task.messages)?.text.length ?? 0;
  const messageCount = task.messages.length;
  // Hide optimistic send bubble once the same text is already in the transcript (avoids double YOU).
  const pendingAlreadyCommitted = Boolean(
    pendingPrompt
    && task.messages.some(
      (message) => message.role === "user" && message.text.trim() === pendingPrompt.trim()
    )
  );
  const showPendingBubble = Boolean(pendingPrompt && !pendingAlreadyCommitted);
  const pendingFailed = Boolean(showPendingBubble && isFailedTaskStatus(task.status) && !task.activeTurnId);
  const sendingPrompt = pendingFailed ? "" : pendingPrompt;

  useEffect(() => {
    if (!permissionOptions.some((item) => item.value === permissionMode)) {
      onPermissionModeChange(permissionOptions[0]?.value ?? "ask-for-approval");
    }
  }, [task.threadId, taskEngine]);

  // Prefer task snapshot, then local prefs. Do not clobber user/task high effort with host default low.
  useEffect(() => {
    const prefs = loadTaskUiPrefs(task.threadId);
    if (task.model) {
      const known = taskEngine === "cursor"
        ? resolveCursorModelFamily(modelOptions, task.model)
        : undefined;
      const base = known?.id || pickerModelId(taskEngine, task.model);
      setModel(base);
      saveTaskUiPrefs(task.threadId, { model: base });
      const parsedFast = parseFastFromModelId(task.model);
      if (parsedFast !== undefined) setFastMode(parsedFast);
      else if (task.fast !== undefined) setFastMode(task.fast);
    } else if (prefs.model) {
      const known = taskEngine === "cursor"
        ? resolveCursorModelFamily(modelOptions, prefs.model)
        : undefined;
      setModel(known?.id || pickerModelId(taskEngine, prefs.model));
      if (prefs.fast !== undefined) setFastMode(prefs.fast);
    } else {
      setModel((current) => current || pickerModelId(taskEngine, cap?.currentModel) || modelOptions[0]?.id || "");
    }

    if (task.reasoningEffort) {
      const baseModel = (task.model || prefs.model || model || "").split("[")[0] || "";
      const supported = effortOptionsFromHost(engineCapabilities, taskEngine, undefined, baseModel);
      if (usesPerModelEffort(taskEngine) && supported.length === 0) {
        // Task snapshot may still carry an old GPT effort after switching to Auto.
        setReasoningEffort("");
        saveTaskUiPrefs(task.threadId, { reasoningEffort: null });
      } else {
        setReasoningEffort(task.reasoningEffort);
        saveTaskUiPrefs(task.threadId, { reasoningEffort: task.reasoningEffort });
      }
    } else if (prefs.reasoningEffort) {
      const baseModel = (task.model || prefs.model || model || "").split("[")[0] || "";
      const supported = effortOptionsFromHost(engineCapabilities, taskEngine, undefined, baseModel);
      if (usesPerModelEffort(taskEngine) && supported.length === 0) {
        setReasoningEffort("");
        saveTaskUiPrefs(task.threadId, { reasoningEffort: null });
      } else {
        setReasoningEffort(prefs.reasoningEffort);
      }
    } else {
      setReasoningEffort((current) => {
        if (usesPerModelEffort(taskEngine) && effortOptions.length === 0) return "";
        return current || cap?.currentReasoningEffort || effortOptions[0] || "";
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.threadId, task.model, task.reasoningEffort]);

  // When model changes on Cursor, reset effort to first option for that model (or clear).
  useEffect(() => {
    if (!usesPerModelEffort(taskEngine)) return;
    const nextEfforts = effortOptionsFromHost(engineCapabilities, taskEngine, undefined, model, thinkingMode);
    setReasoningEffort((current) => {
      if (current && nextEfforts.includes(current as ReasoningEffort)) return current;
      const next = nextEfforts[0] || "";
      // Persist clear so Auto/Composer do not keep showing a prior GPT effort.
      if (!next) saveTaskUiPrefs(task.threadId, { reasoningEffort: null });
      else saveTaskUiPrefs(task.threadId, { reasoningEffort: next });
      return next;
    });
    const meta = modelOptionMeta(engineCapabilities, taskEngine, model);
    if (meta?.supportsFast && /composer/i.test(model) && uiPrefs.fast === undefined) {
      setFastMode(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, taskEngine, thinkingMode]);

  function resolveOutboundModel(): string | undefined {
    if (!model) return undefined;
    if (taskEngine === "cursor") {
      return composeCursorModelId(model, modelMeta?.supportsFast ? fastMode : undefined, Boolean(modelMeta?.supportsFast));
    }
    return model;
  }

  function turnStartCommand(text: string, commandId = randomUuid()): ClientCommand {
    const outboundModel = resolveOutboundModel();
    const effort = effortOptions.length ? reasoningEffort : "";
    return {
      type: "turn.start",
      commandId,
      threadId: task.threadId,
      prompt: text,
      permissionMode,
      ...(outboundModel ? { model: outboundModel } : {}),
      ...(effort ? { reasoningEffort: effort as ReasoningEffort } : {}),
      ...(supportsThinking ? { thinking: thinkingMode } : {}),
      ...(taskEngine === "codex" && modelMeta?.supportsFast ? { fast: fastMode } : {})
    };
  }

  /** Composer owns the draft text; parent only receives the submitted string. */
  const submitPromptText = useCallback((submittedPrompt: string) => {
    if (!submittedPrompt.trim() || online !== true) return;
    // Guard against double Enter / rapid re-clicks before React re-renders pending state.
    if (!running && !pendingPrompt && submittingRef.current) return;
    const text = submittedPrompt.trim();
    const commandId = randomUuid();
    stickToBottomRef.current = true;
    // Always deliver to the agent. When a turn is already running the agent durable-queues
    // the follow-up so closing the browser no longer drops queued prompts.
    if (running || pendingPrompt) {
      setCommandQueue((current) => [...current, { commandId, prompt: text }]);
    } else {
      submittingRef.current = true;
      setPendingPrompt(text);
    }
    onCommand(turnStartCommand(text, commandId));
  }, [
    online,
    running,
    pendingPrompt,
    model,
    modelMeta,
    fastMode,
    thinkingMode,
    supportsThinking,
    taskEngine,
    effortOptions.length,
    reasoningEffort,
    permissionMode,
    task.activeTurnId,
    task.threadId,
    onCommand
  ]);

  const cancelQueuedItem = useCallback((queueCommandId: string) => {
    setCommandQueue((current) => current.filter((item) => item.commandId !== queueCommandId));
    if (online === true) {
      onCommand({
        type: "turn.queue.cancel",
        commandId: randomUuid(),
        threadId: task.threadId,
        queueCommandId
      });
    }
  }, [online, onCommand, task.threadId]);

  const steerQueuedItem = useCallback((queueCommandId: string) => {
    if (online !== true || !canSteerQueuedItem || !task.activeTurnId) return;
    onCommand({
      type: "turn.queue.steer",
      commandId: randomUuid(),
      threadId: task.threadId,
      turnId: task.activeTurnId,
      queueCommandId
    });
  }, [online, canSteerQueuedItem, task.activeTurnId, task.threadId, onCommand]);

  const cancelAllQueued = useCallback(() => {
    setCommandQueue([]);
    if (online === true) {
      onCommand({
        type: "turn.queue.cancel",
        commandId: randomUuid(),
        threadId: task.threadId
      });
    }
  }, [online, onCommand, task.threadId]);

  /** Stop the active turn for real (agent kills CLI process tree). */
  const stopTurn = useCallback(() => {
    submittingRef.current = false;
    setPendingPrompt("");
    setCommandQueue([]);
    try { localStorage.removeItem(`command-queue:${task.threadId}`); } catch { /* ignore */ }
    setDraftClearNonce((value) => value + 1);
    // Always send interrupt: headless kill is keyed by threadId; turnId is for event correlation.
    // Agent also clears its durable queue for this thread.
    onCommand({
      type: "turn.interrupt",
      commandId: randomUuid(),
      threadId: task.threadId,
      turnId: task.activeTurnId || randomUuid()
    });
  }, [onCommand, task.threadId, task.activeTurnId]);

  /** Last user message eligible for resend after failure / stop. */
  const lastUserPrompt = useMemo(
    () => {
      if (pendingFailed) return pendingPrompt.trim();
      return [...task.messages].reverse().find((message) => message.role === "user")?.text?.trim() || "";
    },
    [task.messages, pendingFailed, pendingPrompt]
  );
  const lastSystemError = useMemo(() => findLastSystemErrorText(task.messages), [task.messages]);
  const statusFailed = isFailedTaskStatus(task.status);
  const statusCompleted = /^(completed|complete|success|succeeded)$/i.test(String(task.status || "").trim());
  const canResend = Boolean(
    lastUserPrompt
    && online === true
    && !running
    && !sendingPrompt
    && statusFailed
  );
  // Only when status is actually failed/stopped — never because a system/plan message exists.
  // Also hide for legacy bad data: status=failed but the only system blob is a long non-error transcript.
  const hasLongNonErrorSystem = useMemo(
    () => task.messages.some(
      (message) => message.role === "system" && message.text.trim().length > 400 && !isErrorSystemMessage(message.text)
    ),
    [task.messages]
  );
  const showFailureBanner = !running
    && !sendingPrompt
    && isTaskExecutionFailure(task.status)
    && !statusCompleted
    && (Boolean(lastSystemError) || !hasLongNonErrorSystem);

  const resendLastPrompt = useCallback(() => {
    if (!canResend || !lastUserPrompt) return;
    stickToBottomRef.current = true;
    submittingRef.current = true;
    setPendingPrompt(lastUserPrompt);
    onCommand(turnStartCommand(lastUserPrompt));
  }, [canResend, lastUserPrompt, onCommand, model, modelMeta, fastMode, thinkingMode, supportsThinking, taskEngine, effortOptions.length, reasoningEffort, permissionMode, task.threadId]);

  const handleModelChange = useCallback((next: string) => {
    const normalized = pickerModelId(taskEngine, next);
    setModel(normalized);
    if (normalized) saveTaskUiPrefs(task.threadId, { model: normalized });
    // Switching to Auto/Composer must drop prior GPT effort immediately (don't wait for effect).
    if (taskEngine === "cursor") {
      // Drop thinking when the new model has no thinking variant.
      const nextSupportsThinking = Boolean(modelOptionMeta(engineCapabilities, taskEngine, normalized)?.supportsThinking);
      const useThinking = nextSupportsThinking && thinkingMode;
      if (!nextSupportsThinking && thinkingMode) {
        setThinkingMode(false);
        saveTaskUiPrefs(task.threadId, { thinking: false });
      }
      const nextEfforts = effortOptionsFromHost(engineCapabilities, taskEngine, undefined, normalized, useThinking);
      if (!nextEfforts.length) {
        setReasoningEffort("");
        saveTaskUiPrefs(task.threadId, { reasoningEffort: null });
      } else if (reasoningEffort && !nextEfforts.includes(reasoningEffort as ReasoningEffort)) {
        setReasoningEffort(nextEfforts[0] || "");
        saveTaskUiPrefs(task.threadId, { reasoningEffort: nextEfforts[0] || null });
      }
    }
  }, [task.threadId, taskEngine, engineCapabilities, reasoningEffort, thinkingMode]);

  const handleReasoningEffortChange = useCallback((next: ReasoningEffort) => {
    setReasoningEffort(next);
    if (next) saveTaskUiPrefs(task.threadId, { reasoningEffort: next });
  }, [task.threadId]);

  const handleFastModeChange = useCallback((next: boolean) => {
    setFastMode(next);
    saveTaskUiPrefs(task.threadId, { fast: next });
  }, [task.threadId]);

  const handleThinkingModeChange = useCallback((next: boolean) => {
    setThinkingMode(next);
    saveTaskUiPrefs(task.threadId, { thinking: next });
    // Thinking has its own effort set — re-clamp the current effort to the new list.
    if (taskEngine === "cursor") {
      const nextEfforts = effortOptionsFromHost(engineCapabilities, taskEngine, undefined, model, next);
      if (!nextEfforts.length) {
        setReasoningEffort("");
        saveTaskUiPrefs(task.threadId, { reasoningEffort: null });
      } else if (!reasoningEffort || !nextEfforts.includes(reasoningEffort as ReasoningEffort)) {
        setReasoningEffort(nextEfforts[0] || "");
        saveTaskUiPrefs(task.threadId, { reasoningEffort: nextEfforts[0] || null });
      }
    }
  }, [task.threadId, taskEngine, engineCapabilities, model, reasoningEffort]);

  useEffect(() => {
    if (commandQueue.length === 0) {
      try { localStorage.removeItem(`command-queue:${task.threadId}`); } catch { /* ignore */ }
    } else {
      localStorage.setItem(`command-queue:${task.threadId}`, JSON.stringify(commandQueue));
    }
  }, [commandQueue, task.threadId]);

  // Agent durable queue is source of truth when it reports updates (including empty []).
  // Do NOT re-run on every message delta — that would wipe an optimistic local enqueue
  // before the matching turn.queue.updated arrives.
  useEffect(() => {
    if (task.queuedTurns !== undefined) {
      const next = pruneStaleQueueAgainstMessages(
        task.queuedTurns
          .map((item) => ({ commandId: item.commandId, prompt: item.prompt }))
          .filter((item) => item.prompt.trim()),
        task.messages,
        { idle: !task.activeTurnId }
      );
      setCommandQueue(next);
      return;
    }
    // No agent queue payload yet: if the turn is idle, drop stale local cache from a previous visit.
    if (!task.activeTurnId) {
      setCommandQueue([]);
      try { localStorage.removeItem(`command-queue:${task.threadId}`); } catch { /* ignore */ }
    }
  }, [task.threadId, task.queuedTurns, task.activeTurnId]);

  // When a queued prompt lands as a YOU bubble (or a new turn starts for it), drop it from the
  // local waiting list so it is not shown both in the stream and under「等待队列」.
  // Also clears ghosts after switching back to a conversation whose queue finished unmounted.
  const previousActiveTurnRef = useRef(task.activeTurnId);
  const previousUserCountRef = useRef(task.messages.filter((message) => message.role === "user").length);
  const queueThreadRef = useRef(task.threadId);
  useEffect(() => {
    if (queueThreadRef.current !== task.threadId) {
      queueThreadRef.current = task.threadId;
      previousActiveTurnRef.current = task.activeTurnId;
      previousUserCountRef.current = task.messages.filter((message) => message.role === "user").length;
      setCommandQueue((current) =>
        pruneStaleQueueAgainstMessages(current, task.messages, { idle: !task.activeTurnId })
      );
      return;
    }
    const previousTurn = previousActiveTurnRef.current;
    previousActiveTurnRef.current = task.activeTurnId;
    const userMessages = task.messages.filter((message) => message.role === "user");
    const userCount = userMessages.length;
    const previousUserCount = previousUserCountRef.current;
    previousUserCountRef.current = userCount;
    const turnChanged = Boolean(task.activeTurnId && task.activeTurnId !== previousTurn);
    const userGrew = userCount > previousUserCount;
    const becameIdle = Boolean(previousTurn && !task.activeTurnId);
    if (!turnChanged && !userGrew && !becameIdle) return;
    setCommandQueue((current) => {
      if (current.length === 0) return current;
      const pruned = pruneStaleQueueAgainstMessages(current, task.messages, {
        idle: !task.activeTurnId
      });
      if (
        pruned.length === current.length
        && pruned.every((item, index) => item.commandId === current[index]?.commandId)
      ) {
        return current;
      }
      return pruned;
    });
  }, [task.threadId, task.activeTurnId, task.messages]);

  // Clear optimistic "sending" bubble once the real YOU message is in the transcript
  // (last message may already be a stage/assistant delta — do not require it to be user).
  useEffect(() => {
    if (!pendingPrompt) return;
    const pending = pendingPrompt.trim();
    const matched = task.messages.some(
      (message) => message.role === "user" && message.text.trim() === pending
    );
    if (matched) {
      submittingRef.current = false;
      setPendingPrompt("");
    }
  }, [pendingPrompt, task.messages]);

  // Keep the optimistic YOU bubble on failure. Codex fail-fast snapshots often omit
  // userMessage; clearing pending here made the prompt vanish from history.
  useEffect(() => {
    if (!pendingPrompt) return;
    if (isFailedTaskStatus(task.status) && !task.activeTurnId) {
      submittingRef.current = false;
    }
  }, [pendingPrompt, task.status, task.activeTurnId]);

  // Release submit lock when a live turn is observed (or pending cleared elsewhere).
  useEffect(() => {
    if (task.activeTurnId || !pendingPrompt) {
      submittingRef.current = false;
    }
  }, [task.activeTurnId, pendingPrompt]);

  useEffect(() => {
    if (task.historyLoading === false) {
      historyInFlightRef.current = false;
      setHistoryLoading(false);
    }
  }, [task.historyLoading]);

  useEffect(() => {
    historyInFlightRef.current = false;
    setHistoryLoading(false);
    historyRequestTokenRef.current += 1;
    pendingHistoryScrollRef.current = null;
  }, [task.threadId]);

  const oldestMessageId = task.messages[0]?.id;
  const loadOlderMessages = useCallback(() => {
    if (historyInFlightRef.current || historyLoading || !task.hasOlderMessages || online !== true) return;
    const stream = messageStreamRef.current;
    if (stream) {
      pendingHistoryScrollRef.current = {
        height: stream.scrollHeight,
        top: stream.scrollTop
      };
    }
    const token = historyRequestTokenRef.current + 1;
    historyRequestTokenRef.current = token;
    historyInFlightRef.current = true;
    setHistoryLoading(true);
    onCommand({
      type: "thread.history.request",
      commandId: randomUuid(),
      threadId: task.threadId,
      limit: TRANSCRIPT_HISTORY_PAGE_SIZE,
      ...(oldestMessageId ? { beforeMessageId: oldestMessageId } : {})
    });
    window.setTimeout(() => {
      if (historyRequestTokenRef.current === token) {
        historyInFlightRef.current = false;
        setHistoryLoading(false);
      }
    }, 15_000);
  }, [historyLoading, task.hasOlderMessages, task.threadId, oldestMessageId, online, onCommand]);

  useLayoutEffect(() => {
    const stream = messageStreamRef.current;
    if (!stream || tab !== "chat") return;
    const changedThread = previousThreadRef.current !== task.threadId;
    previousThreadRef.current = task.threadId;
    const pending = pendingHistoryScrollRef.current;
    if (pending) {
      pendingHistoryScrollRef.current = null;
      const frame = window.requestAnimationFrame(() => {
        stream.scrollTop = stream.scrollHeight - pending.height + pending.top;
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (changedThread || visible || stickToBottomRef.current) {
      const frame = window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          stream.scrollTop = stream.scrollHeight;
        });
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [task.threadId, messageCount, lastMessageLength, task.approvals.length, pendingPrompt, tab, visible, replyDetail]);

  return <>
    <div className="conversation-head">
      <button className="mobile-back" type="button" onClick={onBack} aria-label="返回任务列表">‹</button>
      <div>
        <p className="eyebrow">{t("sessionRecord")}</p>
        <h2 title={task.title} className="thread-title-row">
          <EngineLogo engine={taskEngine} size={18} className="thread-engine-logo" />
          <span>{task.title}</span>
        </h2>
        <code title={task.cwd}>{task.cwd}</code>
        {task.gitBranch && <small className="thread-branch" title={task.gitBranch}>⎇ {task.gitBranch}</small>}
        <div
          className="thread-meta-chips"
          title={contextUsageTitleCombined(sessionView, turnView, gaugeView, legacyTokenView)}
        >
          <ContextUsagePanel
            gaugeView={gaugeView}
            sessionView={sessionView}
            turnView={turnView}
            legacyTokenView={legacyTokenView}
          />
          {QUOTA_QUERY_ENABLED && taskQuota ? (
            <span
              className="meta-chip meta-chip-quota"
              title={taskQuota.detail || taskQuota.label || "订阅额度"}
            >
              <em>{taskQuota.label || "额度"}</em>
              <strong>{formatEngineQuotaChip(taskQuota)}</strong>
            </span>
          ) : null}
          {QUOTA_QUERY_ENABLED && (
            <button
              type="button"
              className="meta-chip meta-chip-action"
              disabled={online !== true || quotaLoading}
              onClick={onQuotaRefresh}
              title={quotaDetail || (locale === "en" ? "Query subscription remaining for this engine" : "查询当前引擎订阅剩余用量")}
            >
              {quotaLoading
                ? (locale === "en" ? "Checking…" : "查询中…")
                : (locale === "en" ? "Quota" : "查额度")}
            </button>
          )}
          {isMobile ? <RunInfoPanel info={runInfo} /> : null}
        </div>
        {!isMobile ? <RunInfoPanel info={runInfo} /> : null}
        {QUOTA_QUERY_ENABLED && (taskQuota?.detail || quotaDetail) && (
          <details className="quota-detail-panel">
            <summary>
              {locale === "en" ? "Quota details" : "额度详情"}
              {taskQuota?.checkedAt ? ` · ${new Date(taskQuota.checkedAt).toLocaleString()}` : ""}
            </summary>
            <pre>{sanitizeDisplayText(taskQuota?.detail || quotaDetail || "")}</pre>
          </details>
        )}
      </div>
      <div className="tabs"><button className={tab === "chat" ? "active" : ""} onClick={() => setTab("chat")}>{t("chat")}</button><button className={tab === "diff" ? "active" : ""} onClick={() => setTab("diff")}>{t("diff")}</button></div>
    </div>
    {tab === "chat" ? (
      <ChatMessageStream
        messages={task.messages}
        replyDetail={replyDetail}
        taskEngine={taskEngine}
        processLabel={t("replyProcess")}
        pendingPrompt={pendingPrompt}
        showPendingBubble={showPendingBubble}
        pendingFailed={pendingFailed}
        running={running}
        processingLabel={t("processing")}
        processingHint={transitionHint || t("processingHint")}
        showFailureBanner={showFailureBanner}
        failureTitle={locale === "en" ? "Task failed" : "任务执行失败"}
        failureBody={lastSystemError || (locale === "en"
          ? `Status: ${task.status}. Open desktop handoff for CLI details if this is empty.`
          : `状态：${task.status}。若此处无详情，请在电脑端客户端「任务 → 接力」查看 CLI 输出。`)}
        canResend={canResend}
        resendTitle={locale === "en" ? "Last turn failed or stopped" : "上次发送失败或已停止"}
        resendHint={locale === "en" ? "Resend the last user message to the host." : "可将上一条用户消息重新下发到主机。"}
        resendLabel={t("resend")}
        onResend={resendLastPrompt}
        commandQueue={commandQueue}
        queueLabel={t("queue")}
        cancelQueueLabel={t("cancelQueue")}
        cancelQueueAllLabel={t("cancelQueueAll")}
        steerQueueLabel={t("steer")}
        canSteerQueuedItem={canSteerQueuedItem}
        online={online}
        onCancelQueuedItem={cancelQueuedItem}
        onCancelAllQueued={cancelAllQueued}
        onSteerQueuedItem={steerQueuedItem}
        approvals={task.approvals}
        actionRequiredLabel={t("actionRequired")}
        declineLabel={t("decline")}
        allowOnceLabel={t("allowOnce")}
        onCommand={onCommand}
        stickToBottomRef={stickToBottomRef}
        messageStreamRef={messageStreamRef}
        messageEndRef={messageEndRef}
        hasOlderMessages={Boolean(task.hasOlderMessages)}
        historyLoading={historyLoading || Boolean(task.historyLoading)}
        onLoadOlder={loadOlderMessages}
        loadOlderLabel={t("loadOlder")}
        loadingOlderLabel={t("loadingOlder")}
      />
    ) : (
      <DiffView diff={task.diff} />
    )}
    <ConversationComposer
      threadId={task.threadId}
      online={online}
      running={running}
      pendingPrompt={sendingPrompt}
      draftClearNonce={draftClearNonce}
      model={model}
      modelOptions={modelOptions}
      modelMeta={modelMeta}
      modelCapability={cap}
      taskEngine={taskEngine}
      reasoningEffort={reasoningEffort}
      effortOptions={effortOptions}
      fastMode={fastMode}
      thinkingMode={thinkingMode}
      supportsThinking={supportsThinking}
      permissionMode={permissionMode}
      permissionOptions={permissionOptions}
      replyDetail={replyDetail}
      canResend={canResend}
      isMac={isMac}
      sendLabel={t("send")}
      stopLabel={t("stop")}
      resendLabel={t("resend")}
      currentPermissionLabel={t("currentPermission")}
      agentReplyDetailLabel={t("agentReplyDetail")}
      replyConciseLabel={t("replyConcise")}
      replyDetailedLabel={t("replyDetailed")}
      sendShortcutLabel={t("sendShortcut")}
      onModelChange={handleModelChange}
      onReasoningEffortChange={handleReasoningEffortChange}
      onFastModeChange={handleFastModeChange}
      onThinkingModeChange={handleThinkingModeChange}
      onPermissionModeChange={onPermissionModeChange}
      onReplyDetailChange={onReplyDetailChange}
      onSubmitPrompt={submitPromptText}
      onStop={stopTurn}
      onResend={resendLastPrompt}
    />
  </>;
}

type ParsedDiffFile = {
  path: string;
  status: "modified" | "added" | "deleted" | "renamed" | "unknown";
  patch: string;
  additions: number;
  deletions: number;
};

function parseDiffFiles(diff: string): ParsedDiffFile[] {
  const entries = new Map<string, ParsedDiffFile>();
  const statusByPath = new Map<string, ParsedDiffFile["status"]>();
  let inStatus = false;
  for (const raw of diff.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line === "# git status") { inStatus = true; continue; }
    if (inStatus) {
      if (line.startsWith("# ") || line.startsWith("diff ")) { inStatus = false; }
      else {
        const match = line.match(/^([ MADRCU?]{1,2})\s+(.+)$/);
        if (match?.[1] && match[2]) {
          const code = match[1].trim();
          const path = match[2].replace(/^.* -> /, "").trim();
          if (path) statusByPath.set(path, code.includes("?") ? "added" : code.includes("D") ? "deleted" : code.includes("R") ? "renamed" : "modified");
        }
        if (!line.trim()) inStatus = false;
      }
    }
  }
  const blocks = diff.split(/(?=^diff --git )/m).filter((block) => /^diff --git /m.test(block));
  for (const block of blocks) {
    const header = block.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    const plus = block.match(/^\+\+\+ b\/(.+)$/m);
    const minus = block.match(/^--- a\/(.+)$/m);
    const filePath = header?.[2] || (plus?.[1] && plus[1] !== "/dev/null" ? plus[1] : minus?.[1]);
    if (!filePath) continue;
    const patch = block.trim();
    const additions = patch.split(/\r?\n/).filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
    const deletions = patch.split(/\r?\n/).filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
    let status: ParsedDiffFile["status"] = statusByPath.get(filePath) || "modified";
    if (/new file mode|--- \/dev\/null/.test(patch)) status = "added";
    else if (/deleted file mode|\+\+\+ \/dev\/null/.test(patch)) status = "deleted";
    else if (/similarity index|rename from/.test(patch)) status = "renamed";
    entries.set(filePath, { path: filePath, status, patch, additions, deletions });
  }
  for (const [path, status] of statusByPath) {
    if (!entries.has(path)) entries.set(path, { path, status, patch: "", additions: 0, deletions: 0 });
  }
  return [...entries.values()];
}

function DiffView({ diff }: { diff: string }) {
  const files = useMemo(() => parseDiffFiles(diff), [diff]);
  const [selectedPath, setSelectedPath] = useState("");
  useEffect(() => {
    if (!files.some((file) => file.path === selectedPath)) setSelectedPath(files[0]?.path || "");
  }, [files, selectedPath]);
  if (!diff?.trim()) {
    return (
      <div className="diff-empty">
        <strong>还没有可展示的代码变更</strong>
        <p>任务回合结束后，客户端会汇总工作区的 git 变更（以及引擎上报的文件补丁）。</p>
        <ul>
          <li>工作目录需要是 git 仓库（或其子目录）</li>
          <li>若引擎只改了未跟踪的新文件，会列出路径</li>
          <li>完成一轮有文件写入的对话后，再打开本页查看</li>
        </ul>
      </div>
    );
  }
  const selected = files.find((file) => file.path === selectedPath) || files[0];
  const patch = selected?.patch || "# 该文件暂无可展开的 patch";
  const totalAdditions = files.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const selectedStatus = selected?.status === "added"
    ? "新增"
    : selected?.status === "deleted"
      ? "删除"
      : selected?.status === "renamed"
        ? "重命名"
        : "修改";
  return (
    <div className="diff-panel">
      <header className="diff-header">
        <div className="diff-header-title">
          <strong>Diff</strong>
          <span>{files.length} files</span>
        </div>
        <div className="diff-total-stats" aria-label="Diff totals">
          <span className="add">+{totalAdditions}</span>
          <span className="remove">-{totalDeletions}</span>
        </div>
      </header>
      {files.length > 0 && (
        <>
          <div className="diff-mobile-toolbar">
            <label htmlFor="diff-file-select">File</label>
            <select
              id="diff-file-select"
              className="diff-file-select"
              value={selected?.path || ""}
              onChange={(event) => setSelectedPath(event.target.value)}
            >
              {files.map((file) => (
                <option key={file.path} value={file.path}>{file.path}</option>
              ))}
            </select>
            <div className="diff-file-summary">
              <span className={`diff-file-status ${selected?.status || "unknown"}`}>{selectedStatus}</span>
              <small>+{selected?.additions || 0} -{selected?.deletions || 0}</small>
            </div>
          </div>
          <div className="diff-file-list">
          <strong>变更文件（{files.length}）</strong>
          <ul>
            {files.map((file) => (
              <li key={file.path} title={file.path}>
                <button type="button" className={file.path === selected?.path ? "selected" : ""} onClick={() => setSelectedPath(file.path)}>
                  <code>{file.path}</code>
                  <span className={`diff-file-status ${file.status}`}>{file.status === "added" ? "新增" : file.status === "deleted" ? "删除" : file.status === "renamed" ? "重命名" : "修改"}</span>
                  {(file.additions || file.deletions) ? <small>+{file.additions} -{file.deletions}</small> : null}
                </button>
              </li>
            ))}
          </ul>
          </div>
        </>
      )}
      <div className="diff-view">
        {sanitizeDisplayText(patch).split("\n").map((line, index) => {
          let className = "";
          if (line.startsWith("+") && !line.startsWith("+++")) className = "add";
          else if (line.startsWith("-") && !line.startsWith("---")) className = "remove";
          else if (line.startsWith("@@")) className = "hunk";
          else if (line.startsWith("diff ") || line.startsWith("# ")) className = "meta";
          return <div key={index} className={className}>{line || " "}</div>;
        })}
      </div>
    </div>
  );
}

export function EngineManagementDialog({
  host,
  online,
  supported,
  nodeInstalled,
  nodeVersion,
  management,
  availableEngines,
  engineCapabilities,
  request,
  requestError,
  onClose,
  onInstallRuntime,
  onInstall,
  onUpdate,
  onUninstall,
  onRefresh,
  onRefreshAll
}: {
  host: Host;
  online: boolean;
  supported: boolean;
  nodeInstalled: boolean;
  nodeVersion?: string;
  management?: EngineManagement;
  availableEngines: CliEngineInfo[];
  engineCapabilities: EngineCapability[];
  request?: EngineMaintenanceRequest;
  requestError?: string;
  onClose(): void;
  onInstallRuntime(): Promise<void> | void;
  onInstall(engine: CliEngine): Promise<void> | void;
  onUpdate(engine: CliEngine): Promise<void> | void;
  onUninstall(engine: CliEngine): Promise<void> | void;
  onRefresh(engine: CliEngine): Promise<void> | void;
  onRefreshAll(): Promise<void> | void;
}) {
  const { t } = useI18n();
  const [uninstallEngine, setUninstallEngine] = useState<CliEngine | null>(null);
  const operation = management?.operation;
  const operationActive = Boolean(operation && !["completed", "failed"].includes(operation.phase));
  const requestActive = request?.state === "sending" || request?.state === "waiting" || request?.state === "running";
  const globalBusy = operationActive || requestActive;
  const sourceLabel = (source: EngineCapability["modelCatalogSource"] | undefined): string => {
    if (source === "cli") return t("engineCatalogCli");
    if (source === "cache") return t("engineCatalogCache");
    if (source === "config") return t("engineCatalogConfig");
    if (source === "fallback") return t("engineCatalogFallback");
    return "—";
  };
  const phaseLabel = (phase: NonNullable<EngineManagement["operation"]>["phase"]): string => {
    if (phase === "installing") return t("engineInstalling");
    if (phase === "updating") return t("engineUpdating");
    if (phase === "uninstalling") return t("engineUninstalling");
    if (phase === "syncing") return t("engineSyncing");
    if (phase === "verifying") return t("engineVerifying");
    if (phase === "checking") return t("engineRefreshing");
    if (phase === "completed") return t("engineCompleted");
    return t("engineFailed");
  };
  const actionLabel = request?.state === "sending"
    ? t("engineSending")
    : request?.state === "waiting"
      ? t("engineWaiting")
      : request?.state === "running" && request.action === "runtime-install"
        ? t("runtimeInstalling")
      : request?.state === "running" && request.action === "uninstall"
        ? t("engineUninstalling")
      : request?.state === "running" && request.action === "install"
        ? t("engineInstalling")
        : request?.state === "running" && request.action === "update"
        ? t("engineUpdating")
        : request?.state === "running"
          ? t("engineRefreshing")
          : null;

  return <div className="modal-backdrop" role="presentation">
    <section className="modal wide engine-management-modal" role="dialog" aria-modal="true" aria-labelledby="engine-management-title">
      <button type="button" className="modal-close" onClick={onClose} aria-label={t("close")} title={t("close")}>×</button>
      <p className="eyebrow">CLI / MODELS</p>
      <h2 id="engine-management-title">{t("engineMaintenanceTitle")}</h2>
      <p>{t("engineMaintenanceHint")} <strong>{host.name}</strong></p>
      <p className="engine-management-help">{t("engineDailyCheckHint")}</p>
      <p className="engine-management-help">{t("engineUninstallSupportHint")}</p>
      {!online && <div className="engine-management-notice warning">{t("engineMaintenanceOffline")}</div>}
      {online && !supported && <div className="engine-management-notice warning">{t("engineMaintenanceUnsupported")}</div>}
      {uninstallEngine && <EngineUninstallConfirmation
        hostName={host.name} engine={uninstallEngine}
        disabled={!online || management?.uninstallSupported !== true || globalBusy
          || management.busyEngines.includes(uninstallEngine)
          || !availableEngines.some((item) => item.engine === uninstallEngine && item.ready && item.uninstall?.supported === true)}
        note={availableEngines.find((item) => item.engine === uninstallEngine)?.uninstall?.reason}
        onCancel={() => setUninstallEngine(null)}
        onConfirm={() => {
          const engine = uninstallEngine;
          setUninstallEngine(null);
          void onUninstall(engine);
        }}
      />}
      {requestError && !(operation?.phase === "failed" && operation.commandId === request?.commandId) && <div className="engine-management-notice error"><strong>{t("engineOperationFailed")}</strong><span>{requestError}</span></div>}
      {operation && <div className={`engine-operation-status ${operation.phase}`}>
        <div className="engine-operation-status-head">
          <strong>{t("engineOperationDetail")}</strong>
          <span>{phaseLabel(operation.phase)}{operation.cliEngine ? ` · ${cliEngineLabel(operation.cliEngine)}` : ""}</span>
        </div>
        <p>{operation.detail || (operation.version ? `${operation.previousVersion || "—"} → ${operation.version}` : "")}</p>
      </div>}
      <div className="engine-management-toolbar">
        <span>{t("nodeRuntime")}: {nodeInstalled ? (nodeVersion || t("engineReady")) : t("engineNotDetected")}</span>
        {!nodeInstalled && <button type="button" disabled={!online || !supported || globalBusy}
          onClick={() => void onInstallRuntime()}>{request?.action === "runtime-install" && requestActive ? t("runtimeInstalling") : t("runtimeInstall")}</button>}
      </div>
      <div className="engine-management-toolbar">
        <span>{t("engineLiveStatus")}</span>
        <button
          type="button"
          className="engine-refresh-all"
          disabled={!online || !supported || globalBusy}
          onClick={() => void onRefreshAll()}
        >{globalBusy ? (actionLabel || t("engineRefreshing")) : t("engineRefreshAll")}</button>
      </div>
      <div className="engine-management-list">
        {CLI_ENGINES.map((engine) => {
          const info = availableEngines.find((item) => item.engine === engine);
          const capability = engineCapabilities.find((item) => item.engine === engine);
          const engineOperation = operation?.cliEngine === engine ? operation : undefined;
          const engineBusy = management?.busyEngines.includes(engine) ?? false;
          const installed = Boolean(info?.ready);
          const uninstallReason = info?.uninstall?.reason || (info?.uninstall?.supported === true ? "" : t("engineUninstallNeedsCheck"));
          const installSource = info?.uninstall?.source === "npm" ? "npm" : info?.uninstall?.source === "homebrew" ? "Homebrew"
            : info?.uninstall?.source === "native" ? t("engineInstallSourceNative") : info?.uninstall?.source === "pi-managed" ? "Pi managed" : t("engineInstallSourceUnknown");
          const upToDate = Boolean(installed && info?.latestVersion && info.updateAvailable === false && engineVersionCheckFresh(info));
          const isThisRequest = request?.cliEngine === engine;
          const rowBusy = globalBusy && (isThisRequest || engineOperation?.commandId === request?.commandId);
          return <article className={`engine-management-row ${installed ? "installed" : "missing"}`} key={engine}>
            <div className="engine-management-identity">
              <EngineLogo engine={engine} size={30} />
              <div><strong>{cliEngineLabel(engine)}</strong><span>{installed ? t("engineReady") : info ? t("engineUnavailable") : t("engineNotDetected")}</span></div>
            </div>
            <div className="engine-management-meta">
              <div><span>CLI</span><code>{info?.version || t("engineVersionUnknown")}</code></div>
              {info?.latestVersion && <div><span>{t(engineVersionCheckFresh(info) ? "engineLatest" : "engineCachedLatest")}</span><code className={info.updateAvailable ? "outdated" : ""}>{info.latestVersion}{info.updateAvailable ? ` · ${t("engineUpdateAvailable")}` : ""}</code></div>}
              <EngineVersionCheckNotice info={info} />
              <div><span>{t("engineModelCount")}</span><code>{engine === "gemini" && capability?.modelCatalogSource !== "cli" && !capability?.models.length ? "—" : capability?.models.length ?? "—"}</code></div>
              <div><span>{t("engineCatalogSource")}</span><code>{engine === "gemini" && capability?.modelCatalogSource === "fallback" ? t("engineCatalogUnavailable") : sourceLabel(capability?.modelCatalogSource)}</code></div>
              <GeminiModelCatalogNotice capability={capability} />
              {installed && <div><span>{t("engineInstallSource")}</span><code>{installSource}</code></div>}
              {installed && uninstallReason && <p className="engine-uninstall-note">{uninstallReason}</p>}
            </div>
            <div className="engine-management-actions">
              {engineOperation && <span className={`engine-row-phase ${engineOperation.phase}`}>{phaseLabel(engineOperation.phase)}</span>}
              {engineBusy && <span className="engine-row-busy">{t("engineInUse")}</span>}
              <button
                type="button"
                disabled={!online || !supported || globalBusy || engineBusy || (installed && (upToDate || info?.updateAvailable !== true))}
                onClick={() => void (installed ? onUpdate(engine) : onInstall(engine))}
              >{rowBusy && request?.action === "install" ? (actionLabel || t("engineInstalling")) : rowBusy && request?.action === "update" ? (actionLabel || t("engineUpdating")) : installed ? (upToDate ? t("engineUpToDate") : t("engineUpdate")) : t("engineInstall")}</button>
              <button
                type="button"
                className="secondary"
                disabled={!online || !supported || !installed || globalBusy}
                onClick={() => void onRefresh(engine)}
              >{rowBusy && request?.action === "refresh" ? (actionLabel || t("engineRefreshing")) : t("engineRefresh")}</button>
              {installed && <button type="button" className="engine-uninstall"
                title={uninstallReason || undefined}
                disabled={!online || !supported || management?.uninstallSupported !== true || info?.uninstall?.supported !== true || globalBusy || engineBusy}
                onClick={() => setUninstallEngine(engine)}
              >{rowBusy && request?.action === "uninstall" ? t("engineUninstalling") : t("engineUninstall")}</button>}
            </div>
          </article>;
        })}
      </div>
    </section>
  </div>;
}

export function EngineUninstallConfirmation({ hostName, engine, disabled, note, onCancel, onConfirm }: {
  hostName: string; engine: CliEngine; disabled: boolean; note?: string | undefined; onCancel(): void; onConfirm(): void;
}) {
  const { t } = useI18n();
  return <section className="engine-uninstall-confirm" role="alertdialog" aria-labelledby="engine-uninstall-title" aria-describedby="engine-uninstall-description">
    <h3 id="engine-uninstall-title">{t("engineUninstallConfirm")} · {cliEngineLabel(engine)}</h3>
    <p>{hostName}</p>
    <p id="engine-uninstall-description">{t("engineUninstallRetainHint")}</p>
    {note && <p>{note}</p>}
    <div className="engine-management-actions">
      <button type="button" className="secondary" onClick={onCancel}>{t("engineUninstallCancel")}</button>
      <button type="button" className="engine-uninstall" disabled={disabled} onClick={onConfirm}>{t("engineUninstallConfirm")}</button>
    </div>
  </section>;
}

function RenameHostDialog({ host, onClose, onSave }: { host: Host; onClose(): void; onSave(name: string): Promise<void> | void }) {
  const [name, setName] = useState(host.name);
  const [saving, setSaving] = useState(false);
  return <div className="modal-backdrop" role="presentation">
    <form className="modal host-rename-modal" role="dialog" aria-modal="true" aria-labelledby="rename-host-title" onSubmit={async (event) => {
      event.preventDefault();
      if (!name.trim() || saving) return;
      setSaving(true);
      try { await onSave(name); } finally { setSaving(false); }
    }}>
      <button type="button" className="modal-close" onClick={onClose} aria-label="关闭">×</button>
      <p className="eyebrow">REMOTE COMPUTER</p>
      <h2 id="rename-host-title">重命名远程主机</h2>
      <p className="modal-lead">给这台电脑设置一个容易识别的名称，方便在任务列表中快速找到它。</p>
      <label className="host-rename-field"><span>主机名称</span><input autoFocus maxLength={64} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <div className="host-rename-actions"><button type="button" className="secondary" onClick={onClose}>取消</button><button type="submit" className="primary" disabled={!name.trim() || saving}>{saving ? "保存中…" : "保存名称"}</button></div>
    </form>
  </div>;
}

function PairingDialog({ onClose, onPaired }: { onClose(): void; onPaired(): void }) {
  const [code, setCode] = useState("");
  const [info, setInfo] = useState<PairingPublicInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function inspect() {
    setLoading(true); setError("");
    try { setInfo(await api<PairingPublicInfo>(`/api/pairings/code/${code}`)); }
    catch (inspectError) { setError(inspectError instanceof Error ? inspectError.message : "配对码无效"); }
    finally { setLoading(false); }
  }

  async function claim() {
    if (!info) return;
    setLoading(true); setError("");
    try {
      const keyPair = await generatePairingKeyPair();
      const clientPublicKey = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
      const pairingKey = await derivePairingKey(keyPair.privateKey, info.agentPublicKey, info.pairingId);
      const result = pairingClaimResponseSchema.parse(await api<unknown>(`/api/pairings/${info.pairingId}/claim`, {
        method: "POST",
        body: JSON.stringify({ clientPublicKey })
      }));
      let authorization: { status: string; hostId?: string; wrappedSyncKey?: { nonce: string; ciphertext: string } } | null = null;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const status = await api<{ status: string; hostId?: string; wrappedSyncKey?: { nonce: string; ciphertext: string } }>(`/api/pairings/${info.pairingId}/status`);
        authorization = status;
        if (status.status === "authorized") break;
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
      }
      if (!authorization?.wrappedSyncKey) throw new Error("等待电脑授权超时，请确认 Agent 保持在线后重试。");
      const unwrapped = await decryptPayload<{ syncKey: string }>(pairingKey, authorization.wrappedSyncKey, info.pairingId);
      const syncBytes = base64ToBytes(unwrapped.syncKey);
      await saveHostKey(result.host.id, await importAesKey(syncBytes));
      onPaired();
    } catch (claimError) {
      setError(claimError instanceof Error ? claimError.message : "配对失败");
    } finally { setLoading(false); }
  }

  return <div className="modal-backdrop"><section className="modal">
    <button className="modal-close" onClick={onClose}>×</button><p className="eyebrow">PAIR A HOST</p><h2>连接电脑代理</h2>
    {!info ? <><p>在电脑端打开随码托盘窗口，点击「生成配对码」。</p><input className="pair-code" inputMode="numeric" maxLength={6} value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))} placeholder="000000" /><button className="primary" disabled={code.length !== 6 || loading} onClick={inspect}>{loading ? "查询中…" : "检查配对码"}</button></> : <div className="pair-preview"><span className="computer-icon">▣</span><h3>{info.agentName}</h3><p>{info.platform} · {info.codexVersion}</p><button className="primary" disabled={loading} onClick={claim}>{loading ? "正在交换密钥…" : "确认并连接"}</button></div>}
    {error && <p className="form-error">{error}</p>}
  </section></div>;
}

function NewTaskDialog({ host, online, availableEngines, engineCapabilities, onClose, directoryBrowsing, workspaces, onDirectoryCommand, directoryListing, directorySelection, onCreate }: {
  host: Host;
  online: boolean | null;
  availableEngines: CliEngineInfo[];
  engineCapabilities: EngineCapability[];
  onClose(): void;
  directoryBrowsing: boolean;
  workspaces: Workspace[];
  onDirectoryCommand(command: ClientCommand): Promise<void>;
  directoryListing?: HostRuntime["directoryListing"];
  directorySelection?: HostRuntime["directoryPick"];
  onCreate(cwd: string, prompt: string, title: string, engine: CliEngine, permissionMode: PermissionMode, model?: string, reasoningEffort?: ReasoningEffort, thinking?: boolean, fast?: boolean): Promise<void>;
}) {
  const { locale } = useI18n();
  const ready = readyEngines(availableEngines);
  const [cwd, setCwd] = useState("");
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [engine, setEngine] = useState<CliEngine | "">(ready[0]?.engine ?? "");
  const engineId = engine ? normalizeCliEngine(engine) : "codex";
  const permissionOptions = permissionOptionsForEngine(engineId, locale);
  const [taskPermission, setTaskPermission] = useState<PermissionMode>(() => {
    const saved = normalizePermissionMode(
      typeof localStorage === "undefined" ? null : localStorage.getItem("permission-mode")
    );
    return permissionOptions.some((item) => item.value === saved)
      ? saved
      : (permissionOptions[0]?.value ?? "ask-for-approval");
  });
  const cap = capabilityForEngine(engineCapabilities, engineId);
  const modelOptions = modelOptionsFromHost(engineCapabilities, engineId, cap?.currentModel);
  const [model, setModel] = useState(() => {
    const raw = cap?.currentModel || modelOptions[0]?.id || "";
    return raw.split("[")[0] || raw;
  });
  const modelMeta = modelOptionMeta(engineCapabilities, engineId, model);
  const supportsThinking = Boolean(engineId === "cursor" && modelMeta?.supportsThinking);
  const [thinkingMode, setThinkingMode] = useState<boolean>(
    () => Boolean(engineId === "cursor" && cap?.currentThinking)
  );
  const effortOptions = effortOptionsFromHost(
    engineCapabilities,
    engineId,
    cap?.currentReasoningEffort,
    model,
    thinkingMode
  );
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | "">(
    cap?.currentReasoningEffort || effortOptions[0] || ""
  );
  const [fastMode, setFastMode] = useState(() => {
    if (engineId === "codex" && cap?.currentFast !== undefined) return cap.currentFast;
    return /composer/i.test(cap?.currentModel || modelOptions[0]?.id || "");
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!ready.length) {
      setEngine("");
      return;
    }
    setEngine((current) => (current && ready.some((item) => item.engine === current) ? current : ready[0]!.engine));
  }, [availableEngines]);

  useEffect(() => {
    const options = permissionOptionsForEngine(engineId, locale);
    setTaskPermission((current) => (options.some((item) => item.value === current) ? current : options[0]!.value));
  }, [engine, locale]);

  // Only fill defaults when empty/invalid — never wipe a user-selected high effort when host.status refreshes.
  useEffect(() => {
    const nextCap = capabilityForEngine(engineCapabilities, engineId);
    const nextModels = modelOptionsFromHost(engineCapabilities, engineId, nextCap?.currentModel);
    setModel((current) => {
      const base = (current || "").split("[")[0] || current;
      if (base && nextModels.some((item) => item.id === base)) return base;
      const fallback = nextCap?.currentModel || nextModels[0]?.id || "";
      return fallback.split("[")[0] || fallback;
    });
  }, [engine, engineCapabilities]);

  useEffect(() => {
    const nextSupportsThinking = Boolean(
      engineId === "cursor" && modelOptionMeta(engineCapabilities, engineId, model)?.supportsThinking
    );
    let useThinking = thinkingMode;
    if (!nextSupportsThinking && thinkingMode) {
      setThinkingMode(false);
      useThinking = false;
    }
    const nextEfforts = effortOptionsFromHost(engineCapabilities, engineId, undefined, model, useThinking);
    setReasoningEffort((current) => {
      if (current && nextEfforts.includes(current as ReasoningEffort)) return current;
      return nextEfforts[0] || "";
    });
    if (engineId === "cursor") {
      setFastMode(/composer/i.test(model));
    } else if (engineId === "codex") {
      const nextCap = capabilityForEngine(engineCapabilities, engineId);
      if (nextCap?.currentFast !== undefined) setFastMode(nextCap.currentFast);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, engineId, engineCapabilities]);

  return <div className="modal-backdrop"><form className="modal wide" onSubmit={async (event) => {
    event.preventDefault();
    if (!cwd) {
      setError(locale === "en" ? "Choose a task directory first" : "请先选择任务目录");
      return;
    }
    if (!engine) {
      setError("请选择编码引擎");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const outboundModel = engineId === "cursor" && model
        ? composeCursorModelId(model, modelMeta?.supportsFast ? fastMode : undefined, Boolean(modelMeta?.supportsFast))
        : (model || undefined);
      const effort = effortOptions.length ? (reasoningEffort || undefined) : undefined;
      await onCreate(
        cwd,
        prompt,
        title,
        engine,
        taskPermission,
        outboundModel,
        effort,
        supportsThinking ? thinkingMode : undefined,
        engineId === "codex" && modelMeta?.supportsFast ? fastMode : undefined
      );
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "任务创建失败");
      setLoading(false);
    }
  }}>
    <button type="button" className="modal-close" onClick={onClose}>×</button>
    <p className="eyebrow">NEW REMOTE TASK</p>
    <h2>向 {host.name} 下发任务</h2>
    <TaskDirectoryPicker value={cwd} onChange={(nextCwd) => { setCwd(nextCwd); setError(""); }}
      online={online} supported={directoryBrowsing} workspaces={workspaces}
      {...(directoryListing ? { listing: directoryListing } : {})}
      {...(directorySelection ? { selection: directorySelection } : {})} onCommand={onDirectoryCommand} />
    <div className="engine-picker">
      <span className="engine-picker-label">编码引擎</span>
      <div className="engine-picker-grid" role="radiogroup" aria-label="编码引擎">
        {(["codex", "claude", "grok", "cursor", "antigravity", "pi", "gemini"] as CliEngine[]).map((item) => {
          const info = availableEngines.find((entry) => entry.engine === item);
          const isReady = Boolean(info?.ready);
          const selected = engine === item;
          return (
            <button
              key={item}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`engine-card ${selected ? "selected" : ""} ${isReady ? "" : "disabled"}`}
              disabled={!isReady}
              onClick={() => setEngine(item)}
              title={isReady ? `${cliEngineLabel(item)}${info?.version ? ` ${info.version}` : ""}` : `${cliEngineLabel(item)} 未安装`}
            >
              <EngineLogo engine={item} size={32} />
              <strong>{cliEngineLabel(item)}</strong>
              <small>{isReady ? (info?.version || "已安装") : "未安装"}</small>
            </button>
          );
        })}
      </div>
    </div>
    <label>模型
      <select
        value={model}
        onChange={(event) => {
          const base = pickerModelId(engineId, event.target.value);
          setModel(base);
        }}
        disabled={!engine || !modelOptions.length}
      >
        {!modelOptions.length && <option value="">主机未上报模型列表</option>}
        {modelOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
    </label>
    <GeminiModelCatalogNotice capability={cap} />
    {(engineId === "cursor" || engineId === "codex") && modelMeta?.supportsFast && (
      <label className="composer-fast-toggle" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span>Fast 模式</span>
        <input type="checkbox" checked={fastMode} onChange={(event) => setFastMode(event.target.checked)} />
        <small style={{ color: "#6f756e" }}>
          {engineId === "codex"
            ? "启用 Codex 优先服务层级（priority tier），响应更快"
            : "部分模型（如 Composer / GPT）支持更快但更浅的推理"}
        </small>
      </label>
    )}
    {supportsThinking && (
      <label className="composer-fast-toggle" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span>Thinking 模式</span>
        <input
          type="checkbox"
          checked={thinkingMode}
          onChange={(event) => {
            const next = event.target.checked;
            setThinkingMode(next);
            const nextEfforts = effortOptionsFromHost(engineCapabilities, engineId, undefined, model, next);
            setReasoningEffort((current) => (
              current && nextEfforts.includes(current as ReasoningEffort) ? current : (nextEfforts[0] || "")
            ));
          }}
        />
        <small style={{ color: "#6f756e" }}>启用模型的扩展思考变体（如 Claude Thinking）</small>
      </label>
    )}
    {engineId !== "gemini" && <label>{engineId === "cursor" || engineId === "antigravity" || engineId === "pi" ? "Effort（--effort）" : "推理强度"}
      <select value={reasoningEffort} onChange={(event) => setReasoningEffort(event.target.value as ReasoningEffort)} disabled={!engine || !effortOptions.length}>
        {!effortOptions.length && <option value="">{usesPerModelEffort(engineId) ? "当前模型无 --effort" : "—"}</option>}
        {effortOptions.map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
    </label>}
    <label>权限模式
      <select value={taskPermission} onChange={(event) => setTaskPermission(normalizePermissionMode(event.target.value))} disabled={!engine}>
        {permissionOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
    <label>{locale === "en" ? "Task title (optional)" : "任务标题（可选）"}<input value={title} maxLength={160} onChange={(event) => setTitle(event.target.value)}
      placeholder={locale === "en" ? "Leave blank to summarize the task description" : "留空则根据任务描述生成标题"} /></label>
    <label>任务指令<textarea className="task-prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="描述目标、约束和验收方式…" required /></label>
    {error && <p className="form-error">{error}</p>}
    <button className="primary" disabled={loading || online !== true || !cwd || !prompt.trim() || !engine}>{loading ? "正在发送…" : "开始任务"}</button>
  </form></div>;
}

/**
 * Task list / foot: always show the task working directory as an absolute path.
 * (Previously only the last two segments were shown, which hid parent folders and
 * made workspace-root vs subdir tasks look the same.)
 */
function formatTaskCwd(raw: string | undefined | null): string {
  const value = String(raw ?? "").trim();
  if (!value) return "—";
  // Keep platform separators; strip redundant trailing separators (except drive root).
  const normalized = value.replace(/[\\/]+$/, (match, offset) => {
    // Keep "C:\" / "/" roots
    if (/^[A-Za-z]:\\?$/.test(value.slice(0, offset + 1)) || value === "/") return match.charAt(0) || "";
    return "";
  });
  return normalized || value;
}
