import type { CliEngine, CliEngineInfo } from "@anytimevibe/protocol";
import { compareVersions, isUpdateAvailable, normalizeVersionLabel } from "./version-compare";
import { engineUpdateNetworkRevision, npmUpdateRegistryCandidates, resolveEngineUpdateUrl } from "./update-network";

const LATEST_PROBE_TIMEOUT_MS = 15_000;
const LATEST_CACHE_TTL_MS = 30 * 60_000;
const NPM_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const NPM_PACKAGES: Partial<Record<CliEngine, { packageName: string; prereleaseTags?: string[] }>> = {
  codex: { packageName: "@openai/codex" },
  claude: { packageName: "@anthropic-ai/claude-code", prereleaseTags: ["next"] },
  grok: { packageName: "@xai-official/grok" },
  gemini: { packageName: "@google/gemini-cli" },
  pi: { packageName: "@earendil-works/pi-coding-agent" }
};

const latestCache = new Map<string, { value: string | undefined; checkedAt: number }>();

/** npm is intermittently unreachable from mainland networks; keep a deterministic mirror fallback. */
export function npmRegistryCandidates(): string[] {
  return npmUpdateRegistryCandidates();
}

export function clearEngineLatestCache(): void {
  latestCache.clear();
}

async function fetchJson(url: string, maxBytes = 1024 * 1024, unsupported?: () => void): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LATEST_PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json", "User-Agent": "AnytimeVibe-Agent" } });
    if (!response.ok) {
      if ([400, 404, 405].includes(response.status)) unsupported?.();
      await response.body?.cancel();
      return null;
    }
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { controller.abort(); return null; }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally { reader.releaseLock(); }
  } catch { return null; }
  finally { clearTimeout(timer); }
}

async function fetchText(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LATEST_PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: "text/plain,*/*", "User-Agent": "AnytimeVibe-Agent" } });
    if (!response.ok) return null;
    return await response.text();
  } catch { return null; }
  finally { clearTimeout(timer); }
}

function pickNpmLatest(
  distTags: Record<string, unknown>,
  prereleaseTags: string[],
  localVersion: string | undefined
): string | undefined {
  const latest = typeof distTags.latest === "string" && distTags.latest.length <= 151 && NPM_VERSION.test(distTags.latest) ? distTags.latest : undefined;
  if (!latest) return undefined;

  const localAhead = localVersion
    ? compareVersions(localVersion, latest) > 0
    : false;
  if (!prereleaseTags.length || !localAhead) return latest;

  let best = latest;
  for (const tag of prereleaseTags) {
    const candidate = distTags[tag];
    if (typeof candidate === "string" && candidate.length <= 151 && NPM_VERSION.test(candidate) && compareVersions(candidate, best) > 0) {
      best = candidate;
    }
  }
  return best;
}

async function fetchNpmLatest(
  packageName: string,
  prereleaseTags: string[],
  localVersion: string | undefined
): Promise<string | undefined> {
  // Dist-tags are a few bytes; the full packument can be tens of MB.
  for (const registry of npmRegistryCandidates()) {
    let unsupported = false;
    let tags = await fetchJson(`${registry}/-/package/${packageName}/dist-tags`, 64 * 1024, () => { unsupported = true; }) as Record<string, unknown> | null;
    // Older relays expose single-version metadata but not dist-tags. Never fall back to a packument.
    if (unsupported) {
      const version = await fetchJson(`${registry}/${packageName}/latest`) as { version?: unknown } | null;
      if (typeof version?.version === "string") {
        tags = { latest: version.version };
        if (localVersion && compareVersions(localVersion, version.version) > 0) {
          for (const tag of prereleaseTags) {
            const candidate = await fetchJson(`${registry}/${packageName}/${tag}`) as { version?: unknown } | null;
            if (typeof candidate?.version === "string") tags[tag] = candidate.version;
          }
        }
      }
    }
    if (!tags || typeof tags !== "object") continue;
    const latest = pickNpmLatest(tags as Record<string, unknown>, prereleaseTags, localVersion);
    if (latest) return latest;
  }
  return undefined;
}

