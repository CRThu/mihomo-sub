import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  DEFAULT_FETCH_TIMEOUT_SECONDS,
  DEFAULT_REFRESH_INTERVAL_MINUTES,
  DEFAULT_SUB_PATH,
  DEFAULT_USER_AGENT,
  MAX_REFRESH_INTERVAL_MINUTES,
  NodeRuleConfigSchema,
  ProfileTemplatesMapSchema,
  STALE_POLICIES,
  TEMPLATE_SLOTS,
  createEmptyNodeRule,
  type Profile,
  type TemplateSlot,
} from '../shared/schema.ts';
import {
  extractMihomoSections,
  parseYamlObject,
  stringifyYaml,
  validateTemplateSlotYaml,
} from '../shared/yaml.ts';
import {
  LoginRateLimiter,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  ScryptBusyError,
  constantTimeEquals,
  createAuthData,
  createSessionCookieValue,
  generateSessionSecret,
  generateSubscriptionToken,
  verifyAdminPassword,
  verifySessionCookieValue,
} from './auth.ts';
import { refreshRemoteSource, validateRemoteUrl } from './fetcher.ts';
import { AppError, generateId, type YamlStore } from './store.ts';

export interface AppOptions {
  store: YamlStore;
  staticDir?: string;
  fetchImpl?: typeof fetch;
  subPath?: string;
}

// 与前端 src/web/App.tsx 页面路由保持同步，避免自定义 SUB_PATH 遮蔽管理页面
const RESERVED_SUB_PREFIXES = new Set([
  'api',
  'assets',
  'sources',
  'filters',
  'templates',
  'profiles',
  'settings',
]);
const COMPRESSIBLE_EXTS = new Set(['.js', '.mjs', '.css', '.html', '.svg', '.json']);
const GZIP_MIN_BYTES = 1024;
const TEXT_ENCODER = new TextEncoder();

// 按端点风险分级限制请求体：鉴权 16 KB，可能携带大 YAML/全量备份的接口 20 MB，其余 1 MB
const AUTH_BODY_LIMIT_BYTES = 16 * 1024;
const LARGE_BODY_LIMIT_BYTES = 20 * 1024 * 1024;
const DEFAULT_BODY_LIMIT_BYTES = 1 * 1024 * 1024;

function bodyLimitForPath(reqPath: string): { maxBytes: number; label: string } {
  if (reqPath.startsWith('/api/auth/')) {
    return { maxBytes: AUTH_BODY_LIMIT_BYTES, label: '16 KB' };
  }
  if (
    reqPath === '/api/sources' ||
    reqPath.startsWith('/api/sources/') ||
    reqPath === '/api/templates' ||
    reqPath.startsWith('/api/templates/') ||
    reqPath === '/api/backup'
  ) {
    return { maxBytes: LARGE_BODY_LIMIT_BYTES, label: '20 MB' };
  }
  return { maxBytes: DEFAULT_BODY_LIMIT_BYTES, label: '1 MB' };
}

function acceptsGzip(c: Context): boolean {
  const encoding = c.req.header('accept-encoding') ?? '';
  return /\bgzip\b/i.test(encoding);
}

function gzipBytes(body: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(gzipSync(body));
}

function sendMaybeGzip(
  c: Context,
  body: Uint8Array<ArrayBuffer>,
  headers: Record<string, string>,
): Response {
  if (body.byteLength >= GZIP_MIN_BYTES && acceptsGzip(c)) {
    return new Response(gzipBytes(body), {
      status: 200,
      headers: {
        ...headers,
        'Content-Encoding': 'gzip',
        Vary: 'Accept-Encoding',
      },
    });
  }
  return new Response(body, { status: 200, headers });
}

/** 归一化订阅下发路径前缀，拦截根路径与保留前缀以免遮蔽管理 API 或静态资源 */
export function normalizeSubPath(raw?: string): string {
  if (raw === undefined || raw.trim() === '') return DEFAULT_SUB_PATH;
  const stripped = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!stripped) {
    throw new Error('SUB_PATH 不能为根路径 /');
  }
  if (!/^[a-zA-Z0-9/_-]+$/.test(stripped) || stripped.includes('//')) {
    throw new Error(`SUB_PATH 格式非法：${raw}`);
  }
  const firstSegment = stripped.split('/')[0]!.toLowerCase();
  if (RESERVED_SUB_PREFIXES.has(firstSegment)) {
    throw new Error(`SUB_PATH 不能使用保留前缀 /${firstSegment}`);
  }
  return `/${stripped}`;
}

const PasswordInputSchema = z.object({
  password: z.string().min(6, '密码长度至少为 6 位').max(200),
});

const ChangePasswordSchema = z.object({
  newPassword: z.string().min(6, '新密码长度至少为 6 位').max(200),
});

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

const UserAgentSchema = z
  .string()
  .trim()
  .max(200)
  .refine((v) => !CONTROL_CHAR_PATTERN.test(v), 'User-Agent 不能包含换行或控制字符');

const ProfileFilenameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((v) => !CONTROL_CHAR_PATTERN.test(v), '文件名不能包含换行或控制字符')
  // 将路径分隔符归一化为下划线，避免下载文件名携带目录段
  .transform((v) => v.replace(/[/\\]/g, '_').trim() || 'mihomo.yaml');

const CreateSourceSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('remote'),
    name: z.string().trim().min(1, '请填写订阅源名称').max(100),
    url: z.string().trim().url('请填写合法的 http/https 订阅 URL'),
    userAgent: UserAgentSchema.optional(),
    fetchTimeoutSeconds: z.number().int().min(1).max(120).optional(),
    refreshIntervalMinutes: z.number().int().min(0).max(MAX_REFRESH_INTERVAL_MINUTES).optional(),
    enabled: z.boolean().default(true),
    fetchNow: z.boolean().default(true),
  }),
  z.object({
    type: z.literal('local'),
    name: z.string().trim().min(1, '请填写订阅源名称').max(100),
    rawYaml: z.string().min(1, '请提供 YAML 内容'),
    enabled: z.boolean().default(true),
  }),
]);

const UpdateSourceSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  url: z.string().trim().url().optional(),
  userAgent: UserAgentSchema.optional(),
  fetchTimeoutSeconds: z.number().int().min(1).max(120).optional(),
  refreshIntervalMinutes: z.number().int().min(0).max(MAX_REFRESH_INTERVAL_MINUTES).optional(),
  enabled: z.boolean().optional(),
  rawYaml: z.string().min(1).optional(),
});

const ExtractTemplatesSchema = z.object({
  slots: z.array(z.enum(TEMPLATE_SLOTS)).min(1, '请至少选择一个要提取的配置片段'),
  namePrefix: z.string().trim().max(60).optional(),
});

const CreateRuleSetSchema = z.object({
  name: z.string().trim().min(1, '请填写节点筛选名称').max(100),
  description: z.string().trim().max(300).default(''),
  sourceIds: z.array(z.string()).default([]),
  config: NodeRuleConfigSchema.default(() => createEmptyNodeRule()),
});

// 更新 schema 严禁由带 .default() 的创建 schema 调用 .partial() 派生，
// 否则 Zod 会用默认值覆盖未提交的字段（静默清空已有配置）。
const UpdateRuleSetSchema = z.object({
  name: z.string().trim().min(1, '请填写节点筛选名称').max(100).optional(),
  description: z.string().trim().max(300).optional(),
  sourceIds: z.array(z.string()).optional(),
  config: NodeRuleConfigSchema.optional(),
});

const CreateTemplateSchema = z.object({
  name: z.string().trim().min(1, '请填写模板名称').max(100),
  slot: z.enum(TEMPLATE_SLOTS),
  description: z.string().trim().max(300).default(''),
  content: z.string().min(1, '模板 YAML 内容不能为空'),
});

const UpdateTemplateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(300).optional(),
  content: z.string().min(1).optional(),
});

const CreateProfileSchema = z.object({
  name: z.string().trim().min(1, '请填写订阅名称').max(100),
  description: z.string().trim().max(300).default(''),
  enabled: z.boolean().default(true),
  filename: ProfileFilenameSchema.default('mihomo.yaml'),
  updateIntervalHours: z.number().int().min(1).max(168).default(24),
  stalePolicy: z.enum(STALE_POLICIES).default('stale-with-header'),
  templates: ProfileTemplatesMapSchema.default({}),
});

const UpdateProfileSchema = z.object({
  name: z.string().trim().min(1, '请填写订阅名称').max(100).optional(),
  description: z.string().trim().max(300).optional(),
  enabled: z.boolean().optional(),
  filename: ProfileFilenameSchema.optional(),
  updateIntervalHours: z.number().int().min(1).max(168).optional(),
  stalePolicy: z.enum(STALE_POLICIES).optional(),
  templates: ProfileTemplatesMapSchema.optional(),
});

async function readJsonBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new AppError(400, '请求体不是有效 JSON');
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    throw new AppError(400, first ? `${first.path.join('.') || '参数'}：${first.message}` : '参数校验失败');
  }
  return result.data;
}

function isPrivateOrLoopbackIpv4(a: number, b: number): boolean {
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    a === 0
  );
}

function parseIpv6Hextets(addr: string): number[] | null {
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fillCount = 8 - left.length - right.length;
  if ((halves.length === 1 && fillCount !== 0) || (halves.length === 2 && fillCount < 0)) {
    return null;
  }
  const parts = [...left, ...Array<string>(fillCount).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const values = parts.map((p) => Number.parseInt(p, 16));
  return values.every((v) => Number.isFinite(v) && v >= 0 && v <= 0xffff) ? values : null;
}

/** 零配置判定连接对端是否来自回环或私网（如本机/容器网络内的 Caddy/Nginx 反代） */
export function isPrivateOrLoopbackIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase();
  const normalized = trimmed.includes(':') ? (trimmed.split('%')[0] ?? '') : trimmed;
  const family = isIP(normalized);
  if (family === 4) {
    const octets = normalized.split('.').map((part) => Number.parseInt(part, 10));
    return isPrivateOrLoopbackIpv4(octets[0]!, octets[1]!);
  }
  if (family !== 6) return false;

  // 解包 IPv4-mapped IPv6（如 ::ffff:127.0.0.1），防止双栈监听绕过回环/公网判断
  if (normalized.startsWith('::ffff:')) {
    const tail = normalized.slice(7);
    if (isIP(tail) === 4) {
      return isPrivateOrLoopbackIp(tail);
    }
  }

  const hextets = parseIpv6Hextets(normalized);
  if (!hextets) return false;
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return isPrivateOrLoopbackIpv4(hextets[6]! >> 8, hextets[6]! & 0xff);
  }
  const allZero = hextets.every((v) => v === 0);
  const isLoopback = hextets.slice(0, 7).every((v) => v === 0) && hextets[7] === 1;
  const isUniqueLocal = (hextets[0]! & 0xfe00) === 0xfc00;
  const isLinkLocal = (hextets[0]! & 0xffc0) === 0xfe80;
  return allZero || isLoopback || isUniqueLocal || isLinkLocal;
}

