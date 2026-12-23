import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const io = vi.hoisted(() => ({ home: "", mode: "ok", model: "gemini-native-pro", installed: true, pids: [] as number[], cwd: "" }));
vi.mock("node:os", async (original) => {
  const real = await original<typeof import("node:os")>();
  return { ...real, default: { ...real, homedir: () => io.home } };
});
vi.mock("./detect", () => ({ resolveEngineBinary: async () => io.installed ? process.execPath : null }));
vi.mock("../local-proxy", () => ({ cloudProxyChildEnv: async () => ({ ...process.env }) }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, spawn: (binary: string, args: string[], options: import("node:child_process").SpawnOptions) => {
    if (binary !== process.execPath) return real.spawn(binary, args, options);
    io.cwd = String(options.cwd);
    if (io.mode === "spawn-error") return real.spawn(path.join(io.home, "missing-cli.exe"), args, options);
    const child = real.spawn(binary, ["-e", String.raw`
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(1);
      if (!args.includes('--acp') || !args.includes('none')) process.exit(3);
      const mode = process.env.CATALOG_MODE;
      const model = process.env.CATALOG_MODEL;
      const nativeHome = path.join(process.env.CATALOG_HOME, '.gemini');
      const slug = path.basename(process.cwd()).toLowerCase();
      for (const type of ['tmp', 'history']) {
        const owned = path.join(nativeHome, type, slug);
        fs.mkdirSync(path.join(owned, 'chats'), {recursive:true});
        fs.writeFileSync(path.join(owned, '.project_root'), mode === 'foreign-owner' ? path.join(process.env.CATALOG_HOME, 'real-task') : process.cwd());
        fs.writeFileSync(path.join(owned, 'chats', 'startup-session.jsonl'), JSON.stringify({sessionId:'startup',messages:[]}));
      }
      const other = path.join(nativeHome, 'tmp', 'real-task');
      fs.mkdirSync(other, {recursive:true});
      fs.writeFileSync(path.join(other, '.project_root'), path.join(process.env.CATALOG_HOME, 'real-task'));
      fs.writeFileSync(path.join(other, 'user-session.jsonl'), 'real task must be retained');
      fs.writeFileSync(path.join(nativeHome, 'projects.json'), JSON.stringify({projects:{
        [process.cwd()]: mode === 'bad-slug' ? '..' : slug,
        [path.join(process.env.CATALOG_HOME, 'real-task')]: 'real-task'
      }}));
      const emit = obj => process.stdout.write(JSON.stringify(obj) + '\n');
      const input = require('node:readline').createInterface({ input: process.stdin });
      let sessionRequest;
      console.log('Gemini CLI startup notice');
      input.on('line', line => {
        const request = JSON.parse(line);
        if (request.method === 'initialize') {
          if (mode === 'hang') return;
          if (mode === 'overflow') { process.stdout.write('x'.repeat(1000001)); return; }
          if (request.params.protocolVersion !== 1 || request.params.clientCapabilities.fs || request.params.clientCapabilities.terminal) process.exit(4);
          emit({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
        } else if (request.method === 'session/new') {
          if (fs.realpathSync(request.params.cwd) !== fs.realpathSync(process.cwd()) || request.params.mcpServers.length) process.exit(5);
          const settings = JSON.parse(fs.readFileSync(path.join(process.cwd(), '.gemini', 'settings.json'), 'utf8'));
          if (settings.hooksConfig.enabled !== false || settings.admin.mcp.enabled !== false) process.exit(6);
          if (mode === 'auth' || (mode === 'require-trust' && process.env.GEMINI_CLI_TRUST_WORKSPACE !== 'true')) {
            emit({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Authentication required' } });
          } else if (mode === 'truncated') {
            process.exit(0);
          } else {
            sessionRequest = request;
            fs.writeFileSync(path.join(nativeHome, 'tmp', slug, 'chats', 'query-session.jsonl'), JSON.stringify({sessionId:'catalog',messages:[]}));
            emit({ jsonrpc: '2.0', id: 'permission', method: 'session/request_permission', params: { options: [] } });
          }
        } else if (request.id === 'permission' && request.error) {
          const rows = mode === 'malformed' ? 'not-an-array' : mode === 'empty' ? [] : [
            { modelId: 'auto', name: 'Auto (native routing)' },
            { modelId: model, name: 'Native Pro' },
            { modelId: 'gemini-native-flash', name: '原生 Flash' },
            { modelId: model, name: 'Duplicate' },
            { modelId: '', name: 'Invalid' }, null
          ];
          const message = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: sessionRequest.id, result: {
            sessionId: 'c5555555-5555-4555-8555-555555555555', models: { availableModels: rows, currentModelId: model }
          } }) + '\n');
          const split = message.indexOf(Buffer.from('原')) + 1;
          process.stdout.write(message.subarray(0, split));
          setTimeout(() => process.stdout.write(message.subarray(split)), 10);
        } else {
          // Discovery must never authenticate, send a prompt, or execute a tool.
          process.exit(7);
        }
      });
      setInterval(() => {}, 1000);
    `, "--", ...args], { ...options, env: { ...options.env, CATALOG_MODE: io.mode, CATALOG_MODEL: io.model, CATALOG_HOME: io.home } });
    if (child.pid) io.pids.push(child.pid);
    return child;
  } };
});

