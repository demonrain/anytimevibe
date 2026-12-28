import { z } from "zod";
export { SerialPromiseQueue } from "./serial-queue";

export const PROTOCOL_VERSION = 1 as const;

/**
 * Web / monorepo product version (display + packaging).
 * Desktop agent has its own version (host.status.agentVersion); web no longer hard-requires equality.
 * Soft update prompts use the latest GitHub client release from the relay health endpoint.
 */
export const PRODUCT_VERSION = "0.5.47";
/**
 * @deprecated Not a hard gate. Kept for older clients; web uses health.latestClientVersion instead.
 */
export const MIN_AGENT_VERSION = PRODUCT_VERSION;

/**
 * RFC4122 v4 UUID that works in Node, modern browsers, and older Safari/iOS WebKit
 * where `crypto.randomUUID` is missing (Safari < 15.4).
 */
export function randomUuid(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") {
    return c.randomUUID();
  }
  if (c && typeof c.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  // Extremely old environments — still produce a unique-enough id for command correlation.
  return `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`.replace(/[xy]/g, (ch) => {
    const n = (Math.random() * 16) | 0;
    const v = ch === "x" ? n : (n & 0x3) | 0x8;
    return v.toString(16);
  });
}

/** Compare dotted versions (ignores leading v). Returns negative if a < b. */
export function compareSemver(a: string, b: string): number {
  const parse = (value: string) =>
    value.replace(/^v/i, "").split(/[.+-]/).map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });
  const left = parse(a);
  const right = parse(b);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const d = (left[i] ?? 0) - (right[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export const encryptedEnvelopeSchema = z.object({
  v: z.literal(PROTOCOL_VERSION),
  messageId: z.string().uuid(),
  hostId: z.string().uuid(),
  sequence: z.number().int().nonnegative(),
  sentAt: z.string().datetime(),
  keyId: z.string().min(1),
  nonce: z.string().min(1),
  ciphertext: z.string().min(1),
  persist: z.boolean().default(false),
  hint: z.enum(["approval", "completed"]).optional()
});

export type EncryptedEnvelope = z.infer<typeof encryptedEnvelopeSchema>;

/** Unencrypted relay → web control frames (must not be passed to openEnvelope). */
export function isRelayControlMessage(value: unknown): value is Record<string, unknown> & { type: `relay.${string}` } {
  if (!value || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && type.startsWith("relay.");
}

export function parseEncryptedEnvelope(value: unknown): EncryptedEnvelope | null {
  const result = encryptedEnvelopeSchema.safeParse(value);
  return result.success ? result.data : null;
}

export const workspaceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1)
});

export type Workspace = z.infer<typeof workspaceSchema>;

