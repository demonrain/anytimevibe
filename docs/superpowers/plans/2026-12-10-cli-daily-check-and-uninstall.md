# Daily update checks and remote CLI uninstall

> **For agentic workers:** Use superpowers:executing-plans for inline execution. Steps use checkbox syntax for tracking.

**Goal:** Publish daily client/CLI update notices and provide confirmed remote uninstall without removing user data.

**Architecture:** Keep the existing encrypted maintenance channel and synchronous engine locks. Add a persisted, independently retried daily checker and a fixed uninstall planner accepting only verified npm installations. Automatic client checks never download or install; explicit upgrade retains its existing download path.

**Tech Stack:** TypeScript, Electron, React, Zod, Vitest.

**Spec:** User-approved chat scope on 2026-12-10: daily notices only; confirmed uninstall retaining credentials/config/history/projects; busy engines protected; unverifiable installations require manual removal.

## Global Constraints

- Preserve the existing busy-state fix and all unrelated work.
- No real CLI uninstall, client upgrade, commit, push or release during implementation.
- Web accepts no uninstall paths, package names or shell commands.
- Legacy clients do not advertise uninstall support.
- Build protocol before testing; never clean protocol/dist while tests run.

### Task 1: Persisted daily checks

Files: `apps/agent/src/cli/daily-update-check.ts`, its `.test.ts`, `apps/agent/src/main.ts`.
Interface: `DailyUpdateCheck.tick(): Promise<void>` with injected `now`, `allowed`, `checks`, `lastChecked`, and `save`; successful checks persist individual timestamps. Tick every 15 minutes, retry failures after one hour, skip maintenance, and avoid overlap.

- [x] Write tests proving two checks run initially, remain suppressed for 24 hours including scheduler recreation, retry only failed checks after one hour, and skip while maintenance is locked.
  ```ts
  await checker.tick();
  now += 23 * 60 * 60 * 1000;
  await checker.tick();
  expect(effects).toEqual(["client", "engines"]);
  ```
- [x] Run `pnpm exec vitest run apps/agent/src/cli/daily-update-check.test.ts`; observe missing implementation failure.
- [x] Implement the checker and persist `dailyUpdateChecks` in agent config; client callback uses `checkForAgentUpdate({download:false})`, CLI callback refreshes versions without model discovery.
- [x] Re-run the focused test and add a VM check that automatic client checks never call `downloadUpdate`.

### Task 2: Verified uninstall and maintenance lifecycle

Files: `apps/agent/src/cli/engine-uninstall.ts`, `.test.ts`, `engine-maintenance.ts`, `.test.ts`, `packages/protocol/src/index.ts`, `protocol.test.ts`, `apps/agent/src/main.ts`.
Interfaces: `buildEngineUninstallSteps(target: EngineUpgradeTarget): EngineUpgradeStep[]`; `EngineMaintenanceDependencies.uninstall(engine,onOutput):Promise<void>`; `host.engine.uninstall` requires `confirmed:true`. Advertise `engineManagement.uninstallSupported:true`.

- [x] Test planner: fixed whitelisted npm package plus verified absolute prefix, `--ignore-scripts`, no `--force`, unknown/native sources rejected.
- [x] Test maintenance: busy/run reservations reject uninstall; new same-engine tasks blocked until verification/model cleanup; surviving CLI copy reports failure; successful uninstall preserves other engines.
- [x] Run focused Vitest files to observe failures.
- [x] Implement strict protocol command, uninstall action/phase, injected execution and post-uninstall detection; stop idle Codex app-server only after target verification.
  ```ts
  expect(buildEngineUninstallSteps(target)[0]?.args).toEqual(["uninstall", "-g", "--ignore-scripts", "--prefix=C:/npm", "@openai/codex"]);
  ```
- [x] Re-run protocol and maintenance tests. No actual uninstall commands are executed by tests.

### Task 3: Web confirmation, compatibility and documentation

Files: `apps/web/src/App.tsx`, `apps/web/src/i18n/locales.ts`, `apps/web/src/engine-maintenance-ui.test.ts`, `docs/USER_GUIDE.md`.
Interface: existing maintenance request action gains `uninstall`; confirmation displays engine/host and retained-data warning, then sends only confirmed enum command.

- [x] Test host-status reducer preserves uninstall capability/progress and clears capability when older host replaces it.
- [x] Implement disabled-by-default legacy capability gate, explicit confirmation, localized uninstall progress, busy protection, daily-check explanation.
- [x] Run `pnpm typecheck`, agent build, Web build sequentially; then `pnpm test` and `git diff --check`.
- [x] Review scope and report local-only status, platform limitations and required client/Web deployment.

## Verification outcome

- Full Vitest suite: 60 files passed; 531 tests passed, 1 platform-specific test skipped.
- Protocol/agent/relay/Web type checks passed; agent and Web production builds passed.
- Web retains the existing large-chunk warnings; `git diff --check` passed.
- Daily results as well as timestamps are cached to retain version badges across restarts.
- At the implementation checkpoint all changes remained local and uncommitted; no actual installed CLI was uninstalled. The user subsequently authorized commit, push and client release. The v0.5.36 build was canceled to align the shared product version; the final release version is v0.5.37.
