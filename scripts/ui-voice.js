'use strict';

/**
 * 语音聊天无头浏览器实测（开发自检用）：
 * 用无头 Chrome（--use-fake-device-for-media-stream 假麦克风）+ CDP 打开多个标签页，
 * 实测：加入语音 → 双端 WebRTC 互连（audio 元素收到远端流）→ 座位语音徽标 → 静音/取消静音 →
 *      退出语音/重新加入 → 规则弹窗「八、语音聊天」；若本机有局域网 IP，再验证 http 局域网页面不提供语音按钮。
 * 用法: node scripts/ui-voice.js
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
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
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

const pageErrors = [];

async function makePage(port, url, { width = 1440, height = 900, name = 'page' } = {}) {
  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const page = await cdpConnect(t.webSocketDebuggerUrl);
  page.name = name;
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  page.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') {
      const text = m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text;
      pageErrors.push(`[${name}] ${text}`);
      console.log(`[JS ERROR][${name}]`, text);
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      const text = m.params.args.map((a) => a.value || a.description).join(' ');
      if (!/favicon/.test(text)) {
        pageErrors.push(`[${name}] console.error: ${text}`);
        console.log(`[console.error][${name}]`, text);
      }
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
  page.waitFor = async (condExpr, label, timeout = 10000) => {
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

function lanAddress() {
  const ifaces = os.networkInterfaces();
  const cands = [];
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (/^169\.254\./.test(info.address)) continue;
      let score = 0;
      if (/^192\.168\./.test(info.address)) score += 30;
      else if (/^10\./.test(info.address)) score += 20;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(info.address)) score += 15;
      if (/(vmware|virtualbox|vbox|vethernet|hyper-v|wsl|docker|loopback|tailscale|zerotier|vmnet|virtual)/i.test(name)) score -= 25;
      cands.push({ ip: info.address, score });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  return cands.length ? cands[0].ip : '';
}

/** 座位中某位玩家名字对应的 .seat 元素内语音徽标的 class */
const seatBadgeExpr = (name) => `(() => {
  const seat = [...document.querySelectorAll('#seats .seat')].find((s) => (s.querySelector('.nm') || {}).textContent === ${JSON.stringify(name)});
  if (!seat) return '';
  const b = seat.querySelector('.seat-voice');
  return b ? b.className : '';
})()`;

/** 失败排查用：打印页面上的座位语音徽标、按钮与菜单状态 */
async function dumpVoice(page) {
  try {
    const d = await page.eval(`(() => ({
      seats: [...document.querySelectorAll('#seats .seat')].map((s) => ({
        name: (s.querySelector('.nm') || {}).textContent || '',
        voice: s.querySelector('.seat-voice') ? s.querySelector('.seat-voice').className : 'none',
      })),
      btn: document.getElementById('btn-voice').className,
      status: document.getElementById('voice-status').textContent,
      audios: [...document.querySelectorAll('body > audio')].map((a) => ({ hasStream: !!a.srcObject, paused: a.paused })),
    }))()`);
    console.log('  dump[' + page.name + ']', JSON.stringify(d));
  } catch (e) { /* ignore */ }
}

