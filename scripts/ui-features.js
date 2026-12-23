'use strict';

/**
 * 界面功能实测（开发自检用）：
 * 无头 Chrome 开两个标签页 → 大厅/牌桌「规则」按钮打开游戏规则弹窗并校验牌型表与章节
 * → 建房/加入/开局/打完一手 → 确认页面内不再有历史弹窗
 * → 房主点击座位上的「×」移出玩家（含确认框）→ 被移出者回到大厅并收到提示。
 * 截图输出到系统临时目录 poker_ui_shots。
 * 用法: node scripts/ui-features.js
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
    } else if (m.method) {
      handlers.forEach((h) => h(m));
    }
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
  const serverPort = 5300 + Math.floor(Math.random() * 500);
  const dbgPort = 9400 + Math.floor(Math.random() * 200);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-chrome-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-ui-feat-'));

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
      try { await fetch(`http://127.0.0.1:${dbgPort}/json/version`); break; } catch (e) { await sleep(150); }
    }

    // 测试账号（本机 127.0.0.1 提交申请自动通过；真实玩家需房主本机审核）
    for (const u of [
      { username: 'host_a', password: 'pass1234', name: '房主甲' },
      { username: 'player_b', password: 'pass1234', name: '玩家乙' },
    ]) {
      const r = await fetch(BASE + 'api/accounts/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.account || d.account.status !== 'approved') throw new Error('测试账号注册失败: ' + JSON.stringify(d));
    }
    const loginPage = async (p, username) => {
      await p.waitFor(`!!document.getElementById('btn-login') && document.readyState === 'complete'`, '登录表单就绪');
      await p.eval(`(() => { document.getElementById('login-user').value = ${JSON.stringify(username)}; document.getElementById('login-pass').value = 'pass1234'; document.getElementById('btn-login').click(); })()`);
      await p.waitFor(`document.getElementById('auth-box').classList.contains('hidden') && !document.getElementById('lobby-main').classList.contains('hidden')`, '登录成功');
    };

    // 房主 A 建房
    const A = await makePage(dbgPort, BASE, { name: 'A-房主' });
    pages.push(A);
    await loginPage(A, 'host_a');
    await A.eval(`document.getElementById('btn-open-create').click()`);
    await A.waitFor(`!document.getElementById('create-modal').classList.contains('hidden')`, '打开创建房间弹窗');
    await A.eval(`document.getElementById('btn-create').click()`);
    await A.waitFor(`document.getElementById('screen-room').classList.contains('active') && document.querySelectorAll('#seats .seat').length === 1`, '进入房间');
    const code = await A.eval(`document.getElementById('room-code-label').textContent`);
    console.log('room code:', code);

    // 大厅有「查看游戏规则」入口，且不再有历史入口
    const lobbyLink = await A.eval(`(() => { const b = document.getElementById('btn-lobby-rules'); return b ? b.textContent : ''; })()`);
    if (!/规则/.test(lobbyLink)) throw new Error('大厅缺少游戏规则入口');
    if (await A.eval(`!!document.getElementById('btn-lobby-history') || !!document.getElementById('history-modal')`)) throw new Error('页面不应再保留历史入口/历史弹窗');

    // 玩家 B 加入
    const B = await makePage(dbgPort, BASE, { name: 'B-玩家' });
    pages.push(B);
    await B.waitFor(`!!document.getElementById('btn-lobby-rules')`, '大厅加载');
    // 大厅里的「查看游戏规则」可以打开/关闭规则弹窗
    await B.eval(`document.getElementById('btn-lobby-rules').click()`);
    await B.waitFor(`!document.getElementById('rules-modal').classList.contains('hidden')`, '大厅打开规则弹窗');
    await B.eval(`document.getElementById('btn-rules-close').click()`);
    await B.waitFor(`document.getElementById('rules-modal').classList.contains('hidden')`, '关闭规则弹窗');
    await loginPage(B, 'player_b');
    await B.eval(`document.getElementById('btn-open-join').click()`);
    await B.waitFor(`!document.getElementById('join-modal').classList.contains('hidden')`, '打开加入房间弹窗');
    await B.eval(`(() => { document.getElementById('room-code').value = '${code}'; document.getElementById('btn-join').click(); })()`);
    await B.waitFor(`document.getElementById('screen-room').classList.contains('active')`, '玩家乙进入房间');
    await A.waitFor(`document.querySelectorAll('#seats .seat').length === 2`, '两人入座');

    // 房主可见踢人按钮，普通玩家不可见
    const kickInfo = await A.eval(`(() => {
      const seats = [...document.querySelectorAll('#seats .seat')];
      return seats.map((s) => ({ me: s.classList.contains('me'), kickVisible: !s.querySelector('.seat-kick').classList.contains('hidden') }));
    })()`);
    if (!kickInfo.some((x) => !x.me && x.kickVisible)) throw new Error('房主应看到对方的移出按钮: ' + JSON.stringify(kickInfo));
    if (kickInfo.some((x) => x.me && x.kickVisible)) throw new Error('房主不应看到移出自己的按钮');
    const guestKickVisible = await B.eval(`[...document.querySelectorAll('#seats .seat .seat-kick')].some((b) => !b.classList.contains('hidden'))`);
    if (guestKickVisible) throw new Error('普通玩家不应看到移出按钮');
    console.log('[ok] 踢人按钮仅房主可见，且不显示在自己的座位上');

    // 顶栏「规则」按钮：打开规则弹窗，校验牌型表/章节/滚动/关闭
    const topBtn = await A.eval(`(() => { const b = document.getElementById('btn-rules'); return { text: b ? b.textContent : '', hasHistory: !!document.getElementById('btn-history') }; })()`);
    if (!/规则/.test(topBtn.text)) throw new Error('顶栏缺少「规则」按钮');
    if (topBtn.hasHistory) throw new Error('顶栏不应再有「历史」按钮');
    await A.eval(`document.getElementById('btn-rules').click()`);
    await A.waitFor(`!document.getElementById('rules-modal').classList.contains('hidden')`, '规则弹窗打开');
    const rulesInfo = await A.eval(`(() => {
      const body = document.querySelector('#rules-modal .rules-body');
      return {
        rows: document.querySelectorAll('#rules-modal .rank-table tr').length,
        sections: document.querySelectorAll('#rules-modal .rule-sec').length,
        scrollable: body.scrollHeight > body.clientHeight + 40,
        text: body.innerText.replace(/\\s+/g, ' ').trim(),
      };
    })()`);
    if (rulesInfo.rows !== 10) throw new Error('牌型表应有 10 行，实际 ' + rulesInfo.rows);
    if (rulesInfo.sections < 7) throw new Error('规则章节应不少于 7 节，实际 ' + rulesInfo.sections);
    if (/联机与记录/.test(rulesInfo.text)) throw new Error('规则弹窗不应再包含「联机与记录」章节');
    if (!rulesInfo.scrollable) throw new Error('规则内容应超出弹窗高度并可滚动');
    for (const kw of ['皇家同花顺', '同花顺', '四条', '葫芦', '同花', '顺子', '三条', '两对', '一对', '高牌', '小盲', '大盲', '全下', '边池', '30 秒', '加时卡', '准备', '秀出手牌', '重新买入', '房主', '账号']) {
      if (!rulesInfo.text.includes(kw)) throw new Error('规则内容缺少「' + kw + '」');
    }
    await sleep(250);
    await A.shot('40-rules-modal.png');
    await A.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await A.waitFor(`document.getElementById('rules-modal').classList.contains('hidden')`, 'Esc 关闭规则弹窗');
    console.log('[ok] 规则弹窗：10 种牌型表、' + rulesInfo.sections + ' 个章节、滚动与 Esc 关闭均正常');

    // 开局并用「跟注/过牌」打到摊牌
    await A.eval(`document.getElementById('btn-start').click()`);
    await A.waitFor(`document.getElementById('bar-end').classList.contains('hidden') === false || document.getElementById('bar-turn').classList.contains('hidden') === false || document.getElementById('bar-wait').classList.contains('hidden') === false`, '开局');

    let ended = false;
    for (let i = 0; i < 80 && !ended; i++) {
      const eA = await A.eval(`!document.getElementById('bar-end').classList.contains('hidden')`);
      const eB = await B.eval(`!document.getElementById('bar-end').classList.contains('hidden')`);
      if (eA && eB) { ended = true; break; }
      for (const p of [A, B]) {
        const myTurn = await p.eval(`!document.getElementById('bar-turn').classList.contains('hidden')`);
        if (myTurn) {
          await p.eval(`document.getElementById('btn-checkcall').click()`);
          await sleep(180);
        }
      }
      await sleep(160);
    }
    if (!ended) throw new Error('第一手未在预期内摊牌结束');
    console.log('[ok] 第一手已打到摊牌结算');
    await sleep(200);

    // 页面内不再内嵌历史弹窗（历史改由本机「牌局历史.exe」查看；本机接口仍可用）
    const noInlineHistory = await A.eval(`!document.getElementById('history-modal') && !document.getElementById('hist-hands') && !document.getElementById('btn-history')`);
    if (!noInlineHistory) throw new Error('游戏页面仍残留历史弹窗元素');
    const hostHistoryStatus = await A.eval(`fetch('/api/history/sessions').then(r => r.status)`);
    if (hostHistoryStatus !== 200) throw new Error('房主本机历史接口应返回 200，实际 ' + hostHistoryStatus);
    console.log('[ok] 游戏页面已移除历史弹窗；本机历史接口仍返回 200（供 牌局历史.exe 与排查使用）');

    // 房主踢出玩家乙（在结算阶段：非牌局进行中，应立即移除）
    await A.eval(`window.confirm = () => true`);
    const phaseNow = await A.eval(`document.querySelector('#bar-end') && !document.getElementById('bar-end').classList.contains('hidden')`);
    console.log('踢人时阶段仍为 handEnd:', !!phaseNow);
    const clicked = await A.eval(`(() => {
      const seat = [...document.querySelectorAll('#seats .seat')].find((s) => !s.classList.contains('me'));
      if (!seat) return false;
      seat.querySelector('.seat-kick').click();
      return true;
    })()`);
    if (!clicked) throw new Error('未找到可移出的座位按钮');
    await A.waitFor(`document.querySelectorAll('#seats .seat').length === 1`, '房主座位只剩 1 人', 5000);
    await B.waitFor(`document.getElementById('screen-lobby').classList.contains('active')`, '被移出玩家回到大厅', 5000);
    const bToast = await B.eval(`document.getElementById('toast').textContent`);
    if (!/移出/.test(bToast)) throw new Error('被移出玩家未收到提示: ' + bToast);
    console.log('[ok] 房主点击座位 × 移出玩家：座位消失，被移出者回到大厅并提示「' + bToast + '」');
    await A.shot('41-after-kick.png');

    const errs = pages.flatMap((p) => p.errors.map((e) => `[${p.name}] ${e}`));
    if (errs.length) throw new Error('页面出现 JS 报错: ' + errs.join(' | '));
    console.log('\n界面功能实测通过 ✓');
  } finally {
    pages.forEach((p) => p.close());
    try { chrome.kill(); } catch (e) { /* ignore */ }
    try { server.kill(); } catch (e) { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('\n界面功能实测失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
