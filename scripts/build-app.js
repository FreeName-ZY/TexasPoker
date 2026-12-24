'use strict';

/**
 * 打包两个桌面程序（Windows x64）：
 *   1. dist/德州扑克-win32-x64/德州扑克.exe      —— 游戏主程序（大厅 + 牌桌 + 公网联机）
 *   2. dist/牌局历史-win32-x64/牌局历史.exe      —— 独立的牌局历史查看器
 *
 * 用法:
 *   npm run dist              # 两个都打包
 *   npm run dist -- --main-only
 *   npm run dist -- --viewer-only
 * 可选环境变量:
 *   ELECTRON_ZIP_DIR  Electron 压缩包缓存目录（离线/镜像场景，目录内需有 electron-v<版本>-win32-x64.zip）
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { packager } = require('@electron/packager');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist');
const pkg = require(path.join(ROOT, 'package.json'));
const APP_NAME = pkg.productName || '德州扑克';
const VIEWER_NAME = '牌局历史';
const electronVersion = require('electron/package.json').version;

const args = process.argv.slice(2);
const onlyViewer = args.includes('--viewer-only');
const onlyMain = args.includes('--main-only');

const zipCandidates = [
  process.env.ELECTRON_ZIP_DIR,
  path.join(os.tmpdir(), 'electron-zip'),
  path.join(ROOT, '.cache', 'electron'),
].filter(Boolean);

function findZipDir() {
  for (const dir of zipCandidates) {
    if (fs.existsSync(path.join(dir, `electron-v${electronVersion}-win32-x64.zip`))) return dir;
  }
  return null;
}

/** 旧构建备份目录（与 dist 同盘，可瞬时改名；打包时会被 ignore 忽略） */
const BACKUP_DIR = path.join(ROOT, '.dist-old');

/** 目标目录已存在时先挪到同盘的备份目录（本环境里 safe-delete/回收站会失败，不能依赖打包器覆盖） */
function moveAwayExisting(outDir) {
  if (!fs.existsSync(outDir)) return null;
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const backup = path.join(BACKUP_DIR, path.basename(outDir) + '-' + Date.now());
    fs.renameSync(outDir, backup);
    console.log('  旧目录已移到:', backup);
    return backup;
  } catch (err) {
    console.warn('  旧目录未能移走（将由打包器尝试覆盖）:', err.message);
    return null;
  }
}

/** 清理本程序的旧构建备份（先尝试普通删除；失败时用 PowerShell 对非 ASCII 路径也可靠） */
function cleanOldBackups(prefix) {
  let items = [];
  try { items = fs.readdirSync(BACKUP_DIR); } catch (_) { return; }
  for (const name of items) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(BACKUP_DIR, name);
    let done = false;
    try { fs.rmSync(full, { recursive: true, force: true }); done = !fs.existsSync(full); } catch (_) { /* ignore */ }
    if (!done && process.platform === 'win32') {
      try {
        spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          'Remove-Item -LiteralPath $args[0] -Recurse -Force -ErrorAction SilentlyContinue', full], { stdio: 'ignore' });
      } catch (_) { /* ignore */ }
    }
    if (fs.existsSync(full)) console.warn('  备份目录未能清理（可手动删除）:', full);
  }
}

function summary(appPaths, exeName) {
  for (const p of appPaths) console.log('  ' + p);
  const exe = path.join(appPaths[0], exeName + '.exe');
  if (fs.existsSync(exe)) {
    const mb = (fs.statSync(exe).size / 1024 / 1024).toFixed(1);
    console.log('可执行文件:', exe, '(' + mb + ' MB)');
  }
}

