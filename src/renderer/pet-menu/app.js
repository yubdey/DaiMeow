// 桌宠右键浮动菜单渲染逻辑（经典脚本加载，兼容 Electron loadFile 与 asar 打包；
// 在 Node 单测环境下仅导出元数据与布局纯函数，用于对账与回归测试）。
(function () {
  const SCALE_PRESETS = Object.freeze([0.75, 1.0, 1.25]);

  const MENU_ACTIONS = Object.freeze([
    { id: 'nod', label: '点头' },
    { id: 'shake_head', label: '摇头' },
    { id: 'look_left', label: '看左' },
    { id: 'look_right', label: '看右' },
    { id: 'look_up', label: '抬头' },
    { id: 'look_down', label: '低头' },
    { id: 'ear_twitch_1', label: '耳朵抖动1' },
    { id: 'ear_twitch_2', label: '耳朵抖动2' },
    { id: 'happy', label: '开心' },
    { id: 'surprised', label: '惊讶' },
    { id: 'sad', label: '难过' },
    { id: 'cheer', label: '啦啦啦' },
    { id: 'hold_pig', label: '抱小猪' },
    { id: 'play_game', label: '玩游戏' },
    { id: 'eat_chips', label: '吃薯片' },
    { id: 'eat_two_chips', label: '两片薯片' },
    { id: 'hello', label: '打招呼' },
    { id: 'drool', label: '流口水' },
    { id: 'question', label: '问号' },
    { id: 'idea', label: '灵光一闪' },
    { id: 'thinking', label: '思考中' },
  ]);

  function formatScale(display) {
    return `${Number(display).toFixed(2).replace(/0$/, '')}x`;
  }

  function adjustSummary(state = {}) {
    const displayScale = (state.petScale ?? 0.5) * 2;
    return formatScale(displayScale);
  }

  /**
   * 在固定高度的透明菜单窗口内计算卡片的 CSS top：
   * 尽量贴着光标垂直位置 anchorOffsetY；底部放不下时自动上移，不改动窗口尺寸从而零闪烁。
   */
  function computeCardTop({
    anchorOffsetY,
    cardHeight,
    winHeight,
    padTop = 12,
    padBottom = 26,
  }) {
    const safeCardH = Math.max(0, Math.ceil(Number(cardHeight) || 0));
    const safeWinH = Math.max(padTop + padBottom, Math.ceil(Number(winHeight) || 0));
    const maxTop = Math.max(padTop, safeWinH - padBottom - safeCardH);
    const desired = Number.isFinite(Number(anchorOffsetY)) ? Math.round(Number(anchorOffsetY)) : padTop;
    return Math.max(padTop, Math.min(desired, maxTop));
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      MENU_ACTIONS,
      SCALE_PRESETS,
      formatScale,
      adjustSummary,
      computeCardTop,
    };
  }

  if (typeof document === 'undefined' || typeof window === 'undefined' || !window.petMenuAPI) {
    return;
  }

  const menuWrap = document.getElementById('menu-wrap');
  const menu = document.getElementById('menu');
  const api = window.petMenuAPI;

  let activeRequestId = 0;
  let activeLayout = {
    height: 658,
    maxCardHeight: 620,
    anchorOffsetY: 12,
    padTop: 12,
    padBottom: 26,
  };
  let currentState = {
    petScale: 0.5,
    fixedPosition: false,
    mousePassthrough: false,
    alwaysOnTop: true,
  };

  function createMenuRow(label, options = {}) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'dm-menu-row';
    row.setAttribute('role', options.role || 'menuitem');

    const check = document.createElement('span');
    check.className = 'dm-menu-check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = options.checked ? '✓' : '';
    row.appendChild(check);

    const text = document.createElement('span');
    text.textContent = label;
    row.appendChild(text);

    if (options.caret !== undefined) {
      const caret = document.createElement('span');
      caret.className = 'dm-menu-caret';
      caret.setAttribute('aria-hidden', 'true');
      caret.textContent = options.caret;
      row.appendChild(caret);
    }

    if (options.onClick) {
      row.addEventListener('click', options.onClick);
    }
    return row;
  }

  function positionCard() {
    const rect = menu.getBoundingClientRect();
    const top = computeCardTop({
      anchorOffsetY: activeLayout.anchorOffsetY,
      cardHeight: rect.height,
      winHeight: activeLayout.height || window.innerHeight,
      padTop: activeLayout.padTop,
      padBottom: activeLayout.padBottom,
    });
    menu.style.top = `${top}px`;
  }

  function renderMenu(state) {
    currentState = { ...currentState, ...state };
    menu.textContent = '';

    // 1. 动作（折叠，展开后 3 列网格；纯 CSS 重排，不改窗口尺寸）
    let actionsOpen = false;
    const actionsRow = createMenuRow('动作', { caret: '▸' });
    const actionsBox = document.createElement('div');
    actionsBox.className = 'dm-menu-actions';
    actionsBox.style.display = 'none';

    for (const def of MENU_ACTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dm-menu-action';
      btn.textContent = def.label;
      btn.title = def.label;
      btn.addEventListener('click', () => {
        api.invokeCommand('playAction', { action: def.id }).catch(() => {});
      });
      actionsBox.appendChild(btn);
    }

    actionsRow.addEventListener('click', () => {
      actionsOpen = !actionsOpen;
      actionsRow.querySelector('.dm-menu-caret').textContent = actionsOpen ? '▾' : '▸';
      actionsBox.style.display = actionsOpen ? 'grid' : 'none';
      positionCard();
    });
    menu.appendChild(actionsRow);
    menu.appendChild(actionsBox);

    // 2. 调整（折叠：三档大小缩放）
    let adjustOpen = false;
    const adjustRow = createMenuRow('调整', { caret: `${adjustSummary(currentState)} ▸` });
    const adjustBox = document.createElement('div');
    adjustBox.className = 'dm-menu-adjust';
    adjustBox.style.display = 'none';

    const refreshAdjustHeader = () => {
      adjustRow.querySelector('.dm-menu-caret').textContent =
        `${adjustSummary(currentState)} ${adjustOpen ? '▾' : '▸'}`;
    };

    const scaleLabel = document.createElement('div');
    scaleLabel.className = 'dm-menu-sub-label';
    scaleLabel.textContent = '大小缩放';
    adjustBox.appendChild(scaleLabel);

    const scaleOptions = document.createElement('div');
    scaleOptions.className = 'dm-scale-options';
    const scaleButtons = [];

    const syncScaleButtons = () => {
      for (const item of scaleButtons) {
        const checked = Math.abs((currentState.petScale ?? 0.5) - item.display * 0.5) < 0.001;
        item.btn.setAttribute('aria-checked', String(checked));
      }
    };

    for (const display of SCALE_PRESETS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dm-scale-option';
      btn.textContent = formatScale(display);
      btn.addEventListener('click', async () => {
        try {
          const next = await api.invokeCommand('setScale', { scale: display * 0.5 });
          if (next) currentState = { ...currentState, ...next };
          syncScaleButtons();
          refreshAdjustHeader();
        } catch { /* 菜单已关闭或销毁时忽略 */ }
      });
      scaleButtons.push({ display, btn });
      scaleOptions.appendChild(btn);
    }
    syncScaleButtons();
    adjustBox.appendChild(scaleOptions);

    adjustRow.addEventListener('click', () => {
      adjustOpen = !adjustOpen;
      refreshAdjustHeader();
      adjustBox.style.display = adjustOpen ? 'block' : 'none';
      positionCard();
    });
    menu.appendChild(adjustRow);
    menu.appendChild(adjustBox);

    // 3. 开关项：固定位置 / 鼠标穿透 / 置于顶层
    const addToggleRow = (label, stateKey, command) => {
      const row = createMenuRow(label, {
        role: 'menuitemcheckbox',
        checked: !!currentState[stateKey],
      });
      row.setAttribute('aria-checked', String(!!currentState[stateKey]));
      row.addEventListener('click', async () => {
        const target = !currentState[stateKey];
        try {
          const next = await api.invokeCommand(command, { enabled: target });
          if (next) currentState = { ...currentState, ...next };
          else currentState[stateKey] = target;
          const checked = !!currentState[stateKey];
          row.querySelector('.dm-menu-check').textContent = checked ? '✓' : '';
          row.setAttribute('aria-checked', String(checked));
        } catch { /* 菜单已关闭或销毁时忽略 */ }
      });
      menu.appendChild(row);
    };

    addToggleRow('固定位置', 'fixedPosition', 'setFixedPosition');
    addToggleRow('鼠标穿透', 'mousePassthrough', 'setPassthrough');
    addToggleRow('置于顶层', 'alwaysOnTop', 'setAlwaysOnTop');

    // 4. 恢复默认
    menu.appendChild(createMenuRow('恢复默认', {
      onClick: () => {
        api.invokeCommand('resetDefaults').catch(() => {});
      },
    }));

    // 5. 分隔线
    const separator = document.createElement('div');
    separator.className = 'dm-separator';
    separator.setAttribute('role', 'separator');
    menu.appendChild(separator);

    // 6. 打开主界面 / 关闭呆喵
    menu.appendChild(createMenuRow('打开主界面', {
      onClick: () => {
        api.invokeCommand('openControlWindow').catch(() => {});
      },
    }));
    menu.appendChild(createMenuRow('关闭呆喵', {
      onClick: () => {
        api.invokeCommand('quit').catch(() => {});
      },
    }));
  }

  api.onOpen((payload) => {
    if (!payload) return;
    activeRequestId = payload.requestId || 0;
    if (payload.layout && typeof payload.layout === 'object') {
      activeLayout = { ...activeLayout, ...payload.layout };
    }
    if (Number.isFinite(activeLayout.maxCardHeight) && activeLayout.maxCardHeight > 0) {
      menu.style.maxHeight = `${Math.floor(activeLayout.maxCardHeight)}px`;
    }
    renderMenu(payload.state || {});
    menu.scrollTop = 0;
    positionCard();
    api.notifyReady(activeRequestId);
  });

  // 点到卡片外围的透明画布区域时收起菜单
  menuWrap.addEventListener('pointerdown', (event) => {
    if (!menu.contains(event.target)) {
      api.closeMenu();
    }
  });

  document.addEventListener('contextmenu', (event) => {
    event.preventDefault();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      api.closeMenu();
    }
  });
})();
