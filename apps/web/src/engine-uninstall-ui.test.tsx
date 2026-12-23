import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EngineManagementDialog, EngineUninstallConfirmation } from "./App";
import { I18nProvider } from "./i18n/I18nProvider";

function render(props: Partial<Parameters<typeof EngineManagementDialog>[0]> = {}) {
  return renderToStaticMarkup(createElement(I18nProvider, null, createElement(EngineManagementDialog, {
    host: { id: "host", name: "My PC" } as Parameters<typeof EngineManagementDialog>[0]["host"],
    online: true, supported: true, nodeInstalled: true,
    availableEngines: [{ engine: "pi", ready: true, version: "1.0.0", uninstall: { supported: true, source: "npm" } }], engineCapabilities: [],
    onClose: () => {}, onInstallRuntime: () => {}, onInstall: () => {}, onUpdate: () => {},
    onRefresh: () => {}, onRefreshAll: () => {}, onUninstall: () => {}, ...props
  })));
}
function uninstallDisabled(markup: string): boolean {
  const button = [...markup.matchAll(/<button\b([^>]*)>(.*?)<\/button>/g)].find((match) => /远程卸载|Uninstall remotely/.test(match[2]!));
  expect(button).toBeDefined();
  return /\bdisabled(?:=|\s|$)/.test(button![1]!);
}

describe("remote uninstall UI", () => {
  it("disables unsupported installations and shows their host-provided explanation before clicking", () => {
    const markup = render({ management: { supported: true, uninstallSupported: true, busyEngines: [] },
      availableEngines: [{ engine: "pi", ready: true, uninstall: { supported: false, source: "pi-managed", reason: "此来源需要在电脑端手动处理" } }] });
    expect(uninstallDisabled(markup)).toBe(true);
    expect(markup).toContain("此来源需要在电脑端手动处理");
  });
  it("does not assume a legacy global flag guarantees uninstall for an individual engine", () => {
    expect(uninstallDisabled(render({ management: { supported: true, uninstallSupported: true, busyEngines: [] },
      availableEngines: [{ engine: "pi", ready: true }] }))).toBe(true);
  });
  it("requires the new host capability rather than sending commands to legacy clients", () => {
    expect(uninstallDisabled(render({ management: { supported: true, busyEngines: [] } }))).toBe(true);
    expect(uninstallDisabled(render({ management: { supported: true, uninstallSupported: true, busyEngines: [] } }))).toBe(false);
  });
  it("prevents uninstall while offline or with running/queued/approval work", () => {
    const management = { supported: true as const, uninstallSupported: true, busyEngines: ["pi" as const] };
    expect(uninstallDisabled(render({ management }))).toBe(true);
    expect(uninstallDisabled(render({ online: false, management: { ...management, busyEngines: [] } }))).toBe(true);
  });
  it("names the target host and engine and explains retained data before confirmation", () => {
    const markup = renderToStaticMarkup(createElement(I18nProvider, null, createElement(EngineUninstallConfirmation, {
      hostName: "My PC", engine: "pi", disabled: true, onCancel: () => {}, onConfirm: () => {}
    })));
    expect(markup).toContain("My PC"); expect(markup).toContain("Pi");
    expect(markup).toMatch(/配置|configuration/); expect(markup).toMatch(/历史|history/);
    expect(markup).toMatch(/disabled/);
  });
});
