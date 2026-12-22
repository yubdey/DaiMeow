import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { MOTION_ACTION_DEFINITIONS } from '../src/renderer/pet/action-definitions.js';

const require = createRequire(import.meta.url);
const {
  SCALE_PRESETS,
  MENU_CARD_WIDTH,
  MENU_MAX_CARD_HEIGHT,
  MENU_PAD,
  displayToScale,
  formatScale,
  extractMenuState,
  computeMenuWindowBounds,
  dispatchMenuCommand,
  createPetContextMenu,
} = require('../src/main/services/pet-context-menu.js');
const {
  MENU_ACTIONS,
  SCALE_PRESETS: RENDERER_SCALE_PRESETS,
  adjustSummary,
  computeCardTop,
} = require('../src/renderer/pet-menu/app.js');

test('菜单动作列表与桌宠动作定义唯一来源完全一致，调整摘要仅显示缩放倍数', () => {
  assert.deepEqual(
    MENU_ACTIONS,
    MOTION_ACTION_DEFINITIONS.map(({ id, label }) => ({ id, label })),
  );
  const labelById = Object.fromEntries(MENU_ACTIONS.map(({ id, label }) => [id, label]));
  assert.equal(labelById.ear_twitch_1, '耳朵抖动1');
  assert.equal(labelById.ear_twitch_2, '耳朵抖动2');
  assert.equal(labelById.eat_chips, '吃薯片');
  assert.equal(labelById.eat_two_chips, '两片薯片');
  assert.deepEqual([...RENDERER_SCALE_PRESETS], SCALE_PRESETS);
  assert.equal(adjustSummary({ petScale: 0.5 }), '1.0x');
  assert.equal(adjustSummary({ petScale: 0.375 }), '0.75x');
  assert.equal(adjustSummary({ petScale: 0.625 }), '1.25x');
});

test('缩放预设与显示值转换保持一致', () => {
  assert.deepEqual(SCALE_PRESETS, [0.75, 1.0, 1.25]);
  assert.equal(displayToScale(1.0), 0.5);
  assert.equal(displayToScale(0.75), 0.375);
  assert.equal(formatScale(1.0), '1.0x');
  assert.equal(formatScale(0.75), '0.75x');
  assert.equal(formatScale(1.25), '1.25x');
});

test('extractMenuState 规范化默认值与越界字段', () => {
  assert.deepEqual(extractMenuState({}), {
    petScale: 0.5,
    fixedPosition: false,
    mousePassthrough: false,
    alwaysOnTop: true,
  });
  assert.deepEqual(extractMenuState({
    petScale: 0.375,
    fixedPosition: true,
    mousePassthrough: 1,
    alwaysOnTop: false,
  }), {
    petScale: 0.375,
    fixedPosition: true,
    mousePassthrough: false,
    alwaysOnTop: false,
  });
  assert.equal(extractMenuState({ petScale: 1.5 }).petScale, 0.75);
  assert.equal(extractMenuState({ petScale: 0.1 }).petScale, 0.25);
});

test('computeMenuWindowBounds 与 computeCardTop 在固定透明画布内无闪烁展开', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };

  // 屏幕中部右击：窗口按最大高度固定，收起时卡片精确落在光标处，展开「动作」时自动上移不越界
  const mid = computeMenuWindowBounds({ anchorX: 400, anchorY: 500, workArea });
  assert.equal(mid.width, MENU_CARD_WIDTH + MENU_PAD.x * 2);
  assert.equal(mid.height, MENU_MAX_CARD_HEIGHT + MENU_PAD.top + MENU_PAD.bottom);
  assert.equal(mid.x, 400 - MENU_PAD.x);
  assert.equal(mid.y + mid.height, workArea.height);

  const collapsedTop = computeCardTop({
    anchorOffsetY: mid.anchorOffsetY,
    cardHeight: 329,
    winHeight: mid.height,
    padTop: mid.padTop,
    padBottom: mid.padBottom,
  });
  assert.equal(mid.y + collapsedTop, 500);

  const expandedTop = computeCardTop({
    anchorOffsetY: mid.anchorOffsetY,
    cardHeight: 549,
    winHeight: mid.height,
    padTop: mid.padTop,
    padBottom: mid.padBottom,
  });
  assert.equal(mid.y + expandedTop + 549 + mid.padBottom, workArea.height);

  // 多显示器右下角右击：窗口自动回拉到目标显示器工作区内
  const secondArea = { x: 1920, y: 0, width: 1280, height: 720 };
  const corner = computeMenuWindowBounds({ anchorX: 3190, anchorY: 700, workArea: secondArea });
  assert.equal(corner.x + corner.width, secondArea.x + secondArea.width);
  assert.equal(corner.y + corner.height, secondArea.y + secondArea.height);
});

