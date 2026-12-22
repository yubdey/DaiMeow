// 远程视觉模型目录管理：内置 models.json 兜底 + 本地缓存 + 联网双源静默热更。
//
// 设计原则：
// - 启动同步读取「内置清单 vs 本地缓存」中版本较新的一份，离线 100% 可用、0 阻塞；
// - 联网后后台静默请求远程 models.json（GitHub Pages 主源 + jsDelivr 备源），失败静默忽略；
// - 严格校验 schema 与字段白名单，拒绝非 https 端点、超长/非法字段、以及比本地更旧的版本；
// - 模块顶层不 require('electron')，便于 node 直接跑单元测试。

const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('./atomic-file');

const DEFAULT_BUNDLED_PATH = path.join(__dirname, '..', '..', '..', 'models.json');
const DEFAULT_REMOTE_URLS = Object.freeze([
  'https://yubdey.github.io/DaiMeow/models.json',
  'https://fastly.jsdelivr.net/gh/yubdey/DaiMeow@main/models.json',
]);
const REQUEST_TIMEOUT_MS = 5000;
const MAX_REMOTE_BYTES = 256 * 1024;
const MAX_MODELS_PER_PROVIDER = 50;
const SUPPORTED_SCHEMA_VERSION = 1;
const PROVIDER_ID_RE = /^[a-z0-9_-]{1,32}$/;
const ALLOWED_THINKING_MODES = new Set(['disabled', 'enable_thinking_false', 'none']);

function compareVersions(a, b) {
  const parse = (s) => String(s || '')
    .trim()
    .replace(/^v/i, '')
    .split(/[.+-]/)
    .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function cleanString(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function isSafeHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * 校验并清洗一份模型目录 JSON。非法或空目录返回 null。
 * 只保留白名单纯文本字段，防止远程数据畸形或带入非 https 地址。
 */
function sanitizeCatalog(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    return null;
  }

  const version = cleanString(raw.version, 64);
  if (!version) return null;
  const updatedAt = cleanString(raw.updatedAt, 64) || version;

  if (!raw.providers || typeof raw.providers !== 'object' || Array.isArray(raw.providers)) {
    return null;
  }

  const providers = {};
  let totalModels = 0;

  for (const [providerId, entry] of Object.entries(raw.providers)) {
    if (!PROVIDER_ID_RE.test(providerId)) continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;

    const rawEndpoint = typeof entry.endpoint === 'string' ? entry.endpoint.trim() : '';
    if (rawEndpoint && !isSafeHttpsUrl(rawEndpoint)) continue;

    if (!Array.isArray(entry.models)) continue;
    const seenIds = new Set();
    const models = [];

    for (const item of entry.models) {
      if (models.length >= MAX_MODELS_PER_PROVIDER) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;

      const id = cleanString(item.id, 128);
      const name = cleanString(item.name, 80);
      if (!id || !name || seenIds.has(id)) continue;
      seenIds.add(id);

      const cleanModel = {
        name,
        id,
        inputPrice: cleanString(item.inputPrice, 120) || '以官网为准',
        outputPrice: cleanString(item.outputPrice, 120) || '以官网为准',
        note: cleanString(item.note, 240),
        cheap: item.cheap === true,
      };
      if (typeof item.thinking === 'string' && ALLOWED_THINKING_MODES.has(item.thinking)) {
        cleanModel.thinking = item.thinking;
      }

      models.push(cleanModel);
    }

    if (models.length === 0 && !rawEndpoint) continue;
    providers[providerId] = {
      endpoint: rawEndpoint,
      models,
    };
    totalModels += models.length;
  }

  if (totalModels === 0) return null;

  return {
    schemaVersion: SUPPORTED_SCHEMA_VERSION,
    version,
    updatedAt,
    providers,
  };
}

/**
 * 把目录中的 thinking 标记翻译成发给 API 的思考参数对象。
 * 返回 undefined 表示目录未指定（调用方可回退到内置启发式规则）。
 */
function thinkingModeToParams(mode) {
  if (mode === 'disabled') return { thinking: { type: 'disabled' } };
  if (mode === 'enable_thinking_false') return { enable_thinking: false };
  if (mode === 'none') return null;
  return undefined;
}

function readCatalogFile(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, 'utf-8');
    return sanitizeCatalog(JSON.parse(text));
  } catch (err) {
    console.warn('[ModelCatalog] 读取目录失败:', filePath, err.message);
    return null;
  }
}

