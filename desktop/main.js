'use strict';

/**
 * 桌面应用入口：内嵌牌局服务器 + 原生窗口（Windows / macOS / Linux）。
 * 大厅里的「公网联机」由内嵌服务器负责（Cloudflare 隧道优先，SSH 备用通道兜底）。
 */

const { app, BrowserWindow, dialog, shell, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { loadAppConfig } = require('../lib/appConfig');

// 可配置的应用名称：打包后优先读 exe 同目录的 poker.config.json，其次读随应用打包的默认配置
const appConfig = loadAppConfig({
  baseDir: app.isPackaged ? path.dirname(process.execPath) : path.join(__dirname, '..'),
});
const APP_TITLE = appConfig.appName || '德州扑克';

// 固定英文数据目录，避免中文应用名导致的路径问题（POKER_USERDATA_DIR 仅用于测试隔离）
app.setName(APP_TITLE);
try {
  app.setPath('userData', process.env.POKER_USERDATA_DIR || path.join(app.getPath('appData'), 'TexasPoker'));
} catch (_) { /* ignore */ }

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  afterLock();
}

function logLine(msg) {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'app.log'), '[' + new Date().toISOString() + '] ' + msg + '\n');
  } catch (_) { /* ignore */ }
}

process.on('uncaughtException', (err) => {
  const detail = err && err.stack ? err.stack : String(err);
  logLine('uncaughtException: ' + detail);
  try {
    dialog.showErrorBox(APP_TITLE, '程序启动或运行时遇到错误：\n' + (err && err.message ? err.message : detail));
  } catch (_) { /* ignore */ }
  app.exit(1);
});
process.on('unhandledRejection', (err) => {
  logLine('unhandledRejection: ' + (err && err.stack ? err.stack : String(err)));
});