test('dispatchMenuCommand 覆盖全部菜单操作并正确传递参数', async () => {
  const calls = [];
  let state = {
    petScale: 0.5,
    fixedPosition: false,
    mousePassthrough: false,
    alwaysOnTop: true,
  };
  const actions = {
    getState: () => ({ ...state }),
    playAction: (action) => { calls.push(['playAction', action]); },
    setScale: (scale) => { state.petScale = scale; calls.push(['setScale', scale]); },
    setFixedPosition: (v) => { state.fixedPosition = v; calls.push(['setFixedPosition', v]); },
    setPassthrough: (v) => { state.mousePassthrough = v; calls.push(['setPassthrough', v]); },
    setAlwaysOnTop: (v) => { state.alwaysOnTop = v; calls.push(['setAlwaysOnTop', v]); },
    resetDefaults: () => {
      state = {
        petScale: 0.5,
        fixedPosition: false,
        mousePassthrough: false,
        alwaysOnTop: true,
      };
      calls.push(['resetDefaults']);
    },
    openControlWindow: () => { calls.push(['openControlWindow']); },
    quit: () => { calls.push(['quit']); },
  };

  await dispatchMenuCommand(actions, 'playAction', { action: 'cheer' });
  await dispatchMenuCommand(actions, 'setScale', { scale: 0.625 });
  await dispatchMenuCommand(actions, 'setFixedPosition', { enabled: true });
  await dispatchMenuCommand(actions, 'setPassthrough', { enabled: true });
  await dispatchMenuCommand(actions, 'setAlwaysOnTop', { enabled: false });
  const afterReset = await dispatchMenuCommand(actions, 'resetDefaults');
  await dispatchMenuCommand(actions, 'openControlWindow');
  await dispatchMenuCommand(actions, 'quit');

  assert.deepEqual(afterReset, {
    petScale: 0.5,
    fixedPosition: false,
    mousePassthrough: false,
    alwaysOnTop: true,
  });
  assert.deepEqual(calls, [
    ['playAction', 'cheer'],
    ['setScale', 0.625],
    ['setFixedPosition', true],
    ['setPassthrough', true],
    ['setAlwaysOnTop', false],
    ['resetDefaults'],
    ['openControlWindow'],
    ['quit'],
  ]);
});