function extractHost(url) {
  if (!url) return '';
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'co.jp', 'co.uk', 'org.uk', 'ac.uk', 'com.hk', 'com.tw', 'com.sg', 'com.au',
]);

function extractRegistrableDomain(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
  if (parts.length < 2) return '';
  const tail2 = parts.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(tail2)) {
    return parts.length >= 3 ? parts.slice(-3).join('.') : '';
  }
  return tail2;
}

function hostsShareBaseDomain(hostA, hostB) {
  if (!hostA || !hostB) return false;
  if (hostA === hostB) return true;
  const baseA = extractRegistrableDomain(hostA);
  const baseB = extractRegistrableDomain(hostB);
  return Boolean(baseA && baseB && baseA === baseB);
}

class ModelCatalogManager {
  /**
   * @param {{
   *   bundledPath?: string,
   *   cachePath?: string | null,
   *   remoteUrls?: readonly string[],
   *   timeoutMs?: number,
   *   fetchFn?: typeof fetch,
   * }} [options]
   */
  constructor(options = {}) {
    this.bundledPath = options.bundledPath || DEFAULT_BUNDLED_PATH;
    this._cachePathOption = options.cachePath !== undefined ? options.cachePath : undefined;
    this.remoteUrls = Array.isArray(options.remoteUrls) && options.remoteUrls.length > 0
      ? [...options.remoteUrls]
      : [...DEFAULT_REMOTE_URLS];
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : REQUEST_TIMEOUT_MS;
    this.fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : (...args) => fetch(...args);

    this.catalog = null;
    this.source = 'bundled';
    this.lastCheckedAt = null;
    this.lastError = null;
    this._refreshInFlight = null;
  }

  _resolveCachePath() {
    if (this._cachePathOption !== undefined) return this._cachePathOption;
    try {
      const { app } = require('electron');
      return path.join(app.getPath('userData'), 'models-cache.json');
    } catch {
      return null;
    }
  }

  /**
   * 同步加载本地目录：比较安装包内置 models.json 与本地缓存，取版本较新者。
   */
  load() {
    const bundled = readCatalogFile(this.bundledPath);
    const cachePath = this._resolveCachePath();
    const cached = readCatalogFile(cachePath);

    if (bundled && cached) {
      if (compareVersions(cached.version, bundled.version) > 0) {
        this.catalog = cached;
        this.source = 'cache';
      } else {
        this.catalog = bundled;
        this.source = 'bundled';
      }
    } else if (cached) {
      this.catalog = cached;
      this.source = 'cache';
    } else if (bundled) {
      this.catalog = bundled;
      this.source = 'bundled';
    } else {
      this.catalog = {
        schemaVersion: SUPPORTED_SCHEMA_VERSION,
        version: '0.0.0',
        updatedAt: '',
        providers: {},
      };
      this.source = 'bundled';
    }

    return this.getSnapshot();
  }

  getSnapshot() {
    if (!this.catalog) this.load();
    const cloned = JSON.parse(JSON.stringify(this.catalog));
    return {
      ...cloned,
      source: this.source,
      lastCheckedAt: this.lastCheckedAt,
      error: this.lastError,
    };
  }

