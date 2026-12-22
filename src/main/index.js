const { app, screen } = require('electron');
const { createControlWindow, createPetWindow } = require('./windows');

// Fix taskbar icon association on Windows.
// Without an AppUserModelID, Windows cannot reliably associate the window
// with an icon when launched via `npx electron .`, showing a generic icon.
// 这个值必须和 package.json 的 build.appId 完全一致：Windows 靠它把「固定到任务栏的
// 快捷方式」和「运行中的窗口」归成同一个图标。electron-builder 用的就是 appId，
// 两边不一致时可能出现两个图标。改这里，不要改 appId（appId 变了老用户没法覆盖升级）。
app.setAppUserModelId('com.yubdey.daimeow');
const { createTray } = require('./tray');
const { registerIpcHandlers } = require('./ipc-handlers');
const { load: loadConfig, getAll: getConfig } = require('./services/config-store');
const { ChatManager } = require('./services/chat-manager');
const { StatsTracker } = require('./services/stats-tracker');
const { IdleDetector } = require('./services/idle-detector');
const { MousePoller } = require('./services/mouse-poller');
const { ApiClient } = require('./services/api-client');
const { captureScreen } = require('./services/screenshot');
const { ModelServer } = require('./services/model-server');
const { PersonalityManager } = require('./services/personality-manager');
const { GamepadPoller } = require('./services/gamepad-poller');
const { PetDragController } = require('./services/pet-drag');
const { NoticeManager } = require('./services/notice-manager');
const { ModelCatalogManager } = require('./services/model-catalog');
const { LifeTagsManager } = require('./services/life-tags-manager');
const { createClickObserveController } = require('./services/click-observe');
const { save: saveConfig } = require('./services/config-store');

let controlWindow = null;
let petWindow = null;
let tray = null;

// Services
const chatManager = new ChatManager();
const statsTracker = new StatsTracker();
const modelServer = new ModelServer();
const personalityManager = new PersonalityManager();
const noticeManager = new NoticeManager();
const modelCatalog = new ModelCatalogManager();
const lifeTagsManager = new LifeTagsManager();
let apiClient = null;
let idleDetector = null;
let mousePoller = null;
let gamepadPoller = null;
const petDragController = new PetDragController(() => petWindow, getConfig);
let screenshotTimer = null;
let cycleGeneration = 0;
let activeCycleController = null;
let cycleRunning = false;
let petWindowReadyPromise = null;
let petWindowReadyResolve = null;
let petWindowReadyReject = null;
let petMoveSaveTimer = null;
let petContextMenu = null;
let stopAllPollersFn = null;

// 左键点击桌宠立即识屏：内置 5s CD，触发时立即重排定时器，并在本次对话完成后再次对齐间隔
const clickObserveController = createClickObserveController({
  isLoopRunning: () => screenshotTimer !== null,
  isCycleRunning: () => cycleRunning,
  onTrigger: () => {
    if (idleDetector) idleDetector.markActive();
    applyScreenshotInterval();
    runCycle(cycleGeneration, { ignoreIdle: true, resetTimerOnComplete: true });
  },
});

// ── 单实例保护 ────────────────────────────────────────────────────────────
// 重复双击 start.bat（或反复点快捷方式）会拉起多个完整实例：出现多个控制面板、
// 多个托盘图标；更麻烦的是两边都能各自跑截图循环（API 消耗翻倍），
// 而且会并发写同一份 config / totals / life-tags（后写的覆盖先写的）。
// 所以第二个实例直接退出，并把已有实例的控制面板叫回前台。
// 锁按 userData 目录隔离：带 --user-data-dir 的测试实例不受影响，可以并存。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // 面板被关掉（已销毁）后再双击一次快捷方式，这里会把它重建出来
    showControlWindow();
  });
}

