'use strict';

/**
 * 牌局历史查看器（独立桌面应用）
 *
 * 读取本机保存的牌局记录（每手一行 JSONL），按场次浏览每手牌：
 *   - 桌面版记录：%APPDATA%\TexasPoker\history
 *   - 网页版记录：项目目录下 data\history（dist 放在项目内时可自动识别）
 *   - 自定义目录：界面里「添加文件夹」或命令行 / 环境变量 POKER_HISTORY_DIR 指定
 *
 * 用法：
 *   electron desktop/history.js [--dir=<目录>]
 *   打包后：牌局历史.exe [--dir=<目录>]
 */

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { createHistoryStore } = require('../lib/historyStore');
const { computePlayerStats } = require('../lib/playerStats');

const APP_TITLE = '牌局历史';

// 独立的数据目录，避免与游戏主程序（TexasPoker）的单实例锁/配置互相影响
app.setName('TexasPokerHistory');
try {
  app.setPath('userData', process.env.POKER_VIEWER_DATA_DIR
    ? path.resolve(process.env.POKER_VIEWER_DATA_DIR)
    : path.join(app.getPath('appData'), 'TexasPokerHistory'));
} catch (_) { /* ignore */ }

let mainWindow = null;

function logLine(msg) {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'viewer.log'), '[' + new Date().toISOString() + '] ' + msg + '\n');
  } catch (_) { /* ignore */ }
}

process.on('uncaughtException', (err) => {
  logLine('uncaughtException: ' + (err && err.stack ? err.stack : String(err)));
  try {
    dialog.showErrorBox(APP_TITLE, '程序运行时遇到错误：\n' + (err && err.message ? err.message : String(err)));
  } catch (_) { /* ignore */ }
});

/* ==================== 目录与配置 ==================== */

function configFile() {
  return path.join(app.getPath('userData'), 'config.json');
}

function loadConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    return cfg && typeof cfg === 'object' ? cfg : {};
  } catch (_) {
    return {};
  }
}

function saveConfig(cfg) {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2));
  } catch (err) {
    logLine('saveConfig failed: ' + (err && err.message));
  }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch (_) { return false; }
}

function cliDirs() {
  const out = [];
  const argv = process.argv.slice(app.isPackaged ? 1 : 2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && argv[i + 1]) { out.push(argv[++i]); continue; }
    if (a.startsWith('--dir=')) { out.push(a.slice(6)); continue; }
    if (/^--/.test(a)) continue;
    out.push(a);
  }
  return out.filter(isDir);
}

/**
 * 按优先级返回需要检查的记录目录。
 * @returns {{path:string, kind:string, label:string, exists:boolean}[]}
 */
function getSearchDirs() {
  const list = [];
  const seen = new Set();
  const add = (p, kind, label) => {
    if (!p) return;
    let full;
    try { full = path.resolve(String(p)); } catch (_) { return; }
    const key = process.platform === 'win32' ? full.toLowerCase() : full;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ path: full, kind, label, exists: isDir(full) });
  };

  for (const p of cliDirs()) add(p, 'arg', '指定目录');
  if (process.env.POKER_HISTORY_DIR) {
    for (const p of process.env.POKER_HISTORY_DIR.split(path.delimiter)) add(p.trim(), 'env', '环境变量');
  }
  const cfg = loadConfig();
  for (const p of cfg.customDirs || []) add(p, 'custom', '自定义');

  // 自检/测试隔离时（POKER_VIEWER_NO_DEFAULT_DIRS=1）不扫描桌面版/网页版的默认真实记录目录
  if (process.env.POKER_VIEWER_NO_DEFAULT_DIRS === '1') return list;

  // 桌面版（德州扑克.exe）写入的位置
  add(path.join(app.getPath('appData'), 'TexasPoker', 'history'), 'desktop', '桌面版记录');

  // 网页版（npm start）写入的位置
  if (!app.isPackaged) {
    add(path.join(__dirname, '..', 'data', 'history'), 'web', '网页版记录');
  } else {
    const exeDir = path.dirname(app.getPath('exe'));
    // dist/牌局历史-win32-x64/牌局历史.exe → 项目根/data/history
    add(path.join(exeDir, '..', '..', 'data', 'history'), 'web', '网页版记录');
    add(path.join(exeDir, 'data', 'history'), 'web', '网页版记录');
    add(path.join(process.cwd(), 'data', 'history'), 'web', '网页版记录');
  }
  return list;
}

/* ==================== 记录读取 ==================== */

function listAll() {
  const dirs = getSearchDirs();
  const sessions = [];
  const seen = new Set();
  for (const d of dirs) {
    if (!d.exists) continue;
    try {
      for (const s of createHistoryStore(d.path).listSessions(0)) {
        if (seen.has(s.sessionId)) continue;
        seen.add(s.sessionId);
        sessions.push({ ...s, sourceDir: d.path, sourceKind: d.kind, sourceLabel: d.label });
      }
    } catch (err) {
      logLine('read dir failed: ' + d.path + ' ' + (err && err.message));
    }
  }
  sessions.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return { dirs, sessions };
}

