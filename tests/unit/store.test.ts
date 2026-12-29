import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError, YamlStore, generateId } from '../../src/server/store.ts';
import {
  createEmptyNodeRule,
  type Profile,
  type RuleSet,
  type SourceMeta,
  type TemplateMeta,
} from '../../src/shared/schema.ts';
import { stringifyYaml } from '../../src/shared/yaml.ts';

const NOW = '2026-12-28T06:00:00.000Z';

const SOURCE_YAML_HK = `
mixed-port: 7890
proxies:
  - name: 香港 01
    type: ss
    server: hk1.example.com
    port: 8388
  - name: 剩余流量：10GB
    type: ss
    server: info.example.com
    port: 8388
`;

const SOURCE_YAML_JP = `
proxies:
  - name: 日本 01
    type: vless
    server: jp1.example.com
    port: 443
`;

function makeSource(overrides: Partial<SourceMeta> & { id: string; name: string }): SourceMeta {
  return {
    type: 'local',
    fetchTimeoutSeconds: 15,
    refreshIntervalMinutes: 0,
    enabled: true,
    proxyCount: 0,
    version: 1,
    hasTemplateCandidate: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeRuleSet(overrides: Partial<RuleSet> & { id: string; name: string }): RuleSet {
  return {
    description: '',
    sourceIds: [],
    config: createEmptyNodeRule(),
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeTemplate(
  overrides: Partial<TemplateMeta> & { id: string; name: string; slot: TemplateMeta['slot'] },
): TemplateMeta {
  return {
    description: '',
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeProfile(overrides: Partial<Profile> & { id: string; name: string }): Profile {
  return {
    description: '',
    token: 'tok_0123456789abcdef',
    enabled: true,
    filename: 'mihomo.yaml',
    updateIntervalHours: 24,
    stalePolicy: 'stale-with-header',
    templates: {},
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

async function listTmpFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listTmpFiles(full)));
    } else if (entry.name.endsWith('.tmp')) {
      results.push(full);
    }
  }
  return results;
}

describe('YamlStore 纯 YAML 存储层', () => {
  let tempDir = '';
  let store: YamlStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-store-'));
    store = new YamlStore(tempDir);
    await store.init();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test('generateId 生成带前缀的唯一短 ID', () => {
    const a = generateId('src');
    const b = generateId('src');
    expect(a).toMatch(/^src_[0-9a-f]{12}$/);
    expect(b).toMatch(/^src_[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
  });

  test('init 兼容空目录、拒绝损坏 YAML 与非法列表结构', async () => {
    expect(store.getAuth()).toBeNull();
    expect(store.getSettings()).toEqual({});
    expect(store.listSources()).toEqual([]);
    expect(store.listRuleSets()).toEqual([]);
    expect(store.listTemplateMetas()).toEqual([]);
    expect(store.listProfiles()).toEqual([]);

    // 缺少 items 数组
    const noItemsDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-noitems-'));
    try {
      await writeFile(path.join(noItemsDir, 'sources.yaml'), 'foo: bar\n', 'utf8');
      const s = new YamlStore(noItemsDir);
      await expect(s.init()).rejects.toThrow('sources.yaml 缺少有效的 items 数组');
    } finally {
      await rm(noItemsDir, { recursive: true, force: true });
    }

    // 列表元素 schema 校验失败
    const badItemDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-baditem-'));
    try {
      await writeFile(
        path.join(badItemDir, 'sources.yaml'),
        stringifyYaml({ items: [{ id: 'src_bad' }] }),
        'utf8',
      );
      const s = new YamlStore(badItemDir);
      await expect(s.init()).rejects.toThrow('sources.yaml[0] 校验失败');
    } finally {
      await rm(badItemDir, { recursive: true, force: true });
    }

    // 损坏 auth.yaml / settings.yaml / 语法错误
    const corruptDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-corrupt-'));
    try {
      await mkdir(corruptDir, { recursive: true });
      await writeFile(path.join(corruptDir, 'auth.yaml'), 'passwordHash: ""\nsessionSecret: short\nupdatedAt: x\n', 'utf8');
      await expect(new YamlStore(corruptDir).init()).rejects.toThrow();

      await rm(path.join(corruptDir, 'auth.yaml'));
      await writeFile(path.join(corruptDir, 'settings.yaml'), 'subPath: ""\n', 'utf8');
      await expect(new YamlStore(corruptDir).init()).rejects.toThrow();

      await rm(path.join(corruptDir, 'settings.yaml'));
      await writeFile(path.join(corruptDir, 'profiles.yaml'), 'items: [unclosed', 'utf8');
      await expect(new YamlStore(corruptDir).init()).rejects.toThrow('YAML 解析失败');
    } finally {
      await rm(corruptDir, { recursive: true, force: true });
    }
  });

  test('settings 与 auth 原子持久化且返回深拷贝防止外部原地污染', async () => {
    const saved = await store.saveSettings({ subPath: 'custom-sub' });
    saved.subPath = 'mutated';
    expect(store.getSettings()).toEqual({ subPath: 'custom-sub' });

    const auth = {
      passwordHash: 'scrypt$salt$hash',
      sessionSecret: 'a'.repeat(32),
      updatedAt: NOW,
    };
    await store.saveAuth(auth);
    expect(store.getAuth()).toEqual(auth);
    expect(await listTmpFiles(tempDir)).toEqual([]);

    const reloaded = new YamlStore(tempDir);
    await reloaded.init();
    expect(reloaded.getSettings()).toEqual({ subPath: 'custom-sub' });
    expect(reloaded.getAuth()).toEqual(auth);
  });

  test('来源 CRUD、版本缓存失效、rawYaml/parsed 读取与非法 ID 拦截', async () => {
    await expect(store.getSourceRawYaml('../escape')).rejects.toMatchObject({ status: 400 });
    await expect(store.createSource(makeSource({ id: 'bad/id', name: '坏' }))).rejects.toBeInstanceOf(AppError);

    expect(store.getSource('src_missing')).toBeUndefined();
    expect(await store.getSourceParsed('src_missing')).toBeNull();
    expect(await store.getSourceRawYaml('src_missing')).toBeNull();

    // 无缓存文件的来源
    await store.createSource(makeSource({ id: 'src_empty', name: '空源' }));
    expect(await store.getSourceRawYaml('src_empty')).toBeNull();
    expect(await store.getSourceParsed('src_empty')).toBeNull();

    const created = await store.createSource(
      makeSource({ id: 'src_hk', name: '香港源', proxyCount: 2 }),
      SOURCE_YAML_HK,
    );
    created.name = 'mutated';
    expect(store.getSource('src_hk')?.name).toBe('香港源');
    expect(store.listSources().map((s) => s.id)).toEqual(['src_empty', 'src_hk']);
    expect(await store.getSourceRawYaml('src_hk')).toBe(SOURCE_YAML_HK);

    const parsedV1 = await store.getSourceParsed('src_hk');
    const parsedV1Again = await store.getSourceParsed('src_hk');
    expect(parsedV1?.proxies).toHaveLength(2);
    // 同版本命中内存缓存（同一解析引用）
    expect(parsedV1Again).toBe(parsedV1);

    // 更新版本与原始 YAML 后缓存失效
    await store.updateSource(
      'src_hk',
      (prev) => ({ ...prev, name: '香港新源', proxyCount: 1, version: prev.version + 1 }),
      SOURCE_YAML_JP,
    );
    const parsedV2 = await store.getSourceParsed('src_hk');
    expect(parsedV2).not.toBe(parsedV1);
    expect(parsedV2?.proxies.map((p) => p.name)).toEqual(['日本 01']);

    // 仅更新元数据（不传入 newRawYaml）保留现有缓存文件
    await store.updateSource('src_hk', (prev) => ({ ...prev, enabled: false, version: prev.version + 1 }));
    expect(await store.getSourceRawYaml('src_hk')).toBe(SOURCE_YAML_JP);

    await expect(store.updateSource('src_missing', (s) => s)).rejects.toMatchObject({ status: 404 });
    await expect(store.deleteSource('src_missing')).rejects.toMatchObject({ status: 404 });

    await store.deleteSource('src_hk');
    expect(store.getSource('src_hk')).toBeUndefined();
    expect(await store.getSourceRawYaml('src_hk')).toBeNull();
    expect(await listTmpFiles(tempDir)).toEqual([]);
  });

  test('筛选列表、模板与订阅链接 CRUD、跨层引用校验、409 删除保护与不存在 ID 报错', async () => {
    await store.createSource(makeSource({ id: 'src_hk', name: '港湾' }), SOURCE_YAML_HK);
    await store.createSource(makeSource({ id: 'src_off', name: '禁用源', enabled: false }), SOURCE_YAML_JP);

    // RuleSet 校验非法 ID 与不存在 sourceId
    await expect(store.createRuleSet(makeRuleSet({ id: 'bad id', name: '坏' }))).rejects.toMatchObject({ status: 400 });
    await expect(
      store.createRuleSet(makeRuleSet({ id: 'rs_bad', name: '坏绑定', sourceIds: ['src_nonexistent'] })),
    ).rejects.toMatchObject({ status: 400 });

    const rule = createEmptyNodeRule();
    rule.exclude = ['剩余流量'];
    const rs = await store.createRuleSet(
      makeRuleSet({
        id: 'rs_hk',
        name: '港湾筛选',
        sourceIds: ['src_hk', 'src_off'],
        config: rule,
      }),
    );
    expect(store.getRuleSet('rs_missing')).toBeUndefined();
    expect(store.getRuleSet('rs_hk')?.name).toBe('港湾筛选');
    expect(store.listRuleSets()).toHaveLength(1);
    // 禁用源在统计时被安全跳过；同指纹命中缓存
    expect(await store.getRuleSetProxyCount(rs)).toBe(1);
    expect(await store.getRuleSetProxyCount(rs)).toBe(1);

    // 启用源但无缓存文件时按空节点处理
    await store.createSource(makeSource({ id: 'src_nocache_rs', name: '无缓存源' }));
    const rsNoCache = await store.createRuleSet(
      makeRuleSet({
        id: 'rs_nocache',
        name: '无缓存筛选',
        sourceIds: ['src_nocache_rs'],
      }),
    );
    expect(await store.getRuleSetProxyCount(rsNoCache)).toBe(0);
    await store.deleteRuleSet('rs_nocache');
    await store.deleteSource('src_nocache_rs');

    await expect(store.updateRuleSet('rs_missing', (r) => r)).rejects.toMatchObject({ status: 404 });
    await expect(
      store.updateRuleSet('rs_hk', (r) => ({ ...r, sourceIds: ['src_missing'] })),
    ).rejects.toMatchObject({ status: 400 });
    const rsUpdated = await store.updateRuleSet('rs_hk', (r) => ({
      ...r,
      sourceIds: ['src_hk'],
      version: r.version + 1,
    }));
    expect(await store.getRuleSetProxyCount(rsUpdated)).toBe(1);

    // 模板 CRUD & 缺失磁盘内容回退为空字符串
    await expect(
      store.createTemplate(makeTemplate({ id: '../bad', name: '坏', slot: 'base' }), 'mode: rule\n'),
    ).rejects.toMatchObject({ status: 400 });
    expect(await store.getTemplate('tpl_missing')).toBeUndefined();

    const tplPg = await store.createTemplate(
      makeTemplate({ id: 'tpl_pg', name: '策略组', slot: 'proxy-groups' }),
      'proxy-groups:\n  - name: 主选择\n    type: select\n    proxies:\n      - $FILTER:港湾筛选\n      - $SOURCE:港湾\n',
    );
    await store.createTemplate(
      makeTemplate({ id: 'tpl_rules', name: '规则', slot: 'rules' }),
      'rules:\n  - MATCH,主选择\n',
    );
    // 元数据更新不传 content 时保留原内容
    const tplPgRenamed = await store.updateTemplate('tpl_pg', (t) => ({
      ...t,
      name: '主策略组',
      version: t.version + 1,
    }));
    expect(tplPgRenamed.content).toBe(tplPg.content);
    // 传 content 时覆盖写入
    const tplRulesUpdated = await store.updateTemplate(
      'tpl_rules',
      (t) => ({ ...t, version: t.version + 1 }),
      'rules:\n  - GEOIP,CN,DIRECT\n  - MATCH,主选择\n',
    );
    expect(tplRulesUpdated.content).toContain('GEOIP,CN,DIRECT');
    expect((await store.listTemplatesWithContent())).toHaveLength(2);
    expect(store.listTemplateMetas()).toHaveLength(2);
    await expect(store.updateTemplate('tpl_missing', (t) => t)).rejects.toMatchObject({ status: 404 });
    await expect(store.deleteTemplate('tpl_missing')).rejects.toMatchObject({ status: 404 });

    // 磁盘模板文件意外缺失时，新实例冷启动读取回退为空串
    await rm(path.join(tempDir, 'templates', 'tpl_rules.yaml'));
    const coldStore = new YamlStore(tempDir);
    await coldStore.init();
    expect((await coldStore.getTemplate('tpl_rules'))?.content).toBe('');
    await store.updateTemplate(
      'tpl_rules',
      (t) => ({ ...t, version: t.version + 1 }),
      'rules:\n  - MATCH,主选择\n',
    );

    // Profile 校验非法 ID、不存在模板、槽位不匹配
    await expect(store.createProfile(makeProfile({ id: 'bad/p', name: '坏' }))).rejects.toMatchObject({ status: 400 });
    await expect(
      store.createProfile(makeProfile({ id: 'pf_bad1', name: '缺模板', templates: { rules: ['tpl_none'] } })),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      store.createProfile(makeProfile({ id: 'pf_bad2', name: '错槽位', templates: { base: ['tpl_rules'] } })),
    ).rejects.toMatchObject({ status: 400 });

    const pf = await store.createProfile(
      makeProfile({
        id: 'pf_main',
        name: '主力订阅',
        templates: { 'proxy-groups': ['tpl_pg'], rules: ['tpl_rules'] },
      }),
    );
    await store.createProfile(makeProfile({ id: 'pf_nopg', name: '无策略组订阅' }));
    expect(store.getProfile('pf_missing')).toBeUndefined();
    expect(store.getProfile('pf_main')?.id).toBe(pf.id);
    expect(store.listProfiles()).toHaveLength(2);
    await expect(store.updateProfile('pf_missing', (p) => p)).rejects.toMatchObject({ status: 404 });
    await expect(
      store.updateProfile('pf_main', (p) => ({ ...p, templates: { rules: ['tpl_none'] } })),
    ).rejects.toMatchObject({ status: 400 });
    const pfUpdated = await store.updateProfile('pf_main', (p) => ({
      ...p,
      name: '主力订阅V2',
      version: p.version + 1,
    }));
    expect(pfUpdated.name).toBe('主力订阅V2');
    expect(pfUpdated.version).toBe(2);
    await expect(store.deleteProfile('pf_missing')).rejects.toMatchObject({ status: 404 });

    // 删除保护：Source 同时被 RuleSet 与 Profile 引用；RuleSet 与 Template 被 Profile 引用
    await expect(store.deleteSource('src_hk')).rejects.toMatchObject({ status: 409 });
    await expect(store.deleteRuleSet('rs_hk')).rejects.toMatchObject({ status: 409 });
    await expect(store.deleteTemplate('tpl_pg')).rejects.toMatchObject({ status: 409 });
    await expect(store.deleteRuleSet('rs_missing')).rejects.toMatchObject({ status: 404 });

    // 解除引用后按序正常删除
    await store.deleteProfile('pf_main');
    await store.deleteProfile('pf_nopg');
    expect(store.listProfiles()).toEqual([]);
    await store.deleteTemplate('tpl_pg');
    await store.deleteTemplate('tpl_rules');
    await store.deleteRuleSet('rs_hk');
    await store.deleteSource('src_hk');
    await store.deleteSource('src_off');
    expect(store.listSources()).toEqual([]);
    expect(store.listRuleSets()).toEqual([]);
    expect(store.listTemplateMetas()).toEqual([]);
  });

  test('evaluateProfile 缓存命中与失效、staleSources、singleSourceUserInfo 与歧义宏报错', async () => {
    await store.createSource(
      makeSource({
        id: 'src_dup_1',
        name: '重名源',
        type: 'remote',
        url: 'https://example.com/a.yaml',
        lastError: 'HTTP 503',
        userInfo: 'upload=10; download=20; total=100',
      }),
      SOURCE_YAML_HK,
    );
    await store.createSource(makeSource({ id: 'src_dup_2', name: '重名源' }), SOURCE_YAML_JP);
    await store.createSource(
      makeSource({
        id: 'src_single',
        name: '唯一远程源',
        type: 'remote',
        url: 'https://example.com/single.yaml',
        lastError: 'timeout',
        userInfo: 'upload=1; download=2; total=50',
      }),
      SOURCE_YAML_JP,
    );
    await store.createRuleSet(makeRuleSet({ id: 'rs_dup_1', name: '重名筛选', sourceIds: ['src_single'] }));
    await store.createRuleSet(makeRuleSet({ id: 'rs_dup_2', name: '重名筛选', sourceIds: ['src_single'] }));
    await store.createTemplate(
      makeTemplate({ id: 'tpl_pg_amb', name: '歧义组', slot: 'proxy-groups' }),
      'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $SOURCE:重名源\n      - $FILTER:重名筛选\n      - $FILTER:rs_dup_1\n',
    );

    const pf = await store.createProfile(
      makeProfile({ id: 'pf_amb', name: '歧义订阅', templates: { 'proxy-groups': ['tpl_pg_amb'] } }),
    );
    const eval1 = await store.evaluateProfile(pf);
    expect(eval1.cacheHit).toBe(false);
    expect(eval1.singleSourceUserInfo).toBe('upload=1; download=2; total=50');
    expect(eval1.staleSources.map((s) => s.id)).toEqual(['src_single']);
    const codes = new Set(eval1.composed.issues.map((i) => i.code));
    expect(codes.has('AMBIGUOUS_SOURCE_DIRECTIVE')).toBe(true);
    expect(codes.has('AMBIGUOUS_FILTER_DIRECTIVE')).toBe(true);

    // 指纹未变化 -> 命中缓存
    const eval2 = await store.evaluateProfile(pf);
    expect(eval2.cacheHit).toBe(true);
    expect(eval2.fingerprint).toBe(eval1.fingerprint);

    // 更新源版本 -> 缓存失效
    await store.updateSource('src_single', (s) => ({ ...s, lastError: undefined, version: s.version + 1 }));
    const eval3 = await store.evaluateProfile(pf);
    expect(eval3.cacheHit).toBe(false);
    expect(eval3.staleSources).toEqual([]);

    // 多启用源时 singleSourceUserInfo 为 undefined
    await store.updateTemplate(
      'tpl_pg_amb',
      (t) => ({ ...t, version: t.version + 1 }),
      'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $SOURCE:src_dup_1\n      - $SOURCE:src_single\n',
    );
    const eval4 = await store.evaluateProfile(pf);
    expect(eval4.cacheHit).toBe(false);
    expect(eval4.singleSourceUserInfo).toBeUndefined();
    expect(eval4.staleSources.map((s) => s.id)).toEqual(['src_dup_1']);

    // 空模板配置与禁用/无缓存源场景
    const pfEmpty = await store.createProfile(makeProfile({ id: 'pf_empty', name: '空配置' }));
    const evalEmpty = await store.evaluateProfile(pfEmpty);
    expect(evalEmpty.composed.document.proxies).toEqual([]);
    expect(evalEmpty.staleSources).toEqual([]);

    await store.createSource(makeSource({ id: 'src_disabled', name: '已禁用源', enabled: false }), SOURCE_YAML_HK);
    await store.createSource(makeSource({ id: 'src_nocache_ev', name: '无缓存启用源' }));
    await store.createRuleSet(
      makeRuleSet({ id: 'rs_mixed_ev', name: '混合筛选', sourceIds: ['src_disabled', 'src_nocache_ev'] }),
    );
    await store.createTemplate(
      makeTemplate({ id: 'tpl_pg_ev', name: '混合组', slot: 'proxy-groups' }),
      'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $SOURCE:src_disabled\n      - $SOURCE:src_nocache_ev\n      - $FILTER:rs_mixed_ev\n',
    );
    const pfMixed = await store.createProfile(
      makeProfile({ id: 'pf_mixed', name: '混合订阅', templates: { 'proxy-groups': ['tpl_pg_ev'] } }),
    );
    const evalMixed = await store.evaluateProfile(pfMixed);
    expect(evalMixed.composed.document.proxies).toEqual([]);
    expect(evalMixed.staleSources).toEqual([]);
  });

  test('并发写入队列串行化且单次异常不阻塞后续任务', async () => {
    const ops = [
      store.createSource(makeSource({ id: 'src_c1', name: 'C1' }), SOURCE_YAML_HK),
      store.updateSource('src_missing', (s) => s).catch((err) => err),
      store.createSource(makeSource({ id: 'src_c2', name: 'C2' }), SOURCE_YAML_JP),
      store.createSource(makeSource({ id: 'src_c3', name: 'C3' }), SOURCE_YAML_HK),
      store.createSource(makeSource({ id: 'src_c4', name: 'C4' }), SOURCE_YAML_JP),
    ];
    const results = await Promise.all(ops);
    expect(results[1]).toBeInstanceOf(AppError);
    expect(store.listSources().map((s) => s.id)).toEqual(['src_c1', 'src_c2', 'src_c3', 'src_c4']);

    const reloaded = new YamlStore(tempDir);
    await reloaded.init();
    expect(reloaded.listSources().map((s) => s.id)).toEqual(['src_c1', 'src_c2', 'src_c3', 'src_c4']);
    expect(await listTmpFiles(tempDir)).toEqual([]);
  });

  test('备份导出不含 auth，导入拦截非法格式/非法 ID 且正常往返清理旧文件', async () => {
    await store.saveAuth({
      passwordHash: 'scrypt$secret$hash',
      sessionSecret: 's'.repeat(32),
      updatedAt: NOW,
    });
    await store.saveSettings({ subPath: 'my-sub' });
    await store.createSource(makeSource({ id: 'src_old', name: '旧源' }), SOURCE_YAML_HK);
    await store.createSource(
      makeSource({
        id: 'src_nocache',
        name: '未拉取远程源',
        type: 'remote',
        url: 'https://example.com/empty.yaml',
      }),
    );
    await store.createTemplate(makeTemplate({ id: 'tpl_old', name: '旧模板', slot: 'base' }), 'mode: rule\n');
    await store.createRuleSet(makeRuleSet({ id: 'rs_old', name: '旧筛选', sourceIds: ['src_old'] }));
    await store.createProfile(
      makeProfile({ id: 'pf_old', name: '旧订阅', templates: { base: ['tpl_old'] } }),
    );

    const backupYaml = await store.exportBackupYaml();
    expect(backupYaml).not.toContain('passwordHash');
    expect(backupYaml).not.toContain('sessionSecret');
    expect(backupYaml).toContain('subPath: my-sub');

    // 无效 YAML / 错误版本 / 非法 ID 均显式报 400 且不破坏现有数据
    await expect(store.importBackupYaml('formatVersion: [bad')).rejects.toMatchObject({ status: 400 });
    await expect(store.importBackupYaml('formatVersion: 2\n')).rejects.toMatchObject({ status: 400 });
    const badIdBackup = stringifyYaml({
      formatVersion: 1,
      exportedAt: NOW,
      sources: [makeSource({ id: '../evil', name: '坏ID源' })],
      sourceCaches: {},
      ruleSets: [],
      templates: [],
      profiles: [],
    });
    await expect(store.importBackupYaml(badIdBackup)).rejects.toMatchObject({ status: 400 });
    expect(store.listSources().map((s) => s.id)).toEqual(['src_old', 'src_nocache']);

    // 在另一全新 store 上往返导入，验证先写入脏旧文件会被清理且可重新加载
    const restoreDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-restore-'));
    try {
      const target = new YamlStore(restoreDir);
      await target.init();
      await target.createSource(makeSource({ id: 'src_stale', name: '过期源' }), SOURCE_YAML_JP);
      await target.createTemplate(
        makeTemplate({ id: 'tpl_stale', name: '过期模板', slot: 'rules' }),
        'rules:\n  - MATCH,DIRECT\n',
      );
      await target.importBackupYaml(backupYaml);

      expect(target.getSettings()).toEqual({ subPath: 'my-sub' });
      expect(target.listSources().map((s) => s.id)).toEqual(['src_old', 'src_nocache']);
      expect(await target.getSourceRawYaml('src_stale')).toBeNull();
      expect((await target.getTemplate('tpl_stale'))).toBeUndefined();
      expect(await target.getSourceRawYaml('src_old')).toBe(SOURCE_YAML_HK);
      expect((await target.getTemplate('tpl_old'))?.content).toBe('mode: rule\n');

      // 无 settings 字段或 settings 为空对象时，自动补齐/重置为默认 /sub 并写入 settings.yaml
      const noSettingsBackup = stringifyYaml({
        formatVersion: 1,
        exportedAt: NOW,
        sources: [],
        sourceCaches: {},
        ruleSets: [],
        templates: [],
        profiles: [],
      });
      await target.importBackupYaml(noSettingsBackup);
      expect(target.getSettings()).toEqual({ subPath: '/sub' });
      expect(target.listSources()).toEqual([]);
      expect(await readFile(path.join(restoreDir, 'sources.yaml'), 'utf8')).toContain('items: []');
      expect(await readFile(path.join(restoreDir, 'settings.yaml'), 'utf8')).toContain('subPath: /sub');

      await target.saveSettings({ subPath: '/custom-before-empty' });
      const emptySettingsBackup = stringifyYaml({
        formatVersion: 1,
        exportedAt: NOW,
        settings: {},
        sources: [
          makeSource({
            id: 'src_remote_empty',
            name: '未拉取远程源',
            type: 'remote',
            url: 'https://example.com/unfetched.yaml',
          }),
        ],
        sourceCaches: {},
        ruleSets: [],
        templates: [],
        profiles: [],
      });
      await target.importBackupYaml(emptySettingsBackup);
      expect(target.getSettings()).toEqual({ subPath: '/sub' });
      expect(target.listSources().map((s) => s.id)).toEqual(['src_remote_empty']);

      const reopened = new YamlStore(restoreDir);
      await reopened.init();
      expect(reopened.listSources().map((s) => s.id)).toEqual(['src_remote_empty']);
      expect(reopened.getSettings()).toEqual({ subPath: '/sub' });

      // 未显式保存 settings 时导出默认 /sub，传入 resolvedSubPath 时导出解析值
      const emptyStoreDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-empty-export-'));
      try {
        const emptyStore = new YamlStore(emptyStoreDir);
        await emptyStore.init();
        expect(await emptyStore.exportBackupYaml()).toContain('subPath: /sub');
        expect(await emptyStore.exportBackupYaml({ resolvedSubPath: '/env-feed' })).toContain(
          'subPath: /env-feed',
        );
        await emptyStore.importBackupYaml(noSettingsBackup);
        expect(emptyStore.getSettings()).toEqual({ subPath: '/sub' });
        expect(await readFile(path.join(emptyStoreDir, 'settings.yaml'), 'utf8')).toContain(
          'subPath: /sub',
        );
      } finally {
        await rm(emptyStoreDir, { recursive: true, force: true });
      }
    } finally {
      await rm(restoreDir, { recursive: true, force: true });
    }
  });

  test('P0-1 importBackupYaml 严格校验唯一性/引用/YAML 并在落盘失败时完整回滚且保护大小写冲突文件', async () => {
    await store.createSource(makeSource({ id: 'src_Old', name: '旧源' }), SOURCE_YAML_HK);
    await store.createSource(makeSource({ id: 'src_orphan', name: '待替换孤儿' }), SOURCE_YAML_JP);
    await store.createTemplate(makeTemplate({ id: 'tpl_old', name: '旧模板', slot: 'base' }), 'mode: rule\n');

    const basePayload = () => ({
      formatVersion: 1 as const,
      exportedAt: NOW,
      sources: [makeSource({ id: 'src_a', name: '源A' })],
      sourceCaches: { src_a: SOURCE_YAML_HK } as Record<string, string>,
      ruleSets: [makeRuleSet({ id: 'rs_a', name: '筛选A', sourceIds: ['src_a'] })],
      templates: [{ ...makeTemplate({ id: 'tpl_a', name: '模板A', slot: 'base' }), content: 'mode: rule\n' }],
      profiles: [makeProfile({ id: 'pf_a', name: '订阅A', templates: { base: ['tpl_a'] } })],
    });

    const invalidCases: Array<{ label: string; mutate: (p: ReturnType<typeof basePayload>) => void; opts?: { validateSettings?: (s: { subPath?: string }) => void } }> = [
      {
        label: '来源 ID 大小写重复',
        mutate: (p) => {
          p.sources.push(makeSource({ id: 'src_A', name: '重复源' }));
        },
      },
      {
        label: 'sourceCaches 键大小写重复',
        mutate: (p) => {
          p.sourceCaches.src_A = SOURCE_YAML_JP;
        },
      },
      {
        label: '筛选 ID 重复',
        mutate: (p) => {
          p.ruleSets.push(makeRuleSet({ id: 'RS_A', name: '重复筛选', sourceIds: ['src_a'] }));
        },
      },
      {
        label: '模板 ID 重复',
        mutate: (p) => {
          p.templates.push({ ...makeTemplate({ id: 'TPL_A', name: '重复模板', slot: 'base' }), content: 'mode: rule\n' });
        },
      },
      {
        label: '订阅 ID 重复',
        mutate: (p) => {
          p.profiles.push(makeProfile({ id: 'PF_A', name: '重复订阅', token: 'tok_other_0123456789' }));
        },
      },
      {
        label: '订阅 Token 重复',
        mutate: (p) => {
          p.profiles.push(makeProfile({ id: 'pf_b', name: '重复Token' }));
        },
      },
      {
        label: '孤儿 sourceCaches 键',
        mutate: (p) => {
          p.sourceCaches.src_ghost = SOURCE_YAML_JP;
        },
      },
      {
        label: 'sourceCaches YAML 非法',
        mutate: (p) => {
          p.sourceCaches.src_a = 'proxies: not-an-array\n';
        },
      },
      {
        label: '本地源缺少对应 sourceCaches',
        mutate: (p) => {
          delete p.sourceCaches.src_a;
        },
      },
      {
        label: '本地源 sourceCaches 键大小写不匹配',
        mutate: (p) => {
          p.sources.push(makeSource({ id: 'src_loc_case', name: '大小写不匹配源' }));
          p.sourceCaches.src_LOC_case = SOURCE_YAML_HK;
        },
      },
      {
        label: 'ruleSet 引用不存在来源',
        mutate: (p) => {
          p.ruleSets[0]!.sourceIds = ['src_missing'];
        },
      },
      {
        label: '模板 YAML 槽位结构非法',
        mutate: (p) => {
          p.templates[0] = { ...makeTemplate({ id: 'tpl_a', name: '坏模板', slot: 'rules' }), content: 'rules: bad\n' };
        },
      },
      {
        label: 'profile 引用不存在模板',
        mutate: (p) => {
          p.profiles[0]!.templates = { base: ['tpl_missing'] };
        },
      },
      {
        label: 'profile 模板槽位不匹配',
        mutate: (p) => {
          p.profiles[0]!.templates = { dns: ['tpl_a'] };
        },
      },
      {
        label: 'settings 回调校验失败',
        mutate: (p) => {
          (p as { settings?: { subPath?: string } }).settings = { subPath: '/api' };
        },
        opts: {
          validateSettings: (s) => {
            if (s.subPath === '/api') throw new Error('保留前缀');
          },
        },
      },
    ];

    for (const tc of invalidCases) {
      const payload = basePayload();
      tc.mutate(payload);
      await expect(store.importBackupYaml(stringifyYaml(payload), tc.opts), tc.label).rejects.toMatchObject({ status: 400 });
    }
    // 任一校验失败均未破坏已有数据与旧文件
    expect(store.listSources().map((s) => s.id)).toEqual(['src_Old', 'src_orphan']);
    expect(await store.getSourceRawYaml('src_Old')).toBe(SOURCE_YAML_HK);
    expect(await store.getSourceRawYaml('src_orphan')).toBe(SOURCE_YAML_JP);
    expect((await store.getTemplate('tpl_old'))?.content).toBe('mode: rule\n');

    // 真实落盘失败回滚：用目录占据 profiles.yaml 使提交阶段抛出 EISDIR
    const failDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-restore-fail-'));
    try {
      const failStore = new YamlStore(failDir);
      await failStore.init();
      await failStore.createSource(makeSource({ id: 'src_Old', name: '旧源' }), SOURCE_YAML_HK);
      await failStore.createSource(makeSource({ id: 'src_keep', name: '保留源' }), SOURCE_YAML_JP);
      await failStore.createTemplate(makeTemplate({ id: 'tpl_keep', name: '保留模板', slot: 'base' }), 'mode: rule\n');

      await rm(path.join(failDir, 'profiles.yaml'), { force: true });
      await mkdir(path.join(failDir, 'profiles.yaml'));

      const nextPayload = basePayload();
      nextPayload.sources = [
        makeSource({ id: 'src_Old', name: '被回滚源' }),
        makeSource({ id: 'src_new', name: '新源' }),
      ];
      nextPayload.sourceCaches = {
        src_Old: SOURCE_YAML_JP,
        src_new: SOURCE_YAML_HK,
      };
      nextPayload.ruleSets = [];
      nextPayload.profiles = [];

      await expect(failStore.importBackupYaml(stringifyYaml(nextPayload))).rejects.toThrow();
      expect(failStore.listSources().map((s) => s.id)).toEqual(['src_Old', 'src_keep']);
      expect(await failStore.getSourceRawYaml('src_Old')).toBe(SOURCE_YAML_HK);
      expect(await failStore.getSourceRawYaml('src_keep')).toBe(SOURCE_YAML_JP);
      expect(await failStore.getSourceRawYaml('src_new')).toBeNull();
      expect((await failStore.getTemplate('tpl_keep'))?.content).toBe('mode: rule\n');
      expect(await listTmpFiles(failDir)).toEqual([]);
    } finally {
      await rm(failDir, { recursive: true, force: true });
    }

    // 仅大小写变更（src_Old -> src_old）时不得误删新缓存文件
    const casePayload = {
      formatVersion: 1 as const,
      exportedAt: NOW,
      sources: [makeSource({ id: 'src_old', name: '小写源' })],
      sourceCaches: { src_old: SOURCE_YAML_JP },
      ruleSets: [],
      templates: [],
      profiles: [],
    };
    await store.importBackupYaml(stringifyYaml(casePayload));
    expect(store.listSources().map((s) => s.id)).toEqual(['src_old']);
    expect(await store.getSourceRawYaml('src_old')).toBe(SOURCE_YAML_JP);
    expect(await store.getSourceRawYaml('src_orphan')).toBeNull();
  });

  test('P1-5 initializeAuthIfUnset 在并发场景下只允许首个管理员凭证写入', async () => {
    const authA = { passwordHash: 'hashA', sessionSecret: 'a'.repeat(32), updatedAt: NOW };
    const authB = { passwordHash: 'hashB', sessionSecret: 'b'.repeat(32), updatedAt: NOW };
    const settled = await Promise.allSettled([
      store.initializeAuthIfUnset(authA),
      store.initializeAuthIfUnset(authB),
    ]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ status: 403 });
    expect(store.getAuth()).toEqual(authA);
  });

  test('P1-6 索引写入失败时不污染内存状态并回滚已写入内容文件', async () => {
    const failDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-p1-6-'));
    try {
      const s = new YamlStore(failDir);
      await s.init();
      await s.createSource(makeSource({ id: 'src_1', name: '原源' }), SOURCE_YAML_HK);
      await s.createTemplate(makeTemplate({ id: 'tpl_1', name: '原模板', slot: 'base' }), 'mode: rule\n');

      // 阻止 sources.yaml 落盘：createSource 清理新缓存，updateSource 回滚旧缓存且内存不变
      await rm(path.join(failDir, 'sources.yaml'), { force: true });
      await mkdir(path.join(failDir, 'sources.yaml'));
      await expect(s.createSource(makeSource({ id: 'src_new', name: '新源' }), SOURCE_YAML_JP)).rejects.toThrow();
      expect(s.listSources().map((x) => x.id)).toEqual(['src_1']);
      expect(await s.getSourceRawYaml('src_new')).toBeNull();
      await expect(
        s.updateSource('src_1', (prev) => ({ ...prev, name: '改坏', version: prev.version + 1 }), SOURCE_YAML_JP),
      ).rejects.toThrow();
      expect(s.getSource('src_1')?.name).toBe('原源');
      expect(await s.getSourceRawYaml('src_1')).toBe(SOURCE_YAML_HK);
      await expect(s.deleteSource('src_1')).rejects.toThrow();
      expect(s.listSources().map((x) => x.id)).toEqual(['src_1']);

      // 阻止 templates.yaml 落盘：updateTemplate 回滚旧内容且内存不变
      await rm(path.join(failDir, 'templates.yaml'), { force: true });
      await mkdir(path.join(failDir, 'templates.yaml'));
      await expect(
        s.updateTemplate('tpl_1', (prev) => ({ ...prev, name: '改坏', version: prev.version + 1 }), 'mode: global\n'),
      ).rejects.toThrow();
      expect((await s.getTemplate('tpl_1'))?.name).toBe('原模板');
      expect(await readFile(path.join(failDir, 'templates', 'tpl_1.yaml'), 'utf8')).toBe('mode: rule\n');

      // 阻止 rulesets.yaml / profiles.yaml 落盘：内存数组保持不变
      await rm(path.join(failDir, 'rulesets.yaml'), { force: true });
      await mkdir(path.join(failDir, 'rulesets.yaml'));
      await expect(s.createRuleSet(makeRuleSet({ id: 'rs_fail', name: '失败筛选', sourceIds: ['src_1'] }))).rejects.toThrow();
      expect(s.listRuleSets()).toEqual([]);

      await rm(path.join(failDir, 'profiles.yaml'), { force: true });
      await mkdir(path.join(failDir, 'profiles.yaml'));
      await expect(s.createProfile(makeProfile({ id: 'pf_fail', name: '失败订阅' }))).rejects.toThrow();
      expect(s.listProfiles()).toEqual([]);
    } finally {
      await rm(failDir, { recursive: true, force: true });
    }
  });

  test('P1-8 异步评估跨越写操作时禁止将旧结果写回缓存', async () => {
    await store.createSource(makeSource({ id: 'src_rev', name: '竞态源' }), SOURCE_YAML_HK);
    const rs = await store.createRuleSet(makeRuleSet({ id: 'rs_rev', name: '竞态筛选', sourceIds: ['src_rev'] }));
    await store.createTemplate(
      makeTemplate({ id: 'tpl_rev', name: '竞态组', slot: 'proxy-groups' }),
      'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $FILTER:rs_rev\n',
    );
    const pf = await store.createProfile(
      makeProfile({ id: 'pf_rev', name: '竞态订阅', templates: { 'proxy-groups': ['tpl_rev'] } }),
    );

    const origGetSourceParsed = store.getSourceParsed.bind(store);
    let mutated = false;
    const spy = vi.spyOn(store, 'getSourceParsed').mockImplementation(async (id) => {
      const parsed = await origGetSourceParsed(id);
      if (!mutated) {
        mutated = true;
        await store.updateRuleSet('rs_rev', (prev) => ({
          ...prev,
          config: { ...prev.config, exclude: ['剩余流量'] },
        }));
      }
      return parsed;
    });
    try {
      // 评估途中 rs_rev 被修改但 version 未变，旧结果不应写入缓存
      const staleCount = await store.getRuleSetProxyCount(rs);
      expect(staleCount).toBe(2);
      spy.mockRestore();
      expect(await store.getRuleSetProxyCount(store.getRuleSet('rs_rev')!)).toBe(1);

      mutated = false;
      const evalSpy = vi.spyOn(store, 'getSourceParsed').mockImplementation(async (id) => {
        const parsed = await origGetSourceParsed(id);
        if (!mutated) {
          mutated = true;
          await store.updateRuleSet('rs_rev', (prev) => ({
            ...prev,
            config: { ...prev.config, exclude: [] },
          }));
        }
        return parsed;
      });
      const eval1 = await store.evaluateProfile(pf);
      expect(eval1.cacheHit).toBe(false);
      evalSpy.mockRestore();
      // 若旧结果误入缓存，下一次评估会错误命中 cacheHit=true
      const eval2 = await store.evaluateProfile(pf);
      expect(eval2.cacheHit).toBe(false);
      expect(eval2.pipeline.stats.kept).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('P1-10 同层重名歧义宏同样触发 409 删除保护', async () => {
    await store.createSource(makeSource({ id: 'src_d1', name: '同名源' }), SOURCE_YAML_HK);
    await store.createSource(makeSource({ id: 'src_d2', name: '同名源' }), SOURCE_YAML_JP);
    await store.createRuleSet(makeRuleSet({ id: 'rs_d1', name: '同名筛选' }));
    await store.createRuleSet(makeRuleSet({ id: 'rs_d2', name: '同名筛选' }));
    await store.createTemplate(
      makeTemplate({ id: 'tpl_d_pg', name: '歧义引用组', slot: 'proxy-groups' }),
      'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $SOURCE:同名源\n      - $FILTER:同名筛选\n',
    );
    await store.createProfile(
      makeProfile({ id: 'pf_d', name: '歧义订阅', templates: { 'proxy-groups': ['tpl_d_pg'] } }),
    );

    await expect(store.deleteSource('src_d1')).rejects.toMatchObject({ status: 409 });
    await expect(store.deleteSource('src_d2')).rejects.toMatchObject({ status: 409 });
    await expect(store.deleteRuleSet('rs_d1')).rejects.toMatchObject({ status: 409 });
    await expect(store.deleteRuleSet('rs_d2')).rejects.toMatchObject({ status: 409 });
  });

  test('P2-6 已存在的 0 字节或纯空白配置文件抛出损坏异常，禁止静默重置鉴权或清空数据', async () => {
    for (const filename of [
      'auth.yaml',
      'settings.yaml',
      'sources.yaml',
      'rulesets.yaml',
      'templates.yaml',
      'profiles.yaml',
    ]) {
      for (const content of ['', '   \n\t  ']) {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-emptyfile-'));
        try {
          await writeFile(path.join(dir, filename), content, 'utf8');
          const s = new YamlStore(dir);
          await expect(s.init(), `${filename} (${JSON.stringify(content)})`).rejects.toThrow('疑似损坏');
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }

    // importBackupYaml 报错文案统一使用「节点筛选」而非旧文案「规则集」
    const badRuleSetIdBackup = stringifyYaml({
      formatVersion: 1,
      exportedAt: NOW,
      sources: [],
      sourceCaches: {},
      ruleSets: [makeRuleSet({ id: '../bad', name: '非法筛选' })],
      templates: [],
      profiles: [],
    });
    await expect(store.importBackupYaml(badRuleSetIdBackup)).rejects.toThrow('节点筛选 ID 非法');

    // getRuleSetProxyCount 对重复 sourceIds 去重计数
    await store.createSource(makeSource({ id: 'src_once', name: '单源' }), SOURCE_YAML_HK);
    const rsDup = await store.createRuleSet(
      makeRuleSet({ id: 'rs_dup_src', name: '重复绑定', sourceIds: ['src_once', 'src_once'] }),
    );
    expect(await store.getRuleSetProxyCount(rsDup)).toBe(2);
  });

  test('rotateSessionSecret 未初始化返回 false、轮换后保留 passwordHash 并持久化，且文件权限收紧（POSIX）', async () => {
    expect(await store.rotateSessionSecret('x'.repeat(32))).toBe(false);

    const auth = {
      passwordHash: 'scrypt$salt$hash',
      sessionSecret: 'a'.repeat(32),
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await store.saveAuth(auth);

    const nextSecret = 'b'.repeat(40);
    expect(await store.rotateSessionSecret(nextSecret)).toBe(true);
    expect(store.getAuth()?.passwordHash).toBe('scrypt$salt$hash');
    expect(store.getAuth()?.sessionSecret).toBe(nextSecret);

    const reloaded = new YamlStore(tempDir);
    await reloaded.init();
    expect(reloaded.getAuth()?.passwordHash).toBe('scrypt$salt$hash');
    expect(reloaded.getAuth()?.sessionSecret).toBe(nextSecret);

    // 落盘失败时不得污染内存中的 sessionSecret
    const failDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-rotate-fail-'));
    try {
      const failStore = new YamlStore(failDir);
      await failStore.init();
      await failStore.saveAuth(auth);
      await rm(path.join(failDir, 'auth.yaml'), { force: true });
      await mkdir(path.join(failDir, 'auth.yaml'));
      await expect(failStore.rotateSessionSecret('c'.repeat(32))).rejects.toThrow();
      expect(failStore.getAuth()?.sessionSecret).toBe(auth.sessionSecret);
    } finally {
      await rm(failDir, { recursive: true, force: true });
    }

    // Windows NTFS 不执行 POSIX 属组权限位，仅在非 Windows 平台断言 0o700 / 0o600
    if (process.platform !== 'win32') {
      const dirMode = (await stat(tempDir)).mode & 0o777;
      const fileMode = (await stat(path.join(tempDir, 'auth.yaml'))).mode & 0o777;
      expect(dirMode & 0o077).toBe(0);
      expect(fileMode & 0o177).toBe(0);
    }
  });

  test('buildProfileReferenceIndex 单次遍历解析引用、处理歧义候选并去重', async () => {
    await store.createSource(makeSource({ id: 'src_dup_1', name: '同名源' }), SOURCE_YAML_HK);
    await store.createSource(makeSource({ id: 'src_dup_2', name: '同名源' }), SOURCE_YAML_JP);
    await store.createSource(makeSource({ id: 'src_solo', name: '独立源' }), SOURCE_YAML_HK);
    await store.createRuleSet(makeRuleSet({ id: 'rs_dup_1', name: '同名筛选' }));
    await store.createRuleSet(makeRuleSet({ id: 'rs_dup_2', name: '同名筛选' }));
    await store.createRuleSet(makeRuleSet({ id: 'rs_solo', name: '独立筛选' }));

    await store.createTemplate(
      makeTemplate({ id: 'tpl_ref_1', name: '引用组1', slot: 'proxy-groups' }),
      [
        'proxy-groups:',
        '  - name: G1',
        '    type: select',
        '    proxies:',
        '      - $SOURCE:src_dup_1',
        '      - $SOURCE:同名源',
        '      - $FILTER:rs_dup_1',
        '      - $FILTER:同名筛选',
      ].join('\n'),
    );
    await store.createTemplate(
      makeTemplate({ id: 'tpl_ref_2', name: '引用组2', slot: 'proxy-groups' }),
      [
        'proxy-groups:',
        '  - name: G2',
        '    type: select',
        '    proxies:',
        '      - $SOURCE:src_solo',
        '      - $FILTER:rs_solo',
      ].join('\n'),
    );

    const pf1 = await store.createProfile(
      makeProfile({ id: 'pf_ref_1', name: '订阅1', templates: { 'proxy-groups': ['tpl_ref_1'] } }),
    );
    const pf2 = await store.createProfile(
      makeProfile({ id: 'pf_ref_2', name: '订阅2', templates: { 'proxy-groups': ['tpl_ref_2'] } }),
    );

    const resolveSpy = vi.spyOn(
      store as unknown as { resolveProfileSourceRefs: (p: Profile) => Promise<unknown> },
      'resolveProfileSourceRefs',
    );
    try {
      const index = await store.buildProfileReferenceIndex();
      // 仅对每个订阅解析一次（而非 源数×订阅数 或 筛选数×订阅数）
      expect(resolveSpy).toHaveBeenCalledTimes(2);
      // 同时命中直接 ID 与歧义名时去重保留单条记录
      expect(index.sources.get('src_dup_1')?.map((p) => p.id)).toEqual([pf1.id]);
      expect(index.sources.get('src_dup_2')?.map((p) => p.id)).toEqual([pf1.id]);
      expect(index.sources.get('src_solo')?.map((p) => p.id)).toEqual([pf2.id]);
      expect(index.ruleSets.get('rs_dup_1')?.map((p) => p.id)).toEqual([pf1.id]);
      expect(index.ruleSets.get('rs_dup_2')?.map((p) => p.id)).toEqual([pf1.id]);
      expect(index.ruleSets.get('rs_solo')?.map((p) => p.id)).toEqual([pf2.id]);
    } finally {
      resolveSpy.mockRestore();
    }
  });

  test('flushWrites 排空串行写队列，clearSourceCache 清理缓存文件并兼容 ENOENT', async () => {
    await store.createSource(makeSource({ id: 'src_flush', name: '排空源' }), SOURCE_YAML_HK);
    expect(await store.getSourceParsed('src_flush')).not.toBeNull();

    // 发起未立即 await 的更新后调用 flushWrites，应确保全部落盘完成
    void store.updateSource('src_flush', (prev) => ({ ...prev, name: '已排空', version: prev.version + 1 }));
    await store.flushWrites();
    expect(store.getSource('src_flush')?.name).toBe('已排空');

    await store.clearSourceCache('src_flush');
    expect(await store.getSourceRawYaml('src_flush')).toBeNull();
    expect(await store.getSourceParsed('src_flush')).toBeNull();

    // 重复清理不存在的缓存文件不报错
    await expect(store.clearSourceCache('src_flush')).resolves.toBeUndefined();
    await expect(store.clearSourceCache('../bad')).rejects.toMatchObject({ status: 400 });

    // updateSource 的 clearCache 必须在同一串行锁内完成索引写入与旧缓存删除
    await store.createSource(
      makeSource({ id: 'src_atomic_clear', name: '原子清缓存', type: 'remote', url: 'https://example.com/1' }),
      SOURCE_YAML_HK,
    );
    const updatePromise = store.updateSource(
      'src_atomic_clear',
      (prev) => ({ ...prev, url: 'https://example.com/2', version: prev.version + 1 }),
      undefined,
      { clearCache: (prev, next) => prev.type === 'remote' && next.url !== prev.url },
    );
    // 排在同一 writeChain 后方的只读观察点应同时看到新 URL 且旧缓存已被移除
    const [updated, rawAfter, sourcesYaml] = await Promise.all([
      updatePromise,
      store.flushWrites().then(() => store.getSourceRawYaml('src_atomic_clear')),
      store.flushWrites().then(() => readFile(path.join(tempDir, 'sources.yaml'), 'utf8')),
    ]);
    expect(updated.url).toBe('https://example.com/2');
    expect(sourcesYaml).toContain('https://example.com/2');
    expect(rawAfter).toBeNull();
    expect(await store.getSourceParsed('src_atomic_clear')).toBeNull();
  });
});
