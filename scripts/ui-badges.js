'use strict';

/**
 * 徽章 + 位置界面实测（开发自检用）：
 * 预置 7 位玩家的历史记录（数据库）→ 7 个无头 Chrome 标签页登录入座 → 开局
 *  - 只有累计参与 >=20 手的角色有资格：玩家己(20 手但指标平庸) 与 玩家庚(19 手、数据极好) 均无徽章
 *  - 五枚徽章从全体有资格者中评选，房间内同名玩家佩戴：鲇鱼王/稳如老狗/鸡王/翻后的蛆/金手链
 *  - 徽章紧贴昵称上方（间隙约为半个徽章高度），带流光/呼吸/星点动画
 *  - 7 人桌位置：庄位/小盲/大盲/UTG位/MP位/HJ位/CO位
 *  - 桌面与手机截图
 * 用法: node scripts/ui-badges.js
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
    close() { try { ws.close(); } catch (_) { /* ignore */ } },
  };
}

async function makePage(dbgPort, url, { width = 1440, height = 900, name = 'page' } = {}) {
  const t = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?about:blank`, { method: 'PUT' })).json();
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
    if (r.exceptionDetails) throw new Error(`[${name}] page eval error: ` + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  page.waitFor = async (condExpr, label, timeout = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (await page.eval(condExpr)) return true; } catch (_) { /* retry */ }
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

/* ---------- 造历史数据（数据库 = history/*.jsonl） ---------- */
function pl(name, seat, opts = {}) {
  return Object.assign({ id: seat, name, startChips: 1000, endChips: 1000, net: 0, totalBet: 0, hole: null, folded: false, won: 0 }, opts);
}
function rec(o) {
  return Object.assign({ v: 1, sessionId: 'seed-ui', sb: 10, bb: 20, startingChips: 1000, potTotal: 100, board: [], events: [], players: [] }, o);
}
function writeSeedHistory(dataDir) {
  const dir = path.join(dataDir, 'history');
  fs.mkdirSync(dir, { recursive: true });
  const rows = [];
  const N = 20; // 佩戴资格：至少 20 手
  const vpipEv = (name, seat, action = 'call') => ({ street: 'preflop', id: seat, name, action, amount: 20, text: '' });
  // 房主甲：20/20 入池 → 鲇鱼王
  for (let i = 0; i < N; i++) rows.push(rec({ players: [pl('房主甲', 'a')], events: [vpipEv('房主甲', 'a', i % 2 ? 'raise' : 'call')] }));
  // 玩家乙：0/20 入池 → 稳如老狗
  for (let i = 0; i < N; i++) rows.push(rec({ players: [pl('玩家乙', 'b')], events: [] }));
  // 玩家丙：共 20 手，一手大底池净亏 600 + 2 手入池 → 鸡王
  rows.push(rec({ potTotal: 1500, players: [pl('玩家丙', 'c', { net: -600, totalBet: 600, folded: true })], events: [vpipEv('玩家丙', 'c', 'call')] }));
  rows.push(rec({ players: [pl('玩家丙', 'c')], events: [vpipEv('玩家丙', 'c', 'raise')] }));
  for (let i = 0; i < N - 2; i++) rows.push(rec({ players: [pl('玩家丙', 'c')], events: [] }));
  // 玩家丁：20 手中 12 手获胜（12/20 = 60%）→ 金手链
  for (let i = 0; i < N; i++) rows.push(rec({
    players: [pl('玩家丁', 'd', { won: i < 12 ? 100 : 0, net: i < 12 ? 60 : -40 })],
    events: i < 12 ? [vpipEv('玩家丁', 'd', 'call')] : [],
  }));
  // 玩家戊：共 20 手，一手 AA 翻前领先 KQs、进入翻牌后输掉（河牌被同花反超）→ 翻前领先未收池率最高 = 翻后的蛆
  rows.push(rec({
    board: ['2h', '7h', '9c', 'Js', '4h'], potTotal: 200,
    players: [
      pl('玩家戊', 'e', { hole: ['Ac', 'Ad'], net: -100, totalBet: 100, endChips: 900 }),
      pl('陪练', 'sparring', { hole: ['Kh', 'Qh'], won: 200, net: 100, totalBet: 100, endChips: 1100 }),
    ],
    events: [vpipEv('玩家戊', 'e', 'raise'), { street: 'preflop', id: 'sparring', name: '陪练', action: 'call', amount: 20, text: '' }],
  }));
  for (let i = 0; i < N - 1; i++) rows.push(rec({ players: [pl('玩家戊', 'e')], events: [] }));
  // 玩家己：有资格（20 手）但五项指标都不突出（10/20 入池、5/20 胜率、无大底池亏损、无翻前领先未收池）→ 不佩戴徽章
  for (let i = 0; i < N; i++) rows.push(rec({
    players: [pl('玩家己', 'f', { won: i < 5 ? 100 : 0, net: i < 5 ? 40 : -10 })],
    events: i < 10 ? [vpipEv('玩家己', 'f', 'call')] : [],
  }));
  // 玩家庚：只有 19 手（不足 20 手没有资格），即使 19/19 入池且 19/19 获胜也不佩戴徽章
  for (let i = 0; i < N - 1; i++) rows.push(rec({
    players: [pl('玩家庚', 'g', { won: 100, net: 50 })],
    events: [vpipEv('玩家庚', 'g', 'call')],
  }));
  fs.writeFileSync(path.join(dir, 'seed-ui.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

async function main() {
  const serverPort = 5400 + Math.floor(Math.random() * 400);
  const dbgPort = 9200 + Math.floor(Math.random() * 180);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-chrome-badges-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-ui-badges-'));
  writeSeedHistory(dataDir);

  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(serverPort), POKER_DATA_DIR: dataDir },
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
  try {
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${dbgPort}/json/version`); break; } catch (_) { await sleep(150); }
    }
    const accounts = [
      { username: 'badge_a', name: '房主甲' },
      { username: 'badge_b', name: '玩家乙' },
      { username: 'badge_c', name: '玩家丙' },
      { username: 'badge_d', name: '玩家丁' },
      { username: 'badge_e', name: '玩家戊' },
      { username: 'badge_f', name: '玩家己' },
      { username: 'badge_g', name: '玩家庚' },
    ];
    for (const a of accounts) {
      const r = await fetch(BASE + 'api/accounts/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: a.username, password: 'pass1234', name: a.name }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.account || d.account.status !== 'approved') throw new Error('测试账号注册失败: ' + JSON.stringify(d));
    }
    const loginPage = async (p, username) => {
      // 同一 Chrome profile 共享 localStorage：每个标签页登录前先清掉上一个账号的登录态
      await p.waitFor(`document.readyState === 'complete' && !!document.getElementById('login-user')`, '页面加载');
      await p.eval(`(() => { try { localStorage.removeItem('poker_auth_token'); localStorage.removeItem('poker_account'); localStorage.removeItem('poker_saved_login'); } catch (e) {} location.reload(); })()`);
      await sleep(500);
      await p.waitFor(`document.readyState === 'complete' && !!document.getElementById('btn-login') && !document.getElementById('auth-box').classList.contains('hidden')`, '登录表单就绪');
      await p.eval(`(() => { document.getElementById('login-user').value = ${JSON.stringify(username)}; document.getElementById('login-pass').value = 'pass1234'; document.getElementById('btn-login').click(); })()`);
      await p.waitFor(`document.getElementById('auth-box').classList.contains('hidden') && !document.getElementById('lobby-main').classList.contains('hidden')`, '登录成功');
    };

    const A = await makePage(dbgPort, BASE, { name: 'A-房主甲' });
    pages.push(A);
    await loginPage(A, 'badge_a');
    await A.eval(`document.getElementById('btn-open-create').click()`);
    await A.waitFor(`!document.getElementById('create-modal').classList.contains('hidden')`, '打开创建房间弹窗');
    await A.eval(`document.getElementById('btn-create').click()`);
    await A.waitFor(`document.getElementById('screen-room').classList.contains('active') && document.querySelectorAll('#seats .seat').length === 1`, '进入房间');
    const code = (await A.eval(`document.getElementById('room-code-label').textContent`)).trim();
    console.log('room code:', code);

    for (let i = 1; i < accounts.length; i++) {
      const p = await makePage(dbgPort, BASE, { name: accounts[i].name });
      pages.push(p);
      await loginPage(p, accounts[i].username);
      await p.eval(`document.getElementById('btn-open-join').click()`);
      await p.waitFor(`!document.getElementById('join-modal').classList.contains('hidden')`, '打开加入弹窗');
      await p.eval(`(() => { document.getElementById('room-code').value = ${JSON.stringify(code)}; document.getElementById('btn-join').click(); })()`);
      await p.waitFor(`document.getElementById('screen-room').classList.contains('active')`, accounts[i].name + ' 进入房间');
      await A.waitFor(`document.querySelectorAll('#seats .seat').length === ${i + 1}`, '入座人数 ' + (i + 1));
    }

    // 等待入座后刷新出的徽章（有人进入时从数据库统计）
    await A.waitFor(`document.querySelectorAll('#seats .seat').length === 7 && document.querySelectorAll('#seats .seat .seat-badge:not(.hidden)').length === 5`, '5 枚徽章显示', 8000);
    const badges = await A.eval(`(() => [...document.querySelectorAll('#seats .seat')].map((s) => {
      const b = s.querySelector('.seat-badge');
      const cs = b ? getComputedStyle(b) : null;
      return {
        name: s.querySelector('.nm').textContent,
        badge: b && !b.classList.contains('hidden') ? b.textContent : '',
        key: b ? b.dataset.badge || '' : '',
        title: b ? b.title : '',
        anim: cs ? cs.animationName : '',
      };
    }))()`);
    const expected = {
      '房主甲': '鲇鱼王', '玩家乙': '稳如老狗', '玩家丙': '鸡王', '玩家丁': '金手链', '玩家戊': '翻后的蛆',
      '玩家己': '', '玩家庚': '',
    };
    for (const row of badges) {
      if (expected[row.name] !== row.badge) throw new Error('徽章不符: ' + JSON.stringify(row) + ' 期望 ' + JSON.stringify(expected[row.name]));
      if (row.badge) {
        if (!/badgeShimmer/.test(row.anim) || !/badgeBreathe/.test(row.anim)) throw new Error('徽章缺少流光/呼吸动画: ' + JSON.stringify(row));
        if (!/入池率|大底池|翻前领先|胜率/.test(row.title)) throw new Error('徽章悬停说明缺少统计数值: ' + JSON.stringify(row));
      }
    }
    console.log('[ok] 5 枚徽章入座即显示（在全体 ≥20 手的有资格角色中评选：入池率最高/最低、大底池输最多、胜率最高、翻前领先未收池率最高）；玩家己(20 手但平庸)/玩家庚(19 手不足)无徽章');

    // 徽章位置：紧贴昵称上方，间隙约半个徽章高度
    const gapInfo = await A.eval(`(() => {
      const pick = (name) => {
        const seat = [...document.querySelectorAll('#seats .seat')].find((s) => s.querySelector('.nm').textContent === name);
        const b = seat.querySelector('.seat-badge');
        const n = seat.querySelector('.seat-name');
        const body = seat.querySelector('.seat-body');
        const br = b.getBoundingClientRect();
        const nr = n.getBoundingClientRect();
        const sr = body.getBoundingClientRect();
        return { badgeH: br.height, gap: nr.top - br.bottom, aboveBody: br.bottom <= sr.top + 1 };
      };
      return { host: pick('房主甲'), other: pick('玩家乙') };
    })()`);
    for (const [who, g] of Object.entries(gapInfo)) {
      if (!(g.gap > 0 && g.gap >= g.badgeH * 0.25 && g.gap <= g.badgeH * 0.75)) {
        throw new Error('徽章离昵称距离应约为半个徽章高度: ' + who + ' ' + JSON.stringify(g));
      }
      if (!g.aboveBody) throw new Error('徽章应贴在座位上方: ' + who + ' ' + JSON.stringify(g));
    }
    console.log('[ok] 徽章紧贴昵称上方（间隙约半个徽章高度）:', JSON.stringify(gapInfo));

    // 开局后显示位置
    await A.eval(`document.getElementById('btn-start').click()`);
    await A.waitFor(`document.getElementById('screen-room').classList.contains('panel-open') && [...document.querySelectorAll('#seats .seat .seat-pos')].filter((e) => !e.classList.contains('hidden')).length === 7`, '开局显示 7 个位置');
    const seats = await A.eval(`(() => [...document.querySelectorAll('#seats .seat')].map((s) => ({
      name: s.querySelector('.nm').textContent,
      pos: s.querySelector('.seat-pos').textContent,
      badge: s.querySelector('.seat-badge').textContent,
    })))()`);
    const posSet = new Set(seats.map((s) => s.pos));
    for (const need of ['庄位', '小盲', '大盲', 'UTG位', 'MP位', 'HJ位', 'CO位']) {
      if (!posSet.has(need)) throw new Error('缺少位置 ' + need + '，实际: ' + JSON.stringify(seats));
    }
    console.log('[ok] 7 人桌位置显示:', seats.map((s) => s.name + '=' + s.pos + '/' + s.badge).join('，'));
    await sleep(350);
    await A.shot('50-badges-positions-desktop.png');

    // 手机视口截图 + 徽章位置检查
    const M = pages[1];
    await M.eval(`document.getElementById('btn-panel-toggle').click()`);
    await M.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(500);
    await M.shot('51-badges-positions-mobile.png');
    const mobileGeo = await M.eval(`(() => {
      const seat = [...document.querySelectorAll('#seats .seat')].find((s) => s.querySelector('.nm').textContent === '玩家乙');
      const b = seat && seat.querySelector('.seat-badge');
      const n = seat && seat.querySelector('.seat-name');
      if (!b || !n) return null;
      const br = b.getBoundingClientRect();
      const nr = n.getBoundingClientRect();
      return { width: br.width, height: br.height, gap: nr.top - br.bottom };
    })()`);
    if (!mobileGeo || !(mobileGeo.width > 20 && mobileGeo.height > 8)) throw new Error('手机视口下徽章不可见: ' + JSON.stringify(mobileGeo));
    if (!(mobileGeo.gap > 0 && mobileGeo.gap >= mobileGeo.height * 0.25 && mobileGeo.gap <= mobileGeo.height * 0.75)) {
      throw new Error('手机视口徽章离昵称距离异常: ' + JSON.stringify(mobileGeo));
    }
    console.log('[ok] 手机视口徽章与位置仍可见，徽章间隙约半个徽章高度:', JSON.stringify(mobileGeo));

    for (const p of pages) if (p.errors.length) throw new Error(p.name + ' 页面出现 JS 报错: ' + p.errors.join(' | '));
  } finally {
    for (const p of pages) { try { p.close(); } catch (_) { /* ignore */ } }
    try { chrome.kill(); } catch (_) { /* ignore */ }
    try { server.kill(); } catch (_) { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  console.log('\n徽章 + 位置界面实测通过 ✓');
}

main().catch((err) => {
  console.error('\n徽章 + 位置界面实测失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
