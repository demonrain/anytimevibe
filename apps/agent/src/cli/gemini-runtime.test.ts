import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runHeadlessTurn } from "./headless-runner";
import type { BackendStreamEvent } from "./types";

const fixture = vi.hoisted(() => ({ home: "", env: {} as NodeJS.ProcessEnv }));
vi.mock("./detect", () => ({ resolveEngineBinary: async () => process.execPath }));
vi.mock("../local-proxy", () => ({ collectLocalProxyEnv: async () => ({}), cloudProxyChildEnv: async () => ({ ...fixture.env }) }));
vi.mock("node:os", async original => {
  const real = await original<typeof import("node:os")>();
  return { ...real, default: { ...real, homedir: () => fixture.home } };
});
vi.mock("node:child_process", async original => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, spawn: (binary: string, args: string[], options: import("node:child_process").SpawnOptions) => {
    if (binary !== process.execPath) return real.spawn(binary, args, options);
    const program = [
      "const fs = require('node:fs'); const path = require('node:path');",
      "const prompt = fs.readFileSync(0, 'utf8');",
      "const fail = (message, code = 41) => { console.error(message); process.exit(code); };",
      "const args = process.argv.slice(1);",
      "if (args[0] !== '--output-format' || args[1] !== 'stream-json' || args[2] !== '--approval-mode') process.exit(3);",
      "if (prompt === 'missing-key') fail('When using Gemini API, you must specify the GEMINI_API_KEY environment variable.');",
      "if (prompt === 'no-login') fail('Please set an Auth method in your settings or specify one of the following environment variables before running: GEMINI_API_KEY, GOOGLE_GENAI_USE_VERTEXAI, GOOGLE_GENAI_USE_GCA');",
      "if (prompt === 'missing-vertex') fail('When using Vertex AI, you must specify either: GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION environment variables.');",
      "if (prompt === 'unknown-error') fail('Unexpected startup failure', 2);",
      "if (process.env.GEMINI_CLI_TRUST_WORKSPACE !== 'true') {",
      "  console.error('Approval mode overridden because the current folder is not trusted.');",
      "  fail('When using Gemini API, you must specify the GEMINI_API_KEY environment variable.');",
      "}",
      // Credentials stay in native storage; our launcher must not copy them.
      "if (process.env.GEMINI_API_KEY || process.env.GOOGLE_GENAI_USE_GCA) process.exit(4);",
      "const settings = JSON.parse(fs.readFileSync(path.join(process.env.GEMINI_CLI_HOME, '.gemini', 'settings.json'), 'utf8'));",
      "const content = fs.readFileSync(path.join(process.env.GEMINI_CLI_HOME, '.gemini', '.env'), 'utf8');",
      "if (!['gemini-api-key','oauth-personal'].includes(settings.security.auth.selectedType) || !content.includes('fixture-only-not-a-real-key')) process.exit(5);",
      "const emit = obj => console.log(JSON.stringify(obj));",
      "emit({type:'init',session_id:'b34aff90-5764-4a20-b3ae-d9b02b951e94'});",
      "emit({type:'message',role:'assistant',content:args[3]});",
      "emit({type:'result',status:'success',stats:{total_tokens:3}});"
    ].join('\n');
    return real.spawn(binary, ["-e", program, "--", ...args], options);
  } };
});

beforeEach(async () => {
  fixture.home = await fs.mkdtemp(path.join(os.tmpdir(), "av-gemini-runtime-"));
  fixture.env = { GEMINI_CLI_HOME: fixture.home };
  await fs.mkdir(path.join(fixture.home, ".gemini"));
  await fs.writeFile(path.join(fixture.home, ".gemini", "settings.json"), JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }));
  await fs.writeFile(path.join(fixture.home, ".gemini", ".env"), "GEMINI_API_KEY=fixture-only-not-a-real-key");
});
afterEach(async () => { await fs.rm(fixture.home, { recursive: true, force: true }); });

