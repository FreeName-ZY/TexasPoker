'use strict';

/**
 * 公网联机界面实测（开发自检用，需要外网）：
 *   用无头 Chrome 打开大厅 → 点「开启」公网通道 → 关闭 → 再开启 → 建房
 *   → 另开一个"远端玩家"页面走公网链接（含备用通道提示页）→ 自动带入房间码 → 加入 → 房主开局。
 * 用法: npm run ui-public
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

const jsErrors = [];

async function makePage(dbgPort, url, { width = 1360, height = 860, mobile = false, name = 'page' } = {}) {
  const t = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?about:blank`, { method: 'PUT' })).json();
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
      const msg = m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text;
      jsErrors.push(`[${name}] ${msg}`);
      console.log(`[JS ERROR][${name}]`, msg);
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      const msg = m.params.args.map((a) => a.value || a.description).join(' ');
      jsErrors.push(`[${name}] console.error ${msg}`);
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
      await sleep(100);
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
  // 避开 Chrome 禁止访问的端口（如 6000、6566、6665-6669），范围限定在 5800–5949
  const serverPort = 5800 + Math.floor(Math.random() * 150);
  const dbgPort = 9400 + Math.floor(Math.random() * 200);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-chrome-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-ui-tunnel-'));

  let port = 0;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(serverPort), POKER_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pages = [];
  let chrome = null;

  try {
    port = await new Promise((resolve, reject) => {
      let buf = '';
      const tm = setTimeout(() => reject(new Error('server timeout ' + buf)), 8000);
      server.stdout.on('data', (d) => { buf += d; const m = buf.match(/localhost:(\d+)/); if (m) { clearTimeout(tm); resolve(Number(m[1])); } });
      server.stderr.on('data', (d) => { buf += d; });
    });
    const BASE = `http://127.0.0.1:${port}/`;
    console.log('server:', BASE);

    chrome = spawn(CHROME, [
      '--headless=new', `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
      '--force-device-scale-factor=1', '--window-size=1360,860', 'about:blank',
    ], { stdio: 'ignore' });

    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${dbgPort}/json/version`); break; } catch (e) { await sleep(150); }
    }

    // 测试账号（本机 127.0.0.1 提交申请自动通过；真实玩家需房主在应用里审核）
    for (const u of [
      { username: 'tunnel_host', password: 'pass1234', name: '房主阿明' },
      { username: 'tunnel_guest', password: 'pass1234', name: '远端小红' },
    ]) {
      const r = await fetch(BASE + 'api/accounts/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.account || d.account.status !== 'approved') throw new Error('测试账号注册失败: ' + JSON.stringify(d));
    }
    const loginPage = async (p, username) => {
      await p.waitFor(`!!document.getElementById('btn-login') && document.readyState === 'complete'`, '登录表单就绪');
      await p.eval(`(() => { document.getElementById('login-user').value = ${JSON.stringify(username)}; document.getElementById('login-pass').value = 'pass1234'; document.getElementById('btn-login').click(); })()`);
      await p.waitFor(`document.getElementById('auth-box').classList.contains('hidden') && !document.getElementById('lobby-main').classList.contains('hidden')`, '登录成功', 30000);
    };

    // ---------- 房主页面 ----------
    const H = await makePage(dbgPort, BASE, { width: 1360, height: 860, name: 'host' });
    pages.push(H);
    await loginPage(H, 'tunnel_host');
    await H.waitFor(`!!document.querySelector('#public-box') && !document.querySelector('#public-box').classList.contains('hidden')`, '公网面板出现');
    await H.waitFor(`/未开启/.test(document.querySelector('#public-badge').textContent)`, '初始为未开启');

    // 1. 点击开启
    await H.eval(`document.querySelector('#btn-public').click()`);
    await H.waitFor(`/已开启/.test(document.querySelector('#public-badge').textContent)`, '公网开启成功', 70000);
    const url1 = await H.eval(`document.querySelector('#public-url').value`);
    if (!/^https:\/\//.test(url1)) throw new Error('未拿到公网地址: ' + url1);
    const desc1 = await H.eval(`document.querySelector('#public-desc').textContent`);
    console.log('[ok] 界面开启公网成功:', url1);
    console.log('     通道说明:', desc1);
    await H.shot('21-public-on.png');

    // 2. 点击关闭
    await H.eval(`document.querySelector('#btn-public').click()`);
    await H.waitFor(`/未开启/.test(document.querySelector('#public-badge').textContent) && document.querySelector('#public-result').classList.contains('hidden')`, '公网关闭', 10000);
    console.log('[ok] 界面关闭公网成功');

    // 3. 再次开启（给远端玩家用）
    await H.eval(`document.querySelector('#btn-public').click()`);
    await H.waitFor(`/已开启/.test(document.querySelector('#public-badge').textContent)`, '公网重新开启', 70000);
    const pub = await H.eval(`document.querySelector('#public-url').value`);
    console.log('[ok] 重新开启成功:', pub);

    // 4. 房主建房（主界面入口 → 模态弹窗里确认）
    await H.eval(`document.querySelector('#btn-open-create').click()`);
    await H.waitFor(`!document.querySelector('#create-modal').classList.contains('hidden')`, '打开创建房间弹窗', 10000);
    await H.eval(`document.querySelector('#btn-create').click()`);
    await H.waitFor(`document.querySelector('#screen-room').classList.contains('active')`, '房主进入房间');
    const code = await H.eval(`document.querySelector('#room-code-label').textContent.trim()`);
    if (!/^[A-Z]{4}$/.test(code)) throw new Error('房间码异常: ' + code);
    console.log('[ok] 房主建房成功，房间码', code);

    // 5. 远端玩家：经公网链接 /r/CODE 打开
    const F = await makePage(dbgPort, pub + '/r/' + code, { width: 420, height: 860, mobile: true, name: 'remote' });
    pages.push(F);
    await sleep(1200);
    const isWarning = await F.eval(`/Continue to Site/i.test(document.body ? document.body.innerText : '')`);
    if (isWarning) {
      console.log('[info] 备用通道首次打开出现提示页，点击 Continue to Site');
      await F.shot('22-serveo-warning.png');
      await F.eval(`(function(){ var b=[...document.querySelectorAll('button,a')].find(e=>/Continue to Site/i.test(e.innerText)); if(!b) throw new Error('找不到 Continue 按钮'); b.click(); })()`);
      await sleep(800);
    }
    await F.waitFor(`!!document.querySelector('#screen-lobby') && document.querySelector('#screen-lobby').classList.contains('active')`, '远端进入大厅', 15000);
    try {
      // 免费通道下 app.js 等静态资源可能加载较慢，给足时间等脚本执行并带入房间码
      await F.waitFor(`document.querySelector('#room-code').value === ${JSON.stringify(code)}`, '房间码自动带入', 60000);
    } catch (e) {
      const dbg = await F.eval(`JSON.stringify({ href: location.href, search: location.search, path: location.pathname, code: (document.querySelector('#room-code')||{}).value, hint: (document.querySelector('#lan-hint')||{}).textContent, body: (document.body.innerText||'').slice(0, 200) })`);
      throw new Error(e.message + ' | 页面状态: ' + dbg);
    }
    await F.waitFor(`document.querySelector('#lan-hint').textContent.indexOf('公网链接') >= 0`, '远端识别为公网访问', 8000);
    const remoteHidden = await F.eval(`document.querySelector('#public-box').classList.contains('hidden') && document.querySelector('#public-result').classList.contains('hidden')`);
    if (!remoteHidden) throw new Error('远端玩家不应看到公网控制面板');
    const hintText = await F.eval(`document.querySelector('#lan-hint').textContent`);
    if (/192\.168\.|127\.0\.0\.1|localhost/.test(hintText)) throw new Error('远端页面不应显示房主局域网地址: ' + hintText);
    console.log('[ok] 远端打开公网链接：房间码已带入，公网控制面板隐藏，未泄露局域网地址');
    console.log('     远端提示:', hintText);
    await F.shot('23-remote-lobby.png');

    // 6. 远端玩家先登录，再点「加入房间」（房间码已由邀请链接自动带入）
    const hintBeforeLogin = await F.eval(`document.querySelector('#lan-hint').textContent`);
    if (!/公网链接/.test(hintBeforeLogin)) throw new Error('远端页面应提示正在通过公网链接访问: ' + hintBeforeLogin);
    await loginPage(F, 'tunnel_guest');
    // 带房间码的邀请链接：登录后自动弹出「加入房间」弹窗，房间码仍然保留
    await F.waitFor(`!document.querySelector('#join-modal').classList.contains('hidden')`, '登录后自动弹出加入房间弹窗', 15000);
    const remoteCode = await F.eval(`document.querySelector('#room-code').value`);
    if (remoteCode !== code) throw new Error('登录后房间码丢失，期望 ' + code + '，实际 ' + remoteCode);
    await F.eval(`document.querySelector('#btn-join').click()`);
    await F.waitFor(`document.querySelector('#screen-room').classList.contains('active')`, '远端进入房间', 40000);
    await H.waitFor(`document.querySelectorAll('#seats .seat').length >= 2`, '房主看到两名玩家', 40000);
    await sleep(500);
    await F.shot('24-remote-joined.png');
    await H.shot('25-host-two-players.png');
    console.log('[ok] 远端玩家经公网加入，房主看到 2 名玩家');

    // 7. 房主开局
    await H.eval(`document.querySelector('#btn-start').click()`);
    await F.waitFor(`/翻牌前/.test(document.querySelector('#center-note').textContent)`, '远端进入第一手牌', 30000);
    await F.waitFor(`!!document.querySelector('#bar-turn') && !document.querySelector('#bar-turn').classList.contains('hidden') || !!document.querySelector('#bar-wait') && !document.querySelector('#bar-wait').classList.contains('hidden')`, '远端出现行动栏', 15000);
    await sleep(400);
    await F.shot('26-remote-preflop.png');
    await H.shot('27-host-preflop.png');
    console.log('[ok] 公网远端玩家成功进入第一手牌');

    // 8. 房主房间内复制邀请链接应使用公网 /r/ 地址（读剪贴板不易，直接校验按钮存在并点击不报错）
    await H.eval(`(function(){ window.__toast = ''; document.querySelector('#btn-copy-code').click(); })()`);
    await sleep(300);

    if (jsErrors.length) throw new Error('页面出现 JS 报错: ' + jsErrors.join(' | '));
    console.log('\n公网联机界面实测通过 ✓');
  } finally {
    pages.forEach((p) => p.close());
    try { await fetch(`http://127.0.0.1:${port}/api/tunnel/stop`, { method: 'POST' }); } catch (e) { /* ignore */ }
    await sleep(300);
    try { chrome && chrome.kill(); } catch (e) { /* ignore */ }
    try { server.kill(); } catch (e) { /* ignore */ }
    setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }, 300);
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('\n公网联机界面实测失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
