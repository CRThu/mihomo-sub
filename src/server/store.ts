import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  collectProxyGroupMacroTargets,
  evaluateProfileSnapshot,
  resolveProxyGroupMacroRefs,
  type ComposeResult,
  type TemplateSnippetInput,
} from '../shared/compose.ts';
import {
  runFilterListPreview,
  type PipelineResult,
} from '../shared/pipeline.ts';
import {
  DEFAULT_SUB_PATH,
  ProfileSchema,
  RuleSetSchema,
  SourceMetaSchema,
  TEMPLATE_SLOTS,
  TemplateMetaSchema,
  type Profile,
  type ProxyObject,
  type RuleSet,
  type SourceMeta,
  type TemplateMeta,
  type TemplateSlot,
  type TemplateWithContent,
} from '../shared/schema.ts';
import {
  extractMihomoSections,
  parseYamlObject,
  stringifyYaml,
  validateTemplateSlotYaml,
  type ExtractedMihomoConfig,
} from '../shared/yaml.ts';

export const AuthDataSchema = z.object({
  passwordHash: z.string().min(1),
  sessionSecret: z.string().min(32),
  updatedAt: z.string(),
});
export type AuthData = z.infer<typeof AuthDataSchema>;

const SettingsSchema = z.object({
  subPath: z.string().min(1).optional(),
});
export type AppSettings = z.infer<typeof SettingsSchema>;

const BackupSchema = z.object({
  formatVersion: z.literal(1),
  exportedAt: z.string(),
  settings: SettingsSchema.optional(),
  sources: z.array(SourceMetaSchema),
  sourceCaches: z.record(z.string(), z.string()),
  ruleSets: z.array(RuleSetSchema),
  templates: z.array(
    TemplateMetaSchema.extend({
      content: z.string(),
    }),
  ),
  profiles: z.array(ProfileSchema),
});
export type BackupPayload = z.infer<typeof BackupSchema>;

