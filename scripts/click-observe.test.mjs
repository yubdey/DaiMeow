import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  CLICK_OBSERVE_COOLDOWN_MS,
  createClickObserveController,
} = require('../src/main/services/click-observe.js');

test('默认内置 5 秒冷却：首次立即触发，5 秒内连点被拦截，满 5 秒后可再次触发', () => {
  let now = 10000;
  let running = true;
  let busy = false;
  let triggerCount = 0;

  const ctrl = createClickObserveController({
    now: () => now,
    isLoopRunning: () => running,
    isCycleRunning: () => busy,
    onTrigger: () => { triggerCount += 1; },
  });

  assert.equal(CLICK_OBSERVE_COOLDOWN_MS, 5000);

  // 首次点击立即触发
  const r1 = ctrl.trigger();
  assert.deepEqual(r1, { triggered: true, reason: 'ok', remainingMs: 0 });
  assert.equal(triggerCount, 1);

  // 1 秒后与 4.999 秒后连点均在 CD 内
  now = 11000;
  const r2 = ctrl.trigger();
  assert.deepEqual(r2, { triggered: false, reason: 'cooldown', remainingMs: 4000 });
  now = 14999;
  const r3 = ctrl.trigger();
  assert.deepEqual(r3, { triggered: false, reason: 'cooldown', remainingMs: 1 });
  assert.equal(triggerCount, 1);

  // 满 5 秒后允许再次触发
  now = 15000;
  const r4 = ctrl.trigger();
  assert.deepEqual(r4, { triggered: true, reason: 'ok', remainingMs: 0 });
  assert.equal(triggerCount, 2);
});

test('未运行或已有识屏请求进行中时不重复触发，且忙碌拦截不误消耗冷却', () => {
  let now = 20000;
  let running = false;
  let busy = false;
  let triggerCount = 0;

  const ctrl = createClickObserveController({
    now: () => now,
    isLoopRunning: () => running,
    isCycleRunning: () => busy,
    onTrigger: () => { triggerCount += 1; },
  });

  // 停止态不触发
  assert.deepEqual(ctrl.trigger(), { triggered: false, reason: 'stopped', remainingMs: 0 });
  assert.equal(triggerCount, 0);

  // 运行但正在执行自动截图周期：返回 busy，不写冷却时间戳
  running = true;
  busy = true;
  assert.deepEqual(ctrl.trigger(), { triggered: false, reason: 'busy', remainingMs: 0 });
  assert.equal(triggerCount, 0);

  // 自动周期结束后点击可立即触发
  busy = false;
  now = 21000;
  assert.deepEqual(ctrl.trigger(), { triggered: true, reason: 'ok', remainingMs: 0 });
  assert.equal(triggerCount, 1);
});

test('reset() 清除冷却状态，重启循环后首击不受上次冷却限制', () => {
  let now = 30000;
  let triggerCount = 0;
  const ctrl = createClickObserveController({
    now: () => now,
    isLoopRunning: () => true,
    isCycleRunning: () => false,
    onTrigger: () => { triggerCount += 1; },
  });

  assert.equal(ctrl.trigger().triggered, true);
  now = 31000;
  assert.equal(ctrl.trigger().reason, 'cooldown');

  ctrl.reset();
  assert.equal(ctrl.trigger().triggered, true);
  assert.equal(triggerCount, 2);
});