app.whenReady().then(async () => {
  // 没抢到锁的实例上面已经 quit 了，这里不再初始化任何东西
  // （否则它会照样建窗口、起截图循环，等于没拦）
  if (!gotSingleInstanceLock) return;

  console.log('[DaiMeow] App ready');

  // Start local HTTP server for model files
  await modelServer.start();

  loadConfig();
  modelCatalog.load();

  // 词条系统与历史运行总时长对齐，保证家里蹲的"总使用"和主页显示一致
  lifeTagsManager.syncWithStatsTracker(statsTracker.totalUptime);
  // 恢复上次选中的人格（配置在 app ready 后才加载，所以在这里同步）
  personalityManager.loadFromConfig();

  ensureControlWindow();
  tray = createTray(showControlWindow);

  apiClient = new ApiClient(
    { getAll: getConfig },
    chatManager,
    statsTracker,
    personalityManager,
    modelCatalog
  );

  const stopAllPollers = () => {
    if (mousePoller) { mousePoller.stop(); mousePoller = null; }
    if (gamepadPoller) { gamepadPoller.stop(); gamepadPoller = null; }
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('pet:gamepad-probe', false);
    }
  };
  stopAllPollersFn = stopAllPollers;

  const ipcResult = registerIpcHandlers({
    getPetWindow: () => petWindow,
    ensurePetWindow,
    markPetReady,
    getControlWindow: () => controlWindow,
    showControlWindow,
    getChatManager: () => chatManager,
    getModelServer: () => modelServer,
    getPersonalityManager: () => personalityManager,
    getNoticeManager: () => noticeManager,
    getModelCatalog: () => modelCatalog,
    getLifeTagsManager: () => lifeTagsManager,
    getStatsTracker: () => statsTracker,
    getPetDrag: () => petDragController,
    startMousePoller: () => {
      if (!mousePoller) {
        mousePoller = new MousePoller(petWindow, { intervalMs: 50 });
        mousePoller.start();
      }
      // 手柄支持默认关闭（config.gamepadEnabled）。开启时也不直接起 XInput 轮询：
      // 先让渲染层用 Chromium 自带的 Gamepad API 探一下有没有真手柄，
      // 探到了（pet:gamepad-presence）才起那个常驻 PowerShell 进程。
      // 注意：探测的触发点在 startLoop() 里 —— 这里（control:start 中途）循环还没起来，
      // 判断"是否已启动"会永远为假，探测就发不出去。
    },
    startGamepadPoller,
    stopPollers: stopAllPollers,
    isLoopRunning: () => screenshotTimer !== null,
    startLoop,
    stopLoop,
    applyScreenshotInterval,
    triggerClickObserve: () => clickObserveController.trigger(),
    // 桌宠右键菜单里的「关闭呆喵」：跟托盘退出走同一条路径
    quitApp: () => {
      app.quit();
    },
  });
  petContextMenu = ipcResult ? ipcResult.petContextMenu : null;

  // 后台异步检查远程公告，不阻塞启动；失败静默
  noticeManager.check().then((notice) => {
    if (notice) sendWhenControlReady('main:show-notice', notice);
  });

  // 后台异步拉取最新视觉模型目录（GitHub Pages 主源 + jsDelivr 备源），失败静默保留本地
  modelCatalog.refresh().then((result) => {
    if (result && result.updated) {
      sendWhenControlReady('main:models-updated', result.catalog);
    }
  });
});

/** 向控制面板推送启动期异步消息：若渲染页尚未加载完成，等到 did-finish-load 再发，避免首屏丢消息 */
function sendWhenControlReady(channel, payload) {
  const win = controlWindow;
  if (!win || win.isDestroyed()) return;
  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    });
    return;
  }
  win.webContents.send(channel, payload);
}

/** 控制面板窗口：还在就复用，被关掉过（已销毁）就重新建一个 */
function ensureControlWindow() {
  if (controlWindow && !controlWindow.isDestroyed()) return controlWindow;
  controlWindow = createControlWindow();
  // 关掉窗口 = 真的销毁（不再只是 hide），把常驻的那个渲染进程还回去；
  // 下次从托盘、或再双击一次快捷方式进来时按需重建。
  // 重建后渲染层会自己拉一遍配置 / 统计 / 运行状态（app.js 末尾的 Init 段），
  // 所以不会出现"面板开了但数据是 0、状态显示成未启动"。
  controlWindow.on('closed', () => { controlWindow = null; });
  return controlWindow;
}

function showControlWindow() {
  const win = ensureControlWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function sendPetVisibility(visible) {
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send('pet:visibility-changed', visible);
  }
}

