import type { ContextUsage, PermissionMode } from '@anytimevibe/protocol';
import { headlessPermissionArgs } from './permission-args';

const session = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export type GeminiStartupIssue = "untrusted" | "missing-api-key" | "missing-auth" | "missing-vertex";

export function geminiStartupIssue(line: string): GeminiStartupIssue | undefined {
  if (/current folder is not trusted|not running in a trusted directory|FatalUntrustedWorkspaceError/i.test(line)) return "untrusted";
  if (/When using Gemini API, you must specify the GEMINI_API_KEY/i.test(line)) return "missing-api-key";
  if (/Please set an Auth method|no authentication is configured/i.test(line)) return "missing-auth";
  if (/When using Vertex AI, you must specify/i.test(line)) return "missing-vertex";
  return;
}

export function geminiStartupMessage(issue: GeminiStartupIssue): string {
  switch (issue) {
    case "untrusted":
      return "Gemini CLI 当前任务目录尚未获信任，项目配置和 .gemini/.env 可能不会加载。已保留本机的信任设置；请在该目录运行 gemini 并确认目录信任后重试，同时检查 GEMINI_CLI_TRUST_WORKSPACE 是否被显式设为 false。";
    case "missing-api-key":
      return "Gemini CLI 使用 API Key 认证，但 GEMINI_API_KEY 未读取到。请检查任务目录或用户目录中的 .gemini/.env；CLI 只加载首个匹配的环境文件。仅在终端临时设置的变量不会自动传给桌面客户端。若使用 Google 账号，请在该目录运行 gemini 并选择 Google 登录，无需额外购买 API Key。";
    case "missing-auth":
      return "Gemini CLI 尚未配置认证方式。请在任务主机的同一目录运行 gemini 完成 Google 登录，或按 CLI 官方方式配置 API Key / Vertex AI 后重试。";
    case "missing-vertex":
      return "Gemini CLI 使用 Vertex AI 认证，但缺少所需环境配置。请按 CLI 提示配置 GOOGLE_CLOUD_PROJECT 和 GOOGLE_CLOUD_LOCATION，或 GOOGLE_API_KEY，并确认桌面客户端启动的 CLI 能读取这些变量。";
  }
}

export function geminiSessionArgs(options: {
  threadId: string; providerSessionId?: string | undefined; model?: string | undefined; permissionMode?: PermissionMode;
}) {
  const args = headlessPermissionArgs('gemini', options.permissionMode ?? 'ask-for-approval');
  const id = options.providerSessionId;
  if (id && id !== options.threadId && session.test(id)) args.push('--resume', id);
  const model = options.model?.trim();
  if (model && /^[\w][\w.:/-]*$/.test(model)) args.push('--model', model);
  return args;
}

type Update = {
  sessionId?: string; model?: string; text?: string; stage?: string;
  done?: boolean; error?: string; usage?: ContextUsage;
};
export function parseGeminiLine(line: string): Update | undefined {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  switch (event?.type) {
    case 'init': return {
      ...(typeof event.session_id === 'string' && session.test(event.session_id) ? {sessionId:event.session_id} : {}),
      ...(typeof event.model === 'string' ? {model:event.model} : {})
    };
    case 'message':
      if (event.role === 'assistant' && typeof event.content === 'string') return {text:event.content};
      return;
    case 'tool_use': return {stage:String(event.tool_name || 'tool')};
    case 'tool_result':
      if (event.status === 'error') return {stage:String(event.error?.message || 'Tool failed')};
      return;
    case 'error': return event.severity === 'warning' ? {stage:String(event.message)} : {error:String(event.message || 'Gemini CLI error')};
    case 'result': {
      if (event.status !== 'success') return {done:true, error:String(event.error?.message || event.error || 'Gemini CLI failed')};
      const usage: ContextUsage = {};
      for (const [key,field] of [['input_tokens','inputTokens'],['output_tokens','outputTokens'],['cached','cachedInputTokens'],['total_tokens','totalTokens']] as const) {
        const value = event.stats?.[key];
        if (Number.isSafeInteger(value) && value >= 0) usage[field] = value;
      }
      return {done:true, ...(Object.keys(usage).length ? {usage} : {})};
    }
    default: return;
  }
}
