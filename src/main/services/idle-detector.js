const { powerMonitor } = require('electron');

class IdleDetector {
  constructor(options = {}) {
    this.threshold = options.threshold || 180; // seconds（3 分钟无操作算闲置）
    this.isIdle = false;
    this.interval = null;
    this.onIdleChange = options.onIdleChange || null;
  }

  start() {
    this.interval = setInterval(() => {
      const idleTime = powerMonitor.getSystemIdleTime();
      const wasIdle = this.isIdle;
      this.isIdle = idleTime >= this.threshold;

      if (this.onIdleChange && wasIdle !== this.isIdle) {
        this.onIdleChange(this.isIdle);
      }
    }, 1000);
  }

  markActive() {
    if (!this.isIdle) return;
    this.isIdle = false;
    if (this.onIdleChange) {
      this.onIdleChange(false);
    }
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }
}

module.exports = { IdleDetector };