function ensurePetWindow() {
  if (petWindow && !petWindow.isDestroyed()) {
    return petWindowReadyPromise || Promise.resolve(petWindow);
  }

  petWindowReadyPromise = new Promise((resolve, reject) => {
    petWindowReadyResolve = resolve;
    petWindowReadyReject = reject;
  });

  let win;
  try {
    win = createPetWindow();
    petWindow = win;
  } catch (err) {
    petWindowReadyResolve = null;
    petWindowReadyReject = null;
    petWindowReadyPromise = null;
    throw err;
  }

  win.webContents.once('did-fail-load', (event, code, description) => {
    if (petWindowReadyReject) {
      petWindowReadyReject(new Error(`Pet window failed to load (${code}): ${description}`));
      petWindowReadyResolve = null;
      petWindowReadyReject = null;
    }
    if (!win.isDestroyed()) win.destroy();
  });

  win.on('show', () => sendPetVisibility(true));
  win.on('hide', () => {
    petDragController.stop();
    if (petContextMenu) petContextMenu.hide();
    sendPetVisibility(false);
  });

  // Sync position sliders after native drag (debounced)
  win.on('move', () => {
    // 程序化调整（setSize/setPosition）产生的 move 事件在时间戳窗口内直接忽略
    if (win._skipMoveUntil && Date.now() < win._skipMoveUntil) return;
    if (petMoveSaveTimer) clearTimeout(petMoveSaveTimer);
    petMoveSaveTimer = setTimeout(() => {
      if (win.isDestroyed()) return;
      const { width: screenW, height: screenH } = screen.getPrimaryDisplay().bounds;
      const bounds = win.getBounds();
      const x = screenW > bounds.width ? bounds.x / (screenW - bounds.width) : 0;
      const y = screenH > bounds.height ? bounds.y / (screenH - bounds.height) : 0;
      saveConfig({ petPositionX: Math.max(0, Math.min(1, x)), petPositionY: Math.max(0, Math.min(1, y)) });
      if (controlWindow && !controlWindow.isDestroyed()) {
        controlWindow.webContents.send('main:position-sync', {
          x: Math.round(Math.max(0, Math.min(1, x)) * 100),
          y: Math.round(Math.max(0, Math.min(1, y)) * 100),
        });
      }
    }, 300);
  });

  win.on('closed', () => {
    petDragController.stop();
    if (petContextMenu) petContextMenu.hide();
    if (petMoveSaveTimer) {
      clearTimeout(petMoveSaveTimer);
      petMoveSaveTimer = null;
    }
    if (petWindowReadyReject) {
      petWindowReadyReject(new Error('Pet window closed before ready'));
    }
    petWindowReadyResolve = null;
    petWindowReadyReject = null;
    petWindowReadyPromise = null;
    if (petWindow === win) {
      petWindow = null;
      // 桌宠窗口若被意外关闭（如聚焦后按 Alt+F4 或渲染进程崩溃），
      // 必须同步停掉截图循环与轮询器并通知控制面板，避免后台空转扣费与 UI 状态卡死。
      const wasRunning = screenshotTimer !== null;
      stopLoop();
      if (stopAllPollersFn) stopAllPollersFn();
      if (wasRunning && controlWindow && !controlWindow.isDestroyed()) {
        controlWindow.webContents.send('main:status-change', 'stopped');
      }
    }
  });

  return petWindowReadyPromise;
}

function markPetReady() {
  if (!petWindowReadyResolve || !petWindow || petWindow.isDestroyed()) return;
  const resolve = petWindowReadyResolve;
  petWindowReadyResolve = null;
  petWindowReadyReject = null;
  resolve(petWindow);
}

function startGamepadPoller() {
  if (gamepadPoller || screenshotTimer === null || !petWindow || petWindow.isDestroyed()) return;
  console.log('[Gamepad] 检测到手柄，启动 XInput 轮询');
  gamepadPoller = new GamepadPoller(petWindow);
  gamepadPoller.start();
}