const commandBase = z.object({ commandId: z.string().uuid() });
/** Align with Codex CLI permission labels: Read Only / Ask for approval / Approve for me / Full Access */
export const permissionModeSchema = z.enum([
  "read-only",
  "ask-for-approval",
  "approve-for-me",
  "full-access",
  // legacy values still accepted from older web clients
  "inherit",
  "workspace-write"
]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

/** Local coding CLI backend used by the desktop agent. */
export const cliEngineSchema = z.enum(["codex", "claude", "grok", "cursor", "antigravity", "pi", "gemini"]);
export type CliEngine = z.infer<typeof cliEngineSchema>;
export const CLI_ENGINES = cliEngineSchema.options;
/** Headless print-mode CLIs (everything except Codex app-server). */
export function isHeadlessCliEngine(engine: CliEngine): engine is Exclude<CliEngine, "codex"> {
  return engine !== "codex";
}

export const cliEngineInfoSchema = z.object({
  engine: cliEngineSchema,
  ready: z.boolean(),
  version: z.string().optional(),
  detail: z.string().optional(),
  /** Latest published version discovered via npm / GitHub / vendor install script. */
  latestVersion: z.string().optional(),
  /** True only when latestVersion is strictly newer than the local version. */
  updateAvailable: z.boolean().optional(),
  /** Last metadata-only check; a failure must not turn a cached version into a fresh result. */
  versionCheck: z.object({
    status: z.enum(["ok", "error"]),
    attemptedAt: z.number().finite().nonnegative(),
    checkedAt: z.number().finite().nonnegative().optional()
  }).optional(),
  /** Actual local installation, not a blanket promise based on the engine name. */
  uninstall: z.object({
    supported: z.boolean(),
    source: z.enum(["npm", "homebrew", "native", "pi-managed", "unknown"]),
    reason: z.string().max(1000).optional()
  }).optional()
});
export type CliEngineInfo = z.infer<typeof cliEngineInfoSchema>;

/** Reasoning / thinking intensity — vendor labels differ; values are normalized. */
export const reasoningEffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

/** Runtime configuration used for a coding-engine turn. Never include credentials here. */
export const runInfoSchema = z.object({
  engine: cliEngineSchema,
  model: z.string().trim().max(200).optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  /** Whether extended thinking is enabled for this turn. */
  thinking: z.boolean().optional(),
  /** Codex: priority (fast) service tier for this turn. */
  fast: z.boolean().optional(),
  /** Effective provider API root; sanitized by the agent before publication. */
  endpoint: z.string().trim().max(500).optional()
});
export type RunInfo = z.infer<typeof runInfoSchema>;

/** A model selectable on the host for a given coding CLI. */
export const engineModelOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  contextWindow: z.number().positive().optional(),
  /**
   * Cursor (and similar): model supports a Fast variant.
   * Web may send `id[fast=true|false]`; agent rewrites to CLI slugs
   * (`gpt-5.6-sol-medium-fast`) before spawn.
   * Codex: model advertises a priority service tier — UI toggles `serviceTierForTurn`.
   */
  supportsFast: z.boolean().optional(),
  /**
   * Per-model reasoning/effort levels. When set, UI should prefer these over
   * the engine-level `reasoningEfforts` list for this model only.
   * For Cursor these are the efforts available WITHOUT thinking.
   */
  reasoningEfforts: z.array(reasoningEffortSchema).optional(),
  /**
   * Cursor: model exposes an extended-thinking variant (e.g.
   * `claude-opus-5-thinking-high`). UI should show a "Thinking" toggle.
   */
  supportsThinking: z.boolean().optional(),
  /**
   * Cursor: reasoning/effort levels available WHEN thinking is enabled
   * (may differ from `reasoningEfforts`). Empty = thinking has no effort variants.
   */
  thinkingEfforts: z.array(reasoningEffortSchema).optional()
});
export type EngineModelOption = z.infer<typeof engineModelOptionSchema>;

/** Provenance, not a guarantee of provider availability or account entitlement. */
export const modelCatalogSourceSchema = z.enum(["cli", "cache", "config", "fallback"]);

/** Host-reported model/effort catalog for one engine (from local CLI config/cache). */
export const engineCapabilitySchema = z.object({
  engine: cliEngineSchema,
  models: z.array(engineModelOptionSchema),
  reasoningEfforts: z.array(reasoningEffortSchema),
  currentModel: z.string().optional(),
  currentReasoningEffort: reasoningEffortSchema.optional(),
  /** Cursor: whether the currently selected model has thinking enabled. */
  currentThinking: z.boolean().optional(),
  /** Codex: whether fast (priority tier) mode is enabled in local config. */
  currentFast: z.boolean().optional(),
  modelCatalogSource: modelCatalogSourceSchema.optional(),
  modelCatalogCheckedAt: z.string().datetime().optional()
});
export type EngineCapability = z.infer<typeof engineCapabilitySchema>;

/** Progress is carried by host.status so older Web clients can ignore these optional fields. */
export const engineOperationSchema = z.object({
  commandId: z.string().uuid(),
  action: z.enum(["install", "runtime-install", "update", "refresh", "uninstall"]),
  cliEngine: cliEngineSchema.optional(),
  phase: z.enum(["checking", "installing", "updating", "uninstalling", "verifying", "syncing", "completed", "failed"]),
  startedAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  previousVersion: z.string().max(100).optional(),
  version: z.string().max(100).optional(),
  detail: z.string().max(1000).optional()
});
export type EngineOperation = z.infer<typeof engineOperationSchema>;
export const engineManagementSchema = z.object({
  supported: z.literal(true),
  uninstallSupported: z.boolean().optional(),
  busyEngines: z.array(cliEngineSchema),
  operation: engineOperationSchema.optional()
});
export type EngineManagement = z.infer<typeof engineManagementSchema>;