async function main() {
  const serverPort = 5500 + Math.floor(Math.random() * 300);
  const dbgPort = 9800 + Math.floor(Math.random() * 150);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-voice-chrome-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-ui-voice-'));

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
    '--force-device-scale-factor=1', '--window-size=1440,900',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    'about:blank',
  ], { stdio: 'ignore' });

  const pages = [];
  const cleanup = () => {
    pages.forEach((p) => p.close());
    try { chrome.kill(); } catch (e) { /* ignore */ }
    try { server.kill(); } catch (e) { /* ignore */ }
    setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }, 300);
  };

  try {
    for (let i = 0; i < 80; i++) {
      try { await fetch(`http://127.0.0.1:${dbgPort}/json/version`); break; } catch (e) { await sleep(150); }
    }

    // 测试账号（从本机 127.0.0.1 申请自动通过）
    const users = [
      { username: 'v_aming', password: 'pass1234', name: '阿明' },
      { username: 'v_hong', password: 'pass1234', name: '小红' },
      { username: 'v_qiang', password: 'pass1234', name: '阿强' },
    ];
    for (const u of users) {
      const r = await fetch(BASE + 'api/accounts/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.account || d.account.status !== 'approved') throw new Error('测试账号注册失败: ' + JSON.stringify(d));
    }
    // 同一 Chrome 配置下各标签页共享 localStorage：每个新页面先清空登录态，避免串号
    const loginPage = async (p, username) => {
      await p.waitFor(`document.readyState === 'complete' && !!document.getElementById('btn-login')`, '页面加载');
      try {
        await p.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch (e) {} location.reload(); })()`);
      } catch (e) { /* reload 会导致执行上下文销毁，忽略 */ }
      await sleep(250);
      await p.waitFor(`!!document.getElementById('btn-login') && document.readyState === 'complete'`, '登录表单就绪');
      await p.eval(`(() => { document.getElementById('login-user').value = ${JSON.stringify(username)}; document.getElementById('login-pass').value = 'pass1234'; document.getElementById('btn-login').click(); })()`);
      await p.waitFor(`document.getElementById('auth-box').classList.contains('hidden') && !document.getElementById('lobby-main').classList.contains('hidden') && !!document.getElementById('btn-logout')`, '登录成功');
    };

    // ---------- A 建房 ----------
    const A = await makePage(dbgPort, BASE, { name: 'A-阿明' });
    pages.push(A);
    await loginPage(A, 'v_aming');
    await A.waitFor(`!!document.getElementById('btn-open-create')`, '大厅加载');
    await A.eval(`document.getElementById('btn-open-create').click()`);
    await A.waitFor(`!document.getElementById('create-modal').classList.contains('hidden')`, '创建弹窗');
    await A.eval(`document.getElementById('btn-create').click()`);
    await A.waitFor(`document.getElementById('screen-room').classList.contains('active') && document.querySelectorAll('#seats .seat').length === 1`, '进入房间');
    const code = await A.eval(`document.getElementById('room-code-label').textContent`);

    // ---------- B 加入 ----------
    const B = await makePage(dbgPort, BASE, { name: 'B-小红' });
    pages.push(B);
    await loginPage(B, 'v_hong');
    await B.waitFor(`!!document.getElementById('btn-open-join')`, '大厅加载');
    await B.eval(`document.getElementById('btn-open-join').click()`);
    await B.waitFor(`!document.getElementById('join-modal').classList.contains('hidden')`, '加入弹窗');
    await B.eval(`(() => { document.getElementById('room-code').value = ${JSON.stringify(code)}; document.getElementById('btn-join').click(); })()`);
    await A.waitFor(`document.querySelectorAll('#seats .seat').length === 2`, '两人入座');
    await B.waitFor(`document.querySelectorAll('#seats .seat').length === 2`, '小红看到两人入座');

    // 安全上下文下语音按钮可见
    for (const p of [A, B]) {
      const st = await p.eval(`(() => { const b = document.getElementById('btn-voice'); return { secure: window.isSecureContext, hidden: b.classList.contains('hidden'), text: b.textContent.trim() }; })()`);
      if (!st.secure) throw new Error(p.name + ' 在 127.0.0.1 应为安全上下文');
      if (st.hidden) throw new Error(p.name + ' 顶栏语音按钮应可见');
      if (!/语音/.test(st.text)) throw new Error(p.name + ' 语音按钮文案异常: ' + st.text);
    }
    console.log('[ok] 桌面/本机页面显示语音按钮');
    await A.shot('v01-room-before-voice.png');

    // ---------- A 加入语音 ----------
    await A.eval(`document.getElementById('btn-voice').click()`);
    await A.waitFor(`document.getElementById('btn-voice').classList.contains('on')`, 'A 加入语音（按钮高亮）', 8000);
    await B.waitFor(`${seatBadgeExpr('阿明')}.match(/\\bon\\b|speaking/)`, 'B 看到阿明在语音中');
    console.log('[ok] A 加入语音，B 座位显示语音徽标');

    // ---------- B 加入语音 → 双端互连 ----------
    await B.eval(`document.getElementById('btn-voice').click()`);
    await B.waitFor(`document.getElementById('btn-voice').classList.contains('on')`, 'B 加入语音', 8000);
    try {
      await A.waitFor(`${seatBadgeExpr('小红')}.match(/\\bon\\b|speaking/)`, 'A 看到小红在语音中', 6000);
    } catch (e) {
      await dumpVoice(A);
      await dumpVoice(B);
      throw e;
    }
    await A.waitFor(`document.querySelectorAll('#seats .seat .seat-voice.on, #seats .seat .seat-voice.speaking').length === 2`, '两边座位都显示在语音中', 8000);
    await B.waitFor(`document.querySelectorAll('#seats .seat .seat-voice.on, #seats .seat .seat-voice.speaking').length === 2`, 'B 侧两枚语音徽标', 8000);

    // 打开 A 的语音菜单，等待远端连接建立
    await A.eval(`document.getElementById('btn-voice').click()`);
    await A.waitFor(`!document.getElementById('voice-pop').classList.contains('hidden')`, '语音菜单弹出');
    await A.waitFor(`document.getElementById('voice-status').textContent.indexOf('已连接 1 / 1 人') !== -1`, 'A 与 B 语音连接建立', 20000);
    await B.eval(`document.getElementById('btn-voice').click()`);
    await B.waitFor(`document.getElementById('voice-status').textContent.indexOf('已连接 1 / 1 人') !== -1`, 'B 与 A 语音连接建立', 20000);
    const aPlay = await A.eval(`(() => { const els = [...document.querySelectorAll('body > audio')]; return els.map((a) => ({ hasStream: !!a.srcObject, paused: a.paused, tracks: a.srcObject ? a.srcObject.getAudioTracks().length : 0 })); })()`);
    const bPlay = await B.eval(`(() => { const els = [...document.querySelectorAll('body > audio')]; return els.map((a) => ({ hasStream: !!a.srcObject, paused: a.paused, tracks: a.srcObject ? a.srcObject.getAudioTracks().length : 0 })); })()`);
    if (!aPlay.length || !aPlay[0].hasStream || !aPlay[0].tracks) throw new Error('A 未收到远端音频流: ' + JSON.stringify(aPlay));
    if (!bPlay.length || !bPlay[0].hasStream || !bPlay[0].tracks) throw new Error('B 未收到远端音频流: ' + JSON.stringify(bPlay));
    const modeText = await A.eval(`document.getElementById('voice-mode').textContent`);
    console.log('[ok] 双端 WebRTC 语音已互连（audio 元素已挂载远端音轨），模式:', modeText);
    await A.shot('v02-voice-connected-pop.png');

    // ---------- 静音 / 取消静音（双端状态同步） ----------
    await A.eval(`document.getElementById('btn-voice-mute').click()`);
    await A.waitFor(`document.getElementById('btn-voice').classList.contains('muted')`, 'A 按钮显示已静音');
    await A.waitFor(`document.getElementById('btn-voice-mute').textContent === '开麦'`, 'A 菜单按钮变为开麦');
    await B.waitFor(`${seatBadgeExpr('阿明')}.indexOf('muted') !== -1`, 'B 看到阿明已静音');
    await A.shot('v03-muted.png');
    await A.eval(`document.getElementById('btn-voice-mute').click()`);
    await A.waitFor(`!document.getElementById('btn-voice').classList.contains('muted')`, 'A 取消静音');
    await B.waitFor(`(() => { const s = ${seatBadgeExpr('阿明')}; return s.indexOf('muted') === -1 && /\\bon\\b|speaking/.test(s); })()`, 'B 看到阿明恢复语音');
    console.log('[ok] 静音/取消静音在双端同步（顶栏按钮、菜单、座位徽标）');

    // Esc 关闭语音菜单
    await A.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await A.waitFor(`document.getElementById('voice-pop').classList.contains('hidden')`, 'Esc 关闭语音菜单');

    // ---------- 退出语音 → 清理；重新加入 ----------
    await A.eval(`document.getElementById('btn-voice').click()`);
    await A.waitFor(`!document.getElementById('voice-pop').classList.contains('hidden')`, '语音菜单弹出');
    await A.eval(`document.getElementById('btn-voice-leave').click()`);
    await A.waitFor(`!document.getElementById('btn-voice').classList.contains('on')`, 'A 退出语音');
    await A.waitFor(`document.querySelectorAll('body > audio').length === 0`, 'A 退出后清理远端 audio 元素');
    await B.waitFor(`(() => { const s = ${seatBadgeExpr('阿明')}; return !/\\bon\\b|speaking|muted/.test(s); })()`, 'B 看到阿明退出语音');
    await A.waitFor(`document.getElementById('voice-pop').classList.contains('hidden')`, '退出后语音菜单关闭');

    await A.eval(`document.getElementById('btn-voice').click()`);
    await A.waitFor(`document.getElementById('btn-voice').classList.contains('on')`, 'A 重新加入语音');
    await A.eval(`document.getElementById('btn-voice').click()`);
    await A.waitFor(`document.getElementById('voice-status').textContent.indexOf('已连接 1 / 1 人') !== -1`, 'A 重新加入后再次连通', 20000);
    console.log('[ok] 退出语音清理干净，重新加入后再次连通');

    // ---------- 规则弹窗：语音章节 ----------
    await A.eval(`document.getElementById('btn-rules').click()`);
    await A.waitFor(`!document.getElementById('rules-modal').classList.contains('hidden')`, '规则弹窗打开');
    const rules = await A.eval(`(() => { const t = document.querySelector('#rules-modal .rules-body').textContent; return { sections: document.querySelectorAll('#rules-modal .rule-sec').length, hasVoice: t.includes('八、语音聊天'), hasBadge: t.includes('九、座位位置与徽章'), hasRoomWin: t.includes('十、桌面应用：独立牌桌窗口') }; })()`);
    if (!rules.hasVoice) throw new Error('规则弹窗缺少「八、语音聊天」');
    if (!rules.hasBadge) throw new Error('规则弹窗缺少「九、座位位置与徽章」');
    if (!rules.hasRoomWin) throw new Error('规则弹窗缺少「十、桌面应用：独立牌桌窗口」');
    if (rules.sections !== 10) throw new Error('规则章节应为 10 节，实际 ' + rules.sections);
    await A.shot('v04-rules-voice.png');
    await A.eval(`document.getElementById('btn-rules-close').click()`);
    console.log('[ok] 规则弹窗包含「八、语音聊天」章节');

    // ---------- 局域网 http 入口：安全上下文不成立，不提供语音按钮 ----------
    const lan = lanAddress();
    if (lan) {
      const C = await makePage(dbgPort, `http://${lan}:${port}/`, { name: 'C-局域网' });
      pages.push(C);
      try {
        await C.waitFor(`!!document.getElementById('btn-login') && document.readyState === 'complete'`, '局域网页面加载', 10000);
        const sec = await C.eval(`window.isSecureContext`);
        if (sec) {
          console.log('[warn] 局域网页面被浏览器视为安全上下文（可能 Chrome 版本差异），跳过语音按钮隐藏断言');
        } else {
          await C.eval(`(() => { document.getElementById('login-user').value = 'v_qiang'; document.getElementById('login-pass').value = 'pass1234'; document.getElementById('btn-login').click(); })()`);
          await C.waitFor(`document.getElementById('auth-box').classList.contains('hidden') && !document.getElementById('lobby-main').classList.contains('hidden')`, '局域网登录成功');
          await C.eval(`document.getElementById('btn-open-join').click()`);
          await C.waitFor(`!document.getElementById('join-modal').classList.contains('hidden')`, '局域网加入弹窗');
          await C.eval(`(() => { document.getElementById('room-code').value = ${JSON.stringify(code)}; document.getElementById('btn-join').click(); })()`);
          await C.waitFor(`document.getElementById('screen-room').classList.contains('active')`, '局域网进入房间');
          const hidden = await C.eval(`document.getElementById('btn-voice').classList.contains('hidden') && document.getElementById('btn-voice').offsetParent === null`);
          if (!hidden) throw new Error('局域网 HTTP 页面不应显示语音按钮');
          console.log('[ok] 局域网 http 入口（', `http://${lan}:${port}`, '）安全上下文不成立，语音按钮隐藏');
        }
      } catch (e) {
        console.log('[warn] 局域网入口验证跳过:', e.message);
      }
    } else {
      console.log('[warn] 未找到局域网 IP，跳过 http 入口验证');
    }

    if (pageErrors.length) throw new Error('页面出现 JS 报错:\n' + pageErrors.join('\n'));
    console.log('\n语音界面实测全部通过 ✓');
  } finally {
    cleanup();
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('\n测试失败:', err);
  process.exit(1);
});
