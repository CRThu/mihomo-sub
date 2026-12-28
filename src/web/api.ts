export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let unauthorizedHandler: (() => void) | null = null;

// 这些认证入口自身的 401 属于正常业务响应（如密码错误或未登录状态探测），不应触发全局踢出
const AUTH_NO_LOGOUT_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/setup',
  '/api/auth/status',
  '/api/auth/logout',
]);

const MAX_ERROR_TEXT_LENGTH = 160;
const HTML_DOC_PATTERN = /<(?:!doctype|html|head|body)\b/i;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const pathname = path.split('?')[0] ?? path;
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(path, {
    ...options,
    headers,
    credentials: 'same-origin',
  });

  // /api/auth/password 返回 401 说明当前会话已失效，需要走统一的未授权登出回调
  if (response.status === 401 && !AUTH_NO_LOGOUT_PATHS.has(pathname)) {
    unauthorizedHandler?.();
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!response.ok) {
    let message = `请求失败 (${response.status})`;
    if (contentType.includes('application/json')) {
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      if (data?.error) message = data.error;
    } else {
      const text = await response.text().catch(() => '');
      if (contentType.includes('text/html') || HTML_DOC_PATTERN.test(text)) {
        // 避免反向代理或网关错误页把整段原始 HTML 直接透出到 Toast/表单错误栏
        message = `请求失败 (${response.status})：服务返回了异常页面`;
      } else {
        const plain = text.replace(/\s+/g, ' ').trim();
        if (plain) {
          message =
            plain.length > MAX_ERROR_TEXT_LENGTH
              ? `${plain.slice(0, MAX_ERROR_TEXT_LENGTH)}…`
              : plain;
        }
      }
    }
    throw new ApiError(response.status, message);
  }

  // 反代 SSO 拦截可能以 200 HTML 重定向登录页替代 API 响应，禁止静默强转为业务数据
  if (pathname.startsWith('/api/') && contentType.includes('text/html')) {
    throw new ApiError(response.status, '服务返回了异常页面（可能被反向代理拦截或登录已失效）');
  }

  if (contentType.includes('application/json')) {
    return (await response.json()) as T;
  }
  return (await response.text()) as T;
}
