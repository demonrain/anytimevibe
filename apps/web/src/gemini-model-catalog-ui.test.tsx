import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { EngineCapability } from "@anytimevibe/protocol";
import { EngineManagementDialog } from "./App";
import { I18nProvider } from "./i18n/I18nProvider";

function render(capability: EngineCapability) {
  return renderToStaticMarkup(createElement(I18nProvider, null, createElement(EngineManagementDialog, {
    host: { id: "host", name: "My PC" } as Parameters<typeof EngineManagementDialog>[0]["host"],
    online: true, supported: true, nodeInstalled: true,
    availableEngines: [{ engine: "gemini", ready: true, version: "0.57.0" }], engineCapabilities: [capability],
    onClose: () => {}, onInstallRuntime: () => {}, onInstall: () => {}, onUpdate: () => {},
    onRefresh: () => {}, onRefreshAll: () => {}, onUninstall: () => {}
  })));
}
describe("Gemini model discovery status", () => {
  it("explains that a configured model is not a successful native model-list query", () => {
    const markup = render({ engine: "gemini", models: [{ id: "configured", label: "configured" }],
      reasoningEfforts: [], currentModel: "configured", modelCatalogSource: "config" });
    expect(markup).toMatch(/原生模型列表|native model list/);
    expect(markup).toMatch(/仅显示本机配置|only the configured model/);
  });
  it("explains that the CLI default can still be used when no list is available", () => {
    const markup = render({ engine: "gemini", models: [], reasoningEfforts: [], modelCatalogSource: "fallback" });
    expect(markup).toMatch(/CLI 默认模型|CLI default model/);
    expect(markup).not.toMatch(/候选列表|Fallback list/);
  });
  it("does not display a failure notice for a native catalog", () => {
    const markup = render({ engine: "gemini", models: [{ id: "native-pro", label: "Native Pro" }],
      reasoningEfforts: [], modelCatalogSource: "cli" });
    expect(markup).not.toMatch(/无法获取|Could not retrieve/);
  });
});