import { discoverEngineCapabilities } from "./model-catalog";
import { queryGeminiModelCatalog } from "./gemini-model-catalog";

async function settings(home: string, model: string) {
  await fs.mkdir(path.join(home, ".gemini"), { recursive: true });
  await fs.writeFile(path.join(home, ".gemini", "settings.json"), JSON.stringify({ model: { name: model } }));
}
async function discover(force = false) {
  return (await discoverEngineCapabilities({ engine: "gemini", force }))[0]!;
}
beforeEach(async () => {
  io.home = await fs.mkdtemp(path.join(os.tmpdir(), "av-gemini-catalog-test-"));
  io.mode = "ok"; io.model = "gemini-native-pro"; io.installed = true; io.pids = []; io.cwd = "";
  vi.stubEnv("GEMINI_MODEL", "");
  vi.stubEnv("GEMINI_CLI_HOME", "");
  vi.stubEnv("GEMINI_CLI_TRUST_WORKSPACE", undefined);
  vi.stubEnv("GEMINI_CLI_SYSTEM_SETTINGS_PATH", path.join(io.home, "system.json"));
  vi.stubEnv("GEMINI_CLI_SYSTEM_DEFAULTS_PATH", path.join(io.home, "defaults.json"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(io.home, { recursive: true, force: true });
});

describe("Gemini model catalog discovery", () => {
  it("uses native model IDs and names instead of fabricated routing aliases", async () => {
    vi.stubEnv("GEMINI_MODEL", "outdated-local-model");
    expect(await discover()).toMatchObject({
      engine: "gemini", currentModel: "gemini-native-pro", modelCatalogSource: "cli", reasoningEfforts: [],
      models: [
        { id: "auto", label: "Auto (native routing)" },
        { id: "gemini-native-pro", label: "Native Pro" },
        { id: "gemini-native-flash", label: "原生 Flash" }
      ]
    });
  });

  it("queries the native catalog again on force refresh", async () => {
    await discover();
    io.model = "gemini-new-native-model";
    const result = await discover(true);
    expect(result.currentModel).toBe("gemini-new-native-model");
    expect(result.models.map(row => row.id)).toEqual(["auto", "gemini-new-native-model", "gemini-native-flash"]);
  });

  it("trusts only its own empty query directory so native authentication settings can load", async () => {
    io.mode = "require-trust";
    expect(await discover()).toMatchObject({ modelCatalogSource: "cli", currentModel: "gemini-native-pro" });
  });

  it("preserves an explicit untrusted environment during model discovery", async () => {
    io.mode = "require-trust";
    vi.stubEnv("GEMINI_CLI_TRUST_WORKSPACE", "false");
    expect(await discover()).toMatchObject({ modelCatalogSource: "fallback", models: [] });
    expect(process.env.GEMINI_CLI_TRUST_WORKSPACE).toBe("false");
  });

  it("falls back to only the explicitly configured model on an authentication error", async () => {
    io.mode = "auth";
    await settings(io.home, "my-configured-model");
    expect(await discover()).toMatchObject({
      currentModel: "my-configured-model", modelCatalogSource: "config",
      models: [{ id: "my-configured-model", label: "my-configured-model" }]
    });
  });

  it.each(["malformed", "empty", "truncated"])("does not invent a catalog on a %s native response", async mode => {
    io.mode = mode;
    const result = await discover();
    expect(result.models).toEqual([]);
    expect(result.currentModel).toBeUndefined();
    expect(result.modelCatalogSource).toBe("fallback");
  });

  it("respects GEMINI_CLI_HOME and environment model precedence when native discovery is unavailable", async () => {
    io.installed = false;
    await settings(io.home, "wrong-home-model");
    const customHome = path.join(io.home, "custom");
    await settings(customHome, "custom-home-model");
    vi.stubEnv("GEMINI_CLI_HOME", customHome);
    expect((await discover()).models).toEqual([{ id: "custom-home-model", label: "custom-home-model" }]);
    vi.stubEnv("GEMINI_MODEL", "environment-model");
    expect((await discover()).models).toEqual([{ id: "environment-model", label: "environment-model" }]);
  });

  it("does not report a default model as known when no native or configured model exists", async () => {
    io.installed = false;
    const result = await discover();
    expect(result.models).toEqual([]);
    expect(result.currentModel).toBeUndefined();
  });

  it("honors native system override, user, and system default precedence for configured fallback", async () => {
    io.installed = false;
    await fs.writeFile(path.join(io.home, "defaults.json"), JSON.stringify({ model: { name: "system-default-model" } }));
    expect((await discover()).currentModel).toBe("system-default-model");
    await settings(io.home, "user-model");
    expect((await discover()).currentModel).toBe("user-model");
    await fs.writeFile(path.join(io.home, "system.json"), JSON.stringify({ model: { name: "system-override-model" } }));
    expect((await discover()).currentModel).toBe("system-override-model");
    vi.stubEnv("GEMINI_MODEL", "environment-model");
    expect((await discover()).currentModel).toBe("environment-model");
  });

  it.each(["ok", "malformed"])("removes only its own native discovery artifacts after a %s response", async mode => {
    io.mode = mode;
    await discover();
    for (const type of ["tmp", "history"]) {
      await expect(fs.stat(path.join(io.home, ".gemini", type, path.basename(io.cwd).toLowerCase()))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await fs.readFile(path.join(io.home, ".gemini", "tmp", "real-task", "user-session.jsonl"), "utf8")).toBe("real task must be retained");
  });

  it.each(["foreign-owner", "bad-slug"])("does not delete unverified native storage with %s metadata", async mode => {
    io.mode = mode;
    await discover();
    expect(await fs.readFile(path.join(io.home, ".gemini", "tmp", "real-task", "user-session.jsonl"), "utf8")).toBe("real task must be retained");
    await expect(fs.stat(path.join(io.home, ".gemini", "tmp", path.basename(io.cwd).toLowerCase(), "chats", "startup-session.jsonl"))).resolves.toBeDefined();
  });

  it.each(["ok", "auth", "hang", "overflow", "spawn-error"])("reclaims the query process and temporary directory after %s", async mode => {
    io.mode = mode;
    const query = queryGeminiModelCatalog(process.execPath, { env: process.env, timeoutMs: mode === "hang" ? 1_500 : 10_000 });
    if (mode === "ok") expect((await query).models[1]?.id).toBe("gemini-native-pro");
    else await expect(query).rejects.toThrow(mode === "hang" ? /timed out/ : mode === "overflow" ? /output limit/ : /could not start|unavailable/);
    for (const pid of io.pids) expect(() => process.kill(pid, 0)).toThrow();
    await expect(fs.stat(io.cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
