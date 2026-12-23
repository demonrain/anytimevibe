import { describe, expect, it } from "vitest";
import {
  agentEventSchema,
  base64ToBytes,
  bytesToBase64,
  clientCommandSchema,
  createEnvelope,
  decryptPayload,
  derivePairingKey,
  encryptPayload,
  generatePairingKeyPair,
  importAesKey,
  isRelayControlMessage,
  openEnvelope,
  pageTranscriptMessagesBefore,
  parseAgentEventCompat,
  parseEncryptedEnvelope,
  pairingClaimResponseSchema,
  randomKeyBytes,
  windowTranscriptMessages
} from "./index";

describe("remote client updates", () => {
  it("requires explicit confirmation and disallows remote uninstall paths or commands", () => {
    const command = { type: "host.engine.uninstall", commandId: crypto.randomUUID(), cliEngine: "pi" };
    expect(clientCommandSchema.safeParse(command).success).toBe(false);
    expect(clientCommandSchema.safeParse({ ...command, confirmed: false }).success).toBe(false);
    expect(clientCommandSchema.safeParse({ ...command, confirmed: true }).success).toBe(true);
    expect(clientCommandSchema.safeParse({ ...command, confirmed: true, path: "C:/users" }).success).toBe(false);
    expect(clientCommandSchema.safeParse({ ...command, confirmed: true, command: "remove" }).success).toBe(false);
  });
  it("accepts only built-in update actions", () => {
    for (const action of ["check", "upgrade", "cancel"]) {
      expect(clientCommandSchema.safeParse({ type: "host.client.update", commandId: crypto.randomUUID(), action }).success).toBe(true);
    }
    expect(clientCommandSchema.safeParse({ type: "host.client.update", commandId: crypto.randomUUID(), action: "run" }).success).toBe(false);
    expect(clientCommandSchema.safeParse({ type: "host.client.update", commandId: crypto.randomUUID(), action: "upgrade", url: "https://untrusted.example/installer.exe" }).success).toBe(false);
  });

  it("transfers bounded download progress and restart state", () => {
    const base = { eventId: crypto.randomUUID(), occurredAt: new Date().toISOString() };
    const update = { supported: true, currentVersion: "0.5.23", version: "0.5.24", status: "waiting", installWhenIdle: true, updatedAt: base.occurredAt };
    expect(agentEventSchema.safeParse({ ...base, type: "host.client.update.status", update }).success).toBe(true);
    expect(agentEventSchema.safeParse({ ...base, type: "host.client.update.status", update: { ...update, progress: 150 } }).success).toBe(false);
  });
});

