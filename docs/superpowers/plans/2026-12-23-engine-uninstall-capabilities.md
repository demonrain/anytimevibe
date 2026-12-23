# Installation-aware CLI uninstall implementation plan

> **For agentic workers:** Use inline, test-driven execution for this user-approved fix. Steps use checkbox syntax for tracking.

**Goal:** Stop advertising unusable uninstall actions and support safely verified npm, Homebrew Codex and native CLI launchers.

**Architecture:** Derive a local uninstall plan from the actual resolved executable, not the upgrade strategy. Publish only its capability, source and explanation in each engine's status. Re-resolve and validate the plan immediately before execution under the existing maintenance lock. Native removal sends verified launch files to the OS recycle bin; no recursive directory deletion.

**Tech Stack:** TypeScript, Electron shell.trashItem, Zod, React, Vitest.

**Spec:** User confirmation in this conversation on December 23, 2026: installation-aware capabilities, safe additional sources, advance explanations, preserve configuration/credentials/history.

## Global constraints

- Preserve the uncommitted Gemini authentication fix.
- No real CLI uninstall, version bump, commit, push or release.
- Remote commands contain an engine enum and confirmation only; never accept removal paths or shell commands.
- Keep genuine task/queue/approval and maintenance locks, and post-removal detection of surviving installations.
- Do not delete configuration, credentials, histories, projects, Node.js or native version caches.
- Support native launch files only in exact recognized per-user locations; refuse directories, unverified aliases, package-manager trees and changed files.
- Old clients without per-engine capability remain disabled with an upgrade/check explanation.

### Task 1: Local plans and verified removal

Files: `apps/agent/src/cli/engine-uninstall.ts`, `engine-uninstall.test.ts`, new `native-engine-uninstall.ts` and its tests.

Interfaces: `resolveEngineUninstallPlan(options)` returns a capability plus fixed package-manager steps or snapshotted native launch files; `trashNativeEngineLaunchers(files, trashItem)` rechecks ownership and calls the injected recycle-bin operation.

- [x] Add failing tests for a fixed Homebrew Codex command, native launcher selection, aliases, unknown installations, stale files and preserved sibling data.
- [x] Implement fixed npm/Homebrew plans and bounded native file validation.
- [x] Run focused tests without invoking installed CLIs or package managers.

Expected package-manager command:

```ts
[{ command: '/opt/homebrew/bin/brew', args: ['uninstall', '--cask', 'codex'] }]
```

Native tests use a temporary home and injected `trashItem`; the callback moves only fixture files. Unknown locations return `supported: false` with a reason.

### Task 2: Capability transport and execution

Files: `packages/protocol/src/index.ts`, `protocol.test.ts`, `apps/agent/src/cli/detect.ts`, `apps/agent/src/main.ts`.

Interface: `CliEngineInfo.uninstall?: { supported: boolean; source: 'npm' | 'homebrew' | 'native' | 'pi-managed' | 'unknown'; reason?: string }`.

- [x] Add failing protocol round-trip tests with supported and unsupported installations.
- [x] Derive capability from binaries already resolved by detection; avoid extra model queries or npm-prefix subprocesses.
- [x] Rebuild the uninstall plan at execution, validate before stopping the idle Codex server, run fixed commands or recycle launchers.
- [x] Preserve the global protocol capability in lightweight host-status events.
- [x] Retain maintenance exclusion and verify that another installed copy is not reported as success.

### Task 3: Web and desktop affordances

Files: `apps/web/src/App.tsx`, `apps/web/src/i18n/locales.ts`, `apps/web/src/engine-uninstall-ui.test.tsx`, `apps/agent/src/cli/renderer-environment.test.ts`, `docs/USER_GUIDE.md`.

- [x] Add failing rendered-UI tests: explicitly unsupported or unreported capability cannot be clicked; reason is visible.
- [x] Gate list buttons, confirmation and command dispatch using the selected engine's capability.
- [x] Show source and explanation in Web and desktop environment views; explain native recycle-bin behavior.
- [x] Update the user guide with actual support and cache/data retention.

### Final verification

- [x] Run `pnpm build`, then `pnpm typecheck`, then `pnpm test -- --maxWorkers=4 --hookTimeout=30000` sequentially.
- [x] Run `git diff --check` and review only this task's edits plus the preserved Gemini edits.
- [x] Report exact tested coverage and remaining unsupported sources; no real uninstall or release.

## Verification record

- Windows workspace: build and typecheck passed; 73 test files passed, 644 tests passed, 2 skipped. The new macOS file-symlink test is platform-skipped on Windows; actual macOS recycle-bin behavior was not exercised.
- Read-only inspection of installed PATH launchers: Codex, Claude and Gemini resolved to npm; Cursor, Grok and Antigravity resolved to recognized native launchers. Pi was not found on PATH in this inspection.
- Tests use isolated fixture files and an injected recycle-bin boundary. No installed CLI was uninstalled and the real Electron trash API was not invoked.
- Homebrew plans verify the actual executable belongs to the same brew prefix. Unknown sources and Pi managed remain unsupported with advance explanations.
- No version changes, commits, pushes or releases.

## Release follow-up

The user subsequently requested commit, push and release on December 23, 2026. This supersedes the implementation-only release constraint above. Release v0.5.42 includes this work and the preserved Gemini authentication fix; rerun build, typecheck and the full test suite on the release tree before committing.
