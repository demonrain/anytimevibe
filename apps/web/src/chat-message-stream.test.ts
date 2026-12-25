import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@anytimevibe/protocol";
import { ChatMessageStream, codexTransitionHint, isTaskExecutionFailure, reduceEvent } from "./App";
import { I18nProvider } from "./i18n/I18nProvider";
import { normalizeAssistantMarkdown, normalizeMermaidChart, sanitizeMermaidSvg } from "./markdown-display";

type StreamProps = ComponentProps<typeof ChatMessageStream>;
type Message = StreamProps["messages"][number];

function renderStream(messages: Message[], replyDetail: StreamProps["replyDetail"] = "concise") {
  const props: StreamProps = {
    messages, replyDetail, taskEngine: "codex", processLabel: "Process",
    pendingPrompt: "", showPendingBubble: false, pendingFailed: false, running: false,
    processingLabel: "Running", processingHint: "Working",
    showFailureBanner: false, failureTitle: "Failed", failureBody: "",
    canResend: false, resendTitle: "Resend", resendHint: "", resendLabel: "Resend", onResend() {},
    commandQueue: [], queueLabel: "Queue", cancelQueueLabel: "Cancel", cancelQueueAllLabel: "Cancel all",
    steerQueueLabel: "Run next", canSteerQueuedItem: false, online: true,
    onCancelQueuedItem() {}, onCancelAllQueued() {}, onSteerQueuedItem() {},
    approvals: [], actionRequiredLabel: "Approval", declineLabel: "Decline", allowOnceLabel: "Allow", onCommand() {},
    stickToBottomRef: { current: true }, messageStreamRef: { current: null }, messageEndRef: { current: null },
    hasOlderMessages: false, historyLoading: false, onLoadOlder() {},
    loadOlderLabel: "Load older", loadingOlderLabel: "Loading"
  };
  return renderToStaticMarkup(createElement(I18nProvider, null, createElement(ChatMessageStream, props)));
}

function runtimeFixture() {
  return {
    online: true,
    workspaces: [],
    tasks: {
      "thread-1": {
        threadId: "thread-1", title: "Task", cwd: "C:/repo", status: "active",
        activeTurnId: "turn-1", updatedAt: 1, diff: "", messages: [], approvals: []
      }
    }
  } as Parameters<typeof reduceEvent>[0];
}

function deltaEvent(delta: string, itemId = "native-message", threadId = "thread-1"): AgentEvent {
  return {
    type: "turn.delta", eventId: "22222222-2222-4222-8222-222222222222",
    occurredAt: "2026-10-09T00:00:00.000Z", threadId, turnId: "turn-1", itemId, delta
  };
}