const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export class AppError extends Error {
  readonly status: number;
  readonly details?: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function assertSafeId(id: string, label: string): void {
  if (!SAFE_ID_PATTERN.test(id)) {
    throw new AppError(400, `${label} ID 非法：${id}`);
  }
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  // 限制数据目录与文件仅属主可读写，防止同宿主机其他账户读取 auth.yaml 与订阅 Token
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    await rename(tempPath, filePath);
  } catch (err) {
    // 清理残留临时文件，避免写入异常留下脏状态
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function readFileIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export interface ProfileEvaluation {
  fingerprint: string;
  pipeline: PipelineResult;
  composed: ComposeResult;
  staleSources: SourceMeta[];
  singleSourceUserInfo?: string;
  cacheHit: boolean;
}

/**
 * 纯 YAML 文件存储层：
 * - 单一挂载目录 /data 下管理 auth / sources / cache / rulesets / templates / profiles
 * - 所有写操作通过进程内队列串行化 + 原子 rename，防止并发覆盖与半写损坏
 * - 内存按版本指纹缓存解析后的源节点与拼装结果
 */
export class YamlStore {
  readonly dataDir: string;
  private readonly cacheDir: string;
  private readonly templatesDir: string;

  private auth: AuthData | null = null;
  private settings: AppSettings = {};
  private sources: SourceMeta[] = [];
  private ruleSets: RuleSet[] = [];
  private templates: TemplateMeta[] = [];
  private profiles: Profile[] = [];

  private sourceParsedCache = new Map<string, { version: number; parsed: ExtractedMihomoConfig }>();
  private templateContentCache = new Map<string, { version: number; content: string }>();
  private ruleSetCountCache = new Map<string, { fingerprint: string; count: number }>();
  private profileOutputCache = new Map<
    string,
    {
      fingerprint: string;
      pipeline: PipelineResult;
      composed: ComposeResult;
      staleSources: SourceMeta[];
      singleSourceUserInfo?: string;
    }
  >();

  private writeChain: Promise<unknown> = Promise.resolve();
  // 单调递增版本号，防止异步评估跨越写操作后把陈旧结果写回缓存
  private revision = 0;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.cacheDir = path.join(this.dataDir, 'cache');
    this.templatesDir = path.join(this.dataDir, 'templates');
  }

  private filePath(name: string): string {
    return path.join(this.dataDir, name);
  }

  private sourceCachePath(id: string): string {
    assertSafeId(id, '来源');
    return path.join(this.cacheDir, `${id}.yaml`);
  }

  private templateContentPath(id: string): string {
    assertSafeId(id, '模板');
    return path.join(this.templatesDir, `${id}.yaml`);
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.catch(() => {});
    return next;
  }

  /** 等待当前已入队的全部串行写操作完成（供进程优雅退出时排空） */
  async flushWrites(): Promise<void> {
    await this.writeChain;
  }

  async init(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    await mkdir(this.templatesDir, { recursive: true, mode: 0o700 });

    // 仅 ENOENT 视作首次启动；已存在的 0 字节或纯空白文件视为损坏，禁止静默重置鉴权或清空数据
    const authRaw = await readFileIfExists(this.filePath('auth.yaml'));
    if (authRaw !== null) {
      if (!authRaw.trim()) {
        throw new Error('auth.yaml 文件为空，疑似损坏，已拒绝重置管理员凭证');
      }
      this.auth = AuthDataSchema.parse(parseYamlObject(authRaw));
    } else {
      this.auth = null;
    }

    const settingsRaw = await readFileIfExists(this.filePath('settings.yaml'));
    if (settingsRaw !== null) {
      if (!settingsRaw.trim()) {
        throw new Error('settings.yaml 文件为空，疑似损坏');
      }
      this.settings = SettingsSchema.parse(parseYamlObject(settingsRaw));
    } else {
      this.settings = {};
    }

    this.sources = await this.loadYamlList('sources.yaml', SourceMetaSchema);
    this.ruleSets = await this.loadYamlList('rulesets.yaml', RuleSetSchema);
    this.templates = await this.loadYamlList('templates.yaml', TemplateMetaSchema);
    this.profiles = await this.loadYamlList('profiles.yaml', ProfileSchema);
  }

  private async loadYamlList<T>(filename: string, schema: z.ZodType<T>): Promise<T[]> {
    const raw = await readFileIfExists(this.filePath(filename));
    if (raw === null) return [];
    if (!raw.trim()) {
      throw new Error(`${filename} 文件为空，疑似损坏`);
    }
    const parsed = parseYamlObject(raw);
    const items = parsed.items;
    if (!Array.isArray(items)) {
      throw new Error(`${filename} 缺少有效的 items 数组`);
    }
    return items.map((entry, idx) => {
      const result = schema.safeParse(entry);
      if (!result.success) {
        throw new Error(`${filename}[${idx}] 校验失败：${result.error.issues[0]?.message ?? '格式非法'}`);
      }
      return result.data;
    });
  }

  private async saveYamlList(filename: string, items: unknown[]): Promise<void> {
    await atomicWriteFile(this.filePath(filename), stringifyYaml({ items }));
  }

  // 先落盘内容文件再提交索引；若索引写入失败则回滚旧内容，避免磁盘索引与内容失配
  private async writeFileThenCommit(
    targetPath: string,
    content: string,
    commitIndex: () => Promise<void>,
  ): Promise<void> {
    const previous = await readFileIfExists(targetPath);
    await atomicWriteFile(targetPath, content);
    try {
      await commitIndex();
    } catch (err) {
      if (previous === null) {
        await rm(targetPath, { force: true }).catch(() => {});
      } else {
        await atomicWriteFile(targetPath, previous).catch(() => {});
      }
      throw err;
    }
  }

  // ---- Settings ----
  getSettings(): AppSettings {
    return structuredClone(this.settings);
  }

  async saveSettings(next: AppSettings): Promise<AppSettings> {
    const validated = SettingsSchema.parse(next);
    return this.runSerialized(async () => {
      await atomicWriteFile(this.filePath('settings.yaml'), stringifyYaml(validated));
      this.settings = validated;
      this.revision += 1;
      return structuredClone(validated);
    });
  }

  // ---- Auth ----
  getAuth(): AuthData | null {
    return this.auth;
  }

  /** 在串行写队列内原子初始化管理员凭证，防止并发 setup 请求互相覆盖 */
  async initializeAuthIfUnset(auth: AuthData): Promise<void> {
    await this.runSerialized(async () => {
      if (this.auth) {
        throw new AppError(403, '管理员密码已初始化，禁止重复设置');
      }
      await atomicWriteFile(this.filePath('auth.yaml'), stringifyYaml(auth));
      this.auth = auth;
    });
  }

  async saveAuth(auth: AuthData): Promise<void> {
    await this.runSerialized(async () => {
      await atomicWriteFile(this.filePath('auth.yaml'), stringifyYaml(auth));
      this.auth = auth;
    });
  }

  /** 在串行写队列内先落盘新会话密钥再更新内存，使旧 Cookie 立即失效且失败时不污染内存 */
  async rotateSessionSecret(newSecret: string): Promise<boolean> {
    return this.runSerialized(async () => {
      if (!this.auth) {
        return false;
      }
      const nextAuth = AuthDataSchema.parse({
        passwordHash: this.auth.passwordHash,
        sessionSecret: newSecret,
        updatedAt: new Date().toISOString(),
      });
      await atomicWriteFile(this.filePath('auth.yaml'), stringifyYaml(nextAuth));
      this.auth = nextAuth;
      return true;
    });
  }

  // ---- Sources ----
  listSources(): SourceMeta[] {
    return structuredClone(this.sources);
  }

  getSource(id: string): SourceMeta | undefined {
    const found = this.sources.find((s) => s.id === id);
    return found ? structuredClone(found) : undefined;
  }

  async getSourceRawYaml(id: string): Promise<string | null> {
    return readFileIfExists(this.sourceCachePath(id));
  }

  private async deleteSourceCacheUnlocked(sourceId: string): Promise<void> {
    await rm(this.sourceCachePath(sourceId), { force: true });
    this.sourceParsedCache.delete(sourceId);
    this.ruleSetCountCache.clear();
    this.profileOutputCache.clear();
  }

  /** 删除指定来源磁盘缓存并使解析/计数/输出缓存失效（如远程源更换 URL 后防止旧节点残留） */
  async clearSourceCache(sourceId: string): Promise<void> {
    this.sourceCachePath(sourceId);
    await this.runSerialized(async () => {
      await this.deleteSourceCacheUnlocked(sourceId);
      this.revision += 1;
    });
  }

  async getSourceParsed(id: string): Promise<ExtractedMihomoConfig | null> {
    const meta = this.sources.find((s) => s.id === id);
    if (!meta) return null;
    const cached = this.sourceParsedCache.get(id);
    if (cached && cached.version === meta.version) {
      return cached.parsed;
    }
    const raw = await readFileIfExists(this.sourceCachePath(id));
    if (!raw) return null;
    const parsed = extractMihomoSections(parseYamlObject(raw));
    this.sourceParsedCache.set(id, { version: meta.version, parsed });
    return parsed;
  }

  async createSource(meta: SourceMeta, rawYaml?: string): Promise<SourceMeta> {
    const validated = SourceMetaSchema.parse(meta);
    assertSafeId(validated.id, '来源');
    return this.runSerialized(async () => {
      const nextSources = [...this.sources, validated];
      const commitIndex = () => this.saveYamlList('sources.yaml', nextSources);
      if (rawYaml !== undefined) {
        await this.writeFileThenCommit(this.sourceCachePath(validated.id), rawYaml, commitIndex);
      } else {
        await commitIndex();
      }
      this.sources = nextSources;
      this.revision += 1;
      this.sourceParsedCache.delete(validated.id);
      this.ruleSetCountCache.clear();
      return structuredClone(validated);
    });
  }

  async updateSource(
    id: string,
    updater: (current: SourceMeta) => SourceMeta,
    newRawYaml?: string,
    options?: {
      shouldCommit?: (current: SourceMeta) => boolean;
      clearCache?: (prev: SourceMeta, next: SourceMeta) => boolean;
    },
  ): Promise<SourceMeta> {
    return this.runSerialized(async () => {
      const idx = this.sources.findIndex((s) => s.id === id);
      if (idx === -1) {
        throw new AppError(404, `订阅源不存在：${id}`);
      }
      const current = this.sources[idx]!;
      // 在串行写队列内校验前置条件，确保并发改配置后不会写入过期拉取结果
      if (options?.shouldCommit && !options.shouldCommit(structuredClone(current))) {
        return structuredClone(current);
      }
      const next = SourceMetaSchema.parse(updater(structuredClone(current)));
      const nextSources = this.sources.slice();
      nextSources[idx] = next;
      const commitIndex = () => this.saveYamlList('sources.yaml', nextSources);
      if (newRawYaml !== undefined) {
        await this.writeFileThenCommit(this.sourceCachePath(id), newRawYaml, commitIndex);
      } else {
        await commitIndex();
      }
      // 在同一串行锁内先删旧缓存再发布新元数据，避免并发读看到新 URL 与旧缓存共存
      if (options?.clearCache?.(structuredClone(current), structuredClone(next))) {
        await this.deleteSourceCacheUnlocked(id);
      }
      this.sources = nextSources;
      this.revision += 1;
      this.sourceParsedCache.delete(id);
      this.ruleSetCountCache.clear();
      this.profileOutputCache.clear();
      return structuredClone(next);
    });
  }

  private async resolveProfileSourceRefs(profile: Profile): Promise<{
    directSourceIds: string[];
    ruleSetIds: string[];
    ambiguousFilterTargets: string[];
    ambiguousSourceTargets: string[];
  }> {
    const pgIds = profile.templates['proxy-groups'] ?? [];
    if (pgIds.length === 0) {
      return {
        directSourceIds: [],
        ruleSetIds: [],
        ambiguousFilterTargets: [],
        ambiguousSourceTargets: [],
      };
    }
    const pgTemplates: TemplateSnippetInput[] = [];
    for (const tid of pgIds) {
      const meta = this.templates.find((t) => t.id === tid);
      if (!meta) continue;
      pgTemplates.push({ name: meta.name, content: await this.readTemplateContent(meta) });
    }
    const targets = collectProxyGroupMacroTargets(pgTemplates);
    const resolved = resolveProxyGroupMacroRefs(targets, this.ruleSets, this.sources);
    return {
      directSourceIds: resolved.sourceIds,
      ruleSetIds: resolved.ruleSetIds,
      ambiguousFilterTargets: resolved.ambiguousFilterTargets,
      ambiguousSourceTargets: resolved.ambiguousSourceTargets,
    };
  }

  /**
   * 单次遍历所有订阅链接并解析各自 proxy-groups 模板引用，避免列表接口按源/筛选重复解析 N×M 次。
   * 同层重名歧义时将所有同名候选项都计入引用，与单条删除保护保持一致。
   */
  async buildProfileReferenceIndex(): Promise<{
    sources: Map<string, Profile[]>;
    ruleSets: Map<string, Profile[]>;
  }> {
    const sourceRefs = new Map<string, Profile[]>();
    const ruleSetRefs = new Map<string, Profile[]>();

    const sourcesByName = new Map<string, string[]>();
    for (const s of this.sources) {
      const ids = sourcesByName.get(s.name);
      if (ids) ids.push(s.id);
      else sourcesByName.set(s.name, [s.id]);
    }

    const ruleSetsByName = new Map<string, string[]>();
    for (const r of this.ruleSets) {
      const ids = ruleSetsByName.get(r.name);
      if (ids) ids.push(r.id);
      else ruleSetsByName.set(r.name, [r.id]);
    }

    // 外层按 this.profiles 顺序只遍历每个订阅一次，仅需比对队尾即可去重（如同时命中直接 ID 与歧义名）
    const pushUnique = (map: Map<string, Profile[]>, id: string, profile: Profile) => {
      const list = map.get(id);
      if (!list) {
        map.set(id, [profile]);
      } else if (list[list.length - 1] !== profile) {
        list.push(profile);
      }
    };

    for (const p of this.profiles) {
      const resolved = await this.resolveProfileSourceRefs(p);
      for (const sid of resolved.directSourceIds) {
        pushUnique(sourceRefs, sid, p);
      }
      for (const name of resolved.ambiguousSourceTargets) {
        for (const sid of sourcesByName.get(name) ?? []) {
          pushUnique(sourceRefs, sid, p);
        }
      }
      for (const rid of resolved.ruleSetIds) {
        pushUnique(ruleSetRefs, rid, p);
      }
      for (const name of resolved.ambiguousFilterTargets) {
        for (const rid of ruleSetsByName.get(name) ?? []) {
          pushUnique(ruleSetRefs, rid, p);
        }
      }
    }

    return { sources: sourceRefs, ruleSets: ruleSetRefs };
  }

  async getReferencingProfilesForSource(sourceId: string): Promise<Profile[]> {
    const index = await this.buildProfileReferenceIndex();
    return index.sources.get(sourceId) ?? [];
  }

  getReferencingRuleSetsForSource(sourceId: string): RuleSet[] {
    return this.ruleSets.filter((r) => r.sourceIds.includes(sourceId));
  }

  async deleteSource(id: string): Promise<void> {
    return this.runSerialized(async () => {
      const idx = this.sources.findIndex((s) => s.id === id);
      if (idx === -1) {
        throw new AppError(404, `订阅源不存在：${id}`);
      }
      const profileRefs = await this.getReferencingProfilesForSource(id);
      const filterRefs = this.getReferencingRuleSetsForSource(id);
      if (profileRefs.length > 0 || filterRefs.length > 0) {
        const labels = [
          ...filterRefs.map((r) => `节点筛选「${r.name}」`),
          ...profileRefs.map((p) => `订阅链接「${p.name}」`),
        ];
        throw new AppError(
          409,
          `订阅源仍被以下配置引用，请先解除引用再删除：${labels.join('、')}`,
          {
            referencedBy: [
              ...filterRefs.map((r) => ({ id: r.id, name: `筛选：${r.name}` })),
              ...profileRefs.map((p) => ({ id: p.id, name: p.name })),
            ],
          },
        );
      }
      const nextSources = this.sources.filter((_, i) => i !== idx);
      await this.saveYamlList('sources.yaml', nextSources);
      this.sources = nextSources;
      this.revision += 1;
      this.sourceParsedCache.delete(id);
      this.ruleSetCountCache.clear();
      this.profileOutputCache.clear();
      await rm(this.sourceCachePath(id), { force: true });
    });
  }

  // ---- RuleSets (节点筛选列表) ----
  listRuleSets(): RuleSet[] {
    return structuredClone(this.ruleSets);
  }

  getRuleSet(id: string): RuleSet | undefined {
    const found = this.ruleSets.find((r) => r.id === id);
    return found ? structuredClone(found) : undefined;
  }

  /** 计算筛选列表当前产出的保留节点数，按筛选与来源版本指纹缓存 */
  async getRuleSetProxyCount(ruleSet: RuleSet): Promise<number> {
    const startRev = this.revision;
    const boundMetas = [...new Set(ruleSet.sourceIds)]
      .map((sid) => this.sources.find((s) => s.id === sid))
      .filter((s): s is SourceMeta => Boolean(s));
    const fingerprint = JSON.stringify([
      ruleSet.id,
      ruleSet.version,
      boundMetas.map((s) => [s.id, s.version, s.enabled]),
    ]);
    const cached = this.ruleSetCountCache.get(ruleSet.id);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.count;
    }

    const boundSources = [];
    for (const meta of boundMetas) {
      if (!meta.enabled) continue;
      const parsed = await this.getSourceParsed(meta.id);
      boundSources.push({
        id: meta.id,
        name: meta.name,
        proxies: parsed?.proxies ?? [],
      });
    }
    const result = runFilterListPreview({
      id: ruleSet.id,
      name: ruleSet.name,
      config: ruleSet.config,
      sources: boundSources,
    });
    if (this.revision === startRev) {
      this.ruleSetCountCache.set(ruleSet.id, { fingerprint, count: result.stats.kept });
    }
    return result.stats.kept;
  }

  private assertRuleSetSourcesExist(sourceIds: string[]): void {
    const sourceSet = new Set(this.sources.map((s) => s.id));
    for (const sid of sourceIds) {
      if (!sourceSet.has(sid)) {
        throw new AppError(400, `引用的订阅源不存在：${sid}`);
      }
    }
  }

  async createRuleSet(ruleSet: RuleSet): Promise<RuleSet> {
    const validated = RuleSetSchema.parse(ruleSet);
    assertSafeId(validated.id, '节点筛选');
    return this.runSerialized(async () => {
      this.assertRuleSetSourcesExist(validated.sourceIds);
      const nextRuleSets = [...this.ruleSets, validated];
      await this.saveYamlList('rulesets.yaml', nextRuleSets);
      this.ruleSets = nextRuleSets;
      this.revision += 1;
      return structuredClone(validated);
    });
  }

  async updateRuleSet(id: string, updater: (current: RuleSet) => RuleSet): Promise<RuleSet> {
    return this.runSerialized(async () => {
      const idx = this.ruleSets.findIndex((r) => r.id === id);
      if (idx === -1) {
        throw new AppError(404, `节点筛选不存在：${id}`);
      }
      const next = RuleSetSchema.parse(updater(structuredClone(this.ruleSets[idx]!)));
      this.assertRuleSetSourcesExist(next.sourceIds);
      const nextRuleSets = this.ruleSets.slice();
      nextRuleSets[idx] = next;
      await this.saveYamlList('rulesets.yaml', nextRuleSets);
      this.ruleSets = nextRuleSets;
      this.revision += 1;
      this.ruleSetCountCache.delete(id);
      this.profileOutputCache.clear();
      return structuredClone(next);
    });
  }

  async getReferencingProfilesForRuleSet(ruleSetId: string): Promise<Profile[]> {
    const index = await this.buildProfileReferenceIndex();
    return index.ruleSets.get(ruleSetId) ?? [];
  }

  async deleteRuleSet(id: string): Promise<void> {
    return this.runSerialized(async () => {
      const idx = this.ruleSets.findIndex((r) => r.id === id);
      if (idx === -1) {
        throw new AppError(404, `节点筛选不存在：${id}`);
      }
      const refs = await this.getReferencingProfilesForRuleSet(id);
      if (refs.length > 0) {
        throw new AppError(
          409,
          `节点筛选仍被以下订阅链接引用，请先解除引用再删除：${refs.map((p) => p.name).join('、')}`,
          { referencedBy: refs.map((p) => ({ id: p.id, name: p.name })) },
        );
      }
      const nextRuleSets = this.ruleSets.filter((_, i) => i !== idx);
      await this.saveYamlList('rulesets.yaml', nextRuleSets);
      this.ruleSets = nextRuleSets;
      this.revision += 1;
      this.ruleSetCountCache.delete(id);
      this.profileOutputCache.clear();
    });
  }

  // ---- Templates ----
  listTemplateMetas(): TemplateMeta[] {
    return structuredClone(this.templates);
  }

  async listTemplatesWithContent(): Promise<TemplateWithContent[]> {
    const result: TemplateWithContent[] = [];
    for (const meta of this.templates) {
      const content = await this.readTemplateContent(meta);
      result.push({ ...structuredClone(meta), content });
    }
    return result;
  }

  private async readTemplateContent(meta: TemplateMeta): Promise<string> {
    const cached = this.templateContentCache.get(meta.id);
    if (cached && cached.version === meta.version) {
      return cached.content;
    }
    const content = (await readFileIfExists(this.templateContentPath(meta.id))) ?? '';
    this.templateContentCache.set(meta.id, { version: meta.version, content });
    return content;
  }

  async getTemplate(id: string): Promise<TemplateWithContent | undefined> {
    const meta = this.templates.find((t) => t.id === id);
    if (!meta) return undefined;
    const content = await this.readTemplateContent(meta);
    return { ...structuredClone(meta), content };
  }

  async createTemplate(meta: TemplateMeta, content: string): Promise<TemplateWithContent> {
    const validated = TemplateMetaSchema.parse(meta);
    assertSafeId(validated.id, '模板');
    return this.runSerialized(async () => {
      const nextTemplates = [...this.templates, validated];
      await this.writeFileThenCommit(
        this.templateContentPath(validated.id),
        content,
        () => this.saveYamlList('templates.yaml', nextTemplates),
      );
      this.templates = nextTemplates;
      this.revision += 1;
      this.templateContentCache.set(validated.id, { version: validated.version, content });
      return { ...structuredClone(validated), content };
    });
  }

  async updateTemplate(
    id: string,
    updater: (current: TemplateMeta) => TemplateMeta,
    content?: string,
  ): Promise<TemplateWithContent> {
    return this.runSerialized(async () => {
      const idx = this.templates.findIndex((t) => t.id === id);
      if (idx === -1) {
        throw new AppError(404, `模板片段不存在：${id}`);
      }
      const next = TemplateMetaSchema.parse(updater(structuredClone(this.templates[idx]!)));
      const finalContent =
        content !== undefined ? content : await this.readTemplateContent(this.templates[idx]!);
      const nextTemplates = this.templates.slice();
      nextTemplates[idx] = next;
      const commitIndex = () => this.saveYamlList('templates.yaml', nextTemplates);
      if (content !== undefined) {
        await this.writeFileThenCommit(this.templateContentPath(id), content, commitIndex);
      } else {
        await commitIndex();
      }
      this.templates = nextTemplates;
      this.revision += 1;
      this.templateContentCache.set(id, { version: next.version, content: finalContent });
      this.profileOutputCache.clear();
      return { ...structuredClone(next), content: finalContent };
    });
  }

  getReferencingProfilesForTemplate(templateId: string): Profile[] {
    return this.profiles.filter((p) =>
      Object.values(p.templates).some((ids) => Array.isArray(ids) && ids.includes(templateId)),
    );
  }

  async deleteTemplate(id: string): Promise<void> {
    return this.runSerialized(async () => {
      const idx = this.templates.findIndex((t) => t.id === id);
      if (idx === -1) {
        throw new AppError(404, `模板片段不存在：${id}`);
      }
      const refs = this.getReferencingProfilesForTemplate(id);
      if (refs.length > 0) {
        throw new AppError(
          409,
          `模板片段仍被以下订阅链接引用，请先解除引用再删除：${refs.map((p) => p.name).join('、')}`,
          { referencedBy: refs.map((p) => ({ id: p.id, name: p.name })) },
        );
      }
      const nextTemplates = this.templates.filter((_, i) => i !== idx);
      await this.saveYamlList('templates.yaml', nextTemplates);
      this.templates = nextTemplates;
      this.revision += 1;
      this.templateContentCache.delete(id);
      this.profileOutputCache.clear();
      await rm(this.templateContentPath(id), { force: true });
    });
  }

  // ---- Profiles ----
  listProfiles(): Profile[] {
    return structuredClone(this.profiles);
  }

  getProfile(id: string): Profile | undefined {
    const found = this.profiles.find((p) => p.id === id);
    return found ? structuredClone(found) : undefined;
  }

  async createProfile(profile: Profile): Promise<Profile> {
    const validated = ProfileSchema.parse(profile);
    assertSafeId(validated.id, '订阅链接');
    return this.runSerialized(async () => {
      this.assertReferencesExist(validated);
      const nextProfiles = [...this.profiles, validated];
      await this.saveYamlList('profiles.yaml', nextProfiles);
      this.profiles = nextProfiles;
      this.revision += 1;
      return structuredClone(validated);
    });
  }

  async updateProfile(id: string, updater: (current: Profile) => Profile): Promise<Profile> {
    return this.runSerialized(async () => {
      const idx = this.profiles.findIndex((p) => p.id === id);
      if (idx === -1) {
        throw new AppError(404, `订阅链接不存在：${id}`);
      }
      const next = ProfileSchema.parse(updater(structuredClone(this.profiles[idx]!)));
      this.assertReferencesExist(next);
      const nextProfiles = this.profiles.slice();
      nextProfiles[idx] = next;
      await this.saveYamlList('profiles.yaml', nextProfiles);
      this.profiles = nextProfiles;
      this.revision += 1;
      this.profileOutputCache.delete(id);
      return structuredClone(next);
    });
  }

  async deleteProfile(id: string): Promise<void> {
    return this.runSerialized(async () => {
      const idx = this.profiles.findIndex((p) => p.id === id);
      if (idx === -1) {
        throw new AppError(404, `订阅链接不存在：${id}`);
      }
      const nextProfiles = this.profiles.filter((_, i) => i !== idx);
      await this.saveYamlList('profiles.yaml', nextProfiles);
      this.profiles = nextProfiles;
      this.revision += 1;
      this.profileOutputCache.delete(id);
    });
  }

  private assertReferencesExist(profile: Profile): void {
    for (const slot of TEMPLATE_SLOTS) {
      const tids = profile.templates[slot] ?? [];
      for (const tid of tids) {
        const tpl = this.templates.find((t) => t.id === tid);
        if (!tpl) {
          throw new AppError(400, `槽位 ${slot} 引用的模板片段不存在：${tid}`);
        }
        if (tpl.slot !== slot) {
          throw new AppError(400, `模板「${tpl.name}」类型为 ${tpl.slot}，不能绑定到槽位 ${slot}`);
        }
      }
    }
  }

  /**
   * 按引用的各层版本号计算指纹并缓存拼装结果。
   * 订阅源与筛选列表由选中的 proxy-groups 模板中 $FILTER: / $SOURCE: 动态推导。
   */
  async evaluateProfile(profile: Profile): Promise<ProfileEvaluation> {
    const startRev = this.revision;
    const referencedTemplates: Partial<Record<TemplateSlot, TemplateMeta[]>> = {};
    const templatesById: Record<string, TemplateSnippetInput> = {};
    for (const slot of TEMPLATE_SLOTS) {
      const tids = profile.templates[slot] ?? [];
      const metas = tids
        .map((tid) => this.templates.find((t) => t.id === tid))
        .filter((m): m is TemplateMeta => Boolean(m));
      if (metas.length > 0) referencedTemplates[slot] = metas;
    }

    for (const slot of TEMPLATE_SLOTS) {
      const metas = referencedTemplates[slot];
      if (!metas) continue;
      for (const meta of metas) {
        if (!templatesById[meta.id]) {
          templatesById[meta.id] = {
            name: meta.name,
            content: await this.readTemplateContent(meta),
          };
        }
      }
    }

    const pgTemplates = (referencedTemplates['proxy-groups'] ?? [])
      .map((meta) => templatesById[meta.id]!)
      .filter(Boolean);
    const targets = collectProxyGroupMacroTargets(pgTemplates);
    const {
      sourceIds: directSourceIds,
      ruleSetIds,
    } = resolveProxyGroupMacroRefs(targets, this.ruleSets, this.sources);

    const rawSourceMetas = directSourceIds
      .map((id) => this.sources.find((s) => s.id === id))
      .filter((s): s is SourceMeta => Boolean(s));

    const referencedRuleSets = ruleSetIds
      .map((id) => this.ruleSets.find((r) => r.id === id))
      .filter((r): r is RuleSet => Boolean(r));

    // 收集直接引用源与筛选列表间接引用的全部去重订阅源，用于指纹失效与按需预加载
    const allUsedSourceMap = new Map<string, SourceMeta>();
    for (const s of rawSourceMetas) allUsedSourceMap.set(s.id, s);
    for (const rs of referencedRuleSets) {
      for (const sid of new Set(rs.sourceIds)) {
        const meta = this.sources.find((s) => s.id === sid);
        if (meta) allUsedSourceMap.set(meta.id, meta);
      }
    }
    const allUsedSources = [...allUsedSourceMap.values()];

    const fingerprint = JSON.stringify({
      p: [profile.id, profile.version],
      s: allUsedSources.map((s) => [s.id, s.version, s.enabled, s.lastError ?? '', s.userInfo ?? '']),
      r: referencedRuleSets.map((r) => [r.id, r.version]),
      t: TEMPLATE_SLOTS.map((slot) => [
        slot,
        (referencedTemplates[slot] ?? []).map((meta) => [meta.id, meta.version]),
      ]),
    });

    const cached = this.profileOutputCache.get(profile.id);
    if (cached && cached.fingerprint === fingerprint) {
      return {
        fingerprint,
        pipeline: cached.pipeline,
        composed: cached.composed,
        staleSources: cached.staleSources,
        singleSourceUserInfo: cached.singleSourceUserInfo,
        cacheHit: true,
      };
    }

    const sourceProxiesById: Record<string, ProxyObject[]> = {};
    for (const source of allUsedSources) {
      if (!source.enabled) continue;
      const parsed = await this.getSourceParsed(source.id);
      sourceProxiesById[source.id] = parsed?.proxies ?? [];
    }

    const snapshot = evaluateProfileSnapshot({
      profile,
      sources: this.sources,
      ruleSets: this.ruleSets,
      templates: templatesById,
      sourceProxiesById,
    });

    if (this.revision === startRev) {
      this.profileOutputCache.set(profile.id, {
        fingerprint,
        pipeline: snapshot.pipeline,
        composed: snapshot.composed,
        staleSources: snapshot.staleSources,
        singleSourceUserInfo: snapshot.singleSourceUserInfo,
      });
    }

    return {
      fingerprint,
      pipeline: snapshot.pipeline,
      composed: snapshot.composed,
      staleSources: snapshot.staleSources,
      singleSourceUserInfo: snapshot.singleSourceUserInfo,
      cacheHit: false,
    };
  }

  // ---- Backup (不含 auth.yaml，避免导出密码哈希与会话密钥) ----
  async exportBackupYaml(options?: { resolvedSubPath?: string }): Promise<string> {
    const sourceCaches: Record<string, string> = {};
    for (const source of this.sources) {
      const raw = await readFileIfExists(this.sourceCachePath(source.id));
      if (raw !== null) {
        sourceCaches[source.id] = raw;
      }
    }
    const templates = await this.listTemplatesWithContent();
    // 始终显式写入当前生效的 subPath（含环境变量兜底），确保跨实例恢复结果可预期
    const settings: AppSettings = {
      ...structuredClone(this.settings),
      subPath: options?.resolvedSubPath ?? this.settings.subPath ?? DEFAULT_SUB_PATH,
    };
    const payload: BackupPayload = {
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      settings,
      sources: this.listSources(),
      sourceCaches,
      ruleSets: this.listRuleSets(),
      templates,
      profiles: this.listProfiles(),
    };
    return stringifyYaml(payload);
  }

  async importBackupYaml(
    yamlText: string,
    options?: { validateSettings?: (settings: AppSettings) => void },
  ): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      parsed = parseYamlObject(yamlText);
    } catch (err) {
      throw new AppError(400, `备份 YAML 解析失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const validatedResult = BackupSchema.safeParse(parsed);
    if (!validatedResult.success) {
      throw new AppError(
        400,
        `备份格式校验失败：${validatedResult.error.issues[0]?.message ?? '结构不匹配'}`,
      );
    }
    const backup = validatedResult.data;

    // 校验所有 ID、唯一性（忽略大小写兼容 Windows 文件名）、引用完整性与 YAML 可解析性后再落盘
    const assertUniqueIds = (ids: string[], label: string) => {
      const seen = new Set<string>();
      for (const id of ids) {
        const lower = id.toLowerCase();
        if (seen.has(lower)) {
          throw new AppError(400, `备份中存在重复${label} ID：${id}`);
        }
        seen.add(lower);
      }
    };

    for (const s of backup.sources) assertSafeId(s.id, '来源');
    for (const k of Object.keys(backup.sourceCaches)) assertSafeId(k, '来源缓存');
    for (const r of backup.ruleSets) assertSafeId(r.id, '节点筛选');
    for (const t of backup.templates) assertSafeId(t.id, '模板');
    for (const p of backup.profiles) assertSafeId(p.id, '订阅链接');

    assertUniqueIds(backup.sources.map((s) => s.id), '来源');
    assertUniqueIds(Object.keys(backup.sourceCaches), '来源缓存');
    assertUniqueIds(backup.ruleSets.map((r) => r.id), '节点筛选');
    assertUniqueIds(backup.templates.map((t) => t.id), '模板');
    assertUniqueIds(backup.profiles.map((p) => p.id), '订阅链接');

    const seenTokens = new Set<string>();
    for (const p of backup.profiles) {
      if (seenTokens.has(p.token)) {
        throw new AppError(400, `备份中存在重复订阅 Token：${p.name}`);
      }
      seenTokens.add(p.token);
    }

    // 缺省 settings 或 subPath 时统一补齐为默认 /sub，避免恢复旧备份后残留目标实例原有的自定义路径
    const nextSettings: AppSettings = {
      ...backup.settings,
      subPath: backup.settings?.subPath ?? DEFAULT_SUB_PATH,
    };
    if (options?.validateSettings) {
      try {
        options.validateSettings(nextSettings);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(
          400,
          `备份设置校验失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const sourceIdSet = new Set(backup.sources.map((s) => s.id));
    for (const [sid, raw] of Object.entries(backup.sourceCaches)) {
      if (!sourceIdSet.has(sid)) {
        throw new AppError(400, `备份来源缓存引用了不存在的订阅源：${sid}`);
      }
      try {
        extractMihomoSections(parseYamlObject(raw));
      } catch (err) {
        throw new AppError(
          400,
          `备份来源缓存「${sid}」YAML 校验失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 本地源没有上游 URL 可重新拉取，缺失缓存会导致节点静默为空，导入阶段直接拒绝
    for (const source of backup.sources) {
      if (
        source.type === 'local' &&
        !Object.prototype.hasOwnProperty.call(backup.sourceCaches, source.id)
      ) {
        throw new AppError(
          400,
          `备份本地订阅源「${source.name}」缺少对应的 YAML 缓存：${source.id}`,
        );
      }
    }

    for (const rs of backup.ruleSets) {
      for (const sid of rs.sourceIds) {
        if (!sourceIdSet.has(sid)) {
          throw new AppError(400, `备份节点筛选「${rs.name}」引用了不存在的订阅源：${sid}`);
        }
      }
    }

    const templateById = new Map<string, (typeof backup.templates)[number]>();
    for (const tpl of backup.templates) {
      try {
        validateTemplateSlotYaml(tpl.slot, tpl.content);
      } catch (err) {
        throw new AppError(
          400,
          `备份模板「${tpl.name}」YAML 校验失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      templateById.set(tpl.id, tpl);
    }

    for (const p of backup.profiles) {
      for (const slot of TEMPLATE_SLOTS) {
        for (const tid of p.templates[slot] ?? []) {
          const tpl = templateById.get(tid);
          if (!tpl) {
            throw new AppError(400, `备份订阅链接「${p.name}」槽位 ${slot} 引用了不存在的模板：${tid}`);
          }
          if (tpl.slot !== slot) {
            throw new AppError(
              400,
              `备份订阅链接「${p.name}」模板「${tpl.name}」类型为 ${tpl.slot}，不能绑定到槽位 ${slot}`,
            );
          }
        }
      }
    }

    const nextTemplateMetas: TemplateMeta[] = backup.templates.map(({ content: _content, ...meta }) => meta);

    await this.runSerialized(async () => {
      // 两阶段落盘：先暂存全部新文件（不删旧文件），再依次替换内容与索引，全部成功后再清理孤儿旧文件
      const nonce = crypto.randomUUID().slice(0, 8);
      const writes: Array<{ target: string; content: string; temp: string }> = [
        ...Object.entries(backup.sourceCaches).map(([sid, raw]) => {
          const target = this.sourceCachePath(sid);
          return { target, content: raw, temp: `${target}.${nonce}.restore.tmp` };
        }),
        ...backup.templates.map((tpl) => {
          const target = this.templateContentPath(tpl.id);
          return { target, content: tpl.content, temp: `${target}.${nonce}.restore.tmp` };
        }),
        {
          target: this.filePath('sources.yaml'),
          content: stringifyYaml({ items: backup.sources }),
          temp: `${this.filePath('sources.yaml')}.${nonce}.restore.tmp`,
        },
        {
          target: this.filePath('rulesets.yaml'),
          content: stringifyYaml({ items: backup.ruleSets }),
          temp: `${this.filePath('rulesets.yaml')}.${nonce}.restore.tmp`,
        },
        {
          target: this.filePath('templates.yaml'),
          content: stringifyYaml({ items: nextTemplateMetas }),
          temp: `${this.filePath('templates.yaml')}.${nonce}.restore.tmp`,
        },
        {
          target: this.filePath('profiles.yaml'),
          content: stringifyYaml({ items: backup.profiles }),
          temp: `${this.filePath('profiles.yaml')}.${nonce}.restore.tmp`,
        },
        {
          target: this.filePath('settings.yaml'),
          content: stringifyYaml(nextSettings),
          temp: `${this.filePath('settings.yaml')}.${nonce}.restore.tmp`,
        },
      ];

      const stagedTemps: string[] = [];
      const committed: Array<{ target: string; previous: string | null }> = [];
      try {
        for (const w of writes) {
          await mkdir(path.dirname(w.target), { recursive: true, mode: 0o700 });
          await writeFile(w.temp, w.content, { encoding: 'utf8', mode: 0o600 });
          stagedTemps.push(w.temp);
        }
        for (const w of writes) {
          const previous = await readFileIfExists(w.target);
          await rename(w.temp, w.target);
          committed.push({ target: w.target, previous });
        }
      } catch (err) {
        // 任一步骤失败时回滚已替换目标并清理暂存文件，保护现有磁盘状态
        for (const entry of committed.reverse()) {
          if (entry.previous === null) {
            await rm(entry.target, { force: true }).catch(() => {});
          } else {
            await atomicWriteFile(entry.target, entry.previous).catch(() => {});
          }
        }
        throw err;
      } finally {
        for (const temp of stagedTemps) {
          await rm(temp, { force: true }).catch(() => {});
        }
      }

      // 忽略大小写判断孤儿文件，避免 Windows 下旧 ID 与新 ID 仅大小写不同时误删新文件
      const nextCacheIdsLower = new Set(Object.keys(backup.sourceCaches).map((id) => id.toLowerCase()));
      const nextTemplateIdsLower = new Set(backup.templates.map((t) => t.id.toLowerCase()));
      for (const oldSource of this.sources) {
        if (!nextCacheIdsLower.has(oldSource.id.toLowerCase())) {
          await rm(this.sourceCachePath(oldSource.id), { force: true });
        }
      }
      for (const oldTpl of this.templates) {
        if (!nextTemplateIdsLower.has(oldTpl.id.toLowerCase())) {
          await rm(this.templateContentPath(oldTpl.id), { force: true });
        }
      }

      this.sources = backup.sources;
      this.ruleSets = backup.ruleSets;
      this.templates = nextTemplateMetas;
      this.profiles = backup.profiles;
      this.settings = nextSettings;
      this.revision += 1;
      this.sourceParsedCache.clear();
      this.templateContentCache.clear();
      this.ruleSetCountCache.clear();
      this.profileOutputCache.clear();
    });
  }
}