function getPeerIp(c: Context): string | undefined {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const addr = env?.incoming?.socket?.remoteAddress;
  return typeof addr === 'string' && addr.trim() ? addr.trim() : undefined;
}

/** 仅当直连对端位于私网/回环时采信 X-Forwarded-For 最右侧合法 IP，防止公网直连或左侧伪造绕过限流 */
export function getClientIp(c: Context): string {
  const peerIp = getPeerIp(c);
  if (peerIp && isPrivateOrLoopbackIp(peerIp)) {
    const xff = c.req.header('x-forwarded-for');
    if (xff) {
      const parts = xff.split(',');
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        const candidate = parts[i]!.trim();
        if (candidate && isIP(candidate) !== 0) {
          return candidate;
        }
      }
    }
  }
  return peerIp ?? 'unknown';
}

function isSecureRequest(c: Context): boolean {
  const peerIp = getPeerIp(c);
  // 存在公网直连 peerIp 时忽略 X-Forwarded-Proto；私网反代或合成单测（无 peerIp）才读取该头
  if (!peerIp || isPrivateOrLoopbackIp(peerIp)) {
    const proto = c.req.header('x-forwarded-proto');
    if (proto?.split(',')[0]?.trim().toLowerCase() === 'https') return true;
  }
  return c.req.url.startsWith('https://');
}

function setSessionCookie(c: Context, sessionSecret: string): void {
  setCookie(c, SESSION_COOKIE_NAME, createSessionCookieValue(sessionSecret), {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
    secure: isSecureRequest(c),
  });
}