async function fetchGithubLatestTag(repo: string): Promise<string | undefined> {
  const officialUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  const json = await fetchJson(resolveEngineUpdateUrl("antigravity-latest", officialUrl)) as {
    tag_name?: string;
    name?: string;
  } | null;
  if (!json) return undefined;
  const candidates = [json.name, json.tag_name?.replace(/^v/i, "")];
  for (const candidate of candidates) {
    const normalized = normalizeVersionLabel(candidate);
    if (!normalized) continue;
    // Drop calendar-style years mistaken as semver majors (Hermes-style tags).
    const major = Number(normalized.split(".")[0]);
    if (Number.isFinite(major) && major >= 2000) continue;
    return normalized;
  }
  return undefined;
}

/** Cursor install script embeds the current lab build id. */
async function fetchCursorLatestVersion(): Promise<string | undefined> {
  const urls = process.platform === "win32"
    ? ["https://cursor.com/install?win32=true", "https://cursor.com/install"]
    : ["https://cursor.com/install", "https://cursor.com/install?win32=true"];
  for (const url of urls) {
    const text = await fetchText(resolveEngineUpdateUrl("cursor-installer", url));
    if (!text) continue;
    const match = text.match(/downloads\.cursor\.com\/lab\/(\d{4}\.\d{2}\.\d{2}-[0-9a-f]+)/i)
      || text.match(/versions\/(\d{4}\.\d{2}\.\d{2}-[0-9a-f]+)/i)
      || text.match(/(\d{4}\.\d{2}\.\d{2}-[0-9a-f]{7,})/i);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

async function fetchLatestForEngine(
  engine: CliEngine,
  localVersion: string | undefined
): Promise<{ value: string | undefined; checkedAt: number }> {
  const cacheKey = `${engineUpdateNetworkRevision()}|${npmRegistryCandidates().join(",")}|${engine}|${localVersion || ""}`;
  const cached = latestCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < LATEST_CACHE_TTL_MS) {
    return cached;
  }

  let value: string | undefined;
  const npm = NPM_PACKAGES[engine];
  if (npm) {
    value = await fetchNpmLatest(npm.packageName, npm.prereleaseTags ?? [], localVersion);
  }
  if (!value && engine === "cursor") value = await fetchCursorLatestVersion();
  if (!value && engine === "antigravity") {
    value = await fetchGithubLatestTag("google-antigravity/antigravity-cli");
  }

  const result = { value, checkedAt: Date.now() };
  latestCache.set(cacheKey, result);
  return result;
}

export async function enrichEnginesWithLatestVersions(
  engines: CliEngineInfo[],
  options: { force?: boolean } = {}
): Promise<CliEngineInfo[]> {
  // Force bypasses only this request's cache reads, not unrelated engines' results.
  const results = await Promise.all(
    engines.map(async (item) => {
      if (!item.ready) {
        return { ...item, updateAvailable: false };
      }
      const local = normalizeVersionLabel(item.version);
      if (options.force) {
        const key = `${engineUpdateNetworkRevision()}|${npmRegistryCandidates().join(",")}|${item.engine}|${local || ""}`;
        latestCache.delete(key);
      }
      const failed = (): CliEngineInfo => ({ ...item, versionCheck: {
        status: "error", attemptedAt: Date.now(),
        ...(item.versionCheck?.checkedAt !== undefined ? { checkedAt: item.versionCheck.checkedAt } : {})
      } });
      try {
        const { value: latest, checkedAt } = await fetchLatestForEngine(item.engine, local);
        if (!latest) return failed();
        const updateAvailable = isUpdateAvailable(local, latest);
        return {
          ...item,
          latestVersion: latest,
          updateAvailable,
          versionCheck: { status: "ok" as const, checkedAt, attemptedAt: checkedAt }
        };
      } catch {
        return failed();
      }
    })
  );
  return results;
}
