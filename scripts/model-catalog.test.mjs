import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  ModelCatalogManager,
  DEFAULT_BUNDLED_PATH,
  compareVersions,
  sanitizeCatalog,
  thinkingModeToParams,
  hostsShareBaseDomain,
} = require('../src/main/services/model-catalog.js');
const { ApiClient } = require('../src/main/services/api-client.js');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'daimeow-catalog-test-'));
}

function makeSampleCatalog(version, overrides = {}) {
  return {
    schemaVersion: 1,
    version,
    updatedAt: version,
    providers: {
      deepseek: {
        endpoint: 'https://api.deepseek.com/v1/chat/completions',
        models: [
          {
            name: 'DeepSeek V4.1 Flash',
            id: 'deepseek-flash',
            inputPrice: '1.00 元/M tokens',
            outputPrice: '4.00 元/M tokens',
            note: '支持图片输入',
            cheap: true,
            thinking: 'disabled',
          },
        ],
      },
      ...(overrides.providers || {}),
    },
  };
}

test('内置 models.json 结构合法且覆盖全部 7 家预设服务商', () => {
  const raw = JSON.parse(fs.readFileSync(DEFAULT_BUNDLED_PATH, 'utf-8'));
  const clean = sanitizeCatalog(raw);
  assert.ok(clean, '内置 models.json 应通过 schema 校验');

  const expectedProviders = [
    'deepseek',
    'moonshot',
    'mimo',
    'alibaba',
    'zhipu',
    'volcano',
    'siliconflow',
  ];
  for (const id of expectedProviders) {
    assert.ok(clean.providers[id], `缺少预设服务商 ${id}`);
    assert.ok(clean.providers[id].endpoint.startsWith('https://'), `${id} 端点应为 https`);
    assert.ok(clean.providers[id].models.length >= 1, `${id} 至少应有 1 个视觉模型`);
  }
});

test('sanitizeCatalog 拒绝非法 schema、非 https 地址并清洗未知字段与重复 ID', () => {
  assert.equal(sanitizeCatalog(null), null);
  assert.equal(sanitizeCatalog({ schemaVersion: 99, version: '2026.12.16', providers: {} }), null);
  assert.equal(sanitizeCatalog({ version: '2026.12.16', providers: {} }), null);

  const cleaned = sanitizeCatalog({
    schemaVersion: 1,
    version: '2026.12.20',
    providers: {
      bad_http: {
        endpoint: 'http://evil.example/v1/chat/completions',
        models: [{ id: 'm1', name: 'M1' }],
      },
      bad_js: {
        endpoint: 'javascript:alert(1)',
        models: [{ id: 'm2', name: 'M2' }],
      },
      deepseek: {
        endpoint: 'https://api.deepseek.com/v1/chat/completions',
        models: [
          {
            id: 'deepseek-flash',
            name: 'DeepSeek Flash',
            inputPrice: '1 元',
            outputPrice: '4 元',
            cheap: true,
            thinking: 'disabled',
            injectedScript: '<script>alert(1)</script>',
          },
          {
            id: 'deepseek-flash',
            name: 'Duplicate Should Drop',
          },
          {
            id: 'deepseek-new',
            name: 'DeepSeek New',
            thinking: 'invalid_mode',
          },
        ],
      },
    },
  });

  assert.ok(cleaned);
  assert.equal(cleaned.providers.bad_http, undefined);
  assert.equal(cleaned.providers.bad_js, undefined);
  assert.equal(cleaned.providers.deepseek.models.length, 2);
  assert.equal('injectedScript' in cleaned.providers.deepseek.models[0], false);
  assert.equal(cleaned.providers.deepseek.models[0].thinking, 'disabled');
  assert.equal(cleaned.providers.deepseek.models[1].thinking, undefined);
});

