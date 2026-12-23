'use strict';

/**
 * 新玩法界面实测（开发自检用）：
 *  - 房主大厅显示「账号申请审核」，能直接看到他人的待审核申请并点击「通过」
 *  - 牌局中轮到自己时可点「加时卡 ×5」→ 变为 ×4 且本回合剩余时间增加 60 秒
 *  - 结算后弃牌玩家可点「秀出手牌」→ 其他玩家座位显示其底牌
 *  - 所有玩家点「准备」后立即开始下一手
 * 用法: node scripts/ui-gameplay.js
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const OUT = path.join(os.tmpdir(), 'poker_ui_shots');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) { console.error('未找到 Chrome / Edge'); process.exit(1); }

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  let id = 0;
  const pending = new Map();
  const handlers = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) rej(new Error(JSON.stringify(m.error)));
      else res(m.result);
    } else if (m.method) handlers.forEach((h) => h(m));
  });
  return {
    send(method, params = {}) {
      return new Promise((res, rej) => {
        const mid = ++id;
        pending.set(mid, { res, rej });
        ws.send(JSON.stringify({ id: mid, method, params }));
      });
    },
    on(h) { handlers.push(h); },
    close() { try { ws.close(); } catch (e) { /* ignore */ } },
  };
}

async function makePage(port, url, { width = 1440, height = 900, name = 'page' } = {}) {
  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const page = await cdpConnect(t.webSocketDebuggerUrl);
  page.name = name;
  page.errors = [];
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  page.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') {
      const msg = m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text;
      page.errors.push(msg);
      console.log(`[JS ERROR][${name}]`, msg);
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      const msg = m.params.args.map((a) => a.value || a.description).join(' ');
      page.errors.push(msg);
      console.log(`[console.error][${name}]`, msg);
    }
  });
  await page.send('Page.navigate', { url });
  page.eval = async (expression) => {
    const r = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(`[${name}] page eval error: ` + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  };
  page.waitFor = async (condExpr, label, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (await page.eval(condExpr)) return true; } catch (e) { /* retry */ }
      await sleep(80);
    }
    throw new Error(`[${name}] 等待超时: ${label || condExpr}`);
  };
  page.shot = async (file) => {
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    const fp = path.join(OUT, file);
    fs.writeFileSync(fp, Buffer.from(data, 'base64'));
    console.log('  shot ->', fp);
  };
  return page;
}

