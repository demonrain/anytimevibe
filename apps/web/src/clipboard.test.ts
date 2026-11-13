import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./clipboard";

afterEach(() => vi.unstubAllGlobals());

describe("copyText", () => {
  it("copies the exact Windows path without decoding backslashes", async () => {
    const copied: string[] = [];
    vi.stubGlobal("navigator", { clipboard: { async writeText(value: string) { copied.push(value); } } });
    expect(await copyText('X:\\项目\\报告.docx')).toBe(true);
    expect(copied).toEqual(['X:\\项目\\报告.docx']);
  });

  it("returns failure instead of throwing when clipboard permissions are denied without a DOM", async () => {
    vi.stubGlobal("navigator", { clipboard: { async writeText() { throw new Error("denied"); } } });
    vi.stubGlobal("document", undefined);
    expect(await copyText("/tmp/report.docx")).toBe(false);
  });

  it.each([true, false, "throws"])("handles legacy copy result %s and removes the temporary element", async (result) => {
    let selected = false;
    let removed = false;
    const appended: unknown[] = [];
    const textarea = { value: "", style: {}, setAttribute() {}, select() { selected = true; }, remove() { removed = true; } };
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("document", {
      activeElement: null,
      createElement: () => textarea,
      body: { appendChild(element: unknown) { appended.push(element); } },
      execCommand(command: string) {
        expect(command).toBe("copy");
        expect(selected).toBe(true);
        expect(textarea.value).toBe("/tmp/report.docx");
        if (result === "throws") throw new Error("unsupported");
        return result;
      }
    });
    // Minimal browser boundary: no real focused element in this fixture.
    vi.stubGlobal("HTMLElement", class {});
    expect(await copyText("/tmp/report.docx")).toBe(result === true);
    expect(appended).toEqual([textarea]);
    expect(removed).toBe(true);
  });
});
