import { RevealName } from "./file-reveal";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n/I18nProvider";
import { copyText } from "./clipboard";

const CITATION_LINK = "#anytimevibe-file-citation?";
const DIRECTIVE = /^:codex-file-citation\{((?:"[^"\r\n]*"|'[^'\r\n]*'|[^{}'"\r\n])*)\}/;

type FileCitation = { path: string; purpose: "source" | "output" };

function validPath(path: string): boolean {
  return !/[\u0000-\u001f\u007f]/.test(path)
    && /^(?:[A-Za-z]:[\\/].+|\\\\[^\\]+\\.+|\/(?!\/).+)/.test(path);
}

/** Read attributes without JSON decoding: a Windows backslash is a path separator. */
export function fileCitationMarkdownAtStart(text: string): { markdown: string; length: number } | undefined {
  const match = DIRECTIVE.exec(text);
  if (!match) return undefined;
  const attributes = new Map<string, string>();
  const pattern = /\s+([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  // Prefix a space so the first attribute obeys the same delimiter rule.
  const raw = ` ${match[1]!.trim()}`;
  let offset = 0;
  while (offset < raw.trimEnd().length) {
    pattern.lastIndex = offset;
    const attribute = pattern.exec(raw);
    if (!attribute || attributes.has(attribute[1]!)) return undefined;
    attributes.set(attribute[1]!, attribute[2] ?? attribute[3] ?? "");
    offset = pattern.lastIndex;
  }
  const path = attributes.get("path") || "";
  const purpose = attributes.get("purpose") || "source";
  if (!validPath(path) || (purpose !== "source" && purpose !== "output")) return undefined;
  const query = new URLSearchParams({ path, purpose });
  return { markdown: `[file](${CITATION_LINK}${query.toString()})`, length: match[0].length };
}

export function fileCitationFromHref(href: string): FileCitation | undefined {
  if (!href.startsWith(CITATION_LINK)) return undefined;
  const query = new URLSearchParams(href.slice(CITATION_LINK.length));
  const path = query.get("path") || "";
  const purpose = query.get("purpose");
  if (!validPath(path) || (purpose !== "source" && purpose !== "output")) return undefined;
  return { path, purpose };
}

export function FileCitationCard({ path, purpose }: FileCitation) {
  const { locale } = useI18n();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
  const copyLabel = locale === "en" ? "Copy path" : "复制路径";
  const stateLabel = copyState === "copied"
    ? (locale === "en" ? "Copied" : "已复制")
    : copyState === "failed"
      ? (locale === "en" ? "Copy failed, select the path" : "复制失败，请选中路径复制")
      : "";
  const copy = async () => {
    setCopyState(await copyText(path) ? "copied" : "failed");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopyState("idle"), 2400);
  };

  return (
    <span className="md-file-citation">
      <span className="md-file-citation-info">
        <span className="md-file-citation-kind">{purpose === "output"
          ? (locale === "en" ? "Output file" : "输出文件")
          : (locale === "en" ? "Reference file" : "参考文件")}</span>
        <span className="md-file-citation-name"><RevealName path={path}>{name}</RevealName></span>
        <span className="md-file-citation-path" title={path}>{path}</span>
        <span className="md-file-citation-hint">{locale === "en" ? "File on the task host · not a download link" : "任务主机上的文件 · 非下载链接"}</span>
        <span className="md-file-citation-status" role="status">{stateLabel}</span>
      </span>
      <button type="button" className="md-file-citation-copy" aria-label={locale === "en" ? "Copy file path" : "复制文件路径"} onClick={() => void copy()}>{copyState === "copied" ? stateLabel : copyLabel}</button>
    </span>
  );
}
