import { afterEach, describe, expect, it, vi } from "vitest";
import { api, apiConnectionErrorMessage, retryApiRequest } from "./api";

afterEach(() => vi.unstubAllGlobals());

describe("api request headers", () => {
  it("does not send JSON content-type for bodyless requests", async () => {
    let captured: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => {
      captured = init;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }));

    await api("/api/auth/logout", { method: "POST" });
    expect(new Headers(captured?.headers).has("content-type")).toBe(false);
  });

  it("adds JSON content-type when a request body exists", async () => {
    let captured: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => {
      captured = init;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }));

    await api("/api/auth/login", { method: "POST", body: JSON.stringify({ username: "user" }) });
    expect(new Headers(captured?.headers).get("content-type")).toBe("application/json");
  });
});

describe("API connection failures", () => {
  it("does not tell deployed users to open the local development server", () => {
    expect(apiConnectionErrorMessage(false)).toBe("无法连接服务器，请检查网络连接后重试。");
  });

  it("keeps the local development hint for local development", () => {
    expect(apiConnectionErrorMessage(true)).toContain("http://127.0.0.1:4173");
    expect(apiConnectionErrorMessage(true)).toContain("pnpm dev:stack");
  });

  it("uses the deployment-safe message when fetch cannot reach the server", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));

    await expect(api("/api/health")).rejects.toThrow("无法连接服务器，请检查网络连接后重试。");
  });

  it("retries a transient health-check failure and returns when the server recovers", async () => {
    let attempts = 0;
    const result = await retryApiRequest(async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("Failed to fetch");
      return "healthy";
    }, { attempts: 3, delayMs: 0 });

    expect(result).toBe("healthy");
    expect(attempts).toBe(2);
  });
});