async function main() {
  const serverPort = 5500 + Math.floor(Math.random() * 200);
  const dbgPort = 9400 + Math.floor(Math.random() * 200);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-chrome-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-ui-game-'));
  // 用一份自定义 poker.config.json 启动服务器，同时验证「界面名称可配置」在真实页面生效
  const customCfg = {
    appName: '阿明牌局',
    windowTitle: '阿明牌局 · 夜场',
    lobbyTitle: '周末德州',
    lobbySubtitle: '自定义副标题 · UI 实测',
  };
  const cfgFile = path.join(os.tmpdir(), 'poker-ui-gameplay-config-' + Date.now() + '.json');
  fs.writeFileSync(cfgFile, JSON.stringify(customCfg), 'utf8');

  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(serverPort), POKER_DATA_DIR: dataDir, POKER_CONFIG: cfgFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    const tm = setTimeout(() => reject(new Error('server timeout ' + buf)), 8000);
    server.stdout.on('data', (d) => { buf += d; const m = buf.match(/localhost:(\d+)/); if (m) { clearTimeout(tm); resolve(Number(m[1])); } });
    server.stderr.on('data', (d) => { buf += d; });
  });
  const BASE = `http://127.0.0.1:${port}/`;
  console.log('server:', BASE);

  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
    '--force-device-scale-factor=1', '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });

  const pages = [];
  const post = async (pathname, body, extraHeaders) => {
    const r = await fetch(BASE + pathname, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) }, body: JSON.stringify(body || {}),
    });
    return r.json().catch(() => ({}));
  };
  try {
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${dbgPort}/json/version`); break; } catch (e) { await sleep(150); }
    }

    // 已通过的账号（本机申请自动通过）+ 一条模拟远程的待审核申请
    for (const u of [
      { username: 'host_ui', password: 'pass1234', name: '房主大人' },
      { username: 'ui_b', password: 'pass1234', name: '玩家乙方' },
      { username: 'ui_c', password: 'pass1234', name: '玩家丙方' },
    ]) {
      const d = await post('api/accounts/register', u);
      if (!d.account || d.account.status !== 'approved') throw new Error('测试账号注册失败: ' + JSON.stringify(d));
    }
    const pendingReg = await post('api/accounts/register', { username: 'ui_pending', password: 'pass1234', name: '待审小王' }, { 'x-forwarded-for': '203.0.113.9' });
    if (!pendingReg.account || pendingReg.account.status !== 'pending') throw new Error('待审核申请创建失败: ' + JSON.stringify(pendingReg));

    const loginPage = async (p, username) => {
      await p.waitFor(`!!document.getElementById('btn-login') && document.readyState === 'complete'`, '登录表单就绪');
      // 同一 Chrome 配置共享 localStorage：新页面可能自动带入上一个账号，先退出再登录目标账号
      if (await p.eval(`document.getElementById('auth-box').classList.contains('hidden')`)) {
        await p.eval(`document.getElementById('btn-logout').click()`);
        await p.waitFor(`!document.getElementById('auth-box').classList.contains('hidden')`, '退出上一个账号');
      }
      await p.eval(`(() => { document.getElementById('login-user').value = ${JSON.stringify(username)}; document.getElementById('login-pass').value = 'pass1234'; document.getElementById('btn-login').click(); })()`);
      await p.waitFor(`document.getElementById('auth-box').classList.contains('hidden') && !document.getElementById('lobby-main').classList.contains('hidden') && document.getElementById('account-user').textContent.includes(${JSON.stringify(username)})`, '登录成功');
    };

    // 1. 房主页：未登录也能看到待审核申请，并在界面上点「通过」
    const A = await makePage(dbgPort, BASE, { name: 'A-房主' });
    pages.push(A);
    // 1a. 页面标题 / 大厅大标题 / 副标题 / 顶栏品牌 / 规则弹窗标题都来自配置文件
    await A.waitFor(`document.title === ${JSON.stringify(customCfg.windowTitle)} && document.getElementById('lobby-title').textContent === ${JSON.stringify(customCfg.lobbyTitle)} && document.getElementById('lobby-sub').textContent === ${JSON.stringify(customCfg.lobbySubtitle)} && document.getElementById('rules-modal-title').textContent === ${JSON.stringify(customCfg.appName + ' · 游戏规则')}`, 'poker.config.json 中的界面名称生效');
    console.log('[ok] 界面名称可配置（poker.config.json）：窗口/页面标题、大厅大标题、副标题、规则标题已按配置显示');
    await A.waitFor(`!document.getElementById('accounts-box').classList.contains('hidden')`, '房主账号审核面板可见');
    await A.waitFor(`[...document.querySelectorAll('#accounts-list .acc-row.pending')].some((r) => r.textContent.includes('待审小王') && r.textContent.includes('ui_pending'))`, '显示他人待审核申请');
    await A.shot('50-host-pending-accounts.png');
    await A.eval(`(() => { const row = [...document.querySelectorAll('#accounts-list .acc-row.pending')].find((r) => r.textContent.includes('ui_pending')); row.querySelector('button[data-act="approve"]').click(); })()`);
    await A.waitFor(`![...document.querySelectorAll('#accounts-list .acc-row.pending')].some((r) => r.textContent.includes('ui_pending'))`, '审核通过后移出待审核');
    const pendingLogin = await post('api/accounts/login', { username: 'ui_pending', password: 'pass1234' }, { 'x-forwarded-for': '203.0.113.9' });
    if (!pendingLogin.token) throw new Error('界面点通过后账号应可登录: ' + JSON.stringify(pendingLogin));
    console.log('[ok] 房主大厅可见他人待审核申请，点击「通过」后该账号可登录');

    // 2. 三名玩家登录（本机测试环境均为同机；非本机权限由服务端与桌面加入端测试覆盖）
    await loginPage(A, 'host_ui');
    const B = await makePage(dbgPort, BASE, { name: 'B-乙方' });
    pages.push(B);
    await loginPage(B, 'ui_b');
    const C = await makePage(dbgPort, BASE, { name: 'C-丙方' });
    pages.push(C);
    await loginPage(C, 'ui_c');

    // 2b. 记住账号密码：登录后保存；退出并重新打开页面，登录框已自动填好，直接点「登录」即可
    // （测试用同一个 Chrome 配置，localStorage 共享，所以用最后登录的 C 验证）
    const savedLogin = await C.eval(`localStorage.getItem('poker_saved_login') || ''`);
    if (!savedLogin.includes('ui_c') || !savedLogin.includes('pass1234')) throw new Error('登录后未保存账号密码: ' + savedLogin);
    await C.eval(`document.getElementById('btn-logout').click()`);
    await C.waitFor(`!document.getElementById('auth-box').classList.contains('hidden') && document.getElementById('login-user').value === 'ui_c' && document.getElementById('login-pass').value === 'pass1234' && !document.getElementById('btn-clear-saved').classList.contains('hidden')`, '退出后自动回填账号密码');
    await C.send('Page.reload', { ignoreCache: true });
    await C.waitFor(`document.readyState === 'complete' && !!document.getElementById('login-user') && document.getElementById('login-user').value === 'ui_c' && document.getElementById('login-pass').value === 'pass1234' && document.getElementById('auth-box').classList.contains('hidden') === false`, '重新打开页面后自动回填账号密码');
    await C.eval(`document.getElementById('btn-login').click()`);
    await C.waitFor(`document.getElementById('auth-box').classList.contains('hidden') && !document.getElementById('lobby-main').classList.contains('hidden')`, '直接点登录成功');
    console.log('[ok] 记住账号密码：登录后保存，退出/重新打开页面自动填好，直接点「登录」即可');

    // 3. 建房 / 加入（都在模态弹窗里确认）
    await A.eval(`document.getElementById('btn-open-create').click()`);
    await A.waitFor(`!document.getElementById('create-modal').classList.contains('hidden')`, '打开创建房间弹窗');
    await A.eval(`document.getElementById('btn-create').click()`);
    await A.waitFor(`document.getElementById('screen-room').classList.contains('active') && document.querySelectorAll('#seats .seat').length === 1`, '房主进入房间');
    await A.waitFor(`document.getElementById('brand-mini-name').textContent === ${JSON.stringify(customCfg.appName)}`, '牌桌顶栏品牌名使用配置名称');
    const code = await A.eval(`document.getElementById('room-code-label').textContent`);
    for (const p of [B, C]) {
      await p.waitFor(`!!document.getElementById('btn-open-join') && !document.getElementById('btn-open-join').classList.contains('hidden')`, '大厅加入入口就绪');
      await p.eval(`document.getElementById('btn-open-join').click()`);
      await p.waitFor(`!document.getElementById('join-modal').classList.contains('hidden')`, '打开加入房间弹窗');
      await p.eval(`(() => { document.getElementById('room-code').value = '${code}'; document.getElementById('btn-join').click(); })()`);
      await p.waitFor(`document.getElementById('screen-room').classList.contains('active')`, '加入房间');
    }
    await A.waitFor(`document.querySelectorAll('#seats .seat').length === 3`, '三人入座');
    await A.eval(`document.getElementById('btn-start').click()`);
    await sleep(500);

    // 4. 找到行动者，点击加时卡
    const actorOf = async () => {
      for (const p of [A, B, C]) {
        if (await p.eval(`!document.getElementById('bar-turn').classList.contains('hidden')`)) return p;
      }
      return null;
    };
    let actor = null;
    for (let i = 0; i < 50 && !actor; i++) { actor = await actorOf(); if (!actor) await sleep(100); }
    if (!actor) throw new Error('找不到当前行动者');
    // 后台标签页的 requestAnimationFrame 会被浏览器暂停，先把行动者页面切到前台再读倒计时
    await actor.send('Page.bringToFront');
    await sleep(200);
    const before = await actor.eval(`({ cards: document.getElementById('btn-timecard').textContent, sec: parseInt(document.getElementById('turn-count').textContent.replace(/[^0-9]/g, ''), 10) || 0 })`);
    if (!/×5/.test(before.cards)) throw new Error('开局加时卡应显示 ×5，实际 ' + before.cards);
    await actor.eval(`document.getElementById('btn-timecard').click()`);
    await actor.waitFor(`/×4/.test(document.getElementById('btn-timecard').textContent)`, '加时卡变为 ×4');
    await actor.waitFor(`parseInt(document.getElementById('turn-count').textContent.replace(/[^0-9]/g, ''), 10) >= 60`, '剩余时间增加约 60 秒');
    const after = await actor.eval(`({ cards: document.getElementById('btn-timecard').textContent, sec: parseInt(document.getElementById('turn-count').textContent.replace(/[^0-9]/g, ''), 10) || 0 })`);
    if (!(after.sec > before.sec + 40)) throw new Error('加时后剩余秒数应明显增加: ' + JSON.stringify({ before, after }));
    await actor.shot('51-turn-timecard-used.png');
    console.log(`[ok] 加时卡按钮生效：${before.cards.trim()} → ${after.cards.trim()}，剩余 ${before.sec}s → ${after.sec}s`);

    // 5. 行动者弃牌，其余两人过牌/跟注到摊牌
    const actorName = (await actor === A) ? '房主大人' : ((await actor === B) ? '玩家乙方' : '玩家丙方');
    await actor.eval(`document.getElementById('btn-fold').click()`);
    await sleep(300);
    let guard = 0;
    while (guard++ < 40) {
      const endedAll = await Promise.all([A, B, C].map((p) => p.eval(`!document.getElementById('bar-end').classList.contains('hidden')`)));
      if (endedAll.every(Boolean)) break;
      for (const p of [A, B, C]) {
        if (await p.eval(`!document.getElementById('bar-turn').classList.contains('hidden')`)) {
          await p.eval(`document.getElementById('btn-checkcall').click()`);
          await sleep(220);
        }
      }
      await sleep(150);
    }
    const endedAll = await Promise.all([A, B, C].map((p) => p.eval(`!document.getElementById('bar-end').classList.contains('hidden')`)));
    if (!endedAll.every(Boolean)) throw new Error('本手未在预期内结束');

    // 6. 弃牌玩家（行动者）在结算后点「秀出手牌」，其他玩家页面能看到其底牌
    await actor.waitFor(`!document.getElementById('btn-show').classList.contains('hidden')`, '弃牌玩家显示「秀出手牌」');
    await actor.shot('52-handend-show-option.png');
    const watcher = actor === A ? B : A;
    const beforeCards = await watcher.eval(`(() => { const s = [...document.querySelectorAll('#seats .seat')].find((x) => x.textContent.includes(${JSON.stringify(actorName)})); return s ? s.querySelectorAll('.seat-cards .card').length : -1; })()`);
    await actor.eval(`document.getElementById('btn-show').click()`);
    await actor.waitFor(`document.getElementById('btn-show').classList.contains('hidden')`, '秀牌后按钮隐藏');
    await watcher.waitFor(`(() => { const s = [...document.querySelectorAll('#seats .seat')].find((x) => x.textContent.includes(${JSON.stringify(actorName)})); return !!s && s.querySelectorAll('.seat-cards .card').length === 2; })()`, '其他玩家看到秀出的底牌');
    await watcher.shot('53-other-player-sees-shown-hand.png');
    console.log('[ok] 结算后弃牌玩家可点「秀出手牌」，其他玩家座位显示其底牌（可见牌数 ' + beforeCards + ' → 2）');

    // 7. 所有玩家点「准备」→ 立即开始第二手
    for (const p of [A, B, C]) {
      await p.waitFor(`!document.getElementById('btn-next').disabled`, '准备按钮可点');
      await p.eval(`document.getElementById('btn-next').click()`);
    }
    await A.waitFor(`document.getElementById('bar-end').classList.contains('hidden')`, '全员准备后立即开始第二手', 5000);
    await sleep(400);
    await A.shot('54-hand2-started.png');
    console.log('[ok] 全员点击「准备」后立即开始下一手');

    const errs = pages.flatMap((p) => p.errors.map((e) => `[${p.name}] ${e}`));
    if (errs.length) throw new Error('页面出现 JS 报错: ' + errs.join(' | '));
    console.log('\n新玩法界面实测通过 ✓');
  } finally {
    pages.forEach((p) => p.close());
    try { chrome.kill(); } catch (e) { /* ignore */ }
    try { server.kill(); } catch (e) { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { fs.rmSync(cfgFile, { force: true }); } catch (e) { /* ignore */ }
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('\n新玩法界面实测失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
