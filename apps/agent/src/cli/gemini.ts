import type { ContextUsage, PermissionMode } from '@anytimevibe/protocol';
import { headlessPermissionArgs } from './permission-args';

const session = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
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