describe("protocol crypto", () => {
  it("round-trips encrypted envelopes", async () => {
    const key = await importAesKey(randomKeyBytes());
    const command = {
      type: "sync.request" as const,
      commandId: crypto.randomUUID()
    };
    const envelope = await createEnvelope(crypto.randomUUID(), 3, key, command);
    await expect(openEnvelope(key, envelope)).resolves.toEqual(command);
  });

  it("derives the same pairing key on both ends", async () => {
    const agent = await generatePairingKeyPair();
    const client = await generatePairingKeyPair();
    const agentPublic = await crypto.subtle.exportKey("jwk", agent.publicKey);
    const clientPublic = await crypto.subtle.exportKey("jwk", client.publicKey);
    const pairingId = crypto.randomUUID();
    const agentKey = await derivePairingKey(agent.privateKey, clientPublic, pairingId);
    const clientKey = await derivePairingKey(client.privateKey, agentPublic, pairingId);
    const raw = randomKeyBytes();
    const rawBuffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
    const iv = new Uint8Array(12).buffer;
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      agentKey,
      rawBuffer
    );
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      clientKey,
      encrypted
    );
    expect(new Uint8Array(decrypted)).toEqual(raw);
  });

  it("authorizes the same host key to multiple browser devices", async () => {
    const agent = await generatePairingKeyPair();
    const hostKey = randomKeyBytes();
    for (const pairingId of [crypto.randomUUID(), crypto.randomUUID()]) {
      const browser = await generatePairingKeyPair();
      const agentPublic = await crypto.subtle.exportKey("jwk", agent.publicKey);
      const browserPublic = await crypto.subtle.exportKey("jwk", browser.publicKey);
      const agentPairingKey = await derivePairingKey(agent.privateKey, browserPublic, pairingId);
      const browserPairingKey = await derivePairingKey(browser.privateKey, agentPublic, pairingId);
      const wrapped = await encryptPayload(agentPairingKey, { syncKey: bytesToBase64(hostKey) }, pairingId);
      const unwrapped = await decryptPayload<{ syncKey: string }>(browserPairingKey, wrapped, pairingId);
      expect(unwrapped.syncKey).toBe(bytesToBase64(hostKey));
    }
  });

  it("rejects tampered ciphertext", async () => {
    const key = await importAesKey(randomKeyBytes());
    const envelope = await createEnvelope(crypto.randomUUID(), 1, key, {
      type: "sync.request",
      commandId: crypto.randomUUID()
    });
    envelope.ciphertext = envelope.ciphertext.slice(0, -2) + "AA";
    await expect(openEnvelope(key, envelope)).rejects.toThrow();
  });

  it("decodes URL-safe base64 keys", () => {
    expect(base64ToBytes("-_8")).toEqual(new Uint8Array([251, 255]));
  });

  it("rejects missing base64 payloads", () => {
    expect(() => base64ToBytes("")).toThrow(/Missing base64 payload/);
    expect(() => base64ToBytes(undefined as unknown as string)).toThrow(/Missing base64 payload/);
  });

  it("recognizes relay control frames separately from encrypted envelopes", async () => {
    const key = await importAesKey(randomKeyBytes());
    const envelope = await createEnvelope(crypto.randomUUID(), 1, key, {
      type: "sync.request",
      commandId: crypto.randomUUID()
    });
    expect(isRelayControlMessage({ type: "relay.host_status", hostId: crypto.randomUUID(), online: true })).toBe(true);
    expect(isRelayControlMessage({ type: "relay.key_authorized", hostId: crypto.randomUUID(), pairingId: crypto.randomUUID() })).toBe(true);
    expect(isRelayControlMessage(envelope)).toBe(false);
    expect(parseEncryptedEnvelope(envelope)).toEqual(envelope);
    expect(parseEncryptedEnvelope({ type: "relay.key_authorized", hostId: crypto.randomUUID() })).toBeNull();
  });

  it("normalizes legacy pairing responses that use hostId", () => {
    const hostId = crypto.randomUUID();
    const response = pairingClaimResponseSchema.parse({
      host: {
        hostId,
        name: "DEV-PC",
        platform: "win32",
        codexVersion: "0.144.1"
      }
    });
    expect(response.host.id).toBe(hostId);
  });

  it("accepts task synchronization completion events", () => {
    const event = agentEventSchema.parse({
      type: "sync.completed",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadCount: 12
    });
    expect(event.type).toBe("sync.completed");
    if (event.type !== "sync.completed") throw new Error("Unexpected event type");
    expect(event.threadCount).toBe(12);
  });

  it("accepts command lifecycle, usage, and heartbeat events", () => {
    const base = { eventId: crypto.randomUUID(), occurredAt: new Date().toISOString() };
    expect(agentEventSchema.parse({
      ...base,
      type: "command.status",
      commandId: crypto.randomUUID(),
      status: "accepted",
      threadId: "thread-1"
    }).type).toBe("command.status");
    expect(agentEventSchema.parse({
      ...base,
      type: "usage.updated",
      threadId: "thread-1",
      contextUsage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 }
    }).type).toBe("usage.updated");
    const heartbeat = agentEventSchema.parse({
      ...base,
      type: "thread.heartbeat",
      threadId: "thread-1",
      turnId: "turn-1",
      status: "active",
      lastProgressAt: 123
    });
    expect(heartbeat.type).toBe("thread.heartbeat");
  });

  it("accepts native directory picker commands and results", () => {
    const command = clientCommandSchema.parse({
      type: "host.directory.pick",
      commandId: crypto.randomUUID()
    });
    expect(command.type).toBe("host.directory.pick");
    const event = agentEventSchema.parse({
      type: "host.directory.selected",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      commandId: command.commandId,
      path: "C:/work/project"
    });
    expect(event.type).toBe("host.directory.selected");
    if (event.type !== "host.directory.selected") throw new Error("Unexpected event type");
    expect(event.path).toBe("C:/work/project");
  });

  it("round-trips directory browsing and the host capability", () => {
    const commandId = crypto.randomUUID();
    expect(clientCommandSchema.parse({ type: "host.directory.list", commandId, path: "C:/work/project" }))
      .toEqual({ type: "host.directory.list", commandId, path: "C:/work/project" });
    const event = {
      type: "host.directory.listed", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), commandId,
      path: "C:/work/project", parentPath: "C:/work", directories: [{ name: "src", path: "C:/work/project/src" }]
    };
    expect(agentEventSchema.parse(event)).toEqual(event);
    expect(agentEventSchema.parse({
      type: "host.status", eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(),
      online: true, name: "Desktop", platform: "win32", codexVersion: "unknown", workspaces: [], directoryBrowsing: true
    })).toMatchObject({ directoryBrowsing: true });
  });

  it("accepts a Codex steering command with the active turn id", () => {
    const command = {
      type: "turn.steer" as const,
      commandId: crypto.randomUUID(),
      threadId: "thread-1",
      turnId: "turn-1",
      prompt: "优先修复刚才测试暴露的边界问题"
    };
    expect(clientCommandSchema.parse(command)).toMatchObject({ type: "turn.steer", turnId: "turn-1" });
  });

  it("accepts steering for a durable queued command", () => {
    const command = {
      type: "turn.queue.steer" as const,
      commandId: crypto.randomUUID(),
      threadId: "thread-1",
      turnId: "turn-1",
      queueCommandId: crypto.randomUUID()
    };
    expect(clientCommandSchema.parse(command)).toMatchObject({
      type: "turn.queue.steer",
      turnId: "turn-1",
      queueCommandId: command.queueCommandId
    });
  });

  it("accepts a remote coding-engine update command", () => {
    const command = {
      type: "host.engine.update" as const,
      commandId: crypto.randomUUID(),
      cliEngine: "pi" as const
    };
    expect(clientCommandSchema.parse(command)).toMatchObject({
      type: "host.engine.update",
      cliEngine: "pi"
    });
  });

  it("accepts a remote coding-engine install command without arbitrary execution fields", () => {
    const command = {
      type: "host.engine.install" as const,
      commandId: crypto.randomUUID(),
      cliEngine: "claude" as const
    };
    expect(clientCommandSchema.parse(command)).toEqual(command);
    const parsed = clientCommandSchema.parse({ ...command, command: "npm install" });
    expect(parsed).not.toHaveProperty("command");
  });

  it("accepts a separate Node.js runtime install command", () => {
    const command = { type: "host.runtime.install" as const, commandId: crypto.randomUUID() };
    expect(clientCommandSchema.parse(command)).toEqual(command);
    expect(clientCommandSchema.parse({ ...command, url: "https://attacker.invalid" })).not.toHaveProperty("url");
  });

  it("accepts targeted model refresh and update checks", () => {
    const command = {
      type: "host.engine.refresh",
      commandId: crypto.randomUUID(),
      cliEngine: "codex",
      checkUpdates: true
    };
    expect(clientCommandSchema.parse(command)).toEqual(command);
  });

  it("keeps engine management progress and catalog provenance in host status", async () => {
    const now = new Date().toISOString();
    const event = {
      type: "host.status" as const,
      eventId: crypto.randomUUID(), occurredAt: now,
      online: true, name: "DEV", platform: "win32", codexVersion: "0.158.0", workspaces: [],
      availableEngines: [{ engine: "claude" as const, ready: true, uninstall: { supported: true, source: "native" as const } },
        { engine: "pi" as const, ready: true, uninstall: { supported: false, source: "pi-managed" as const, reason: "手动卸载" } }],
      engineManagement: {
        supported: true as const,
        busyEngines: ["pi" as const],
        operation: {
          commandId: crypto.randomUUID(), action: "install" as const, cliEngine: "codex" as const,
          phase: "installing" as const, startedAt: now, updatedAt: now
        }
      },
      engineCapabilities: [{
        engine: "claude" as const, models: [{ id: "opus", label: "opus" }], reasoningEfforts: [],
        modelCatalogSource: "config" as const, modelCatalogCheckedAt: now
      }]
    };
    const parsed = agentEventSchema.parse(event);
    expect(parsed).toEqual(event);
    const key = await importAesKey(randomKeyBytes());
    const envelope = await createEnvelope(crypto.randomUUID(), 1, key, parsed);
    expect(agentEventSchema.parse(await openEnvelope(key, envelope))).toEqual(event);
  });

  it("never accepts arbitrary engine identifiers or upgrade commands", () => {
    expect(clientCommandSchema.safeParse({
      type: "host.engine.update", commandId: crypto.randomUUID(), cliEngine: "npm && malicious"
    }).success).toBe(false);
    const parsed = clientCommandSchema.parse({
      type: "host.engine.update", commandId: crypto.randomUUID(), cliEngine: "codex", command: "arbitrary"
    });
    expect(parsed).not.toHaveProperty("command");
  });

  it("ignores unknown forward-compatible agent event types", () => {
    expect(parseAgentEventCompat({
      type: "future.optional.event",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      value: true
    })).toBeNull();
  });

  it("still rejects malformed payloads for known agent event types", () => {
    expect(() => parseAgentEventCompat({
      type: "turn.completed",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId: "thread-1"
    })).toThrow();
  });

  it("windows recent messages and pages older turns", () => {
    const messages = Array.from({ length: 120 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      text: `turn-${index}`
    }));
    const windowed = windowTranscriptMessages(messages, 80);
    expect(windowed.messages).toHaveLength(80);
    expect(windowed.messageTotal).toBe(120);
    expect(windowed.hasOlderMessages).toBe(true);
    expect(windowed.oldestMessageId).toBe("m40");

    const page = pageTranscriptMessagesBefore(messages, windowed.oldestMessageId, 80);
    expect(page.messages).toHaveLength(40);
    expect(page.messages[0]?.id).toBe("m0");
    expect(page.messages[page.messages.length - 1]?.id).toBe("m39");
    expect(page.hasOlderMessages).toBe(false);
  });

  it("accepts windowed snapshot and history page events", () => {
    const snapshot = agentEventSchema.parse({
      type: "thread.snapshot",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId: "t1",
      title: "demo",
      cwd: "/tmp",
      status: "completed",
      createdAt: 1,
      updatedAt: 2,
      messages: [{ id: "a", role: "user", text: "hi" }],
      messageTotal: 120,
      hasOlderMessages: true,
      oldestMessageId: "a"
    });
    expect(snapshot.type).toBe("thread.snapshot");
    const page = agentEventSchema.parse({
      type: "thread.history.page",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      threadId: "t1",
      messages: [{ id: "b", role: "assistant", text: "earlier" }],
      hasOlderMessages: false,
      oldestMessageId: "b",
      newestMessageId: "b"
    });
    expect(page.type).toBe("thread.history.page");
  });
});