/**
 * 点「启动」时判断要不要起 XInput 轮询。
 *
 * 不能只靠渲染层的 Chromium Gamepad API 判断：实测「应用启动前就插好」的手柄
 * 不会出现在 navigator.getGamepads() 里，永远是 [null,null,null,null]，
 * 用户在桌宠窗口上点过（userActivation.hasBeenActive = true）也照样看不到；
 * 只有拔掉再插一次、产生「设备到达」事件之后，Chromium 才会枚举到它。
 * 所以启动时这一次判断直接问 XInput —— 它读的是驱动，不受这个限制。
 *
 * 渲染层那条探测保留：它负责覆盖「启动之后才插上的非 XInput 手柄」。
 */
async function probeGamepadOnceAndStart() {
  if (gamepadPoller || screenshotTimer === null) return;
  if (!petWindow || petWindow.isDestroyed()) return;
  const found = await GamepadPoller.probeOnce();
  if (found && screenshotTimer !== null && petWindow && !petWindow.isDestroyed()) {
    startGamepadPoller();
  }
}

app.on('window-all-closed', () => {});
app.on('before-quit', () => {
  stopLoop();
  chatManager.clear();
  if (petContextMenu) { petContextMenu.destroy(); petContextMenu = null; }
  if (mousePoller) { mousePoller.stop(); }
  if (gamepadPoller) { gamepadPoller.stop(); }
  petDragController.stop();
  modelServer.stop();
});
app.on('activate', () => {
  showControlWindow();
});

/**
 * 截图间隔（毫秒）。配置损坏或被人为改成 0 时不要退化成"疯狂截图"
 * （会不停烧 API 额度），所以夹在 5~30 秒 —— 与设置面板滑块的取值范围一致。
 * 注意：范围以外的历史配置（比如早先设过 60 秒）会被夹进这个区间。
 */
function readScreenshotIntervalMs() {
  const sec = Math.min(30, Math.max(5, parseInt(getConfig().screenshotInterval, 10) || 15));
  return sec * 1000;
}

/**
 * 按最新的「截图间隔」重排截图定时器。
 *
 * 间隔是在 startLoop 里一次性读进 setInterval 的，所以运行中改配置只写盘没用 ——
 * 旧定时器还会按老间隔一直跑下去，必须停一下再启动才会用新值。
 * 这里在保存配置后立刻重排：清掉旧定时器、用新间隔重新计时。
 * 循环没在跑时什么都不做（下次 startLoop 本来就会读到新值）。
 *
 * @returns {boolean} 是否真的重排了
 */
function applyScreenshotInterval() {
  if (screenshotTimer === null) return false;
  const generation = cycleGeneration;
  // 统计/落盘那两个定时器挂在截图定时器上（见 startLoop 末尾），重排时要一起搬过去
  const statsTimer = screenshotTimer._statsTimer;
  const flushTimer = screenshotTimer._flushTimer;
  clearInterval(screenshotTimer);
  screenshotTimer = setInterval(() => runCycle(generation), readScreenshotIntervalMs());
  screenshotTimer._statsTimer = statsTimer;
  screenshotTimer._flushTimer = flushTimer;
  return true;
}

function startLoop() {
  // Defensive: clear any existing loop to avoid duplicate timers
  stopLoop();
  const generation = cycleGeneration;

  idleDetector = new IdleDetector({
    // 无操作多久算闲置（秒）：180 = 3 分钟。闲置时会暂停截图循环，也不计入使用时长
    threshold: 180,
    onIdleChange: (idle) => {
      statsTracker.setIdle(idle);
      if (controlWindow && !controlWindow.isDestroyed()) {
        controlWindow.webContents.send('main:status-change', idle ? 'idle' : 'running');
      }
    },
  });
  idleDetector.start();

  statsTracker.start();

  runCycle(generation);
  screenshotTimer = setInterval(() => runCycle(generation), readScreenshotIntervalMs());

  // 手柄支持（默认关闭）：开关打开时，让渲染层用 Chromium 自带的 Gamepad API 探测有没有真手柄；
  // 只有探到手柄（pet:gamepad-presence）才会去起 XInput 轮询那个常驻 PowerShell 进程。
  // 注意：Chromium 那条路对「启动前就插好的手柄」无效（原因见 probeGamepadOnceAndStart），
  // 所以这里同时直接用 XInput 问一次。
  if (getConfig().gamepadEnabled === true) {
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('pet:gamepad-probe', true);
    }
    probeGamepadOnceAndStart();
  }

  const statsTimer = setInterval(() => {
    if (statsTracker.status === 'running') {
      statsTracker.addUptime(1);
      lifeTagsManager.tick(); // 词条时段统计（仅 running，idle 不计）
    }
    if (controlWindow && !controlWindow.isDestroyed()) {
      controlWindow.webContents.send('main:stats-update', statsTracker.getStats());
    }
  }, 1000);

  // 统计累计值每 30 秒落盘一次（避免每秒同步写磁盘）
  const flushTimer = setInterval(() => {
    statsTracker.flush();
    lifeTagsManager.flush();
  }, 30000);

  screenshotTimer._statsTimer = statsTimer;
  screenshotTimer._flushTimer = flushTimer;
}

