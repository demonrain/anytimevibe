type ApiErrorBody = {
  error?: string;
  message?: string;
  details?: {
    formErrors?: string[];
    fieldErrors?: Record<string, string[] | undefined>;
  };
};

const ERROR_LABELS: Record<string, string> = {
  invalid_request: "请求参数无效",
  empty_json_body: "请求体不能为空",
  invalid_credentials: "用户名/邮箱或密码错误",
  account_disabled: "账号已被禁用",
  registration_disabled: "当前未开放注册",
  user_limit_reached: "注册人数已达上限",
  username_taken: "用户名或邮箱已被占用",
  invalid_setup_token: "设置令牌不正确",
  already_initialized: "服务已初始化",
  rate_limited: "尝试过于频繁，请稍后再试",
  internal_error: "服务器内部错误"
};

const LOCAL_DEVELOPMENT_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLocalDevelopment(): boolean {
  return Boolean(import.meta.env?.DEV && typeof location !== "undefined" && LOCAL_DEVELOPMENT_HOSTS.has(location.hostname));
}

export function apiConnectionErrorMessage(localDevelopment = isLocalDevelopment()): string {
  return localDevelopment
    ? "无法连接服务器。本地请打开 http://127.0.0.1:4173，并确认已运行 pnpm dev:stack"
    : "无法连接服务器，请检查网络连接后重试。";
}

export function isApiConnectionError(message: string): boolean {
  return message === apiConnectionErrorMessage(true) || message === apiConnectionErrorMessage(false);
}

export async function retryApiRequest<T>(
  request: () => Promise<T>,
  options: { attempts?: number; delayMs?: number } = {}
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const delayMs = Math.max(0, options.delayMs ?? 600);
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) break;
      if (delayMs > 0) await new Promise((resolve) => window.setTimeout(resolve, delayMs));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function formatApiError(body: ApiErrorBody, status: number): string {
  if (typeof body.message === "string" && body.message.trim()) {
    return body.message.trim();
  }

  const fieldErrors = body.details?.fieldErrors;
  if (fieldErrors) {
    const parts: string[] = [];
    for (const [field, messages] of Object.entries(fieldErrors)) {
      if (!messages?.length) continue;
      const label = field === "username" ? "用户名/邮箱" : field === "password" ? "密码" : field === "setupToken" ? "设置令牌" : field;
      parts.push(`${label}：${messages[0]}`);
    }
    if (parts.length) return parts.join("；");
  }

  const formErrors = body.details?.formErrors?.filter(Boolean);
  if (formErrors?.length) return formErrors.join("；");

  if (typeof body.error === "string" && body.error.trim()) {
    return ERROR_LABELS[body.error] ?? body.error;
  }

  return `请求失败（HTTP ${status}）`;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && init.body !== null && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers
    });
  } catch {
    throw new Error(apiConnectionErrorMessage());
  }
  const body = (await response.json().catch(() => ({}))) as ApiErrorBody;
  if (!response.ok) throw new Error(formatApiError(body, response.status));
  return body as T;
}

export function websocketUrl(path: string): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}${path}`;
}
