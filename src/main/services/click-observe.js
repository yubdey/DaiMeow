// 左键点击桌宠立即识屏答复的节流与状态守卫（内置 5 秒冷却）。
// 独立成纯逻辑模块，便于单元测试覆盖连点冷却、忙碌互斥、停止重置等边界。
const CLICK_OBSERVE_COOLDOWN_MS = 5000;

/**
 * @param {{
 *   cooldownMs?: number,
 *   now?: () => number,
 *   isLoopRunning: () => boolean,
 *   isCycleRunning: () => boolean,
 *   onTrigger: () => void,
 * }} options
 */
function createClickObserveController({
  cooldownMs = CLICK_OBSERVE_COOLDOWN_MS,
  now = () => Date.now(),
  isLoopRunning,
  isCycleRunning,
  onTrigger,
}) {
  let lastTriggeredAt = -Infinity;

  return {
    trigger() {
      if (!isLoopRunning()) {
        return { triggered: false, reason: 'stopped', remainingMs: 0 };
      }

      const current = now();
      const elapsed = current - lastTriggeredAt;
      if (elapsed < cooldownMs) {
        return {
          triggered: false,
          reason: 'cooldown',
          remainingMs: Math.max(0, cooldownMs - elapsed),
        };
      }

      if (isCycleRunning()) {
        return { triggered: false, reason: 'busy', remainingMs: 0 };
      }

      lastTriggeredAt = current;
      onTrigger();
      return { triggered: true, reason: 'ok', remainingMs: 0 };
    },

    reset() {
      lastTriggeredAt = -Infinity;
    },

    getLastTriggeredAt() {
      return lastTriggeredAt;
    },
  };
}

module.exports = {
  CLICK_OBSERVE_COOLDOWN_MS,
  createClickObserveController,
};