/* ==================== 主程序 ==================== */
async function buildMain(zipDir) {
  const opts = {
    dir: ROOT,
    out: OUT,
    name: APP_NAME,
    executableName: APP_NAME,
    platform: 'win32',
    arch: 'x64',
    electronVersion,
    overwrite: true,
    appVersion: pkg.version,
    icon: path.join(ROOT, 'build', 'icon.ico'),
    // 把 cloudflared 放进 resources/bin/，桌面应用开箱即可用 Cloudflare 公网通道
    extraResource: [path.join(ROOT, 'bin')],
    prune: true,
    asar: false,
    ignore: [
      /^\/dist($|\/)/,
      /^\/\.dist-old($|\/)/,
      /^\/scripts($|\/)/,
      /^\/\.workbuddy($|\/)/,
      /^\/bin($|\/)/,
      /^\/build($|\/)/,
      /^\/data($|\/)/,
      /^\/README\.md$/,
      /^\/NUL$/,
    ],
    win32metadata: {
      CompanyName: 'TexasPoker',
      FileDescription: '德州扑克 · 多人联机',
      ProductName: '德州扑克',
      OriginalFilename: APP_NAME + '.exe',
    },
  };
  if (zipDir) opts.electronZipDir = zipDir;

  console.log('\n开始打包', APP_NAME, pkg.version, '...');
  const t0 = Date.now();
  moveAwayExisting(path.join(OUT, APP_NAME + '-win32-x64'));
  const appPaths = await packager(opts);
  console.log('打包完成（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）:');
  summary(appPaths, APP_NAME);
  // 把界面名称配置文件放到 exe 同目录，拿到程序的人可以直接改名字（改完重启应用生效）
  const cfgSrc = path.join(ROOT, 'poker.config.json');
  const cfgDst = path.join(appPaths[0], 'poker.config.json');
  if (fs.existsSync(cfgSrc)) {
    try {
      fs.copyFileSync(cfgSrc, cfgDst);
      console.log('界面名称配置文件:', cfgDst);
    } catch (err) {
      console.warn('  配置文件复制失败:', err.message);
    }
  }
  cleanOldBackups(APP_NAME + '-win32-x64-');
}

/* ==================== 牌局历史查看器 ==================== */
function stageViewer() {
  const stage = path.join(os.tmpdir(), 'poker-history-viewer-stage');
  try { fs.rmSync(stage, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  fs.mkdirSync(path.join(stage, 'desktop'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'lib'), { recursive: true });

  const files = [
    ['desktop/history.js', 'desktop/history.js'],
    ['desktop/history-preload.js', 'desktop/history-preload.js'],
    ['desktop/history.html', 'desktop/history.html'],
    ['desktop/history-viewer.js', 'desktop/history-viewer.js'],
    ['desktop/history-viewer.css', 'desktop/history-viewer.css'],
    ['lib/historyStore.js', 'lib/historyStore.js'],
    ['lib/poker.js', 'lib/poker.js'],
    ['lib/playerStats.js', 'lib/playerStats.js'],
  ];
  for (const [from, to] of files) {
    fs.copyFileSync(path.join(ROOT, from), path.join(stage, to));
  }
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
    name: 'texas-poker-history-viewer',
    productName: VIEWER_NAME,
    version: pkg.version,
    description: '德州扑克牌局历史查看器：浏览本机保存的每手完整记录',
    main: 'desktop/history.js',
  }, null, 2));
  return stage;
}

async function buildViewer(zipDir) {
  const stage = stageViewer();
  const opts = {
    dir: stage,
    out: OUT,
    name: VIEWER_NAME,
    executableName: VIEWER_NAME,
    platform: 'win32',
    arch: 'x64',
    electronVersion,
    overwrite: true,
    appVersion: pkg.version,
    icon: path.join(ROOT, 'build', 'icon.ico'),
    prune: false,
    asar: false,
    win32metadata: {
      CompanyName: 'TexasPoker',
      FileDescription: '德州扑克 · 牌局历史查看器',
      ProductName: VIEWER_NAME,
      OriginalFilename: VIEWER_NAME + '.exe',
    },
  };
  if (zipDir) opts.electronZipDir = zipDir;

  console.log('\n开始打包', VIEWER_NAME, pkg.version, '...');
  const t0 = Date.now();
  moveAwayExisting(path.join(OUT, VIEWER_NAME + '-win32-x64'));
  try {
    const appPaths = await packager(opts);
    console.log('打包完成（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）:');
    summary(appPaths, VIEWER_NAME);
    cleanOldBackups(VIEWER_NAME + '-win32-x64-');
  } finally {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

(async () => {
  const zipDir = findZipDir();
  if (zipDir) console.log('使用本地 Electron 压缩包:', zipDir);
  if (!onlyViewer) await buildMain(zipDir);
  if (!onlyMain) await buildViewer(zipDir);
  console.log('\n全部打包完成。');
})().catch((err) => {
  console.error('打包失败:', err);
  process.exit(1);
});
