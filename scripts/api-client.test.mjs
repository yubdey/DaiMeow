import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ApiClient } = require('../src/main/services/api-client.js');
const { ChatManager } = require('../src/main/services/chat-manager.js');

function createHarness(configOverrides = {}) {
  const config = {
    provider: 'deepseek',
    apiEndpoint: 'https://api.deepseek.com/v1/chat/completions',
    apiKey: 'sk-ds-key',
    apiKeys: { deepseek: 'sk-ds-key' },
    model: 'deepseek-flash',
    temperature: 0.6,
    ...configOverrides,
  };
  const chatManager = new ChatManager();
  const stats = { messages: 0, tokens: 0 };
  const statsTracker = {
    addMessage() { stats.messages += 1; },
    addTokens(n) { stats.tokens += n; },
  };
  const personalityManager = {
    buildSystemPrompt() { return 'system-prompt'; },
  };
  const client = new ApiClient(
    { getAll: () => config },
    chatManager,
    statsTracker,
    personalityManager,
    null,
  );
  return { client, chatManager, stats, config };
}

async function withMockFetch(mockFn, run) {
  const original = globalThis.fetch;
  globalThis.fetch = mockFn;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('ApiClient.extractScene 正确解析中英文括号与无标签文本', () => {
  assert.deepEqual(
    ApiClient.extractScene('[场景:工作]老大代码写得很顺喵！'),
    { scene: 'work', reply: '老大代码写得很顺喵！' },
  );
  assert.deepEqual(
    ApiClient.extractScene('【场景：娱乐】这局要赢了喵！'),
    { scene: 'fun', reply: '这局要赢了喵！' },
  );
  assert.deepEqual(
    ApiClient.extractScene('（:其他）先喝口水歇会儿喵'),
    { scene: 'other', reply: '先喝口水歇会儿喵' },
  );
  assert.deepEqual(
    ApiClient.extractScene('  普通台词没有标签  '),
    { scene: null, reply: '普通台词没有标签' },
  );
});

test('sendScreenshot 校验端点/模型/Key，且多服务商模式下不跨服务商串用旧单 Key', async () => {
  const { client: noUrl } = createHarness({ apiEndpoint: '   ' });
  await assert.rejects(
    () => noUrl.sendScreenshot('data:image/jpeg;base64,AAA'),
    /API 地址未配置/,
  );

  const { client: badUrl } = createHarness({ apiEndpoint: 'not-a-url' });
  await assert.rejects(
    () => badUrl.sendScreenshot('data:image/jpeg;base64,AAA'),
    /API 地址格式不正确/,
  );

  // 已有多服务商 apiKeys 时，切到未填 Key 的服务商不应串用另一个服务商的旧 apiKey
  const { client: crossProvider } = createHarness({
    provider: 'alibaba',
    apiEndpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey: 'sk-deepseek-old',
    apiKeys: { deepseek: 'sk-deepseek-old' },
    model: 'qwen3-vl-flash',
  });
  await assert.rejects(
    () => crossProvider.sendScreenshot('data:image/jpeg;base64,AAA'),
    /API Key 未配置/,
  );

  const { client: noModel } = createHarness({ model: '  ' });
  await assert.rejects(
    () => noModel.sendScreenshot('data:image/jpeg;base64,AAA'),
    /视觉模型未配置/,
  );

  // 旧版未迁移配置（apiKeys 为空）仍兼容单 apiKey，并自动 trim 首尾空白
  const { client: legacy } = createHarness({
    apiEndpoint: ' https://api.deepseek.com/v1/chat/completions ',
    apiKey: ' sk-legacy-key ',
    apiKeys: {},
    model: ' deepseek-flash ',
  });
  let capturedUrl = '';
  let capturedAuth = '';
  let capturedModel = '';
  await withMockFetch(async (url, opts) => {
    capturedUrl = url;
    capturedAuth = opts.headers.Authorization;
    capturedModel = JSON.parse(opts.body).model;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ finish_reason: 'stop', message: { content: '[场景:工作]收到喵' } }],
        usage: { total_tokens: 42 },
      }),
    };
  }, async () => {
    const res = await legacy.sendScreenshot('data:image/jpeg;base64,AAA', { retryDelayMs: 0 });
    assert.deepEqual(res, { reply: '收到喵', scene: 'work' });
  });
  assert.equal(capturedUrl, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(capturedAuth, 'Bearer sk-legacy-key');
  assert.equal(capturedModel, 'deepseek-flash');
});