test('createPetContextMenu 仅在隐藏态定尺寸，显示后不再 setBounds 并支持完整交互', async () => {
  const ipcListeners = new Map();
  const ipcHandlers = new Map();
  let createdCount = 0;
  let lastWin = null;
  let lastOptions = null;

  class FakeBrowserWindow {
    constructor(opts) {
      createdCount += 1;
      lastWin = this;
      lastOptions = opts;
      this.visible = false;
      this.destroyed = false;
      this.focused = false;
      this.moveTopCalls = 0;
      this.setBoundsCalls = 0;
      this.setBoundsWhileVisible = 0;
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.sent = [];
      this.events = new Map();
      this.webContents = {
        once: (ev, cb) => {
          if (ev === 'did-finish-load') queueMicrotask(cb);
        },
        send: (ch, payload) => { this.sent.push({ ch, payload }); },
      };
    }
    setMenuBarVisibility() {}
    setAlwaysOnTop() {}
    moveTop() { this.moveTopCalls += 1; }
    loadFile() {}
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setBounds(b) {
      this.setBoundsCalls += 1;
      if (this.visible) this.setBoundsWhileVisible += 1;
      this.bounds = { ...b };
    }
    show() { this.visible = true; }
    focus() { this.focused = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; }
    on(ev, cb) { this.events.set(ev, cb); }
    emit(ev) { this.events.get(ev)?.(); }
  }

  const fakeDeps = {
    BrowserWindow: FakeBrowserWindow,
    screen: {
      getCursorScreenPoint: () => ({ x: 300, y: 200 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    },
    ipcMain: {
      on: (ch, fn) => ipcListeners.set(ch, fn),
      removeListener: (ch) => ipcListeners.delete(ch),
      handle: (ch, fn) => ipcHandlers.set(ch, fn),
      removeHandler: (ch) => ipcHandlers.delete(ch),
    },
  };

  let openControlCalls = 0;
  let playedAction = null;
  let scaleVal = 0.5;
  let passthroughVal = false;
  let topmostVal = true;
  const menu = createPetContextMenu({
    getState: () => ({
      petScale: scaleVal,
      mousePassthrough: passthroughVal,
      alwaysOnTop: topmostVal,
    }),
    isPetVisible: () => true,
    playAction: (a) => { playedAction = a; },
    setScale: (s) => { scaleVal = s; },
    setPassthrough: (v) => { passthroughVal = v; },
    setAlwaysOnTop: (v) => { topmostVal = v; },
    openControlWindow: () => { openControlCalls += 1; },
  }, fakeDeps);

  const fakePetWin = { isDestroyed: () => false, isVisible: () => true };

  // 没右击前不创建窗口（按需加载）
  assert.equal(createdCount, 0);

  await menu.popup(fakePetWin);
  assert.equal(createdCount, 1);
  assert.equal(lastOptions.webPreferences.backgroundThrottling, false);
  assert.equal(lastOptions.webPreferences.contextIsolation, true);
  assert.equal(lastOptions.webPreferences.nodeIntegration, false);
  assert.equal(lastWin.setBoundsCalls, 1);
  assert.equal(lastWin.setBoundsWhileVisible, 0);
  assert.equal(lastWin.sent.length, 1);
  assert.equal(lastWin.sent[0].ch, 'pet-menu:open');
  const reqId = lastWin.sent[0].payload.requestId;

  // 渲染端布局完成后通知 ready，窗口直接显示（不再二次 setBounds）
  ipcListeners.get('pet-menu:ready')(
    { sender: lastWin.webContents },
    { requestId: reqId },
  );
  assert.equal(lastWin.isVisible(), true);
  assert.equal(lastWin.setBoundsCalls, 1);
  assert.equal(lastWin.setBoundsWhileVisible, 0);

  // 切换缩放保持菜单打开，且不触发 moveTop / setBounds
  const moveTopBeforeScale = lastWin.moveTopCalls;
  await ipcHandlers.get('pet-menu:command')(
    { sender: lastWin.webContents },
    { command: 'setScale', payload: { scale: 0.625 } },
  );
  assert.equal(scaleVal, 0.625);
  assert.equal(lastWin.isVisible(), true);
  assert.equal(lastWin.moveTopCalls, moveTopBeforeScale);
  assert.equal(lastWin.setBoundsWhileVisible, 0);

  // 切换置于顶层保持菜单打开，并把菜单重新抬到最前避免被桌宠盖住
  await ipcHandlers.get('pet-menu:command')(
    { sender: lastWin.webContents },
    { command: 'setAlwaysOnTop', payload: { enabled: true } },
  );
  assert.equal(lastWin.isVisible(), true);
  assert.equal(lastWin.moveTopCalls, moveTopBeforeScale + 1);

  // 点播动作后自动关闭菜单
  await ipcHandlers.get('pet-menu:command')(
    { sender: lastWin.webContents },
    { command: 'playAction', payload: { action: 'hello' } },
  );
  assert.equal(playedAction, 'hello');
  assert.equal(lastWin.isVisible(), false);

  // 重新打开菜单，开启鼠标穿透后自动收起菜单
  await menu.popup(fakePetWin);
  ipcListeners.get('pet-menu:ready')(
    { sender: lastWin.webContents },
    { requestId: lastWin.sent.at(-1).payload.requestId },
  );
  assert.equal(lastWin.isVisible(), true);
  await ipcHandlers.get('pet-menu:command')(
    { sender: lastWin.webContents },
    { command: 'setPassthrough', payload: { enabled: true } },
  );
  assert.equal(passthroughVal, true);
  assert.equal(lastWin.isVisible(), false);

  // 失焦自动隐藏并防 blur 竞态闪开
  await menu.popup(fakePetWin);
  ipcListeners.get('pet-menu:ready')(
    { sender: lastWin.webContents },
    { requestId: lastWin.sent.at(-1).payload.requestId },
  );
  assert.equal(lastWin.isVisible(), true);
  lastWin.emit('blur');
  assert.equal(lastWin.isVisible(), false);
  await menu.popup(fakePetWin);
  assert.equal(lastWin.isVisible(), false);

  // 触发打开主界面会同步关闭菜单并唤起控制面板
  await menu.popup(fakePetWin);
  ipcListeners.get('pet-menu:ready')(
    { sender: lastWin.webContents },
    { requestId: lastWin.sent.at(-1).payload.requestId },
  );
  assert.equal(lastWin.isVisible(), true);
  await ipcHandlers.get('pet-menu:command')(
    { sender: lastWin.webContents },
    { command: 'openControlWindow' },
  );
  assert.equal(openControlCalls, 1);
  assert.equal(lastWin.isVisible(), false);
  assert.equal(lastWin.setBoundsWhileVisible, 0);

  menu.destroy();
  assert.equal(lastWin.isDestroyed(), true);
  assert.equal(ipcListeners.size, 0);
  assert.equal(ipcHandlers.size, 0);
});

test('createPetContextMenu 在窗口尚未加载完成时被 destroy 不会留下悬挂 Promise', async () => {
  const ipcListeners = new Map();
  const ipcHandlers = new Map();

  class SlowBrowserWindow {
    constructor(opts) {
      this.destroyed = false;
      this.visible = false;
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.events = new Map();
      this.webContents = {
        once: () => {},
        send: () => {},
      };
    }
    setMenuBarVisibility() {}
    setAlwaysOnTop() {}
    loadFile() {}
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setBounds() {}
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; }
    on(ev, cb) { this.events.set(ev, cb); }
  }

  const fakeDeps = {
    BrowserWindow: SlowBrowserWindow,
    screen: {
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    },
    ipcMain: {
      on: (ch, fn) => ipcListeners.set(ch, fn),
      removeListener: (ch) => ipcListeners.delete(ch),
      handle: (ch, fn) => ipcHandlers.set(ch, fn),
      removeHandler: (ch) => ipcHandlers.delete(ch),
    },
  };

  const menu = createPetContextMenu({ getState: () => ({}) }, fakeDeps);
  const fakePetWin = { isDestroyed: () => false, isVisible: () => true };

  const popupPromise = menu.popup(fakePetWin);
  menu.destroy();
  await popupPromise;
  assert.equal(ipcListeners.size, 0);
  assert.equal(ipcHandlers.size, 0);
});