/** Desktop application updates travel over the paired, encrypted host channel. */
export const clientUpdateStateSchema = z.object({
  supported: z.boolean(),
  status: z.enum(["idle", "checking", "available", "downloading", "ready", "waiting", "installing", "completed", "error"]),
  currentVersion: z.string().min(1).max(80),
  version: z.string().min(1).max(80).optional(),
  progress: z.number().min(0).max(100).optional(),
  commandId: z.string().uuid().optional(),
  installWhenIdle: z.boolean().optional(),
  message: z.string().max(1000).optional(),
  updatedAt: z.string().datetime()
});
export type ClientUpdateState = z.infer<typeof clientUpdateStateSchema>;

export const contextUsageSchema = z.object({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  /** Tokens served from the provider prompt cache, when reported. */
  cachedInputTokens: z.number().nonnegative().optional(),
  /** Reasoning / thinking tokens, when reported separately. */
  reasoningTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional(),
  /** Model context window size when known. */
  contextWindow: z.number().positive().optional(),
  /** Set only when the current CLI payload reported the window natively. */
  contextWindowSource: z.literal("provider").optional(),
  remainingTokens: z.number().nonnegative().optional(),
  /**
   * Optional subscription / plan quota (when the local CLI reports it).
   * Display-only: engines rarely expose full billing pools.
   */
  planRemaining: z.number().nonnegative().optional(),
  planLimit: z.number().positive().optional(),
  planLabel: z.string().trim().min(1).max(80).optional()
});
export type ContextUsage = z.infer<typeof contextUsageSchema>;

/**
 * Token / context math shared by the agent (all engines) and the web display.
 * Both sides must use these helpers so "上下文已用" means the same thing on each.
 */
export {
  normalizeContextUsage,
  normalizeTurnContextUsage,
  normalizeSessionContextUsage,
  mergeContextUsage,
  withDerivedTotals,
  resolveContextUsageTotals,
  PLAN_LABEL_MAX,
  type ContextUsageTotals
} from "./context-usage";

/**
 * Shared rule for「状态待确认」. Lives here so the agent's obligation to refresh
 * `lastProgressAt` and the web's threshold for warning cannot drift apart.
 */
export {
  isTaskStale,
  isInProgressTaskStatus,
  STALE_TASK_AFTER_SECONDS,
  type StaleTaskInput
} from "./task-status";

/** Max length for engine quota free-form detail (CLI raw / API JSON snippets). */
export const ENGINE_QUOTA_DETAIL_MAX = 4000;

/**
 * Transcript sync windowing — keep routine snapshots small; older turns load on demand.
 * Agent store may keep more (e.g. 2000); only the recent tip rides every thread.snapshot.
 */
export const TRANSCRIPT_SNAPSHOT_WINDOW = 80;
export const TRANSCRIPT_HISTORY_PAGE_SIZE = 80;
export const TRANSCRIPT_HISTORY_PAGE_MAX = 100;

export type TranscriptMessageRef = { id: string; role: string; text: string };

/** Take the newest `windowSize` messages and describe whether older turns remain. */
export function windowTranscriptMessages<T extends TranscriptMessageRef>(
  messages: T[],
  windowSize: number = TRANSCRIPT_SNAPSHOT_WINDOW
): {
  messages: T[];
  messageTotal: number;
  hasOlderMessages: boolean;
  oldestMessageId?: string;
} {
  const messageTotal = messages.length;
  const size = Math.max(1, windowSize);
  const sliced = messageTotal > size ? messages.slice(-size) : messages;
  return {
    messages: sliced,
    messageTotal,
    hasOlderMessages: messageTotal > sliced.length,
    ...(sliced[0]?.id ? { oldestMessageId: sliced[0].id } : {})
  };
}

/**
 * Page of messages strictly older than `beforeMessageId`.
 * If the id is missing (re-import rotated UUIDs), assume the client already has the
 * recent snapshot window and return the page just before that tip.
 */
export function pageTranscriptMessagesBefore<T extends TranscriptMessageRef>(
  messages: T[],
  beforeMessageId: string | undefined,
  limit: number = TRANSCRIPT_HISTORY_PAGE_SIZE
): {
  messages: T[];
  hasOlderMessages: boolean;
  oldestMessageId?: string;
  newestMessageId?: string;
} {
  const pageSize = Math.max(1, Math.min(TRANSCRIPT_HISTORY_PAGE_MAX, limit));
  let end = beforeMessageId
    ? messages.findIndex((message) => message.id === beforeMessageId)
    : -1;
  if (end < 0) {
    end = Math.max(0, messages.length - TRANSCRIPT_SNAPSHOT_WINDOW);
  }
  const start = Math.max(0, end - pageSize);
  const page = messages.slice(start, end);
  return {
    messages: page,
    hasOlderMessages: start > 0,
    ...(page[0]?.id ? { oldestMessageId: page[0].id } : {}),
    ...(page.length && page[page.length - 1]?.id
      ? { newestMessageId: page[page.length - 1]!.id }
      : {})
  };
}

