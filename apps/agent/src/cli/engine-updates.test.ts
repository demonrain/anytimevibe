import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { clearEngineLatestCache, enrichEnginesWithLatestVersions } from "./engine-updates";
import { configureEngineUpdateNetwork } from "./update-network";

const servers: Server[] = [];
afterEach(async () => {
  configureEngineUpdateNetwork({}); clearEngineLatestCache();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
});
async function middle(handler: RequestListener): Promise<string> {
  const server = createServer(handler); servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe("engine update checks over the transfer service", () => {
  it("requests lightweight dist-tags, never the full package document, and preserves Claude channel selection", async () => {
    const seen: string[] = [];
    const url = await middle((request, response) => {
      seen.push(request.url!);
      if (request.url?.includes("/-/package/")) response.end(JSON.stringify({ latest: "1.0.0", next: "2.0.0" }));
      else { response.writeHead(500); response.end(); }
    });
    configureEngineUpdateNetwork({ relayUrl: url });
    const result = await enrichEnginesWithLatestVersions([
      { engine: "codex", ready: true, version: "0.1.0" },
      { engine: "claude", ready: true, version: "1.5.0" }
    ]);
    expect(result.map((item) => item.latestVersion)).toEqual(["1.0.0", "2.0.0"]);
    expect(seen.sort()).toEqual(["/api/agent/npm/-/package/@anthropic-ai/claude-code/dist-tags", "/api/agent/npm/-/package/@openai/codex/dist-tags"]);
    expect(result[0]).toMatchObject({ versionCheck: { status: "ok", checkedAt: expect.any(Number), attemptedAt: expect.any(Number) } });
  });

  it("supports an older relay using single-version metadata without downloading full packuments", async () => {
    const seen: string[] = [];
    const url = await middle((request, response) => {
      seen.push(request.url!);
      if (request.url === "/api/agent/npm/@openai/codex/latest") response.end(JSON.stringify({ version: "1.2.0" }));
      else { response.writeHead(404); response.end(); }
    });
    configureEngineUpdateNetwork({ relayUrl: url });
    const [result] = await enrichEnginesWithLatestVersions([{ engine: "codex", ready: true, version: "1.0.0" }]);
    expect(result?.latestVersion).toBe("1.2.0");
    expect(seen).toEqual(["/api/agent/npm/-/package/@openai/codex/dist-tags", "/api/agent/npm/@openai/codex/latest"]);
  });

  it("retains known updates and marks offline checks as failed instead of up to date", async () => {
    const url = await middle((_request, response) => { response.writeHead(503); response.end(); });
    configureEngineUpdateNetwork({ relayUrl: url });
    const [result] = await enrichEnginesWithLatestVersions([{
      engine: "codex", ready: true, version: "1.0.0", latestVersion: "1.1.0", updateAvailable: true,
      versionCheck: { status: "ok", checkedAt: 1000, attemptedAt: 1000 }
    }]);
    expect(result).toMatchObject({ latestVersion: "1.1.0", updateAvailable: true,
      versionCheck: { status: "error", checkedAt: 1000, attemptedAt: expect.any(Number) } });
  });

  it("rejects oversized or malformed version responses rather than reporting a successful check", async () => {
    let body = JSON.stringify({ latest: "not-a-version" });
    const url = await middle((_request, response) => response.end(body));
    configureEngineUpdateNetwork({ relayUrl: url });
    const check = async () => (await enrichEnginesWithLatestVersions([{ engine: "codex", ready: true, version: "1.0.0" }], { force: true }))[0];
    expect(await check()).toMatchObject({ versionCheck: { status: "error" } });
    body = JSON.stringify({ latest: "2.0.0", padding: "x".repeat(70_000) });
    expect(await check()).toMatchObject({ versionCheck: { status: "error" } });
  });

  it("keeps stable Claude installs on latest rather than switching everyone to next", async () => {
    const url = await middle((_request, response) => response.end(JSON.stringify({ latest: "1.0.0", next: "2.0.0" })));
    configureEngineUpdateNetwork({ relayUrl: url });
    const [result] = await enrichEnginesWithLatestVersions([{ engine: "claude", ready: true, version: "0.9.0" }]);
    expect(result?.latestVersion).toBe("1.0.0");
  });

  it("checks Cursor and GitHub metadata through the configured middle without a local proxy", async () => {
    const seen: string[] = [];
    const url = await middle((request, response) => {
      seen.push(request.url!);
      if (request.url?.startsWith("/api/agent/engine/cursor/install")) response.end("https://downloads.cursor.com/lab/2026.10.01-e373342/windows/x64/agent-cli-package.zip");
      else if (request.url === "/api/agent/engine/antigravity/releases/latest") { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ tag_name: "v2.0.0", name: "2.0.0" })); }
      else { response.writeHead(404); response.end(); }
    });
    configureEngineUpdateNetwork({ relayUrl: url });
    const result = await enrichEnginesWithLatestVersions([
      { engine: "cursor", ready: true, version: "2026.09.01-123abcd" },
      { engine: "antigravity", ready: true, version: "1.0.0" }
    ]);
    expect(result[0]?.latestVersion).toBe("2026.10.01-e373342");
    expect(result[1]?.latestVersion).toBe("2.0.0");
    expect(seen).toContain("/api/agent/engine/antigravity/releases/latest");
    expect(seen.some((path) => path.startsWith("/api/agent/engine/cursor/install"))).toBe(true);
  });

  it("does not reuse a version cache from a different relay", async () => {
    const first = await middle((_request, response) => { response.end(JSON.stringify({ latest: "1.0.0" })); });
    const second = await middle((_request, response) => { response.end(JSON.stringify({ latest: "2.0.0" })); });
    configureEngineUpdateNetwork({ relayUrl: first });
    expect((await enrichEnginesWithLatestVersions([{ engine: "codex", ready: true, version: "0.1.0" }]))[0]?.latestVersion).toBe("1.0.0");
    configureEngineUpdateNetwork({ relayUrl: second });
    expect((await enrichEnginesWithLatestVersions([{ engine: "codex", ready: true, version: "0.1.0" }]))[0]?.latestVersion).toBe("2.0.0");
  });
});
