'use strict';

/**
 * 桌面应用实测（开发自检用）：
 *   1. 房主模式（用户数据目录里有 host.key）：
 *      启动打包后的 德州扑克.exe → 大厅注册并登录 → 房主本机可见「账号审核」并可通过他人申请
 *      → 开启公网联机 → 建房进入牌桌 → 确认公网访客无权建房/审核 → 关闭公网
 *   2. 加入端模式（模拟别人的电脑：用户数据目录没有 host.key）：
 *      启动 exe → 只显示「加入异地牌局」，没有创建房间/按房间码加入/公网/账号审核，
 *      内嵌服务器 /api/info 标记 clientOnly，/api/accounts 403，WS 建房被拒。
 * 用法: npm run ui-app （需先 npm run dist）
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const APP_NAME = pkg.productName || '德州扑克';
const EXE = path.join(ROOT, 'dist', APP_NAME + '-win32-x64', APP_NAME + '.exe');
const OUT = path.join(os.tmpdir(), 'poker_ui_shots');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(EXE)) {
  console.error('未找到打包产物，请先运行 npm run dist:\n  ' + EXE);
  process.exit(1);
}

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    ws.once('error', reject);
    ws.once('open', () => {
      let id = 0;
      const pending = new Map();
      const errors = [];
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.id && pending.has(m.id)) {
          const { res, rej } = pending.get(m.id);
          pending.delete(m.id);
          if (m.error) rej(new Error(JSON.stringify(m.error)));
          else res(m.result);
        } else if (m.method === 'Runtime.exceptionThrown') {
          const msg = m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text;
          errors.push(msg);
          console.log('[JS ERROR][app]', msg);
        } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
          const msg = m.params.args.map((a) => a.value || a.description).join(' ');
          errors.push(msg);
          console.log('[console.error][app]', msg);
        }
      });
      const send = (method, params = {}) => new Promise((res, rej) => {
        const mid = ++id;
        pending.set(mid, { res, rej });
        ws.send(JSON.stringify({ id: mid, method, params }));
      });
      const evaluate = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error('页面脚本执行失败: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
        return r.result.value;
      };
      const waitFor = async (expr, label, timeout = 10000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeout) {
          try { if (await evaluate(expr)) return true; } catch (_) { /* retry */ }
          await sleep(120);
        }
        throw new Error('等待超时: ' + label);
      };
      const shot = async (file) => {
        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        const fp = path.join(OUT, file);
        fs.writeFileSync(fp, Buffer.from(data, 'base64'));
        console.log('  shot ->', fp);
      };
      resolve({ send, evaluate, waitFor, shot, errors, close: () => { try { ws.close(); } catch (_) { /* ignore */ } } });
    });
  });
}