/**
 * Host-level subscription / plan usage for one coding engine (queried on demand).
 * Prefer percent remaining; if monetary, use amountRemaining + currency.
 */
export const engineQuotaSchema = z.object({
  engine: cliEngineSchema,
  /** Short display label, e.g. "Pro plan" / "API credits". */
  label: z.string().trim().min(1).max(80).optional(),
  /** Remaining share of the pool, 0–100. */
  remainingPercent: z.number().min(0).max(100).optional(),
  /** Used share of the pool, 0–100. */
  usedPercent: z.number().min(0).max(100).optional(),
  /** Remaining absolute units (requests, tokens, etc.). */
  remaining: z.number().nonnegative().optional(),
  limit: z.number().positive().optional(),
  /** Remaining money when the plan is prepaid / credits-based. */
  amountRemaining: z.number().optional(),
  amountLimit: z.number().optional(),
  currency: z.string().trim().min(1).max(8).optional(),
  /** Free-form summary / CLI raw output (capped for envelope validation). */
  detail: z.string().trim().min(1).max(ENGINE_QUOTA_DETAIL_MAX).optional(),
  /** ISO timestamp of this sample. */
  checkedAt: z.string().datetime().optional()
});
export type EngineQuota = z.infer<typeof engineQuotaSchema>;

/** Directory navigation on the paired computer; paths stay inside the encrypted channel. */
export const taskDirectoryListingSchema = z.object({
  path: z.string().min(1).max(8192).optional(),
  parentPath: z.string().min(1).max(8192).optional(),
  directories: z.array(z.object({ name: z.string().min(1), path: z.string().min(1).max(8192) })).max(500),
  requiresAuthorization: z.boolean().optional(),
  truncated: z.boolean().optional(),
  error: z.string().max(1000).optional()
});
export type TaskDirectoryListing = z.infer<typeof taskDirectoryListingSchema>;