async function run(prompt = "native-auth", permissionMode: "read-only" | "ask-for-approval" | "approve-for-me" | "full-access" = "full-access") {
  const events: BackendStreamEvent[] = [];
  const result = await runHeadlessTurn("gemini", { threadId: "web", turnId: "turn", cwd: fixture.home, prompt, permissionMode }, event => { events.push(event); });
  return { result, events };
}

describe("Gemini task authentication and folder trust", () => {
  it.each([
    ["read-only", "plan"], ["ask-for-approval", "default"], ["approve-for-me", "auto_edit"], ["full-access", "yolo"]
  ] as const)("loads native credentials without changing %s permissions or global config", async (permission, expectedMode) => {
    const before = await fs.readFile(path.join(fixture.home, ".gemini", "settings.json"), "utf8");
    expect((await run("native-auth", permission)).result).toMatchObject({ status: "completed", text: expectedMode });
    expect(await fs.readFile(path.join(fixture.home, ".gemini", "settings.json"), "utf8")).toBe(before);
    await expect(fs.stat(path.join(fixture.home, ".gemini", "trustedFolders.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(fixture.env.GEMINI_CLI_TRUST_WORKSPACE).toBeUndefined();
  });

  it("does not override an explicit untrusted environment", async () => {
    fixture.env.GEMINI_CLI_TRUST_WORKSPACE = "false";
    const { result, events } = await run();
    expect(result.status).toBe("failed");
    expect(events.filter(event => event.type === "error")).toEqual([expect.objectContaining({ message: expect.stringMatching(/目录.*信任/) })]);
  });

  it("does not override a native do-not-trust rule for the task's parent", async () => {
    const trustFile = path.join(fixture.home, "custom-trust.json");
    fixture.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH = trustFile;
    const content = JSON.stringify({ [path.dirname(fixture.home)]: "DO_NOT_TRUST" });
    await fs.writeFile(trustFile, content);
    expect((await run()).result).toMatchObject({ status: "failed", text: expect.stringMatching(/目录.*信任/) });
    expect(await fs.readFile(trustFile, "utf8")).toBe(content);
  });

  it("keeps a Google OAuth login instead of switching to API-key authentication", async () => {
    const file = path.join(fixture.home, ".gemini", "settings.json");
    const content = JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } });
    await fs.writeFile(file, content);
    expect((await run()).result.status).toBe("completed");
    expect(await fs.readFile(file, "utf8")).toBe(content);
  });

  it("does not mistake a similarly named sibling for a denied ancestor", async () => {
    await fs.writeFile(path.join(fixture.home, ".gemini", "trustedFolders.json"), JSON.stringify({ [fixture.home + "-other"]: "DO_NOT_TRUST" }));
    expect((await run()).result.status).toBe("completed");
  });

  it("does not bypass an unreadable native trust configuration", async () => {
    const file = path.join(fixture.home, ".gemini", "trustedFolders.json");
    await fs.writeFile(file, "invalid native trust configuration");
    expect((await run()).result.status).toBe("failed");
    expect(await fs.readFile(file, "utf8")).toBe("invalid native trust configuration");
  });

  it.each([
    ["missing-key", /GEMINI_API_KEY.*(?:未读取|缺少|未.*配置)/],
    ["no-login", /(?:尚未|未).*认证|尚未.*登录/],
    ["missing-vertex", /Vertex AI.*(?:未|缺少)/]
  ])("surfaces actionable authentication guidance for %s only once", async (prompt, detail) => {
    const { result, events } = await run(prompt);
    expect(result.status).toBe("failed");
    expect(result.text).toMatch(detail);
    expect(events.filter(event => event.type === "error")).toHaveLength(1);
    expect(events.filter(event => event.type === "turn.started")).toHaveLength(1);
    expect(events.filter(event => event.type === "turn.completed")).toEqual([expect.objectContaining({ status: "failed" })]);
  });

  it("keeps an unknown startup failure as a failure instead of inventing an auth cause", async () => {
    expect((await run("unknown-error")).result).toMatchObject({ status: "failed", text: expect.stringMatching(/退出码 2/) });
  });
});