test('本地三级加载优先选用内置与缓存中版本较新者，并容忍损坏缓存', () => {
  const dir = makeTempDir();
  try {
    const bundledPath = path.join(dir, 'bundled.json');
    const cachePath = path.join(dir, 'models-cache.json');

    // 1. 无缓存 → 用内置
    fs.writeFileSync(bundledPath, JSON.stringify(makeSampleCatalog('2026.12.16')), 'utf-8');
    const m1 = new ModelCatalogManager({ bundledPath, cachePath });
    const s1 = m1.load();
    assert.equal(s1.source, 'bundled');
    assert.equal(s1.version, '2026.12.16');

    // 2. 缓存更新 → 用缓存
    fs.writeFileSync(cachePath, JSON.stringify(makeSampleCatalog('2026.12.20')), 'utf-8');
    const m2 = new ModelCatalogManager({ bundledPath, cachePath });
    const s2 = m2.load();
    assert.equal(s2.source, 'cache');
    assert.equal(s2.version, '2026.12.20');

    // 3. 覆盖升级客户端后内置版本高于旧缓存 → 用内置
    fs.writeFileSync(bundledPath, JSON.stringify(makeSampleCatalog('2027.01.01')), 'utf-8');
    const m3 = new ModelCatalogManager({ bundledPath, cachePath });
    const s3 = m3.load();
    assert.equal(s3.source, 'bundled');
    assert.equal(s3.version, '2027.01.01');

    // 4. 缓存文件损坏 → 静默回退内置
    fs.writeFileSync(cachePath, '{broken json', 'utf-8');
    const m4 = new ModelCatalogManager({ bundledPath, cachePath });
    const s4 = m4.load();
    assert.equal(s4.source, 'bundled');
    assert.equal(s4.version, '2027.01.01');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('远程刷新支持主源失败自动回退备源、落盘缓存、拒绝降级且不抛异常', async () => {
  const dir = makeTempDir();
  try {
    const bundledPath = path.join(dir, 'bundled.json');
    const cachePath = path.join(dir, 'models-cache.json');
    fs.writeFileSync(bundledPath, JSON.stringify(makeSampleCatalog('2026.12.16')), 'utf-8');

    const remoteNew = makeSampleCatalog('2026.12.25');
    remoteNew.providers.deepseek.models[0].inputPrice = '0.50 元/M tokens';

    const requestedUrls = [];
    const manager = new ModelCatalogManager({
      bundledPath,
      cachePath,
      remoteUrls: ['https://primary.example/models.json', 'https://mirror.example/models.json'],
      fetchFn: async (url) => {
        requestedUrls.push(url);
        if (url.includes('primary')) {
          return { ok: false, status: 503, text: async () => '' };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(remoteNew) };
      },
    });
    manager.load();

    // 并发刷新应去重为同一批请求
    const [r1, r2] = await Promise.all([manager.refresh(), manager.refresh()]);
    assert.equal(r1.ok, true);
    assert.equal(r1.updated, true);
    assert.equal(r2.updated, true);
    assert.deepEqual(requestedUrls, [
      'https://primary.example/models.json',
      'https://mirror.example/models.json',
    ]);
    assert.equal(manager.getSnapshot().source, 'remote');
    assert.equal(manager.getSnapshot().providers.deepseek.models[0].inputPrice, '0.50 元/M tokens');
    assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf-8')).version, '2026.12.25');

    // 远程版本比本地旧时绝不降级
    const staleManager = new ModelCatalogManager({
      bundledPath,
      cachePath,
      remoteUrls: ['https://primary.example/models.json'],
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(makeSampleCatalog('2026.12.10')),
      }),
    });
    staleManager.load();
    const staleRes = await staleManager.refresh();
    assert.equal(staleRes.ok, true);
    assert.equal(staleRes.updated, false);
    assert.equal(staleManager.getSnapshot().version, '2026.12.25');

    // 全部镜像失败时静默保留现有目录且不抛异常
    const offlineManager = new ModelCatalogManager({
      bundledPath,
      cachePath,
      remoteUrls: ['https://primary.example/models.json'],
      fetchFn: async () => { throw new Error('network down'); },
    });
    offlineManager.load();
    const failRes = await offlineManager.refresh();
    assert.equal(failRes.ok, false);
    assert.equal(failRes.updated, false);
    assert.equal(failRes.catalog.version, '2026.12.25');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ApiClient.buildThinkingParams 优先使用远程目录声明并保留自定义模型启发式兜底', () => {
  const dir = makeTempDir();
  try {
    const bundledPath = path.join(dir, 'bundled.json');
    const catalogData = makeSampleCatalog('2026.12.20', {
      providers: {
        custom_new: {
          endpoint: 'https://api.future-ai.example/v1/chat/completions',
          models: [
            { id: 'future-v1', name: 'Future V1', thinking: 'enable_thinking_false' },
            { id: 'future-reasoner', name: 'Future Reasoner', thinking: 'none' },
          ],
        },
      },
    });
    fs.writeFileSync(bundledPath, JSON.stringify(catalogData), 'utf-8');

    const catalog = new ModelCatalogManager({ bundledPath, cachePath: null });
    catalog.load();

    // 远程目录声明生效（无需改客户端代码即可适配新服务商/新模型）
    assert.deepEqual(
      ApiClient.buildThinkingParams('https://api.future-ai.example/v1/chat/completions', 'future-v1', catalog, 'custom_new'),
      { enable_thinking: false },
    );
    assert.equal(
      ApiClient.buildThinkingParams('https://api.future-ai.example/v1/chat/completions', 'future-reasoner', catalog, 'custom_new'),
      null,
    );

    // 目录未收录的自定义模型仍回退到内置启发式规则
    assert.deepEqual(
      ApiClient.buildThinkingParams('https://ark.cn-beijing.volces.com/api/v3/chat/completions', 'ep-custom-123', catalog, 'volcano'),
      { thinking: { type: 'disabled' } },
    );
    assert.equal(compareVersions('2026.12.16', '2026.12.15'), 1);
    assert.equal(thinkingModeToParams('none'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hostsShareBaseDomain 正确处理二级公共后缀，且超大 Content-Length 在读取正文前被拒绝', async () => {
  assert.equal(hostsShareBaseDomain('api.xiaomimimo.com', 'token-plan-cn.xiaomimimo.com'), true);
  assert.equal(hostsShareBaseDomain('api.foo.com.cn', 'cdn.foo.com.cn'), true);
  assert.equal(hostsShareBaseDomain('api.alpha.com.cn', 'api.beta.com.cn'), false);
  assert.equal(hostsShareBaseDomain('api.a.co.jp', 'api.b.co.jp'), false);

  // 内置目录应对小米 Token Plan 域名命中 mimo 策略
  const bundledCatalog = new ModelCatalogManager({ cachePath: null });
  bundledCatalog.load();
  assert.deepEqual(
    bundledCatalog.resolveThinkingParams(
      'https://token-plan-cn.xiaomimimo.com/v1/chat/completions',
      'mimo-v2.6-flash',
      'custom',
    ),
    { thinking: { type: 'disabled' } },
  );

  const dir = makeTempDir();
  try {
    const bundledPath = path.join(dir, 'bundled.json');
    fs.writeFileSync(bundledPath, JSON.stringify(makeSampleCatalog('2026.12.16')), 'utf-8');
    let textCalled = false;
    const manager = new ModelCatalogManager({
      bundledPath,
      cachePath: null,
      remoteUrls: ['https://primary.example/models.json'],
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(512 * 1024) : null) },
        text: async () => {
          textCalled = true;
          return '{}';
        },
      }),
    });
    manager.load();
    const res = await manager.refresh();
    assert.equal(res.ok, false);
    assert.equal(textCalled, false);
    assert.match(res.error, /大小上限/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