export const clientCommandSchema = z.discriminatedUnion("type", [
  commandBase.extend({
    /** Remove only a locally verified CLI installation, retaining all user data. */
    type: z.literal("host.engine.uninstall"),
    cliEngine: cliEngineSchema,
    confirmed: z.literal(true)
  }).strict(),
  commandBase.extend({
    /** Install the supported Node.js LTS runtime into the current user's directory. */
    type: z.literal("host.runtime.install")
  }),
  commandBase.extend({
    /** Install a missing coding CLI using the agent's fixed platform installer. */
    type: z.literal("host.engine.install"),
    cliEngine: cliEngineSchema
  }),
  commandBase.extend({
    type: z.literal("task.create"),
    cwd: z.string().min(1),
    prompt: z.string().min(1),
    title: z.string().min(1).max(160).optional(),
    permissionMode: permissionModeSchema.optional(),
    /** Override host default CLI engine for this task. */
    cliEngine: cliEngineSchema.optional(),
    /** Optional model id / alias for the selected engine. */
    model: z.string().trim().min(1).max(120).optional(),
    /** Optional reasoning effort (Codex/Claude/Grok naming mapped server-side). */
    reasoningEffort: reasoningEffortSchema.optional(),
    /** Cursor: enable the model's extended-thinking variant when available. */
    thinking: z.boolean().optional(),
    /** Codex: enable priority (fast) service tier when the model supports it. */
    fast: z.boolean().optional()
  }),
  commandBase.extend({
    type: z.literal("thread.resume"),
    threadId: z.string().min(1)
  }),
  commandBase.extend({
    type: z.literal("turn.start"),
    threadId: z.string().min(1),
    prompt: z.string().min(1),
    permissionMode: permissionModeSchema.optional(),
    model: z.string().trim().min(1).max(120).optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    /** Cursor: enable the model's extended-thinking variant when available. */
    thinking: z.boolean().optional(),
    /** Codex: enable priority (fast) service tier when the model supports it. */
    fast: z.boolean().optional()
  }),
  commandBase.extend({
    type: z.literal("turn.steer"),
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    prompt: z.string().min(1)
  }),
  commandBase.extend({
    type: z.literal("turn.interrupt"),
    threadId: z.string().min(1),
    turnId: z.string().min(1)
  }),
  /**
   * Cancel follow-up prompts that are still waiting (not yet started).
   * With queueCommandId: drop that single queued item; without: clear the whole thread queue.
   */
  commandBase.extend({
    type: z.literal("turn.queue.cancel"),
    threadId: z.string().min(1),
    /** Target queued turn's commandId (not the cancel command's own commandId). */
    queueCommandId: z.string().uuid().optional()
  }),
  /** Run one durable queued follow-up ahead of the remaining queue, preserving the active task. */
  commandBase.extend({
    type: z.literal("turn.queue.steer"),
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    /** Target queued turn's commandId (not this command's own commandId). */
    queueCommandId: z.string().uuid()
  }),
  /** Delete a task from the agent index (local store + sync tombstone). */
  commandBase.extend({
    type: z.literal("thread.delete"),
    threadId: z.string().min(1)
  }),
  /**
   * Load older transcript turns for a thread (scroll-up pagination).
   * beforeMessageId = oldest message currently shown; omit to page before the default window.
   */
  commandBase.extend({
    type: z.literal("thread.history.request"),
    threadId: z.string().min(1),
    beforeMessageId: z.string().min(1).optional(),
    limit: z.number().int().positive().max(TRANSCRIPT_HISTORY_PAGE_MAX).optional()
  }),
  commandBase.extend({
    type: z.literal("approval.resolve"),
    requestId: z.union([z.string(), z.number()]),
    decision: z.enum(["accept", "decline", "cancel"]),
    /** Cursor askQuestion / Codex input: selected option ids per question. */
    answers: z.array(z.object({
      questionId: z.string().min(1),
      selectedOptionIds: z.array(z.string().min(1)).min(1)
    })).optional()
  }),
  commandBase.extend({
    type: z.literal("sync.request"),
    /** Recent threads to fully load per coding engine (default 10). Ignored when query is set. */
    limit: z.number().int().positive().max(100).optional(),
    /** Fuzzy search across titles/previews; may load more than limit to find matches. */
    query: z.string().trim().max(200).optional()
  }),
  /** Ask the agent to re-publish host.status (workspaces, online, versions). Does not require Codex. */
  commandBase.extend({
    type: z.literal("host.refresh"),
    /** Lightweight status refresh without environment probes or session import. */
    statusOnly: z.boolean().optional()
  }),
  /** Only built-in actions: a browser cannot supply an installer URL, path, or command. */
  commandBase.extend({
    type: z.literal("host.client.update"),
    action: z.enum(["check", "upgrade", "cancel"])
  }).strict(),
  /** Reveal a local file without launching it. */
  commandBase.extend({
    type: z.literal("host.file.reveal"),
    threadId: z.string().min(1).max(512),
    path: z.string().min(1).max(8192)
  }).strict(),
  commandBase.extend({
    /** Open the desktop agent's native directory picker for a new task. */
    type: z.literal("host.directory.pick"),
    path: z.string().trim().min(1).max(8192).optional()
  }),
  commandBase.extend({
    type: z.literal("host.directory.list"),
    path: z.string().trim().min(1).max(8192).optional()
  }),
  /**
   * Ask the agent to query local CLI account / subscription remaining usage.
   * Optional engine filter; omit to refresh all detected engines.
   */
  commandBase.extend({
    type: z.literal("host.quota.refresh"),
    cliEngine: cliEngineSchema.optional()
  }),
  /** Upgrade one installed coding CLI on the paired desktop agent, then refresh its catalog. */
  commandBase.extend({
    type: z.literal("host.engine.update"),
    cliEngine: cliEngineSchema
  }),
  /** Re-query model catalogs; optionally also check vendor releases. No tasks are created. */
  commandBase.extend({
    type: z.literal("host.engine.refresh"),
    cliEngine: cliEngineSchema.optional(),
    checkUpdates: z.boolean().optional()
  }),
  /** Set the host default coding CLI engine (persisted on the agent). */
  commandBase.extend({
    type: z.literal("host.set_cli_engine"),
    cliEngine: cliEngineSchema
  })
]);

export type ClientCommand = z.infer<typeof clientCommandSchema>;

const eventBase = z.object({
  eventId: z.string().uuid(),
  occurredAt: z.string().datetime()
});