function loadSession(sessionId) {
  const sid = String(sessionId || '');
  for (const d of getSearchDirs()) {
    if (!d.exists) continue;
    const store = createHistoryStore(d.path);
    const file = store.recordPath(sid);
    if (file && fs.existsSync(file)) {
      return { sessionId: sid, sourceDir: d.path, sourceLabel: d.label, records: store.readRecords(sid) };
    }
  }
  return { sessionId: sid, sourceDir: null, sourceLabel: '', records: [] };
}

/** 读取所有记录目录下全部场次的全部手牌（按 sessionId 去重，优先靠前的目录） */
function collectAllRecords() {
  const seen = new Set();
  const out = [];
  for (const d of getSearchDirs()) {
    if (!d.exists) continue;
    const store = createHistoryStore(d.path);
    for (const s of store.listSessions(0)) {
      if (seen.has(s.sessionId)) continue;
      seen.add(s.sessionId);
      out.push(...store.readRecords(s.sessionId));
    }
  }
  return out;
}

/* ==================== IPC ==================== */

ipcMain.handle('hist:list', () => listAll());
ipcMain.handle('hist:session', (_e, sessionId) => loadSession(sessionId));
ipcMain.handle('hist:stats', (_e, opts) => {
  const scope = opts && opts.scope === 'session' ? 'session' : 'all';
  const records = scope === 'session'
    ? loadSession(opts && opts.sessionId).records
    : collectAllRecords();
  return { scope, ...computePlayerStats(records) };
});

function addCustomDir(dirPath) {
  let picked;
  try { picked = path.resolve(String(dirPath || '')); } catch (_) { return { error: '目录无效' }; }
  if (!picked || !isDir(picked)) return { error: '文件夹不存在：' + picked };
  const cfg = loadConfig();
  const list = Array.isArray(cfg.customDirs) ? cfg.customDirs.slice() : [];
  const cmp = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (!list.some((p) => cmp(p) === cmp(picked))) {
    list.unshift(picked);
    cfg.customDirs = list;
    saveConfig(cfg);
  }
  return { added: picked, ...listAll() };
}

ipcMain.handle('hist:chooseDir', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择牌局记录文件夹',
    buttonLabel: '选择此文件夹',
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths || !res.filePaths[0]) return { canceled: true, ...listAll() };
  const out = addCustomDir(res.filePaths[0]);
  return out.error ? { canceled: true, error: out.error, ...listAll() } : { canceled: false, ...out };
});

ipcMain.handle('hist:addDir', (_e, dirPath) => addCustomDir(dirPath));

ipcMain.handle('hist:removeDir', (_e, dirPath) => {
  const target = path.resolve(String(dirPath || ''));
  const cfg = loadConfig();
  cfg.customDirs = (cfg.customDirs || []).filter((p) => path.resolve(p) !== target);
  saveConfig(cfg);
  return listAll();
});

ipcMain.handle('hist:openDir', async (_e, dirPath) => {
  const target = String(dirPath || '');
  if (!target) return '目录无效';
  try {
    if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
  } catch (err) {
    return '无法创建目录：' + (err && err.message ? err.message : err);
  }
  const err = await shell.openPath(target);
  return err || '';
});

ipcMain.handle('hist:save', async (_e, defaultName, content, kind) => {
  const filters = kind === 'json'
    ? [{ name: 'JSON 文件', extensions: ['json'] }]
    : [{ name: 'Markdown 文本', extensions: ['md'] }, { name: '所有文件', extensions: ['*'] }];
  let base = 'poker-history';
  try { base = path.join(app.getPath('documents'), String(defaultName || 'poker-history')); } catch (_) { /* ignore */ }
  const res = await dialog.showSaveDialog(mainWindow, {
    title: '保存导出文件',
    defaultPath: base,
    filters,
  });
  if (res.canceled || !res.filePath) return { saved: false, canceled: true };
  try {
    fs.writeFileSync(res.filePath, String(content || ''), 'utf8');
    return { saved: true, filePath: res.filePath };
  } catch (err) {
    return { saved: false, error: err && err.message ? err.message : String(err) };
  }
});

/* ==================== 窗口 ==================== */

function iconPath() {
  const candidates = [
    path.join(__dirname, '..', 'build', 'icon.png'),
    path.join(__dirname, 'icon.png'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function createWindow() {
  const icon = iconPath();
  mainWindow = new BrowserWindow({
    width: 1260,
    height: 850,
    minWidth: 940,
    minHeight: 640,
    title: '牌局历史 · 德州扑克',
    backgroundColor: '#0a1f18',
    autoHideMenuBar: true,
    show: false,
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'history-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => { mainWindow.show(); });
  mainWindow.loadFile(path.join(__dirname, 'history.html'));

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('com.texaspoker.history');
    createWindow();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