function stopLoop() {
  // 使上一轮请求失效，并取消正在进行的 fetch，避免停止后迟到回复继续写入界面。
  cycleGeneration += 1;
  if (activeCycleController) {
    activeCycleController.abort();
    activeCycleController = null;
  }
  cycleRunning = false;
  clickObserveController.reset();
  if (idleDetector) { idleDetector.stop(); idleDetector = null; }
  if (screenshotTimer) {
    clearInterval(screenshotTimer._statsTimer);
    clearInterval(screenshotTimer._flushTimer);
    clearInterval(screenshotTimer);
    screenshotTimer = null;
  }
  statsTracker.flush();
  statsTracker.stop();
  lifeTagsManager.flush();
  // 注意：不在此停止 mousePoller/gamepadPoller。
  // 它们是视线追踪功能，与截图循环独立；stopLoop 会被 startLoop 开头调用，
  // 若在此停 poller 会把刚启动的追踪清掉。poller 仅在 control:stop / 退出时停。
}

/** 呆喵当前所在显示器的 id（多显示器时决定截哪块屏；取不到返回 null，由截图侧回退） */
function getPetDisplayId() {
  try {
    if (!petWindow || petWindow.isDestroyed()) return null;
    const bounds = petWindow.getBounds();
    return screen.getDisplayNearestPoint({
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    }).id;
  } catch (err) {
    return null;
  }
}

async function runCycle(generation = cycleGeneration, options = {}) {
  if (cycleRunning) return;
  if (generation !== cycleGeneration) return;
  if (!options.ignoreIdle && idleDetector && idleDetector.isIdle) return;

  cycleRunning = true;
  const controller = new AbortController();
  activeCycleController = controller;
  try {
    // 场景识别与台词共用同一次多模态请求（不会多发一次请求、也不多消耗图片 Token），
    // 所以固定每张都识别；原先的「场景识别频率」抽样开关已从设置里移除。
    const base64Image = await captureScreen({ displayId: getPetDisplayId() });
    if (generation !== cycleGeneration || controller.signal.aborted) return;
    const { reply, scene } = await apiClient.sendScreenshot(base64Image, {
      signal: controller.signal,
    });
    if (generation !== cycleGeneration || controller.signal.aborted) return;
    if (scene) lifeTagsManager.recordScene(scene);

    if (controlWindow && !controlWindow.isDestroyed()) {
      controlWindow.webContents.send('main:new-response', {
        role: 'assistant',
        content: reply,
        scene: scene || null,
        timestamp: Date.now(),
      });
    }

    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('pet:show-speech', reply);
    }

    // 点击主动触发的对话完成后，从这次对话重新计算下一轮定时截图间隔
    if (options.resetTimerOnComplete && generation === cycleGeneration && screenshotTimer !== null) {
      applyScreenshotInterval();
    }
  } catch (err) {
    if (generation !== cycleGeneration || controller.signal.aborted) return;
    console.error('Cycle error:', err.message);
    if (controlWindow && !controlWindow.isDestroyed()) {
      controlWindow.webContents.send('main:error', {
        code: 'API_ERROR',
        message: err.message,
        timestamp: Date.now(),
      });
    }
  } finally {
    if (activeCycleController === controller) activeCycleController = null;
    if (generation === cycleGeneration) cycleRunning = false;
  }
}