  /**
   * 按模型 ID 与服务商/接口地址查询目录中的思考模式策略。
   * 返回 undefined 表示目录未命中或未声明 thinking 字段。
   */
  resolveThinkingParams(endpoint, modelId, provider = null) {
    if (!this.catalog) this.load();
    const targetId = cleanString(modelId, 128);
    if (!targetId) return undefined;

    const providers = this.catalog.providers || {};
    const findInProvider = (entry) => {
      if (!entry || !Array.isArray(entry.models)) return undefined;
      const hit = entry.models.find((m) => m.id === targetId);
      return hit ? thinkingModeToParams(hit.thinking) : undefined;
    };

    if (provider && providers[provider]) {
      const hit = findInProvider(providers[provider]);
      if (hit !== undefined) return hit;
    }

    const reqHost = extractHost(endpoint);
    if (reqHost) {
      for (const entry of Object.values(providers)) {
        if (extractHost(entry.endpoint) === reqHost) {
          const hit = findInProvider(entry);
          if (hit !== undefined) return hit;
        }
      }
      for (const entry of Object.values(providers)) {
        if (hostsShareBaseDomain(extractHost(entry.endpoint), reqHost)) {
          const hit = findInProvider(entry);
          if (hit !== undefined) return hit;
        }
      }
    }

    return undefined;
  }

  /**
   * 从远程源拉取最新 models.json（主源失败自动尝试备源）。
   * 绝不向外抛异常；失败时保留现有目录。
   */
  refresh() {
    if (!this.catalog) this.load();
    if (this._refreshInFlight) return this._refreshInFlight;

    const run = (async () => {
      let lastErrMsg = '无法连接模型目录源';

      for (const url of this.remoteUrls) {
        try {
          const response = await this.fetchFn(url, {
            signal: AbortSignal.timeout(this.timeoutMs),
            headers: { Accept: 'application/json' },
            cache: 'no-store',
          });
          if (!response.ok) {
            lastErrMsg = `HTTP ${response.status}`;
            continue;
          }

          const contentLength = Number(response.headers?.get?.('content-length'));
          if (Number.isFinite(contentLength) && contentLength > MAX_REMOTE_BYTES) {
            lastErrMsg = '远程模型目录超过大小上限';
            continue;
          }

          const rawText = await response.text();
          if (Buffer.byteLength(rawText, 'utf8') > MAX_REMOTE_BYTES) {
            lastErrMsg = '远程模型目录超过大小上限';
            continue;
          }

          const parsed = sanitizeCatalog(JSON.parse(rawText));
          if (!parsed) {
            lastErrMsg = '远程模型目录格式不合法';
            continue;
          }

          this.lastCheckedAt = new Date().toISOString();
          this.lastError = null;

          const cmp = compareVersions(parsed.version, this.catalog.version);
          const changedSameVersion = cmp === 0
            && JSON.stringify(parsed) !== JSON.stringify(this.catalog);

          if (cmp > 0 || changedSameVersion) {
            this.catalog = parsed;
            this.source = 'remote';
            const cachePath = this._resolveCachePath();
            if (cachePath) {
              try {
                writeJsonAtomic(cachePath, parsed, { pretty: true });
              } catch (writeErr) {
                console.warn('[ModelCatalog] 写入本地缓存失败:', writeErr.message);
              }
            }
            return { ok: true, updated: true, catalog: this.getSnapshot() };
          }

          return { ok: true, updated: false, catalog: this.getSnapshot() };
        } catch (err) {
          lastErrMsg = (err && err.message) || String(err);
        }
      }

      this.lastCheckedAt = new Date().toISOString();
      this.lastError = lastErrMsg;
      console.warn('[ModelCatalog] 刷新远程模型目录失败:', lastErrMsg);
      return {
        ok: false,
        updated: false,
        error: lastErrMsg,
        catalog: this.getSnapshot(),
      };
    })();

    this._refreshInFlight = run.finally(() => {
      if (this._refreshInFlight === run) this._refreshInFlight = null;
    });
    return this._refreshInFlight;
  }
}

module.exports = {
  ModelCatalogManager,
  DEFAULT_REMOTE_URLS,
  DEFAULT_BUNDLED_PATH,
  compareVersions,
  sanitizeCatalog,
  thinkingModeToParams,
  hostsShareBaseDomain,
};