export const agentEventSchema = z.discriminatedUnion("type", [
  eventBase.extend({
    type: z.literal("host.status"),
    online: z.boolean(),
    name: z.string(),
    platform: z.string(),
    codexVersion: z.string(),
    nodeInstalled: z.boolean().optional(),
    nodeVersion: z.string().max(100).optional(),
    workspaces: z.array(workspaceSchema),
    /** New tasks browse arbitrary local folders; no workspace allowlist setup is needed. */
    directoryBrowsing: z.boolean().optional(),
    fileReveal: z.boolean().optional(),
    detail: z.string().optional(),
    /** Preferred coding CLI on this host. */
    cliEngine: cliEngineSchema.optional(),
    /** Detected engines and readiness. */
    availableEngines: z.array(cliEngineInfoSchema).optional(),
    /** Per-engine model/effort catalogs from the host machine. */
    engineCapabilities: z.array(engineCapabilitySchema).optional(),
    /** Explicit capability advertisement, upgrade/refresh progress, and active-engine guards. */
    engineManagement: engineManagementSchema.optional(),
    /** Desktop agent app version (AnytimeVibe client). */
    agentVersion: z.string().optional(),
    clientUpdate: clientUpdateStateSchema.optional(),
    /** Latest subscription / plan quotas from local CLIs (if available). */
    engineQuotas: z.array(engineQuotaSchema).optional()
  }),
  eventBase.extend({
    type: z.literal("host.client.update.status"),
    update: clientUpdateStateSchema
  }),
  eventBase.extend({
    type: z.literal("host.quota"),
    engineQuotas: z.array(engineQuotaSchema),
    /** Optional human-readable summary when a query partially fails. */
    detail: z.string().trim().max(ENGINE_QUOTA_DETAIL_MAX).optional()
  }),
  eventBase.extend({
    // Reply only to the initiating command.
    type: z.literal("host.file.revealed"),
    commandId: z.string().uuid(),
    error: z.string().optional()
  }),
  eventBase.extend({
    ...taskDirectoryListingSchema.shape,
    type: z.literal("host.directory.listed"),
    commandId: z.string().uuid()
  }),
  eventBase.extend({
    type: z.literal("host.directory.selected"),
    commandId: z.string().uuid(),
    path: z.string().min(1).optional(),
    canceled: z.boolean().optional(),
    error: z.string().max(1000).optional()
  }),
  eventBase.extend({
    type: z.literal("sync.completed"),
    threadCount: z.number().int().nonnegative(),
    /** True when only a recent window was loaded (not a full history dump). */
    partial: z.boolean().optional(),
    query: z.string().optional()
  }),
  eventBase.extend({
    type: z.literal("sync.progress"),
    current: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    title: z.string().optional()
  }),
  eventBase.extend({
    type: z.literal("thread.snapshot"),
    threadId: z.string(),
    title: z.string(),
    cwd: z.string(),
    /** null explicitly clears a branch after moving out of a Git repository. */
    gitBranch: z.string().min(1).nullable().optional(),
    status: z.string(),
    activeTurnId: z.string().optional(),
    /** Last time the agent observed progress for the active turn. */
    lastProgressAt: z.number().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
    /** Which coding CLI owns this thread. */
    cliEngine: cliEngineSchema.optional(),
    /** Provider-native session id (Claude/Grok); used to collapse import duplicates on web. */
    providerSessionId: z.string().optional(),
    model: z.string().optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    /** Cursor: whether the extended-thinking variant is active for this thread. */
    thinking: z.boolean().optional(),
    /** Codex: whether priority (fast) service tier is active for this thread. */
    fast: z.boolean().optional(),
    runInfo: runInfoSchema.optional(),
    contextUsage: contextUsageSchema.optional(),
    /** Provider session cumulative token consumption (Codex total_token_usage). */
    sessionContextUsage: contextUsageSchema.optional(),
    /** Current-turn token consumption when the CLI reports it separately from session cumulative. */
    turnContextUsage: contextUsageSchema.optional(),
    /** Unified diff / git status for the task Diff tab (optional; may be large). */
    diff: z.string().max(500_000).optional(),
    messages: z.array(z.object({
      id: z.string(),
      role: z.enum(["user", "assistant", "system"]),
      text: z.string(),
      createdAt: z.number().optional()
    })),
    /** Total messages in the agent index (may exceed `messages.length` when windowed). */
    messageTotal: z.number().int().nonnegative().optional(),
    /** True when older turns exist beyond this snapshot tip — request via thread.history.request. */
    hasOlderMessages: z.boolean().optional(),
    /** Id of the oldest message included in this snapshot window. */
    oldestMessageId: z.string().optional()
  }),
  /** Older transcript page in response to thread.history.request (not persisted). */
  eventBase.extend({
    type: z.literal("thread.history.page"),
    threadId: z.string(),
    messages: z.array(z.object({
      id: z.string(),
      role: z.enum(["user", "assistant", "system"]),
      text: z.string(),
      createdAt: z.number().optional()
    })),
    hasOlderMessages: z.boolean(),
    oldestMessageId: z.string().optional(),
    newestMessageId: z.string().optional()
  }),
  eventBase.extend({
    type: z.literal("turn.started"),
    threadId: z.string(),
    turnId: z.string(),
    prompt: z.string().optional()
  }),
  eventBase.extend({
    type: z.literal("turn.info"),
    threadId: z.string(),
    turnId: z.string(),
    runInfo: runInfoSchema
  }),
  eventBase.extend({
    type: z.literal("turn.delta"),
    threadId: z.string(),
    turnId: z.string(),
    itemId: z.string(),
    delta: z.string()
  }),
  eventBase.extend({
    type: z.literal("turn.completed"),
    threadId: z.string(),
    turnId: z.string(),
    status: z.string(),
    contextUsage: contextUsageSchema.optional(),
    sessionContextUsage: contextUsageSchema.optional(),
    turnContextUsage: contextUsageSchema.optional(),
    /** Failure reason when status is failed / systemerror / error. */
    errorMessage: z.string().max(4000).optional()
  }),
  eventBase.extend({
    type: z.literal("usage.updated"),
    threadId: z.string(),
    contextUsage: contextUsageSchema,
    sessionContextUsage: contextUsageSchema.optional(),
    turnContextUsage: contextUsageSchema.optional()
  }),
  eventBase.extend({
    type: z.literal("command.status"),
    commandId: z.string().uuid(),
    status: z.enum(["accepted", "queued", "duplicate", "completed", "failed"]),
    threadId: z.string().optional(),
    detail: z.string().max(1000).optional()
  }),
  eventBase.extend({
    type: z.literal("thread.heartbeat"),
    threadId: z.string(),
    turnId: z.string().optional(),
    status: z.string(),
    lastProgressAt: z.number().optional()
  }),
  /** Durable follow-up queue on the agent for this thread (not yet started). */
  eventBase.extend({
    type: z.literal("turn.queue.updated"),
    threadId: z.string(),
    items: z.array(z.object({
      commandId: z.string().min(1),
      prompt: z.string()
    }))
  }),
  /** Task removed from agent local index; web should drop it and not expect re-sync. */
  eventBase.extend({
    type: z.literal("thread.deleted"),
    threadId: z.string()
  }),
  eventBase.extend({
    type: z.literal("diff.updated"),
    threadId: z.string(),
    turnId: z.string(),
    diff: z.string()
  }),
  eventBase.extend({
    type: z.literal("approval.requested"),
    requestId: z.union([z.string(), z.number()]),
    threadId: z.string(),
    turnId: z.string(),
    itemId: z.string(),
    approvalType: z.enum(["command", "file", "permission", "input", "plan", "question"]),
    title: z.string(),
    detail: z.string(),
    availableDecisions: z.array(z.enum(["accept", "decline", "cancel"])),
    /** Cursor createPlanToolCall / ACP cursor/create_plan */
    plan: z.object({
      name: z.string().optional(),
      overview: z.string().optional(),
      plan: z.string(),
      todos: z.array(z.object({
        id: z.string(),
        content: z.string(),
        status: z.string().optional()
      })).optional()
    }).optional(),
    /** Cursor askQuestionToolCall / ACP cursor/ask_question */
    questions: z.array(z.object({
      id: z.string(),
      prompt: z.string(),
      options: z.array(z.object({
        id: z.string(),
        label: z.string()
      })).min(1),
      allowMultiple: z.boolean().optional()
    })).optional()
  }),
  eventBase.extend({
    type: z.literal("request.resolved"),
    requestId: z.union([z.string(), z.number()]),
    threadId: z.string().optional()
  }),
  eventBase.extend({
    type: z.literal("error"),
    message: z.string(),
    commandId: z.string().uuid().optional(),
    threadId: z.string().optional()
  })
]);