test('sendScreenshot 遇到 400 自动去掉思考参数重试，且不占截断重试次数', async () => {
  const { client, stats, chatManager } = createHarness();
  const bodies = [];
  await withMockFetch(async (_url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (bodies.length === 1) {
      return { ok: false, status: 400, text: async () => '{"error":"thinking unsupported"}' };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ finish_reason: 'stop', message: { content: '[场景:娱乐]打怪加油喵！' } }],
        usage: { total_tokens: 100 },
      }),
    };
  }, async () => {
    const res = await client.sendScreenshot('data:image/jpeg;base64,AAA', { retryDelayMs: 0 });
    assert.deepEqual(res, { reply: '打怪加油喵！', scene: 'fun' });
  });

  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
  assert.equal('thinking' in bodies[1], false);
  assert.equal(stats.messages, 1);
  assert.equal(stats.tokens, 100);
  assert.equal(chatManager.getMessages().length, 2);
});

test('sendScreenshot 截断时按 300→600→900 提高预算，末次仍为空则回落早期非空片段', async () => {
  const { client } = createHarness();
  const maxTokensList = [];
  await withMockFetch(async (_url, opts) => {
    const body = JSON.parse(opts.body);
    maxTokensList.push(body.max_tokens);
    const content = maxTokensList.length === 1 ? '[场景:工作]先保存代码喵' : '';
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ finish_reason: 'length', message: { content } }],
        usage: { total_tokens: 300 },
      }),
    };
  }, async () => {
    const res = await client.sendScreenshot('data:image/jpeg;base64,AAA', { retryDelayMs: 0 });
    assert.equal(res.reply, '先保存代码喵');
  });
  assert.deepEqual(maxTokensList, [300, 600, 900]);
});

test('sendScreenshot 取消或失败时会回滚已写入的用户消息，且历史请求不重复携带旧截图', async () => {
  const { client, chatManager } = createHarness();

  // 1. 失败回滚
  await withMockFetch(async () => ({
    ok: false,
    status: 401,
    text: async () => 'unauthorized',
  }), async () => {
    await assert.rejects(
      () => client.sendScreenshot('data:image/jpeg;base64,IMG1', { retryDelayMs: 0 }),
      /401/,
    );
  });
  assert.equal(chatManager.getMessages().length, 0);

  // 2. 取消回滚
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => client.sendScreenshot('data:image/jpeg;base64,IMG2', { signal: controller.signal }),
    (err) => err.name === 'AbortError',
  );
  assert.equal(chatManager.getMessages().length, 0);

  // 3. 连续两轮：第二轮请求体中历史用户消息不再包含第一轮截图
  const sentMessages = [];
  await withMockFetch(async (_url, opts) => {
    sentMessages.push(JSON.parse(opts.body).messages);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ finish_reason: 'stop', message: { content: '[场景:工作]继续加油喵' } }],
      }),
    };
  }, async () => {
    await client.sendScreenshot('data:image/jpeg;base64,IMG_TURN_1', { retryDelayMs: 0 });
    await client.sendScreenshot('data:image/jpeg;base64,IMG_TURN_2', { retryDelayMs: 0 });
  });

  assert.equal(sentMessages.length, 2);
  const turn2UserMsgs = sentMessages[1].filter((m) => m.role === 'user');
  assert.equal(turn2UserMsgs.length, 2);
  assert.equal(turn2UserMsgs[0].content.some((c) => c.type === 'image_url'), false);
  assert.equal(turn2UserMsgs[1].content.some((c) => c.type === 'image_url'), true);

  // 历史记录中保存了场景分类供记录面板展示，但不会泄漏进后续发给 AI 的请求体
  const turn2AssistantMsgs = sentMessages[1].filter((m) => m.role === 'assistant');
  assert.equal(turn2AssistantMsgs.length, 1);
  assert.equal('scene' in turn2AssistantMsgs[0], false);

  const history = chatManager.getTextOnlyHistory();
  assert.equal(history.length, 4);
  assert.equal(history[0].scene, null);
  assert.equal(history[1].scene, 'work');
  assert.equal(history[2].scene, null);
  assert.equal(history[3].scene, 'work');
});