/** 启动打包后的 exe，等待窗口页面并连接 CDP */
async function launchApp(env, dbgPort, label) {
  console.log('启动桌面应用[' + label + ']:', EXE, 'port=' + (env.PORT || 'default'));
  const appProc = spawn(EXE, ['--remote-debugging-port=' + dbgPort, '--disable-gpu', '--no-sandbox'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  appProc.stderr.on('data', () => { /* ignore */ });
  let exited = false;
  appProc.on('exit', () => { exited = true; });
  let target = null;
  for (let i = 0; i < 180; i++) {
    if (exited) throw new Error('应用启动后立即退出（退出码 ' + appProc.exitCode + '）');
    try {
      const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
      if (target) break;
    } catch (_) { /* 调试端口还没就绪 */ }
    await sleep(200);
  }
  if (!target) throw new Error('未能连接到应用窗口页面');
  console.log('  窗口页面:', target.url, '|', target.title);
  const page = await cdpConnect(target.webSocketDebuggerUrl);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  // 等到窗口页面真正提交并加载完成（否则可能还在 about:blank，相对路径 fetch 会解析失败）
  try {
    await page.waitFor(`location.protocol === 'http:' && document.readyState !== 'loading' && !!document.getElementById('screen-lobby')`, '应用窗口页面加载完成', 20000);
  } catch (err) {
    const where = await page.evaluate(`location.href + ' | ' + document.readyState`).catch(() => '?');
    throw new Error(err.message + '（当前页面: ' + where + '）');
  }
  const stop = async () => {
    try { await Promise.race([page.send('Browser.close'), sleep(1500)]); } catch (_) { /* ignore */ }
    page.close();
    await sleep(1200);
    if (!exited) {
      try { spawnSync('taskkill', ['/pid', String(appProc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
    }
  };
  return { page, stop, url: target.url };
}

async function testHostMode() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-app-host-'));
  const zipSrc = path.join(process.env.APPDATA || '', 'TexasPoker', 'host.key');
  if (fs.existsSync(zipSrc)) fs.copyFileSync(zipSrc, path.join(userData, 'host.key'));
  else fs.writeFileSync(path.join(userData, 'host.key'), 'test-host-key\n');
  const dbgPort = 9500 + Math.floor(Math.random() * 200);
  const env = { ...process.env, POKER_USERDATA_DIR: userData, PORT: String(3900 + Math.floor(Math.random() * 400)) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.POKER_CLIENT_ONLY;
  delete env.POKER_HOST;
  const app = await launchApp(env, dbgPort, '房主模式');
  const page = app.page;
  try {
    const info = await page.evaluate(`fetch('/api/info').then(r=>r.json())`);
    if (!info.appMode) throw new Error('/api/info 应标记 appMode=true');
    if (info.remote) throw new Error('桌面应用本机访问应为 local');
    if (!info.isHost || !info.canCreate || info.clientOnly) throw new Error('房主模式 /api/info 标记异常: ' + JSON.stringify(info));
    console.log('[ok] 房主模式内嵌服务器就绪：端口', info.port, '| isHost=true canCreate=true clientOnly=false');

    // 未登录：有登录/申请表单 + 仅房主本机可见的账号审核面板
    await page.waitFor(`!document.getElementById('auth-box').classList.contains('hidden')`, '未登录显示登录/申请表单');
    await page.waitFor(`!document.getElementById('accounts-box').classList.contains('hidden')`, '房主本机显示账号审核面板');
    await page.waitFor(`document.getElementById('lobby-main').classList.contains('hidden')`, '未登录隐藏游戏操作区');

    // 1) 从外部（模拟他人公网申请，带代理头 → 待审核）提交一条申请
    const pendingName = '待审_' + Math.floor(Math.random() * 900 + 100);
    const pendingUser = 'guest_' + Date.now().toString(36).slice(-6);
    const regRemote = await (await fetch(`http://127.0.0.1:${info.port}/api/accounts/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
      body: JSON.stringify({ username: pendingUser, password: 'pass1234', name: pendingName }),
    })).json();
    if (!regRemote.account || regRemote.account.status !== 'pending') throw new Error('远端申请应为待审核: ' + JSON.stringify(regRemote));
    await page.waitFor(`document.getElementById('accounts-list').textContent.includes(${JSON.stringify(pendingName)})`, '房主审核面板显示他人申请', 8000);
    console.log('[ok] 房主本机应用打开即可看到他人账号申请:', pendingName, '(' + pendingUser + ')');

    // 2) 在应用界面点「通过」
    await page.evaluate(`(() => { const rows = [...document.querySelectorAll('#accounts-list .acc-row.pending')]; const row = rows.find((r) => r.textContent.includes(${JSON.stringify(pendingUser)})); if (!row) throw new Error('找不到待审核行'); row.querySelector('button[data-act="approve"]').click(); })()`);
    await page.waitFor(`![...document.querySelectorAll('#accounts-list .acc-row.pending')].some((r) => r.textContent.includes(${JSON.stringify(pendingUser)}))`, '审核通过后移出待审核列表', 8000);
    const loginApproved = await (await fetch(`http://127.0.0.1:${info.port}/api/accounts/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: pendingUser, password: 'pass1234' }),
    })).json();
    if (!loginApproved.token) throw new Error('审核通过后应可登录: ' + JSON.stringify(loginApproved));
    console.log('[ok] 应用内点击「通过」后，该账号可正常登录');

    // 3) 在应用界面注册房主自己的账号（本机自动通过）并登录
    await page.shot('30a-desktop-lobby-auth.png');
    const hostUser = 'host_' + Date.now().toString(36).slice(-6);
    await page.evaluate(`(function(){
      document.getElementById('tab-register').click();
      document.getElementById('reg-name').value = '桌面房主';
      document.getElementById('reg-user').value = ${JSON.stringify(hostUser)};
      document.getElementById('reg-pass').value = 'pass1234';
      document.getElementById('reg-pass2').value = 'pass1234';
      document.getElementById('btn-register').click();
    })()`);
    await page.waitFor(`/已通过审核/.test(document.getElementById('auth-msg').textContent)`, '房主本机注册自动通过', 8000);
    await page.evaluate(`(function(){ document.getElementById('login-pass').value='pass1234'; document.getElementById('btn-login').click(); })()`);
    await page.waitFor(`document.getElementById('auth-box').classList.contains('hidden') && !document.getElementById('lobby-main').classList.contains('hidden')`, '房主登录成功', 8000);
    await page.waitFor(`!document.getElementById('public-box').classList.contains('hidden')`, '登录后公网面板显示');
    await page.waitFor(`/未开启/.test(document.getElementById('public-badge').textContent)`, '公网初始未开启');
    const hostLobby = await page.evaluate(`(() => ({
      createVisible: !document.getElementById('btn-open-create').classList.contains('hidden') && !document.getElementById('lobby-actions').classList.contains('hidden'),
      joinVisible: !document.getElementById('btn-open-join').classList.contains('hidden'),
      createModalHidden: document.getElementById('create-modal').classList.contains('hidden'),
      joinModalHidden: document.getElementById('join-modal').classList.contains('hidden'),
      remoteBoxHidden: document.getElementById('remote-box').classList.contains('hidden'),
      accountsVisible: !document.getElementById('accounts-box').classList.contains('hidden'),
      name: document.getElementById('account-name').textContent,
    }))()`);
    if (!hostLobby.createVisible) throw new Error('房主登录后应看到创建房间入口');
    if (!hostLobby.joinVisible) throw new Error('房主登录后应看到加入房间入口');
    if (!hostLobby.createModalHidden || !hostLobby.joinModalHidden) throw new Error('创建/加入房间弹窗初始应关闭');
    if (!hostLobby.remoteBoxHidden) throw new Error('房主本机大厅不应显示「加入异地牌局」');
    if (!hostLobby.accountsVisible) throw new Error('房主本机应始终显示账号审核面板');
    await page.shot('30-desktop-lobby-host.png');
    console.log('[ok] 房主注册/登录后大厅正常：可见创建/加入房间入口、公网、账号审核，无加入端入口，昵称', hostLobby.name);

    // 4) 开启公网联机
    await page.evaluate(`document.getElementById('btn-public').click()`);
    await page.waitFor(`/已开启/.test(document.getElementById('public-badge').textContent)`, '公网通道开启', 90000);
    const pubUrl = await page.evaluate(`document.getElementById('public-url').value`);
    if (!/^https:\/\//.test(pubUrl)) throw new Error('公网地址异常: ' + pubUrl);
    await page.shot('31-desktop-public-on.png');
    console.log('[ok] 大厅开启公网联机成功:', pubUrl);

    // 5) 建房进入牌桌（主界面入口 → 创建房间模态弹窗 → 确认）
    await page.evaluate(`document.getElementById('btn-open-create').click()`);
    await page.waitFor(`!document.getElementById('create-modal').classList.contains('hidden')`, '打开创建房间弹窗');
    await page.evaluate(`document.getElementById('btn-create').click()`);
    await page.waitFor(`document.getElementById('create-modal').classList.contains('hidden')`, '创建后关闭弹窗');
    await page.waitFor(`document.getElementById('screen-room').classList.contains('active') && document.querySelectorAll('#seats .seat').length === 1`, '进入牌桌');
    const code = await page.evaluate(`document.getElementById('room-code-label').textContent.trim()`);
    if (!/^[A-Z]{4}$/.test(code)) throw new Error('房间码异常: ' + code);
    await sleep(300);
    await page.shot('32-desktop-room.png');
    console.log('[ok] 房主本机建房成功，房间码', code);

    // 6) 公网访客无权建房/审核/控制通道
    const remoteInfo = await (await fetch(pubUrl + '/api/info')).json();
    if (!remoteInfo.remote) throw new Error('经公网地址访问应 remote=true');
    if (remoteInfo.isHost || remoteInfo.canCreate) throw new Error('公网访客不应具备建房权限: ' + JSON.stringify(remoteInfo));
    const remoteAccounts = await fetch(pubUrl + '/api/accounts');
    if (remoteAccounts.status !== 403) throw new Error('公网访客访问 /api/accounts 应 403，实际 ' + remoteAccounts.status);
    console.log('[ok] 公网访客 /api/info：remote=true isHost=false canCreate=false；/api/accounts 403');

    // 7) 关闭公网通道
    const stopped = await page.evaluate(`fetch('/api/tunnel/stop', { method: 'POST' }).then(r=>r.json())`);
    if (!stopped.tunnel || stopped.tunnel.status !== 'off') throw new Error('关闭公网通道失败');
    console.log('[ok] 关闭公网联机成功');
    if (page.errors.length) throw new Error('应用页面出现 JS 报错: ' + page.errors.join(' | '));
  } finally {
    await app.stop();
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

async function testClientMode() {
  // 模拟别人的电脑：没有 host.key 的用户数据目录
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-app-client-'));
  const dbgPort = 9700 + Math.floor(Math.random() * 150);
  const port = 4300 + Math.floor(Math.random() * 300);
  const env = { ...process.env, POKER_USERDATA_DIR: userData, PORT: String(port) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.POKER_CLIENT_ONLY;
  delete env.POKER_HOST;
  const app = await launchApp(env, dbgPort, '加入端模式');
  const page = app.page;
  try {
    const info = await page.evaluate(`fetch('/api/info').then(r=>r.json())`);
    if (info.isHost !== false || info.canCreate !== false || info.clientOnly !== true || info.hostMode !== false) {
      throw new Error('加入端模式 /api/info 标记异常: ' + JSON.stringify(info));
    }
    console.log('[ok] 加入端模式（无 host.key）：/api/info isHost=false canCreate=false clientOnly=true');

    await page.waitFor(`!document.getElementById('lobby-main').classList.contains('hidden')`, '加入端大厅显示');
    await sleep(500);
    const ui = await page.evaluate(`(() => ({
      authHidden: document.getElementById('auth-box').classList.contains('hidden'),
      actionsHidden: document.getElementById('lobby-actions').classList.contains('hidden'),
      createHidden: document.getElementById('btn-open-create').classList.contains('hidden'),
      joinHidden: document.getElementById('btn-open-join').classList.contains('hidden'),
      remoteVisible: !document.getElementById('remote-box').classList.contains('hidden'),
      publicHidden: document.getElementById('public-box').classList.contains('hidden'),
      accountsHidden: document.getElementById('accounts-box').classList.contains('hidden'),
    }))()`);
    if (!ui.createHidden) throw new Error('加入端应用不应显示创建房间入口');
    if (!ui.actionsHidden || !ui.joinHidden) throw new Error('加入端应用本地大厅不应显示创建/加入房间入口');
    if (!ui.remoteVisible) throw new Error('加入端应用应显示「加入异地牌局」输入框');
    if (!ui.publicHidden) throw new Error('加入端应用不应显示公网联机面板');
    if (!ui.accountsHidden) throw new Error('加入端应用不应显示账号审核面板');
    if (!ui.authHidden) throw new Error('加入端本地大厅不应显示账号表单（账号在房主服务器上登录）');
    await page.shot('33-desktop-client-lobby.png');
    console.log('[ok] 加入端应用大厅：仅显示「加入异地牌局」，无创建房间/公网/账号审核');

    const accStatus = await page.evaluate(`fetch('/api/accounts').then(r => r.status)`);
    if (accStatus !== 403) throw new Error('加入端 /api/accounts 应 403，实际 ' + accStatus);
    const regStatus = await page.evaluate(`fetch('/api/accounts/register', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({username:'abc', password:'pass1234'}) }).then(r => r.status)`);
    if (regStatus !== 403) throw new Error('加入端注册接口应 403，实际 ' + regStatus);

    // 直接通过 WS 尝试建房：必须被拒
    await new Promise((resolve, reject) => {
      const ws = new WebSocket('ws://127.0.0.1:' + port);
      const timer = setTimeout(() => { try { ws.close(); } catch (_) { /* ignore */ } reject(new Error('WS 建房等待超时')); }, 5000);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } })));
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'error') {
          clearTimeout(timer);
          try { ws.close(); } catch (_) { /* ignore */ }
          if (/加入端/.test(m.message)) resolve();
          else reject(new Error('建房应提示加入端不能创建房间，实际: ' + m.message));
        }
      });
      ws.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    console.log('[ok] 加入端应用 WS 建房被拒；/api/accounts 与注册接口均为 403');

    // 非法链接被拒绝且停留在本机
    const bad = await page.evaluate(`window.pokerDesktop.openRemote('::::')`);
    if (!bad || bad.ok !== false) throw new Error('非法链接应被拒绝: ' + JSON.stringify(bad));
    const stillLocal = await page.evaluate(`location.origin === new URL(window.pokerDesktop.localUrl).origin`);
    if (!stillLocal) throw new Error('非法链接不应导致跳转');
    if (page.errors.length) throw new Error('应用页面出现 JS 报错: ' + page.errors.join(' | '));
  } finally {
    await app.stop();
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

(async () => {
  await testHostMode();
  await testClientMode();
  console.log('\n桌面应用实测通过 ✓（房主模式 + 加入端模式）');
  process.exit(0);
})().catch((err) => {
  console.error('\n桌面应用实测失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