export type AgentEvent = z.infer<typeof agentEventSchema>;

/**
 * Parse a decrypted agent event while preserving protocol-v1 forward compatibility.
 * Unknown event discriminators are optional extensions and may be ignored by an
 * older Web bundle; malformed payloads for known event types still throw.
 */
export function parseAgentEventCompat(value: unknown): AgentEvent | null {
  const result = agentEventSchema.safeParse(value);
  if (result.success) return result.data;
  const eventType = value && typeof value === "object" && "type" in value
    ? (value as { type?: unknown }).type
    : undefined;
  const issue = result.error.issues[0];
  if (typeof eventType === "string"
    && issue?.code === z.ZodIssueCode.invalid_union_discriminator
    && issue.path.length === 1
    && issue.path[0] === "type") {
    return null;
  }
  throw result.error;
}

export type PairingPublicInfo = {
  pairingId: string;
  code: string;
  agentName: string;
  platform: string;
  codexVersion: string;
  agentPublicKey: JsonWebKey;
  expiresAt: string;
};

export type PairingClaim = {
  clientPublicKey: JsonWebKey;
  wrappedSyncKey: WrappedPayload;
};

export const pairingClaimResponseSchema = z.object({
  host: z.object({
    id: z.string().uuid().optional(),
    hostId: z.string().uuid().optional(),
    name: z.string().min(1),
    platform: z.string().min(1),
    codexVersion: z.string().min(1)
  }).refine((host) => Boolean(host.id ?? host.hostId), {
    message: "Pairing response is missing a host identifier"
  }).transform((host) => ({ ...host, id: host.id ?? host.hostId! }))
});

