// 在桌宠身上点右键弹出的浮动调整菜单。
//
// 为什么菜单放在独立浮动窗口且采用「固定最大高度透明画布」：
// 1. 桌宠窗口只有 200x250 左右且支持低透明度，HTML 菜单画在里面会被边界裁切并跟着变透明；
// 2. 原生 Menu 无法承载「动作」3 列网格与折叠式「调整」面板；
// 3. 在 Windows 上对可见的透明 BrowserWindow 调 setBounds() 改尺寸会触发 DirectComposition
//    重建交换链，导致展开/收起「动作」「调整」时明显闪烁。改为在弹出前一次性按最大可用高度
//    定好透明窗口尺寸，展开/收起只在页面内纯 CSS 调整卡片 top 偏移，彻底消除闪烁。

const path = require('path');

// 菜单里提供的三档显示倍数（显示值 = 实际 petScale * 2）
const SCALE_PRESETS = [0.75, 1.0, 1.25];
const MENU_CARD_WIDTH = 194;
const MENU_MAX_CARD_HEIGHT = 620;
const MENU_PAD = Object.freeze({ x: 18, top: 12, bottom: 26 });
const BLUR_TOGGLE_SUPPRESS_MS = 220;

const displayToScale = (display) => display * 0.5;
const formatScale = (display) => `${Number(display).toFixed(2).replace(/0$/, '')}x`;

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function extractMenuState(config = {}) {
  return {
    petScale: clampNumber(config.petScale, 0.25, 0.75, 0.5),
    fixedPosition: config.fixedPosition === true,
    mousePassthrough: config.mousePassthrough === true,
    alwaysOnTop: config.alwaysOnTop !== false,
  };
}

/**
 * 弹出前一次性算出透明菜单窗口的固定边界与光标在窗口内的垂直锚点。
 * 菜单展开/收起期间不再改动窗口尺寸，只在渲染层按 anchorOffsetY 与当前卡片高度纯 CSS 夹取 top。
 */
function computeMenuWindowBounds({
  anchorX,
  anchorY,
  workArea,
  pad = MENU_PAD,
  cardWidth = MENU_CARD_WIDTH,
  maxCardHeight = MENU_MAX_CARD_HEIGHT,
}) {
  const area = workArea || { x: 0, y: 0, width: 1280, height: 800 };
  const safeCardW = Math.max(120, Math.ceil(Number(cardWidth) || MENU_CARD_WIDTH));
  const maxWinW = Math.max(160, area.width - 8);
  const maxWinH = Math.max(120, area.height - 8);
  const effectiveMaxCardH = Math.max(
    80,
    Math.min(Math.ceil(Number(maxCardHeight) || MENU_MAX_CARD_HEIGHT), maxWinH - pad.top - pad.bottom),
  );

  const width = Math.min(safeCardW + pad.x * 2, maxWinW);
  const height = Math.min(effectiveMaxCardH + pad.top + pad.bottom, maxWinH);

  const safeAnchorX = Number.isFinite(Number(anchorX)) ? Number(anchorX) : area.x;
  const safeAnchorY = Number.isFinite(Number(anchorY)) ? Number(anchorY) : area.y;

  const rawX = Math.round(safeAnchorX - pad.x);
  const rawY = Math.round(safeAnchorY - pad.top);

  const maxX = Math.max(area.x, area.x + area.width - width);
  const maxY = Math.max(area.y, area.y + area.height - height);

  const x = Math.min(maxX, Math.max(area.x, rawX));
  const y = Math.min(maxY, Math.max(area.y, rawY));

  const clampedAnchorY = Math.min(
    area.y + area.height - pad.bottom,
    Math.max(area.y + pad.top, Math.round(safeAnchorY)),
  );

  return {
    x,
    y,
    width,
    height,
    maxCardHeight: effectiveMaxCardH,
    anchorOffsetY: clampedAnchorY - y,
    padTop: pad.top,
    padBottom: pad.bottom,
  };
}