describe("assistant stream display", () => {
  it.each(["interrupted", "cancelled", "canceled", "stopped"])("does not invent an error message for a normal %s turn", (status) => {
    const runtime = reduceEvent(runtimeFixture(), {
      type: "turn.completed", eventId: "stop-event", occurredAt: "2026-12-18T07:15:25Z",
      threadId: "thread-1", turnId: "turn-1", status
    });
    expect(runtime.tasks["thread-1"]?.messages).toEqual([]);
    expect(runtime.tasks["thread-1"]?.status).toBe(status);
    expect(runtime.tasks["thread-1"]?.activeTurnId).toBeUndefined();
    expect(isTaskExecutionFailure(status)).toBe(false);
  });

  it("still explains a genuine failed turn without native error details", () => {
    const runtime = reduceEvent(runtimeFixture(), {
      type: "turn.completed", eventId: "failure-event", occurredAt: "2026-12-18T07:15:25Z",
      threadId: "thread-1", turnId: "turn-1", status: "failed"
    });
    expect(runtime.tasks["thread-1"]?.messages).toEqual([
      expect.objectContaining({ role: "system", text: expect.stringContaining("任务失败") })
    ]);
    expect(isTaskExecutionFailure("failed")).toBe(true);
  });

  it("shows a localized transition hint only for the turn being switched", () => {
    const messages: Message[] = [{ id: "assistant:old-turn:stage:priority-switch", role: "assistant", text: "正在切换至插队任务…" }];
    expect(codexTransitionHint(messages, "old-turn", "zh-CN")).toBe("正在切换至插队任务…");
    expect(codexTransitionHint(messages, "old-turn", "en")).toBe("Switching to the priority task…");
    expect(codexTransitionHint(messages, "new-turn", "zh-CN")).toBeUndefined();
    expect(codexTransitionHint(messages, undefined, "zh-CN")).toBeUndefined();
    expect(codexTransitionHint([{ ...messages[0]!, id: "assistant:priority-turn:stage:original-resume" }], "priority-turn", "zh-CN"))
      .toBe("插队任务已完成，正在继续原任务…");
  });

  it("distinguishes restoring an inner priority task from restoring the original task", () => {
    const messages: Message[] = [{ id: "assistant:turn-c:stage:priority-resume", role: "assistant", text: "插队任务已完成，正在恢复上一层任务…" }];
    expect(codexTransitionHint(messages, "turn-c", "zh-CN")).toBe("插队任务已完成，正在恢复上一层任务…");
    expect(codexTransitionHint(messages, "turn-c", "en")).toBe("Priority task completed. Resuming the previous task…");
    expect(codexTransitionHint(messages, "resumed-turn-b", "zh-CN")).toBeUndefined();
  });

  it.each([
    ['X:\\项目 文件\\患者资料.docx', '患者资料.docx'],
    ['H:/git/outputs/报告.pdf', '报告.pdf'],
    ['/Users/demo/导出/report.png', 'report.png'],
    ['/home/demo/output.xlsx', 'output.xlsx'],
    ['\\\\server\\share\\report.docx', 'report.docx']
  ])("renders a file citation as a non-navigating file card: %s", (path, name) => {
    const html = renderStream([{
      id: "assistant:turn-1:file", role: "assistant",
      text: `[cite]\n:codex-file-citation{path="${path}" purpose="output"}`
    }]);
    expect(html).toContain('class="md-file-citation"');
    expect(html).toContain(name);
    expect(html).toContain(path);
    expect(html).toContain('aria-label="复制文件路径"');
    expect(html).not.toContain(":codex-file-citation");
    expect(html).not.toContain("[cite]");
    expect(html).not.toContain("href=");
  });

  it("only removes cite markers attached to valid citations and keeps surrounding prose", () => {
    const html = renderStream([{
      id: "assistant:turn-1:files", role: "assistant",
      text: '前文 [cite]\n\n[cite]\n\n:codex-file-citation{purpose=\'source\' path=\'/tmp/source.ts\' page_number="2"}\n\n后文 [cite]\n:codex-file-citation{path="/tmp/result.pdf" purpose="output"}'
    }]);
    expect(html.match(/class="md-file-citation"/g)).toHaveLength(2);
    expect(html).toContain("前文 [cite]");
    expect(html).toContain("后文");
    expect(html.match(/\[cite\]/g)).toHaveLength(1);
    expect(html).toContain("参考文件");
    expect(html).toContain("输出文件");
  });

  it.each([
    '`[cite] :codex-file-citation{path="X:\\demo\\file.docx" purpose="output"}`',
    '```text\n[cite]\n:codex-file-citation{path="/tmp/file.docx" purpose="output"}\n```',
    '    :codex-file-citation{path="/tmp/file.docx" purpose="output"}',
    '>     :codex-file-citation{path="/tmp/file.docx" purpose="output"}',
    '```text\n```not-close\n:codex-file-citation{path="/tmp/file.docx" purpose="output"}\n```',
    '[示例 :codex-file-citation{path="/tmp/file.docx" purpose="output"}](https://example.com)',
    '[示例 :codex-file-citation{path="/tmp/file.docx" purpose="output"}][ref]\n\n[ref]: https://example.com',
    '[示例 [嵌套] :codex-file-citation{path="/tmp/file.docx" purpose="output"}](https://example.com)'
  ])("preserves literal citations in code and existing links: %s", (text) => {
    const html = renderStream([{ id: "assistant:turn-1:literal", role: "assistant", text }]);
    expect(html).not.toContain('class="md-file-citation"');
    expect(html).toContain(":codex-file-citation");
  });

  it.each([
    ':codex-file-citation{path="/tmp/unfinished',
    ':codex-file-citation{purpose="output"}',
    ':codex-file-citation{path="javascript:alert(1)" purpose="output"}',
    ':codex-file-citation{path="https://example.com/file" purpose="output"}',
    ':codex-file-citation{path="/tmp/a" path="/tmp/b"}',
    ':codex-file-citation{path="/tmp/a" invalid}'
  ])("preserves malformed or non-local file citations: %s", (text) => {
    const html = renderStream([{ id: "assistant:turn-1:invalid", role: "assistant", text: `[cite]\n${text}` }]);
    expect(html).not.toContain('class="md-file-citation"');
    expect(html).toContain(":codex-file-citation");
    expect(html).toContain("[cite]");
  });

  it("renders special filename characters as text without interpreting HTML or Markdown", () => {
    const html = renderStream([{
      id: "assistant:turn-1:escaped", role: "assistant",
      text: ':codex-file-citation{path="/tmp/{draft}/report <img onerror=alert(1)>.docx" purpose="output"}'
    }]);
    expect(html).toContain('class="md-file-citation"');
    expect(html).toContain("report &lt;img onerror=alert(1)&gt;.docx");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("href=");
  });

  it("keeps citation examples inside multiline inline code", () => {
    const html = renderStream([{
      id: "assistant:turn-1:multiline-code", role: "assistant",
      text: '`example\n:codex-file-citation{path="/tmp/report.docx" purpose="output"}\nend`'
    }]);
    expect(html).not.toContain('class="md-file-citation"');
    expect(html).toContain(":codex-file-citation");
  });

  it("does not let an unmatched backtick suppress a subsequent real citation", () => {
    const html = renderStream([{
      id: "assistant:turn-1:unmatched", role: "assistant",
      text: 'Use the ` symbol then download\n:codex-file-citation{path="/tmp/file.docx" purpose="output"}'
    }]);
    expect(html).toContain('class="md-file-citation"');
  });

  it("does not end an inline code span with a different number of backticks", () => {
    const html = renderStream([{
      id: "assistant:turn-1:backticks", role: "assistant",
      text: '`example `` :codex-file-citation{path="/tmp/example.docx" purpose="output"}`'
    }]);
    expect(html).toContain(":codex-file-citation");
    expect(html).not.toContain("#anytimevibe-file-citation");
  });

  it.each([
    '> ```text\n> :codex-file-citation{path="/tmp/example.docx" purpose="output"}\n> ```',
    '- ```text\n  :codex-file-citation{path="/tmp/example.docx" purpose="output"}\n  ```',
    '> ~~~text\n> :codex-file-citation{path="/tmp/example.docx" purpose="output"}\n> ~~~',
    '- ~~~text\n  :codex-file-citation{path="/tmp/example.docx" purpose="output"}\n  ~~~'
  ])("keeps citations in nested code fences unchanged: %s", (text) => {
    const html = renderStream([{ id: "assistant:turn-1:nested-code", role: "assistant", text }]);
    expect(html).not.toContain('class="md-file-citation"');
    expect(html).toContain(":codex-file-citation");
    expect(html).not.toContain("#anytimevibe-file-citation");
  });

  it("does not modify break-tag characters inside a cited filename in a table", () => {
    const html = renderStream([{
      id: "assistant:turn-1:file-table", role: "assistant",
      text: '| 文件 |\n| --- |\n| :codex-file-citation{path="/tmp/a<br>b.md" purpose="output"} |'
    }]);
    expect(html).toContain('class="md-file-citation"');
    expect(html).toContain("/tmp/a&lt;br&gt;b.md");
  });

  it("keeps AGY line breaks inside GFM table cells", () => {
    const normalized = normalizeAssistantMarkdown("| 路线 | 说明 |\n| --- | --- |\n| 南京<br>山谷庄园 | 慢度假 |");
    expect(normalized).toContain("| 南京 · 山谷庄园 | 慢度假 |");
    expect(normalized).not.toContain("南京  \n山谷庄园");
    const html = renderStream([{ id: "assistant:turn-1:table", role: "assistant", text: normalized }]);
    expect(html).toContain('class="md-table-wrap"');
    expect(html).toContain("<td>南京 · 山谷庄园</td>");
  });

  it("normalizes AGY subgraph titles before Mermaid rendering", () => {
    const normalized = normalizeMermaidChart("flowchart TD\nsubgraph 周六：直达山谷庄园·开启慢度假\nA --> B\nend\n----------------------");
    expect(normalized).toContain('subgraph agy_subgraph_1["周六：直达山谷庄园·开启慢度假"]');
    expect(normalized).toContain("A --> B");
    expect(normalized).not.toMatch(/^-{3,}$/m);
  });

  it("sanitizes Mermaid SVGs before raster export", () => {
    const sanitized = sanitizeMermaidSvg('<svg width="640" height="320" viewBox="0 0 640 320"><style>@import url("https://cdn.example.test/font.css"); .edge { fill: url(https://cdn.example.test/pattern); }</style><rect class="background" width="100%" height="100%" fill="#000" /><defs><marker id="arrow" /></defs><path class="edge" marker-end="url(#arrow)" href="https://cdn.example.test/remote" style="fill: url(data:image/png;base64,AAAA)" /><foreignObject><div>文字标签</div></foreignObject><image href="https://cdn.example.test/image.png" /></svg>');

    expect(sanitized).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(sanitized).toContain('viewBox="0 0 640 320"');
    expect(sanitized).toContain('marker-end="url(#arrow)"');
    expect(sanitized).toContain("文字标签");
    expect(sanitized).not.toContain('class="background"');
    expect(sanitized).not.toContain('fill="#000"');
    expect(sanitized).not.toContain("cdn.example.test");
    expect(sanitized).not.toContain("<image");
  });

  it.each(["concise", "detailed"] as const)("hides Codex whitespace placeholders in %s mode", (detail) => {
    const runtime = reduceEvent(runtimeFixture(), deltaEvent(" \n\t"));
    const html = renderStream(runtime.tasks["thread-1"]!.messages, detail);

    expect(html).not.toContain('class="message assistant');
    expect(html).not.toContain('class="message-head"');
  });

  it("hides empty and control-only assistant messages from historical snapshots", () => {
    const html = renderStream([
      { id: "native-empty", role: "assistant", text: "" },
      { id: "native-control", role: "assistant", text: "\u0000\u0008\u007f \n" },
      { id: "native-reply", role: "assistant", text: "The change is complete." }
    ]);

    expect(html.match(/class="message assistant/g)).toHaveLength(1);
    expect(html).toContain("The change is complete.");
  });

  it.each(["```", "```typescript\n", "~~~python\n \n~~~"])("waits for content after a streaming code fence: %j", (text) => {
    const html = renderStream([{ id: "assistant:turn-1:code", role: "assistant", text }]);
    expect(html).not.toContain('class="message assistant');
  });

  it("keeps tool output hidden in concise mode while retaining actual code replies", () => {
    const messages: Message[] = [
      { id: "assistant:turn-1:exec:command", role: "assistant", text: "private tool output" },
      { id: "assistant:turn-1:stage:command", role: "assistant", text: "Running command" },
      { id: "assistant:turn-1:native-code", role: "assistant", text: "```typescript\nconst answer = 42;\n```" }
    ];
    const concise = renderStream(messages);
    expect(concise).not.toContain("private tool output");
    expect(concise).not.toContain("Running command");
    expect(concise).toContain("const answer = 42;");
    expect(renderStream(messages, "detailed")).toContain("private tool output");
  });

  it("preserves whitespace deltas and code indentation once the body arrives", () => {
    let runtime = reduceEvent(runtimeFixture(), deltaEvent("```typescript\n"));
    runtime = reduceEvent(runtime, deltaEvent("    "));
    expect(renderStream(runtime.tasks["thread-1"]!.messages)).not.toContain('class="message assistant');

    runtime = reduceEvent(runtime, deltaEvent("const answer = 42;"));
    runtime = reduceEvent(runtime, deltaEvent("\n\n"));
    runtime = reduceEvent(runtime, deltaEvent("```"));

    expect(runtime.tasks["thread-1"]!.messages[0]?.text).toBe("```typescript\n    const answer = 42;\n\n```");
    expect(renderStream(runtime.tasks["thread-1"]!.messages)).toContain("    const answer = 42;");
  });

  it.each(["```\nconst answer = 42;\n```", "    const answer = 42;\n", "```html\n<div>hello</div>\n```"])("renders code blocks without relying on a language tag: %j", (text) => {
    const html = renderStream([{ id: "assistant:turn-1:code", role: "assistant", text }]);
    expect(html).toContain('<pre class="md-code-block">');
    expect(html).toContain(text.includes("hello") ? "&lt;div&gt;hello&lt;/div&gt;" : "const answer = 42;");
  });

  it("adds a copy button to rendered code blocks", () => {
    const html = renderStream([{
      id: "assistant:turn-1:copy",
      role: "assistant",
      text: "```ts\nconst answer = 42;\n```"
    }]);

    expect(html).toContain('class="md-code-copy"');
    expect(html).toContain('aria-label="复制代码"');
  });

  it("renders AGY break tags as line breaks instead of exposing the tag", () => {
    const html = renderStream([{ id: "assistant:turn-1:agy", role: "assistant", text: "第一行<br>第二行" }]);

    expect(html).not.toContain("&lt;br&gt;");
    expect(html).toContain("第一行<br/>");
    expect(html).toContain("第二行");
  });

  it("keeps literal break tags inside fenced code blocks", () => {
    const html = renderStream([{
      id: "assistant:turn-1:code",
      role: "assistant",
      text: "```html\n<div>第一行<br>第二行</div>\n```"
    }]);

    expect(html).toContain("&lt;div&gt;第一行&lt;br&gt;第二行&lt;/div&gt;");
    expect(html).not.toContain("第一行<br/>");
  });

  it("renders Mermaid flowchart fences in a chart container with source fallback", () => {
    const html = renderStream([{
      id: "assistant:turn-1:mermaid",
      role: "assistant",
      text: "```mermaid\nflowchart LR\n  A[开始] --> B[完成]\n```"
    }]);

    expect(html).toContain('data-mermaid="true"');
    expect(html).toContain("flowchart LR");
  });
});

describe("empty stream events", () => {
  it("does not create an empty reply for a zero-length delta", () => {
    const runtime = reduceEvent(runtimeFixture(), deltaEvent(""));
    expect(runtime.tasks["thread-1"]!.messages).toEqual([]);
  });

  it("does not create a task for a zero-length delta on an unknown thread", () => {
    const runtime = reduceEvent(runtimeFixture(), deltaEvent("", "native-message", "unknown-thread"));
    expect(runtime.tasks["unknown-thread"]).toBeUndefined();
  });
});