export type PairingClaimResponse = z.infer<typeof pairingClaimResponseSchema>;

export type WrappedPayload = {
  nonce: string;
  ciphertext: string;
};

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Missing base64 payload");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(normalized, "base64"));
  const binary = atob(normalized);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function importAesKey(raw: Uint8Array, extractable = false): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", toArrayBuffer(raw), "AES-GCM", extractable, ["encrypt", "decrypt"]);
}

export function randomKeyBytes(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

export async function encryptPayload(
  key: CryptoKey,
  payload: unknown,
  additionalData?: string
): Promise<WrappedPayload> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: additionalData ? new TextEncoder().encode(additionalData) : undefined
    },
    key,
    encoded
  );
  return { nonce: bytesToBase64(nonce), ciphertext: bytesToBase64(new Uint8Array(encrypted)) };
}

export async function decryptPayload<T>(
  key: CryptoKey,
  payload: WrappedPayload,
  additionalData?: string
): Promise<T> {
  if (!payload?.nonce?.trim() || !payload?.ciphertext?.trim()) {
    throw new Error("Invalid encrypted payload: missing nonce or ciphertext");
  }
  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(base64ToBytes(payload.nonce)),
      additionalData: additionalData ? new TextEncoder().encode(additionalData) : undefined
    },
    key,
    toArrayBuffer(base64ToBytes(payload.ciphertext))
  );
  return JSON.parse(new TextDecoder().decode(decrypted)) as T;
}

export async function generatePairingKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
}

export async function derivePairingKey(
  privateKey: CryptoKey,
  remotePublicKey: JsonWebKey,
  pairingId: string
): Promise<CryptoKey> {
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    remotePublicKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256);
  const material = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode(pairingId),
      info: new TextEncoder().encode("anytimevibe/pairing/v1")
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function createEnvelope(
  hostId: string,
  sequence: number,
  key: CryptoKey,
  payload: ClientCommand | AgentEvent,
  options: { persist?: boolean; hint?: "approval" | "completed" } = {}
): Promise<EncryptedEnvelope> {
  const messageId = randomUuid();
  const encrypted = await encryptPayload(key, payload, `${PROTOCOL_VERSION}:${messageId}:${hostId}`);
  return {
    v: PROTOCOL_VERSION,
    messageId,
    hostId,
    sequence,
    sentAt: new Date().toISOString(),
    keyId: "sync-v1",
    ...encrypted,
    persist: options.persist ?? false,
    ...(options.hint ? { hint: options.hint } : {})
  };
}

export async function openEnvelope<T>(key: CryptoKey, envelope: EncryptedEnvelope): Promise<T> {
  return decryptPayload<T>(key, envelope, `${envelope.v}:${envelope.messageId}:${envelope.hostId}`);
}