async function dispatchMenuCommand(actions, command, payload = {}) {
  const data = payload && typeof payload === 'object' ? payload : {};

  switch (command) {
    case 'playAction': {
      const action = typeof data.action === 'string' ? data.action.trim() : '';
      if (action && typeof actions.playAction === 'function') {
        await actions.playAction(action);
      }
      return extractMenuState(actions.getState());
    }
    case 'setScale': {
      const scale = clampNumber(data.scale, 0.25, 0.75, 0.5);
      await actions.setScale(scale);
      return extractMenuState(actions.getState());
    }
    case 'setFixedPosition': {
      await actions.setFixedPosition(data.enabled === true);
      return extractMenuState(actions.getState());
    }
    case 'setPassthrough': {
      await actions.setPassthrough(data.enabled === true);
      return extractMenuState(actions.getState());
    }
    case 'setAlwaysOnTop': {
      await actions.setAlwaysOnTop(data.enabled !== false);
      return extractMenuState(actions.getState());
    }
    case 'resetDefaults': {
      await actions.resetDefaults();
      return extractMenuState(actions.getState());
    }
    case 'openControlWindow': {
      if (typeof actions.openControlWindow === 'function') {
        await actions.openControlWindow();
      }
      return extractMenuState(actions.getState());
    }
    case 'quit': {
      if (typeof actions.quit === 'function') {
        await actions.quit();
      }
      return null;
    }
    default:
      return extractMenuState(actions.getState());
  }
}

/**
 * @param {object} actions 主进程注入的操作回调
 * @param {object} [deps] 便于单测注入 Electron 模块
 */
