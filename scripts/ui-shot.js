'use strict';

/**
 * 界面实测脚本（开发自检用）：
 * 用无头 Chrome + CDP 打开多个标签页模拟 3 名玩家，走完 建房→加入→开局→加注→摊牌 全流程，
 * 每步截图到系统临时目录 poker_ui_shots，并收集页面 JS 报错。
 * 用法: node scripts/ui-shot.js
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

async function makePage(port, url, { width = 1440, height = 900, mobile = false, name = 'page' } = {}) {
  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const page = await cdpConnect(t.webSocketDebuggerUrl);
  page.name = name;
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: mobile ? 2 : 1, mobile,
  });
  if (mobile) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  page.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') {
      console.log(`[JS ERROR][${name}]`, m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
    if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) {
      console.log(`[console.${m.params.type}][${name}]`, m.params.args.map((a) => a.value || a.description).join(' '));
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-ui-shot-'));

  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(serverPort), POKER_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'],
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
  const closeAll = () => {
    pages.forEach((p) => p.close());
    try { chrome.kill(); } catch (e) { /* ignore */ }
    try { server.kill(); } catch (e) { /* ignore */ }
    setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }, 300);
  };

  try {
    // 等调试端口就绪
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${dbgPort}/json/version`); break; } catch (e) { await sleep(150); }
    }

    // 测试账号（从本机 127.0.0.1 提交申请 → 自动通过；真实玩家需房主本机审核）
    const testUsers = [
      { username: 'aming', password: 'pass1234', name: '阿明' },
      { username: 'xiaohong', password: 'pass1234', name: '小红' },
      { username: 'aqiang', password: 'pass1234', name: '阿强' },
      { username: 'xiaomei', password: 'pass1234', name: '小美' },
    ];
    for (const u of testUsers) {
      const r = await fetch(BASE + 'api/accounts/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.account || d.account.status !== 'approved') throw new Error('测试账号注册失败: ' + JSON.stringify(d));
    }
    const loginPage = async (p, username) => {
      await p.waitFor(`!!document.getElementById('btn-login') && document.readyState === 'complete'`, '登录表单就绪');
      await p.eval(`(() => { document.getElementById('login-user').value = ${JSON.stringify(username)}; document.getElementById('login-pass').value = 'pass1234'; document.getElementById('btn-login').click(); })()`);
      await p.waitFor(`document.getElementById('auth-box').classList.contains('hidden') && !document.getElementById('lobby-main').classList.contains('hidden')`, '登录成功');
    };

    // ---------- 页面 A：大厅（房主本机，可见账号审核/创建房间） ----------
    const A = await makePage(dbgPort, BASE, { name: 'A-阿明' });
    pages.push(A);
    await loginPage(A, 'aming');
    await A.waitFor(`!!document.getElementById('btn-open-create') && document.readyState === 'complete'`, '大厅加载');
    await A.shot('01-lobby.png');

    // 创建房间：主界面入口 → 模态弹窗里确认
    await A.eval(`document.getElementById('btn-open-create').click()`);
    await A.waitFor(`!document.getElementById('create-modal').classList.contains('hidden')`, '打开创建房间弹窗');
    await A.shot('01b-create-modal.png');
    await A.eval(`document.getElementById('btn-create').click()`);
    await A.waitFor(`document.getElementById('screen-room').classList.contains('active') && document.querySelectorAll('#seats .seat').length === 1`, '进入房间');
    await sleep(500);
    const code = await A.eval(`document.getElementById('room-code-label').textContent`);
    console.log('room code:', code);
    await A.shot('02-room-waiting-host.png');

    // ---------- 页面 B / C：加入 ----------
    const B = await makePage(dbgPort, BASE, { name: 'B-小红' });
    pages.push(B);
    await loginPage(B, 'xiaohong');
    await B.waitFor(`!!document.getElementById('btn-open-join')`, '大厅加载');
    await B.eval(`document.getElementById('btn-open-join').click()`);
    await B.waitFor(`!document.getElementById('join-modal').classList.contains('hidden')`, '打开加入房间弹窗');
    await B.eval(`(() => { document.getElementById('room-code').value = '${code}'; document.getElementById('btn-join').click(); })()`);
    await B.waitFor(`document.getElementById('screen-room').classList.contains('active')`, '小红进入房间');

    const C = await makePage(dbgPort, BASE, { name: 'C-阿强' });
    pages.push(C);
    await loginPage(C, 'aqiang');
    await C.waitFor(`!!document.getElementById('btn-open-join')`, '大厅加载');
    await C.eval(`document.getElementById('btn-open-join').click()`);
    await C.waitFor(`!document.getElementById('join-modal').classList.contains('hidden')`, '打开加入房间弹窗');
    await C.eval(`(() => { document.getElementById('room-code').value = '${code}'; document.getElementById('btn-join').click(); })()`);
    await C.waitFor(`document.getElementById('screen-room').classList.contains('active')`, '阿强进入房间');

    await A.waitFor(`document.querySelectorAll('#seats .seat').length === 3`, '三人入座');
    await sleep(500);
    await A.shot('03-room-3players-waiting.png');

    // ---------- 开局 ----------
    await A.eval(`document.getElementById('btn-start').click()`);
    await sleep(700);
    const seatCount = await A.eval(`document.querySelectorAll('#seats .seat').length`);
    console.log('seats A:', seatCount);

    const actorOf = async () => {
      for (const p of [A, B, C]) {
        const t = await p.eval(`!document.getElementById('bar-turn').classList.contains('hidden')`);
        if (t) return p;
      }
      return null;
    };
    const endedAny = async () => {
      for (const p of [A, B, C]) {
        const e = await p.eval(`!document.getElementById('bar-end').classList.contains('hidden')`);
        if (e) return p;
      }
      return null;
    };

    let actor = await actorOf();
    if (!actor) {
      for (const p of [A, B, C]) {
        const dump = await p.eval(`(() => {
          const vis = (id) => !document.getElementById(id).classList.contains('hidden');
          return {
            bars: ['bar-turn','bar-wait','bar-end','bar-lobby'].filter(vis),
            barText: document.getElementById('action-bar').innerText.replace(/\\s+/g,' ').slice(0,120),
            note: document.getElementById('center-note').textContent,
            pot: document.getElementById('pot-value').textContent,
            seats: Array.from(document.querySelectorAll('#seats .seat')).map(s => s.className + '|' + s.innerText.replace(/\\s+/g,' ').slice(0,40)),
          };
        })()`);
        console.log('DUMP', p.name, JSON.stringify(dump));
      }
      throw new Error('开局后没有玩家进入行动状态');
    }
    await actor.shot(`04-preflop-actor-${actor.name}.png`);
    const waiter = [A, B, C].find((p) => p !== actor);
    await waiter.shot(`05-preflop-waiting-${waiter.name}.png`);

    // 第一位行动者：打开加注面板截图，再选“半池”加注
    {
      const canRaise = await actor.eval(`!document.getElementById('btn-raise').disabled`);
      if (canRaise) {
        await actor.eval(`document.getElementById('btn-raise').click()`);
        await sleep(350);
        await actor.shot('06-raise-panel.png');
        await actor.eval(`document.getElementById('btn-raise-half').click()`);
        await sleep(250);
        await actor.shot('07-raise-panel-halfpot.png');
        await actor.eval(`document.getElementById('btn-raise-confirm').click()`);
        await sleep(600);
      }
    }

    // 其余步：轮到的玩家跟注/过牌（偶尔弃牌），直到本手结束
    let step = 0;
    while (step < 24) {
      const e = await endedAny();
      if (e) break;
      actor = await actorOf();
      if (!actor) { await sleep(150); step++; continue; }
      const label = await actor.eval(`document.getElementById('btn-checkcall').textContent`);
      const willFold = step === 5 && /跟注/.test(label); // 制造一次弃牌镜头
      await actor.eval(`document.getElementById('${willFold ? 'btn-fold' : 'btn-checkcall'}').click()`);
      if (step === 1 || willFold) { await sleep(220); await actor.shot(`08-action-step${step}.png`); }
      await sleep(420);
      step++;
    }
    await sleep(600);

    // 结算画面
    for (const p of [A, B, C]) {
      const doc = await p.eval(`({ end: !document.getElementById('bar-end').classList.contains('hidden'), banner: !document.getElementById('result-banner').classList.contains('hidden') })`);
      console.log(`  ${p.name}: handEnd bar=${doc.end} banner=${doc.banner}`);
    }
    const endPage = (await endedAny()) || A;
    await endPage.shot(`09-hand-end-${endPage.name}.png`);
    for (const p of [A, B, C]) if (p !== endPage) await p.shot(`09-hand-end-${p.name}.png`);

    // ---------- 手机视口 ----------
    const M = await makePage(dbgPort, BASE + '?room=' + code, { name: 'D-小美(手机)', width: 390, height: 844, mobile: true });
    pages.push(M);
    await sleep(600);
    await M.shot('10-mobile-lobby.png');
    const prefilled = await M.eval(`document.getElementById('room-code').value`);
    console.log('mobile invite prefill:', prefilled);
    if (prefilled !== code) throw new Error('邀请链接房间码未带入弹窗: ' + prefilled);
    await loginPage(M, 'xiaomei');
    // 带房间码的邀请链接：登录成功后自动弹出「加入房间」弹窗
    await M.waitFor(`!document.getElementById('join-modal').classList.contains('hidden')`, '登录后自动弹出加入房间弹窗');
    await M.shot('10b-mobile-join-modal.png');
    await M.eval(`document.getElementById('btn-join').click()`);
    await M.waitFor(`document.getElementById('screen-room').classList.contains('active')`, '手机进入房间');
    await sleep(700);
    await M.shot('11-mobile-room.png');

    // 手机端展开侧栏
    await M.eval(`document.getElementById('btn-panel-toggle').click()`);
    await sleep(450);
    await M.shot('12-mobile-panel.png');
    await M.eval(`document.getElementById('btn-panel-toggle').click()`);
    await sleep(350);

    // 让所有玩家点「准备」（全员准备后立即开始第二手，4 人）
    await sleep(400);
    for (const p of [A, B, C, M]) {
      try {
        await p.eval(`(() => { const be = document.getElementById('bar-end'); const b = document.getElementById('btn-next'); if (be && !be.classList.contains('hidden') && b && !b.disabled) b.click(); })()`);
      } catch (e) { /* ignore */ }
    }
    await A.waitFor(`document.getElementById('bar-end').classList.contains('hidden')`, '全员准备后进入第 2 手', 6000);
    await sleep(900);
    await A.shot('13-desktop-hand2-host.png');
    await M.shot('14-mobile-hand2.png');

    // 桌面端玩家依次跟注/过牌，等手机端轮到自己行动，验证移动端操作栏与加注面板
    {
      const t0 = Date.now();
      let gotMobileTurn = false;
      while (Date.now() - t0 < 22000) {
        if (await M.eval(`!document.getElementById('bar-turn').classList.contains('hidden')`)) { gotMobileTurn = true; break; }
        if (await M.eval(`!document.getElementById('bar-end').classList.contains('hidden')`)) break;
        const dActor = await actorOf();
        if (dActor) await dActor.eval(`document.getElementById('btn-checkcall').click()`);
        await sleep(420);
      }
      if (gotMobileTurn) {
        await M.shot('15-mobile-my-turn.png');
        if (!(await M.eval(`document.getElementById('btn-raise').disabled`))) {
          await M.eval(`document.getElementById('btn-raise').click()`);
          await sleep(380);
          await M.shot('16-mobile-raise-panel.png');
          await M.eval(`document.getElementById('btn-raise-cancel').click()`);
          await sleep(280);
        }
        await M.eval(`document.getElementById('btn-checkcall').click()`);
        await sleep(520);
        await M.shot('17-mobile-after-action.png');
        console.log('[ok] 移动端行动回合截图完成');
      } else {
        console.log('[skip] 未等到手机端行动回合（可能牌局提前结束）');
      }
    }

    // 刷新页面 → 凭 sessionStorage 里的凭证自动回到原座位
    await B.send('Page.reload', { ignoreCache: true });
    await sleep(500);
    await B.waitFor(
      `document.getElementById('screen-room').classList.contains('active') && document.querySelectorAll('#seats .seat').length >= 2`,
      '刷新后自动重连', 7000
    );
    await sleep(700);
    await B.shot('18-reload-resume.png');
    console.log('[ok] 刷新页面后自动回到原座位');

    // 桌面端收起侧栏的样子
    await A.eval(`document.getElementById('screen-room').classList.remove('panel-open')`);

    console.log('\nUI 实测完成，截图目录:', OUT);
  } finally {
    closeAll();
    setTimeout(() => process.exit(0), 300);
  }
}

main().catch((err) => {
  console.error('UI 实测失败:', err);
  process.exit(1);
});
