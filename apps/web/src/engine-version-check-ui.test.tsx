import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CliEngineInfo } from "@anytimevibe/protocol";
import { EngineManagementDialog } from "./App";
import { I18nProvider } from "./i18n/I18nProvider";

function render(versionCheck?: CliEngineInfo["versionCheck"]) {
  return renderToStaticMarkup(createElement(I18nProvider, null, createElement(EngineManagementDialog, {
    host: { id: "host", name: "My PC" } as Parameters<typeof EngineManagementDialog>[0]["host"],
    online: true, supported: true, nodeInstalled: true,
    availableEngines: [{ engine: "codex", ready: true, version: "1.0.0", latestVersion: "1.0.0", updateAvailable: false, versionCheck }],
    engineCapabilities: [], onClose: () => {}, onInstallRuntime: () => {}, onInstall: () => {}, onUpdate: () => {},
    onRefresh: () => {}, onRefreshAll: () => {}, onUninstall: () => {}
  })));
}

describe("engine version-check status", () => {
  it("shows failed checks and the last successful time, without claiming up to date", () => {
    const html = render({ status: "error", checkedAt: 1000, attemptedAt: 2000 });
    expect(html).toMatch(/检查失败|Check failed/);
    expect(html).toMatch(/上次成功|Last successful/);
    expect(html).not.toMatch(/已是最新|Up to date/);
  });
  it("marks an old successful check as stale instead of up to date", () => {
    const html = render({ status: "ok", checkedAt: 1000, attemptedAt: 1000 });
    expect(html).toMatch(/已过期|Out of date/);
    expect(html).not.toMatch(/已是最新|Up to date/);
  });
  it("shows a recent successful check as up to date", () => {
    const now = Date.now();
    expect(render({ status: "ok", checkedAt: now, attemptedAt: now })).toMatch(/已是最新|Up to date/);
  });
  it("explains that legacy cached metadata has no verified check time", () => {
    const html = render();
    expect(html).toMatch(/尚无检查记录|No check history/);
    expect(html).not.toMatch(/已是最新|Up to date/);
  });
});