function formatContentDisposition(filename: string): string {
  const cleaned = filename.replace(/[\x00-\x1f\x7f"\\/;]/g, '_').trim() || 'mihomo.yaml';
  const asciiFallback = cleaned.replace(/[^\x20-\x7E]/g, '_') || 'mihomo.yaml';
  const encoded = encodeURIComponent(cleaned);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function mimeTypeForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
  };
  return map[ext] ?? 'application/octet-stream';
}

export function createApp(options: AppOptions): Hono {
  const { store, staticDir, fetchImpl = fetch } = options;
  const subPath = normalizeSubPath(options.subPath);
  const loginRateLimiter = new LoginRateLimiter();
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof ScryptBusyError) {
      c.header('Retry-After', '1');
      return c.json({ error: err.message }, 429);
    }
    if (err instanceof AppError) {
      return c.json(
        err.details !== undefined
          ? { error: err.message, details: err.details }
          : { error: err.message },
        err.status as ContentfulStatusCode,
      );
    }
    console.error('[mihomo-sub] unhandled error:', err);
    return c.json({ error: '服务器内部错误' }, 500);
  });

  // 全局基础安全响应头：避免 MIME 嗅探、点击劫持以及订阅 Token 经 Referer 外泄
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
  });

  // 管理接口禁止代理或浏览器缓存敏感配置与鉴权状态
  app.use('/api/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  // 必须在所有 /api/* 路由之前挂接单一分级 bodyLimit，避免默认 1 MB 误伤大 YAML 上传
  app.use('/api/*', (c, next) => {
    const { maxBytes, label } = bodyLimitForPath(c.req.path);
    return bodyLimit({
      maxSize: maxBytes,
      onError: (ctx) => ctx.json({ error: `请求体过大，超过上限（${label}）` }, 413),
    })(c, next);
  });

  // 健康检查接口（供 Docker HEALTHCHECK 使用，不暴露任何敏感信息）
  app.get('/api/health', (c) => c.json({ ok: true }));

  // ---- Auth ----
  app.get('/api/auth/status', (c) => {
    const auth = store.getAuth();
    if (!auth) {
      return c.json({ needsSetup: true, authenticated: false });
    }
    const token = getCookie(c, SESSION_COOKIE_NAME);
    return c.json({
      needsSetup: false,
      authenticated: verifySessionCookieValue(token, auth.sessionSecret),
    });
  });

  app.post('/api/auth/setup', async (c) => {
    if (store.getAuth()) {
      throw new AppError(403, '管理员密码已初始化，禁止重复设置');
    }
    const { password } = await readJsonBody(c, PasswordInputSchema);
    const auth = await createAuthData(password);
    // 在串行队列内二次核验未初始化状态，阻止并发 setup 覆盖首个管理员密码
    await store.initializeAuthIfUnset(auth);
    setSessionCookie(c, auth.sessionSecret);
    return c.json({ ok: true });
  });

  app.post('/api/auth/login', async (c) => {
    const clientIp = getClientIp(c);
    // 在读取请求体与执行 scrypt 之前优先限流，降低公网暴力破解与 CPU/内存放大风险
    const rateCheck = loginRateLimiter.check(clientIp);
    if (!rateCheck.allowed) {
      c.header('Retry-After', String(rateCheck.retryAfterSeconds ?? 1));
      return c.json({ error: '登录失败次数过多，请稍后再试' }, 429);
    }
    const auth = store.getAuth();
    if (!auth) {
      throw new AppError(409, '尚未初始化管理员密码');
    }
    const { password } = await readJsonBody(c, PasswordInputSchema);
    const valid = await verifyAdminPassword(password, auth.passwordHash);
    if (!valid) {
      loginRateLimiter.recordFailure(clientIp);
      throw new AppError(401, '密码错误');
    }
    // 密码校验异步期间若并发改密轮换了密钥，拒绝签发基于旧密钥的会话
    if (store.getAuth()?.sessionSecret !== auth.sessionSecret) {
      throw new AppError(401, '会话已变更，请重新登录');
    }
    loginRateLimiter.reset(clientIp);
    setSessionCookie(c, auth.sessionSecret);
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', async (c) => {
    const auth = store.getAuth();
    const cookieVal = getCookie(c, SESSION_COOKIE_NAME);
    // 仅在持有有效会话时轮换密钥，防止匿名请求强制踢下线管理员
    if (auth && verifySessionCookieValue(cookieVal, auth.sessionSecret)) {
      await store.rotateSessionSecret(generateSessionSecret());
    }
    deleteCookie(c, SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      secure: isSecureRequest(c),
    });
    return c.json({ ok: true });
  });

  // 管理 API 鉴权守卫（公开健康检查与登录/初始化接口已在上方注册，/sub/:token 亦独立于此处）
  app.use('/api/*', async (c, next) => {
    const auth = store.getAuth();
    if (!auth) {
      return c.json({ error: '尚未初始化管理员密码', needsSetup: true }, 401);
    }
    const cookieVal = getCookie(c, SESSION_COOKIE_NAME);
    if (!verifySessionCookieValue(cookieVal, auth.sessionSecret)) {
      return c.json({ error: '未登录或会话已过期' }, 401);
    }
    return next();
  });

  app.post('/api/auth/password', async (c) => {
    const body = await readJsonBody(c, ChangePasswordSchema);
    // 已登录会话（1 天有效期）允许直接重设密码，并轮换 sessionSecret 强制吊销所有旧会话
    const nextAuth = await createAuthData(body.newPassword);
    await store.saveAuth(nextAuth);
    setSessionCookie(c, nextAuth.sessionSecret);
    return c.json({ ok: true });
  });

  // ---- Sources ----
  app.get('/api/sources', async (c) => {
    const sources = store.listSources();
    const refIndex = await store.buildProfileReferenceIndex();
    const items = sources.map((s) => ({
      ...s,
      referencedBy: [
        ...store.getReferencingRuleSetsForSource(s.id).map((r) => ({ id: r.id, name: `筛选：${r.name}` })),
        ...(refIndex.sources.get(s.id) ?? []).map((p) => ({ id: p.id, name: p.name })),
      ],
    }));
    return c.json({ items });
  });

  app.post('/api/sources', async (c) => {
    const body = await readJsonBody(c, CreateSourceSchema);
    const now = new Date().toISOString();
    const id = generateId('src');

    if (body.type === 'local') {
      let extracted;
      try {
        extracted = extractMihomoSections(parseYamlObject(body.rawYaml));
      } catch (err) {
        throw new AppError(400, err instanceof Error ? err.message : String(err));
      }
      const created = await store.createSource(
        {
          id,
          name: body.name,
          type: 'local',
          fetchTimeoutSeconds: DEFAULT_FETCH_TIMEOUT_SECONDS,
          refreshIntervalMinutes: 0,
          enabled: body.enabled,
          proxyCount: extracted.proxies.length,
          version: 1,
          lastSuccessAt: now,
          hasTemplateCandidate: Object.keys(extracted.sections).length > 0,
          detectedSlots: Object.keys(extracted.sections) as TemplateSlot[],
          createdAt: now,
          updatedAt: now,
        },
        body.rawYaml,
      );
      return c.json({ item: created, detectedSlots: Object.keys(extracted.sections) }, 201);
    }

    validateRemoteUrl(body.url);
    const created = await store.createSource({
      id,
      name: body.name,
      type: 'remote',
      url: body.url,
      userAgent: body.userAgent?.trim() || DEFAULT_USER_AGENT,
      fetchTimeoutSeconds: body.fetchTimeoutSeconds ?? DEFAULT_FETCH_TIMEOUT_SECONDS,
      refreshIntervalMinutes: body.refreshIntervalMinutes ?? DEFAULT_REFRESH_INTERVAL_MINUTES,
      enabled: body.enabled,
      proxyCount: 0,
      version: 1,
      hasTemplateCandidate: false,
      detectedSlots: [],
      createdAt: now,
      updatedAt: now,
    });

    if (body.fetchNow) {
      const fetchResult = await refreshRemoteSource(store, id, fetchImpl);
      return c.json(
        { item: fetchResult.source, fetchOk: fetchResult.ok, fetchError: fetchResult.error },
        201,
      );
    }
    return c.json({ item: created }, 201);
  });

  app.get('/api/sources/:id', async (c) => {
    const id = c.req.param('id');
    const source = store.getSource(id);
    if (!source) throw new AppError(404, `订阅源不存在：${id}`);

    const includeParam = c.req.query('include')?.trim();
    let wantsProxies = true;
    let wantsSlots = true;
    let wantsRaw = true;
    if (includeParam) {
      const requested = new Set(
        includeParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
      for (const token of requested) {
        if (token !== 'proxies' && token !== 'slots' && token !== 'raw') {
          throw new AppError(400, `不支持的 include 参数：${token}`);
        }
      }
      wantsProxies = requested.has('proxies');
      wantsSlots = requested.has('slots');
      wantsRaw = requested.has('raw');
    }

    const payload: {
      item: typeof source;
      proxies?: unknown[];
      detectedSlots?: TemplateSlot[];
      rawYaml?: string | null;
    } = { item: source };

    if (wantsProxies || wantsSlots) {
      const parsed = await store.getSourceParsed(id);
      if (wantsProxies) payload.proxies = parsed?.proxies ?? [];
      if (wantsSlots) payload.detectedSlots = parsed ? (Object.keys(parsed.sections) as TemplateSlot[]) : [];
    }
    if (wantsRaw) {
      payload.rawYaml = source.type === 'local' ? await store.getSourceRawYaml(id) : null;
    }
    return sendMaybeGzip(c, TEXT_ENCODER.encode(JSON.stringify(payload)), {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  });

  app.put('/api/sources/:id', async (c) => {
    const id = c.req.param('id');
    const current = store.getSource(id);
    if (!current) throw new AppError(404, `订阅源不存在：${id}`);
    const body = await readJsonBody(c, UpdateSourceSchema);

    let nextRawYaml: string | undefined;
    let extractedProxyCount = current.proxyCount;
    let hasTemplateCandidate = current.hasTemplateCandidate;
    let detectedSlots = current.detectedSlots;

    if (body.rawYaml !== undefined) {
      if (current.type !== 'local') {
        throw new AppError(400, '远程订阅源不支持直接覆盖 YAML，请点击刷新拉取');
      }
      try {
        const extracted = extractMihomoSections(parseYamlObject(body.rawYaml));
        extractedProxyCount = extracted.proxies.length;
        detectedSlots = Object.keys(extracted.sections) as TemplateSlot[];
        hasTemplateCandidate = detectedSlots.length > 0;
        nextRawYaml = body.rawYaml;
      } catch (err) {
        throw new AppError(400, err instanceof Error ? err.message : String(err));
      }
    }

    if (body.url !== undefined) {
      validateRemoteUrl(body.url);
    }

    const resolveNextFields = (prev: typeof current) => {
      const nextName = body.name ?? prev.name;
      const nextUrl = body.url ?? prev.url;
      const nextUserAgent =
        body.userAgent !== undefined ? body.userAgent.trim() || DEFAULT_USER_AGENT : prev.userAgent;
      const nextTimeout = body.fetchTimeoutSeconds ?? prev.fetchTimeoutSeconds;
      const nextInterval = body.refreshIntervalMinutes ?? prev.refreshIntervalMinutes;
      const nextEnabled = body.enabled ?? prev.enabled;
      const hasChanges =
        nextRawYaml !== undefined ||
        nextName !== prev.name ||
        nextUrl !== prev.url ||
        nextUserAgent !== prev.userAgent ||
        nextTimeout !== prev.fetchTimeoutSeconds ||
        nextInterval !== prev.refreshIntervalMinutes ||
        nextEnabled !== prev.enabled;
      return {
        nextName,
        nextUrl,
        nextUserAgent,
        nextTimeout,
        nextInterval,
        nextEnabled,
        hasChanges,
        urlChanged: prev.type === 'remote' && body.url !== undefined && body.url !== prev.url,
      };
    };

    const updated = await store.updateSource(
      id,
      (prev) => {
        // 在串行写队列内基于最新 prev 合并部分更新字段，避免并发 PUT 互相回写旧值
        const f = resolveNextFields(prev);
        return {
          ...prev,
          name: f.nextName,
          url: f.nextUrl,
          userAgent: f.nextUserAgent,
          fetchTimeoutSeconds: f.nextTimeout,
          refreshIntervalMinutes: f.nextInterval,
          enabled: f.nextEnabled,
          proxyCount: f.urlChanged ? 0 : nextRawYaml !== undefined ? extractedProxyCount : prev.proxyCount,
          hasTemplateCandidate: f.urlChanged
            ? false
            : nextRawYaml !== undefined
              ? hasTemplateCandidate
              : prev.hasTemplateCandidate,
          detectedSlots: f.urlChanged
            ? []
            : nextRawYaml !== undefined
              ? detectedSlots
              : prev.detectedSlots,
          lastFetchedAt: f.urlChanged ? undefined : prev.lastFetchedAt,
          lastError: f.urlChanged ? undefined : prev.lastError,
          userInfo: f.urlChanged ? undefined : prev.userInfo,
          lastSuccessAt: f.urlChanged
            ? undefined
            : nextRawYaml !== undefined
              ? new Date().toISOString()
              : prev.lastSuccessAt,
          version: prev.version + 1,
          updatedAt: new Date().toISOString(),
        };
      },
      nextRawYaml,
      {
        shouldCommit: (prev) => resolveNextFields(prev).hasChanges,
        clearCache: (prev, next) => prev.type === 'remote' && next.url !== prev.url,
      },
    );
    return c.json({ item: updated });
  });

  app.delete('/api/sources/:id', async (c) => {
    await store.deleteSource(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.post('/api/sources/:id/refresh', async (c) => {
    const result = await refreshRemoteSource(store, c.req.param('id'), fetchImpl);
    return c.json({ item: result.source, ok: result.ok, error: result.error });
  });

  app.post('/api/sources/:id/extract-templates', async (c) => {
    const id = c.req.param('id');
    const source = store.getSource(id);
    if (!source) throw new AppError(404, `订阅源不存在：${id}`);
    const body = await readJsonBody(c, ExtractTemplatesSchema);
    const parsed = await store.getSourceParsed(id);
    if (!parsed) throw new AppError(400, '该订阅源尚无可用 YAML 缓存');

    // 先去重并预校验全部请求槽位，避免部分成功留下半残模板
    const uniqueSlots = Array.from(new Set(body.slots)) as TemplateSlot[];
    const prepared: Array<{ slot: TemplateSlot; content: string }> = [];
    for (const slot of uniqueSlots) {
      const section = parsed.sections[slot];
      if (section === undefined || section === null) {
        throw new AppError(400, `该 YAML 中不存在槽位：${slot}`);
      }
      const content = stringifyYaml(section);
      try {
        validateTemplateSlotYaml(slot, content);
      } catch (err) {
        throw new AppError(
          400,
          `槽位 ${slot} 校验失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      prepared.push({ slot, content });
    }

    const created = [];
    const now = new Date().toISOString();
    const prefix = body.namePrefix || source.name;

    for (const item of prepared) {
      const tpl = await store.createTemplate(
        {
          id: generateId('tpl'),
          name: `${prefix} - ${item.slot}`,
          slot: item.slot,
          description: `提取自订阅源「${source.name}」`,
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
        item.content,
      );
      created.push(tpl);
    }

    return c.json({ items: created }, 201);
  });

  // ---- RuleSets ----
  app.get('/api/rulesets', async (c) => {
    const ruleSets = store.listRuleSets();
    const refIndex = await store.buildProfileReferenceIndex();
    const items = await Promise.all(
      ruleSets.map(async (r) => ({
        ...r,
        proxyCount: await store.getRuleSetProxyCount(r),
        referencedBy: (refIndex.ruleSets.get(r.id) ?? []).map((p) => ({ id: p.id, name: p.name })),
      })),
    );
    return c.json({ items });
  });

  app.post('/api/rulesets', async (c) => {
    const body = await readJsonBody(c, CreateRuleSetSchema);
    const now = new Date().toISOString();
    const item = await store.createRuleSet({
      id: generateId('rs'),
      name: body.name,
      description: body.description,
      sourceIds: body.sourceIds,
      config: body.config,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    return c.json({ item }, 201);
  });

  app.put('/api/rulesets/:id', async (c) => {
    const body = await readJsonBody(c, UpdateRuleSetSchema);
    const item = await store.updateRuleSet(c.req.param('id'), (prev) => ({
      ...prev,
      name: body.name ?? prev.name,
      description: body.description ?? prev.description,
      sourceIds: body.sourceIds ?? prev.sourceIds,
      config: body.config ?? prev.config,
      version: prev.version + 1,
      updatedAt: new Date().toISOString(),
    }));
    return c.json({ item });
  });

  app.delete('/api/rulesets/:id', async (c) => {
    await store.deleteRuleSet(c.req.param('id'));
    return c.json({ ok: true });
  });

  // ---- Templates ----
  app.get('/api/templates', async (c) => {
    const list = await store.listTemplatesWithContent();
    const items = list.map((t) => ({
      ...t,
      referencedBy: store.getReferencingProfilesForTemplate(t.id).map((p) => ({ id: p.id, name: p.name })),
    }));
    return c.json({ items });
  });

  app.get('/api/templates/:id', async (c) => {
    const item = await store.getTemplate(c.req.param('id'));
    if (!item) throw new AppError(404, '模板片段不存在');
    return c.json({ item });
  });

  app.post('/api/templates', async (c) => {
    const body = await readJsonBody(c, CreateTemplateSchema);
    try {
      validateTemplateSlotYaml(body.slot, body.content);
    } catch (err) {
      throw new AppError(400, err instanceof Error ? err.message : String(err));
    }
    const now = new Date().toISOString();
    const item = await store.createTemplate(
      {
        id: generateId('tpl'),
        name: body.name,
        slot: body.slot,
        description: body.description,
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
      body.content,
    );
    return c.json({ item }, 201);
  });

  app.put('/api/templates/:id', async (c) => {
    const id = c.req.param('id');
    const existing = await store.getTemplate(id);
    if (!existing) throw new AppError(404, '模板片段不存在');
    const body = await readJsonBody(c, UpdateTemplateSchema);
    if (body.content !== undefined) {
      try {
        validateTemplateSlotYaml(existing.slot, body.content);
      } catch (err) {
        throw new AppError(400, err instanceof Error ? err.message : String(err));
      }
    }
    const item = await store.updateTemplate(
      id,
      (prev) => ({
        ...prev,
        name: body.name ?? prev.name,
        description: body.description ?? prev.description,
        version: prev.version + 1,
        updatedAt: new Date().toISOString(),
      }),
      body.content,
    );
    return c.json({ item });
  });

  app.delete('/api/templates/:id', async (c) => {
    await store.deleteTemplate(c.req.param('id'));
    return c.json({ ok: true });
  });

  const getActiveSubPath = (): string => {
    const saved = store.getSettings().subPath;
    if (!saved) return subPath;
    try {
      return normalizeSubPath(saved);
    } catch {
      return subPath;
    }
  };

  // ---- Settings ----
  app.get('/api/settings', (c) => {
    return c.json({ subPath: getActiveSubPath() });
  });

  app.put('/api/settings', async (c) => {
    const body = await readJsonBody(
      c,
      z.object({ subPath: z.string().trim().min(1, '请填写订阅路径') }),
    );
    let normalized: string;
    try {
      normalized = normalizeSubPath(body.subPath);
    } catch (err) {
      throw new AppError(400, err instanceof Error ? err.message : String(err));
    }
    await store.saveSettings({ ...store.getSettings(), subPath: normalized });
    return c.json({ subPath: normalized });
  });

  // ---- Profiles ----
  app.get('/api/profiles', (c) => {
    return c.json({ items: store.listProfiles(), subPath: getActiveSubPath() });
  });

  app.post('/api/profiles', async (c) => {
    const body = await readJsonBody(c, CreateProfileSchema);
    const now = new Date().toISOString();
    const profile: Profile = {
      id: generateId('prof'),
      name: body.name,
      description: body.description,
      token: generateSubscriptionToken(),
      enabled: body.enabled,
      filename: body.filename,
      updateIntervalHours: body.updateIntervalHours,
      stalePolicy: body.stalePolicy,
      templates: body.templates,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    const item = await store.createProfile(profile);
    return c.json({ item }, 201);
  });

  app.put('/api/profiles/:id', async (c) => {
    const body = await readJsonBody(c, UpdateProfileSchema);
    const item = await store.updateProfile(c.req.param('id'), (prev) => ({
      ...prev,
      name: body.name ?? prev.name,
      description: body.description ?? prev.description,
      enabled: body.enabled ?? prev.enabled,
      filename: body.filename ?? prev.filename,
      updateIntervalHours: body.updateIntervalHours ?? prev.updateIntervalHours,
      stalePolicy: body.stalePolicy ?? prev.stalePolicy,
      templates: body.templates ?? prev.templates,
      version: prev.version + 1,
      updatedAt: new Date().toISOString(),
    }));
    return c.json({ item });
  });

  app.delete('/api/profiles/:id', async (c) => {
    await store.deleteProfile(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.post('/api/profiles/:id/rotate-token', async (c) => {
    const item = await store.updateProfile(c.req.param('id'), (prev) => ({
      ...prev,
      token: generateSubscriptionToken(),
      version: prev.version + 1,
      updatedAt: new Date().toISOString(),
    }));
    return c.json({ item });
  });

  app.get('/api/profiles/:id/preview', async (c) => {
    const profile = store.getProfile(c.req.param('id'));
    if (!profile) throw new AppError(404, '订阅链接不存在');
    const evaluation = await store.evaluateProfile(profile);
    return c.json({
      profileId: profile.id,
      yaml: evaluation.composed.yaml,
      hasErrors: evaluation.composed.hasErrors,
      issues: evaluation.composed.issues,
      stats: evaluation.pipeline.stats,
      // 订阅链接仅关注最终下发的保留节点，剔除明细留在「节点筛选」页查看
      items: evaluation.pipeline.items
        .filter((i) => i.status === 'kept')
        .map(({ proxy: _proxy, ...rest }) => rest),
      staleSources: evaluation.staleSources.map((s) => ({
        id: s.id,
        name: s.name,
        lastError: s.lastError,
        lastSuccessAt: s.lastSuccessAt,
      })),
      cacheHit: evaluation.cacheHit,
    });
  });

  // ---- Backup ----
  app.get('/api/backup', async () => {
    const yamlText = await store.exportBackupYaml({ resolvedSubPath: getActiveSubPath() });
    const stamp = new Date().toISOString().slice(0, 10);
    return new Response(yamlText, {
      status: 200,
      headers: {
        'Content-Type': 'text/yaml; charset=utf-8',
        'Content-Disposition': formatContentDisposition(`mihomo-sub-backup-${stamp}.yaml`),
        'Cache-Control': 'no-store',
      },
    });
  });

  app.post('/api/backup', async (c) => {
    const body = await readJsonBody(c, z.object({ yaml: z.string().min(1) }));
    await store.importBackupYaml(body.yaml, {
      validateSettings: (settings) => {
        if (settings.subPath !== undefined) {
          normalizeSubPath(settings.subPath);
        }
      },
    });
    return c.json({ ok: true });
  });

  // ---- 独立订阅下发与静态前端托管（支持后台动态修改 subPath 即时生效） ----
  const handleSubscriptionRequest = async (c: Context, incomingToken: string): Promise<Response> => {
    const profiles = store.listProfiles();
    let matched: Profile | null = null;
    // 遍历常量时间比对，避免通过响应时延枚举有效 Token
    for (const p of profiles) {
      if (constantTimeEquals(incomingToken, p.token)) {
        matched = p;
      }
    }
    if (!matched || !matched.enabled) {
      return c.text('Not Found', 404);
    }

    const evaluation = await store.evaluateProfile(matched);
    if (evaluation.staleSources.length > 0 && matched.stalePolicy === 'fail') {
      const names = evaluation.staleSources.map((s) => `${s.name}(${s.lastError})`).join('; ');
      console.warn(`[mihomo-sub] 订阅下发失败（profile=${matched.id}）：上游刷新失败：${names}`);
      return c.text('上游订阅刷新失败，请检查管理台状态', 502);
    }
    if (evaluation.composed.hasErrors) {
      const errors = evaluation.composed.issues
        .filter((i) => i.level === 'error')
        .map((i) => `- ${i.message}`)
        .join('\n');
      console.warn(`[mihomo-sub] 订阅下发失败（profile=${matched.id}）：配置存在错误：\n${errors}`);
      return c.text('订阅配置存在错误，请在管理台查看详情', 422);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'text/yaml; charset=utf-8',
      'Content-Disposition': formatContentDisposition(matched.filename),
      'Profile-Update-Interval': String(matched.updateIntervalHours),
      'Cache-Control': 'no-store',
      'X-Mihomo-Sub-Cache': evaluation.cacheHit ? 'hit' : 'miss',
    };
    if (evaluation.singleSourceUserInfo) {
      headers['Subscription-Userinfo'] = evaluation.singleSourceUserInfo;
    }
    if (evaluation.staleSources.length > 0) {
      headers['X-Mihomo-Sub-Stale'] = evaluation.staleSources.map((s) => s.id).join(',');
    }

    return new Response(evaluation.composed.yaml, { status: 200, headers });
  };

  const resolvedStaticRoot = staticDir ? path.resolve(staticDir) : null;
  const gzipCache = new Map<string, { mtimeMs: number; raw: Uint8Array<ArrayBuffer>; gz: Uint8Array<ArrayBuffer> }>();

  app.get('*', async (c) => {
    const reqPath = c.req.path;
    const activeSubPath = getActiveSubPath();
    if (reqPath.startsWith(`${activeSubPath}/`)) {
      const token = reqPath.slice(activeSubPath.length + 1);
      if (token && !token.includes('/')) {
        return handleSubscriptionRequest(c, token);
      }
      return c.text('Not Found', 404);
    }
    if (reqPath.startsWith('/api/')) {
      return c.text('Not Found', 404);
    }
    if (!resolvedStaticRoot) {
      return c.text('Not Found', 404);
    }

    const relativePath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const candidate = path.resolve(resolvedStaticRoot, relativePath);
    if (candidate !== resolvedStaticRoot && !candidate.startsWith(resolvedStaticRoot + path.sep)) {
      return c.text('Forbidden', 403);
    }

    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        const ext = path.extname(candidate).toLowerCase();
        // Vite 产出的 /assets/* 带内容哈希可长效强缓存；入口 HTML 保持协商缓存便于即时发版
        const cacheControl = reqPath.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';
        const baseHeaders: Record<string, string> = {
          'Content-Type': mimeTypeForFile(candidate),
          'Cache-Control': cacheControl,
        };

        if (COMPRESSIBLE_EXTS.has(ext) && info.size >= GZIP_MIN_BYTES) {
          let entry = gzipCache.get(candidate);
          if (!entry || entry.mtimeMs !== info.mtimeMs) {
            const raw = new Uint8Array(await readFile(candidate)) as Uint8Array<ArrayBuffer>;
            entry = { mtimeMs: info.mtimeMs, raw, gz: gzipBytes(raw) };
            gzipCache.set(candidate, entry);
          }
          if (acceptsGzip(c)) {
            return new Response(entry.gz, {
              status: 200,
              headers: {
                ...baseHeaders,
                'Content-Encoding': 'gzip',
                Vary: 'Accept-Encoding',
              },
            });
          }
          return new Response(entry.raw, { status: 200, headers: baseHeaders });
        }

        const buf = await readFile(candidate);
        return new Response(buf, { status: 200, headers: baseHeaders });
      }
    } catch {
      // 文件不存在时仅对无扩展名的前端路由回退到 index.html
    }

    // 根路径 relativePath 为 index.html（含扩展名），需放行到下方统一返回「Web UI not built yet」提示
    if (reqPath !== '/' && (path.extname(relativePath) || reqPath.includes('/', 1))) {
      return c.text('Not Found', 404);
    }

    try {
      const indexBuf = new Uint8Array(await readFile(path.join(resolvedStaticRoot, 'index.html'))) as Uint8Array<ArrayBuffer>;
      return sendMaybeGzip(c, indexBuf, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
    } catch {
      return c.text('Web UI not built yet. Run `npm run build` or `bun run build`.', 404);
    }
  });

  return app;
}