function afterLock() {
  const { createPokerServer } = require('../server');

  let mainWindow = null;
  const roomWindows = new Set(); // 大厅主窗口之外，每张牌桌独立的弹窗
  let pokerServer = null;
  let serverPort = 0;
  let localUrl = '';
  let localOrigin = '';

  /** 是否为本机内嵌服务器地址 */
  function isLocalUrl(url) {
    try { return new URL(url).origin === localOrigin; } catch (_) { return false; }
  }

  /**
   * 语音聊天只允许在「本机大厅」或“已加载的远程牌局页面（HTTPS）”使用麦克风：
   *  - http://localhost / 127.0.0.1 安全上下文可直接采集
   *  - 远程页面只有在 https 下才有安全上下文；HTTP 局域网/异网页面即使放行浏览器也拿不到麦克风
   *  - 只放行音频采集，摄像头一律拒绝
   */
  function isVoiceOriginAllowed(rawUrl) {
    if (!rawUrl) return false;
    try {
      const u = new URL(rawUrl);
      if (u.origin === localOrigin) return true;
      if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
      return u.protocol === 'https:';
    } catch (_) { return false; }
  }

  function setupVoicePermissions(win) {
    try {
      const ses = win.webContents.session;
      ses.setPermissionRequestHandler((wc, permission, callback, details) => {
        if (permission !== 'media') { callback(true); return; }
        const origin = (details && (details.requestingUrl || details.securityOrigin)) || (wc && wc.getURL ? wc.getURL() : '');
        const types = (details && Array.isArray(details.mediaTypes)) ? details.mediaTypes : [];
        const audioOnly = types.length === 0 || (types.indexOf('audio') !== -1 && types.indexOf('video') === -1);
        callback(audioOnly && isVoiceOriginAllowed(origin));
      });
      ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
        if (permission !== 'media') return true;
        const mediaType = details && details.mediaType;
        if (mediaType === 'video') return false;
        return isVoiceOriginAllowed(requestingOrigin || (wc && wc.getURL ? wc.getURL() : ''));
      });
    } catch (err) {
      logLine('voice permissions setup failed: ' + (err && err.message ? err.message : err));
    }
  }

  /**
   * 解析用户粘贴的内容（可能是纯链接、带文字的分享消息、或省略协议的地址）为可访问的 http/https 地址
   */
  function normalizeRemoteUrl(raw) {
    let s = String(raw == null ? '' : raw).trim();
    if (!s) return { error: '请先粘贴朋友发来的邀请链接' };
    // 分享文案里常带有前后文字：优先取出其中第一个链接
    const m = s.match(/https?:\/\/[^\s，,。；;）)】\]"'<>]+/i);
    if (m) s = m[0];
    else s = s.replace(/^[<'"]+|[>'"，,。；;]+$/g, '').trim();
    if (!s) return { error: '链接为空，请重新粘贴' };
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
      // 没写协议：本机/IP/带端口的地址走 http，其余（域名）走 https
      if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(s) || /^[^\s/:]+:\d+(\/|$)/.test(s)) s = 'http://' + s;
      else s = 'https://' + s;
    }
    let u;
    try { u = new URL(s); } catch (_) { return { error: '链接格式不正确，请检查后重试' }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: '只支持 http/https 链接' };
    return { url: u.toString() };
  }

  function navigateLocal() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.loadURL(localUrl).catch(() => { /* ignore */ });
  }

  // 本机内嵌服务器的地址（页面加载时 preload 会同步读取）
  ipcMain.on('desktop:info', (e) => {
    e.returnValue = { localUrl: localUrl || '' };
  });

  // 远程页面 → 返回本机大厅（保留本机服务器，不退出应用）
  ipcMain.on('desktop:go-local', () => {
    navigateLocal();
  });

  // 本机大厅 → 粘贴邀请链接，连接朋友的服务器
  ipcMain.handle('desktop:open-remote', async (_e, raw) => {
    const parsed = normalizeRemoteUrl(raw);
    if (parsed.error) return { ok: false, error: parsed.error };
    const target = parsed.url;
    if (isLocalUrl(target)) {
      navigateLocal();
      return { ok: true, url: localUrl };
    }
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '窗口不可用' };
    logLine('join remote: ' + target);
    mainWindow.loadURL(target).catch(() => { /* 失败会走 did-fail-load 兜底 */ });
    return { ok: true, url: target };
  });

  /**
   * 大厅主窗口请求把牌桌开在独立弹窗里（?roomwin=1&action=create|join...）。
   * 只允许打开当前服务器同源的牌桌页面；主窗口留在大厅继续处理账号申请审核。
   */
  ipcMain.handle('desktop:open-room', async (e, route) => {
    const senderWin = BrowserWindow.fromWebContents(e.sender);
    if (!senderWin || senderWin.isDestroyed()) return { ok: false, error: '窗口不可用' };
    if (typeof route !== 'string' || !route || route.length > 4096) return { ok: false, error: '房间地址无效' };
    let target;
    try {
      const base = senderWin.webContents.getURL() || localUrl;
      if (!base) return { ok: false, error: '房间地址无效' };
      const u = new URL(route, base);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: '房间地址无效' };
      if (u.origin !== new URL(base).origin) return { ok: false, error: '只能打开当前服务器的牌桌' };
      if (u.searchParams.get('roomwin') !== '1') u.searchParams.set('roomwin', '1');
      target = u.toString();
    } catch (_) {
      return { ok: false, error: '房间地址无效' };
    }
    if (roomWindows.size >= 6) return { ok: false, error: '打开的牌桌窗口过多，请先关闭一些' };
    try {
      createRoomWindow(target);
    } catch (err) {
      logLine('open room failed: ' + (err && err.message ? err.message : err));
      return { ok: false, error: '无法打开牌桌窗口' };
    }
    return { ok: true, url: target };
  });

  // 牌桌弹窗里的「关闭窗口」（进入失败/被移出/正常退出）只关闭自己，不影响主窗口
  ipcMain.on('desktop:close-room', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win && !win.isDestroyed() && win !== mainWindow) win.close();
  });

  function resolveBundledCloudflared() {
    if (!app.isPackaged) return undefined;
    const candidates = [
      path.join(process.resourcesPath, 'bin', 'cloudflared.exe'),
      path.join(process.resourcesPath, 'cloudflared.exe'),
    ];
    return candidates.find((p) => fs.existsSync(p));
  }

  /**
   * 是否运行在房主本人的电脑上：
   *  - 源码运行（npm run app）仅房主开发机可用 → 房主模式
   *  - 打包后的应用：只有本机用户数据目录存在 host.key（由 npm run host-key 生成，不会随 exe 拷贝）才启用服务器/建房
   *  - 普通朋友的电脑上默认是「加入端」：不提供服务器建房与账号审核，只能粘贴房主的邀请链接加入
   */
  function isHostMachine() {
    if (process.env.POKER_CLIENT_ONLY === '1') return false;
    if (process.env.POKER_HOST === '1') return true;
    if (!app.isPackaged) return true;
    try {
      return fs.existsSync(path.join(app.getPath('userData'), 'host.key'));
    } catch (_) {
      return false;
    }
  }

  async function startServer() {
    const hostMode = isHostMachine();
    logLine('startServer hostMode=' + hostMode + ' packaged=' + app.isPackaged);
    pokerServer = createPokerServer({
      appMode: true,
      hostMode,
      dataDir: app.getPath('userData'),
      cloudflaredPath: hostMode ? resolveBundledCloudflared() : undefined,
      appConfig,
    });
    const wanted = Number(process.env.PORT) || 3000;
    try {
      const info = await pokerServer.listen(wanted);
      serverPort = info.port;
      localUrl = 'http://127.0.0.1:' + serverPort + '/';
      localOrigin = new URL(localUrl).origin;
    } catch (err) {
      dialog.showErrorBox(APP_TITLE, '本地牌局服务启动失败：' + (err && err.message ? err.message : err));
      app.quit();
      return false;
    }
    return true;
  }

  /** 主窗口与牌桌弹窗共用的窗口设置：语音权限、快捷键、外链/导航限制 */
  function configureAppWindow(win, opts = {}) {
    setupVoicePermissions(win);

    // F11 切换全屏 / Esc 退出全屏（牌桌更沉浸）
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F11') {
        event.preventDefault();
        win.setFullScreen(!win.isFullScreen());
      } else if (input.key === 'Escape' && win.isFullScreen()) {
        event.preventDefault();
        win.setFullScreen(false);
      }
    });

    // 外部链接交给系统浏览器
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });

    // 只允许停留在本机大厅或当前远程服务器的同源页面；其他跳转交给系统浏览器
    win.webContents.on('will-navigate', (e, url) => {
      if (isLocalUrl(url)) return;
      try {
        const cur = win.webContents.getURL();
        if (cur && new URL(url).origin === new URL(cur).origin) return;
      } catch (_) { /* ignore */ }
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    });

    if (!opts.room) {
      // 远程地址打不开（链接过期、对方关闭、断网等）：自动退回本机大厅并提示原因
      win.webContents.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
        if (!isMainFrame || code === -3) return; // -3: 被新的导航取消，忽略
        if (!failedUrl || isLocalUrl(failedUrl)) return;
        logLine('remote load failed: ' + code + ' ' + desc + ' ' + failedUrl);
        if (!win || win.isDestroyed()) return;
        navigateLocal();
        dialog.showMessageBox(win, {
          type: 'warning',
          title: APP_TITLE,
          message: '无法连接到对方的牌局服务器',
          detail: '链接：' + failedUrl + '\n原因：' + desc + '（' + code + '）\n\n请确认朋友已经开启公网联机、仍在房间里，或让对方重新发一次最新链接。',
          buttons: ['知道了'],
        }).catch(() => { /* ignore */ });
      });
    } else {
      // 牌桌弹窗打不开（远程链接失效/断网）：提示后关闭弹窗，主界面留在大厅
      win.webContents.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
        if (!isMainFrame || code === -3) return;
        if (failedUrl && isLocalUrl(failedUrl)) return;
        logLine('room window load failed: ' + code + ' ' + desc + ' ' + failedUrl);
        if (!win || win.isDestroyed()) return;
        dialog.showMessageBox(win, {
          type: 'warning',
          title: APP_TITLE,
          message: '无法打开牌桌窗口',
          detail: '地址：' + failedUrl + '\n原因：' + desc + '（' + code + '）\n\n请确认房主的牌局服务器仍在线，然后再试一次。',
          buttons: ['关闭窗口'],
        }).then(() => { if (win && !win.isDestroyed()) win.close(); }).catch(() => { /* ignore */ });
      });
    }
  }

  /** 独立牌桌弹窗：?roomwin=1&action=create|join 由页面自行连接服务器建房/入座 */
  function createRoomWindow(targetUrl) {
    const win = new BrowserWindow({
      width: 1320,
      height: 860,
      minWidth: 900,
      minHeight: 620,
      center: true,
      title: appConfig.windowTitle || APP_TITLE,
      backgroundColor: '#0a1f18',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    roomWindows.add(win);
    configureAppWindow(win, { room: true });
    win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
    win.on('closed', () => { roomWindows.delete(win); });
    win.loadURL(targetUrl).catch(() => { /* did-fail-load 兜底 */ });
    logLine('open room window: ' + targetUrl);
    return win;
  }

  function createWindow() {
    mainWindow = new BrowserWindow({
      width: 1360,
      height: 860,
      minWidth: 1000,
      minHeight: 660,
      title: appConfig.windowTitle || APP_TITLE,
      backgroundColor: '#0a1f18',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    mainWindow.once('ready-to-show', () => { mainWindow.show(); });
    configureAppWindow(mainWindow);
    mainWindow.loadURL(localUrl);

    mainWindow.on('closed', () => {
      mainWindow = null;
      // 主窗口关闭即退出应用：一并关闭还开着的牌桌弹窗
      for (const win of [...roomWindows]) {
        try { if (!win.isDestroyed()) win.close(); } catch (_) { /* ignore */ }
      }
    });
  }

  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId('com.texaspoker.desktop');
    if (await startServer()) createWindow();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && serverPort) createWindow();
  });

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    if (pokerServer) {
      try { pokerServer.close(); } catch (_) { /* ignore */ }
      pokerServer = null;
    }
  });
}