function createPetContextMenu(actions, deps = null) {
  const electron = deps || require('electron');
  const { BrowserWindow, screen, ipcMain } = electron;

  let menuWin = null;
  let readyPromise = null;
  let rejectPendingReady = null;
  let requestId = 0;
  let lastBlurHideAt = 0;
  let destroyed = false;

  const isOwnedSender = (event) => (
    !!menuWin && !menuWin.isDestroyed() && event.sender === menuWin.webContents
  );

  function hide({ fromBlur = false } = {}) {
    requestId += 1;
    if (menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) {
      menuWin.hide();
      if (fromBlur) {
        lastBlurHideAt = Date.now();
      }
    }
  }

  function ensureMenuWindow(initialBounds) {
    if (menuWin && !menuWin.isDestroyed()) {
      return readyPromise || Promise.resolve(menuWin);
    }

    const win = new BrowserWindow({
      x: initialBounds ? initialBounds.x : 0,
      y: initialBounds ? initialBounds.y : 0,
      width: initialBounds ? initialBounds.width : MENU_CARD_WIDTH + MENU_PAD.x * 2,
      height: initialBounds ? initialBounds.height : MENU_MAX_CARD_HEIGHT + MENU_PAD.top + MENU_PAD.bottom,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      hasShadow: false,
      show: false,
      focusable: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, '..', '..', 'preload', 'pet-menu-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        spellcheck: false,
      },
    });
    win.setMenuBarVisibility(false);
    win.setAlwaysOnTop(true, 'screen-saver');

    readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        rejectPendingReady = null;
        resolve(win);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        rejectPendingReady = null;
        reject(err);
      };
      rejectPendingReady = finishReject;
      win.webContents.once('did-finish-load', finishResolve);
      win.webContents.once('did-fail-load', (_e, code, desc) => {
        if (menuWin === win) {
          menuWin = null;
          readyPromise = null;
        }
        if (!win.isDestroyed()) win.destroy();
        finishReject(new Error(`Pet menu failed to load (${code}): ${desc}`));
      });
    });

    win.on('blur', () => {
      hide({ fromBlur: true });
    });

    win.on('closed', () => {
      if (rejectPendingReady) {
        rejectPendingReady(new Error('Pet menu closed before load'));
      }
      if (menuWin === win) {
        menuWin = null;
        readyPromise = null;
      }
    });

    win.loadFile(path.join(__dirname, '..', '..', 'renderer', 'pet-menu', 'index.html'));
    menuWin = win;
    return readyPromise;
  }

  const onReady = (event, payload) => {
    if (!isOwnedSender(event) || !payload) return;
    if (payload.requestId !== requestId) return;
    if (typeof actions.isPetVisible === 'function' && !actions.isPetVisible()) {
      return;
    }

    menuWin.setAlwaysOnTop(true, 'screen-saver');
    menuWin.show();
    menuWin.focus();
  };

  const onClose = (event) => {
    if (!isOwnedSender(event)) return;
    hide();
  };

  const onCommand = async (event, payload) => {
    if (!isOwnedSender(event) || !payload) return null;
    const cmd = payload.command;
    const cmdPayload = payload.payload;
    const result = await dispatchMenuCommand(actions, cmd, cmdPayload);
    const passthroughTurnedOn = cmd === 'setPassthrough' && cmdPayload && cmdPayload.enabled === true;
    if (
      cmd === 'playAction'
      || cmd === 'resetDefaults'
      || cmd === 'openControlWindow'
      || cmd === 'quit'
      || passthroughTurnedOn
    ) {
      hide();
    } else if (
      cmd === 'setAlwaysOnTop'
      && (!cmdPayload || cmdPayload.enabled !== false)
      && menuWin
      && !menuWin.isDestroyed()
      && menuWin.isVisible()
    ) {
      // 桌宠刚切回置顶时可能跳到同层级最前，只在这一次把菜单抬回最上方
      menuWin.setAlwaysOnTop(true, 'screen-saver');
      if (typeof menuWin.moveTop === 'function') menuWin.moveTop();
    }
    return result;
  };

  ipcMain.on('pet-menu:ready', onReady);
  ipcMain.on('pet-menu:close', onClose);
  ipcMain.handle('pet-menu:command', onCommand);

  return {
    async popup(petWindow) {
      if (destroyed) return;
      if (!petWindow || petWindow.isDestroyed() || !petWindow.isVisible()) return;

      if (menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) {
        hide();
        return;
      }
      // 右键点在桌宠身上关闭菜单时，blur 会抢先于 contextmenu 到达，避免关完立刻重开
      if (Date.now() - lastBlurHideAt < BLUR_TOGGLE_SUPPRESS_MS) {
        lastBlurHideAt = 0;
        return;
      }

      const currentRequestId = ++requestId;
      const anchor = screen.getCursorScreenPoint();
      const workArea = screen.getDisplayNearestPoint(anchor).workArea;
      const bounds = computeMenuWindowBounds({
        anchorX: anchor.x,
        anchorY: anchor.y,
        workArea,
      });

      try {
        const win = await ensureMenuWindow(bounds);
        if (destroyed || currentRequestId !== requestId) return;
        if (!win || win.isDestroyed()) return;
        if (petWindow.isDestroyed() || !petWindow.isVisible()) return;

        // 只在窗口仍处于隐藏态时一次性定位与定尺寸；显示后展开/收起不再调 setBounds
        win.setBounds({
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
        });

        win.webContents.send('pet-menu:open', {
          requestId: currentRequestId,
          state: extractMenuState(actions.getState()),
          layout: bounds,
        });
      } catch (err) {
        if (!destroyed) {
          console.error('[PetContextMenu] 弹出失败:', err && err.message ? err.message : err);
        }
      }
    },

    hide() {
      hide();
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      requestId += 1;
      ipcMain.removeListener('pet-menu:ready', onReady);
      ipcMain.removeListener('pet-menu:close', onClose);
      if (typeof ipcMain.removeHandler === 'function') {
        ipcMain.removeHandler('pet-menu:command');
      }
      if (rejectPendingReady) {
        rejectPendingReady(new Error('Pet menu destroyed before load'));
      }
      if (menuWin && !menuWin.isDestroyed()) {
        menuWin.destroy();
      }
      menuWin = null;
      readyPromise = null;
    },
  };
}

module.exports = {
  createPetContextMenu,
  SCALE_PRESETS,
  MENU_CARD_WIDTH,
  MENU_MAX_CARD_HEIGHT,
  MENU_PAD,
  displayToScale,
  formatScale,
  extractMenuState,
  computeMenuWindowBounds,
  dispatchMenuCommand,
};
