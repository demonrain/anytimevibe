import { describe, expect, it } from "vitest";
import { DailyUpdateCheck } from "./daily-update-check";

const hour = 60 * 60 * 1000;
function fixture() {
  let now = Date.UTC(2026, 11, 10);
  let allowed = true;
  let failClient = false;
  let block: Promise<void> | undefined;
  const effects: string[] = [];
  let saved: Record<string, number> = {};
  const create = () => new DailyUpdateCheck({
    now: () => now, allowed: () => allowed, lastChecked: saved,
    checks: {
      client: async () => { effects.push("client"); await block; if (failClient) throw new Error("offline"); },
      engines: async () => { effects.push("engines"); }
    },
    save: async (state) => { saved = { ...state }; }
  });
  return { create, effects, advance: (ms: number) => { now += ms; },
    allow: (value: boolean) => { allowed = value; }, fail: (value: boolean) => { failClient = value; },
    block: (value: Promise<void>) => { block = value; } };
}

describe("daily update checks", () => {
  it("checks independently once per 24 hours, including after restart and sleep", async () => {
    const f = fixture();
    await f.create().tick();
    f.advance(23 * hour);
    await f.create().tick();
    expect(f.effects).toEqual(["client", "engines"]);
    f.advance(2 * hour);
    await f.create().tick();
    expect(f.effects).toEqual(["client", "engines", "client", "engines"]);
  });

  it("retries only failed checks after an hour rather than waiting a whole day", async () => {
    const f = fixture(); f.fail(true);
    const checker = f.create();
    await checker.tick();
    f.advance(hour - 1); await checker.tick();
    expect(f.effects).toEqual(["client", "engines"]);
    f.fail(false); f.advance(1); await checker.tick();
    expect(f.effects).toEqual(["client", "engines", "client"]);
  });

  it("does not mark checks complete while maintenance prevents them", async () => {
    const f = fixture(); f.allow(false);
    const checker = f.create(); await checker.tick();
    expect(f.effects).toEqual([]);
    f.allow(true); await checker.tick();
    expect(f.effects).toEqual(["client", "engines"]);
  });

  it("does not let a pending client check block engine checks or overlap the same check", async () => {
    const f = fixture();
    let finish!: () => void;
    f.block(new Promise<void>((resolve) => { finish = resolve; }));
    const checker = f.create(); const first = checker.tick();
    await checker.tick();
    expect(f.effects).toEqual(["client", "engines"]);
    f.allow(false); finish(); await first;
    expect(f.effects).toEqual(["client", "engines"]);
    f.allow(true); await checker.tick();
    expect(f.effects).toEqual(["client", "engines"]);
  });

  it("serializes successful writes without losing independently completed checks", async () => {
    let saved: Record<string, number> = {};
    const writes: Record<string, number>[] = [];
    let finish!: () => void;
    const blocker = new Promise<void>((resolve) => { finish = resolve; });
    const checker = new DailyUpdateCheck({
      now: () => 1000, allowed: () => true, lastChecked: {},
      checks: { client: async () => {}, codex: async () => {} },
      save: async (state) => { writes.push({ ...state }); if (writes.length === 1) await blocker; saved = { ...state }; }
    });
    const tick = checker.tick();
    await Promise.resolve(); await Promise.resolve();
    finish(); await tick;
    expect(saved).toEqual({ client: 1000, codex: 1000 });
    expect(writes).toHaveLength(2);
  });

  it("discovers newly installed engines without rechecking successful engines", async () => {
    const effects: string[] = [];
    let installed = ["codex"];
    const checker = new DailyUpdateCheck({
      now: () => 1000, allowed: () => true, lastChecked: { engines: 999 },
      checks: () => Object.fromEntries(installed.map((engine) => [engine, async () => { effects.push(engine); }])),
      save: async () => {}
    });
    await checker.tick();
    installed = ["codex", "gemini"];
    await checker.tick();
    expect(effects).toEqual(["codex", "gemini"]);
  });
});
