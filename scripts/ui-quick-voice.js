'use strict';

/**
 * 快捷语音（固定语音包）无头浏览器实测（开发自检用）：
 * 两个无头 Chrome 标签页（A 阿明 / B 小红）+ CDP，实测：
 *   右侧「牌局记录」面板的 #chat-form 内：快捷语音下拉框（按钮左侧）+「发送」按钮，15 条语音全部可选（无顶栏「语音包」按钮/弹层）→
 *   进入房间即把 15 条语音全部预加载为本地 Blob（A/B 各 15 个 /voice-lines/ 资源），发送后本地播放（blob:）且不再发出新的音频请求 →
 *   输入文字会清掉已选语音；选中语音后点「发送」= 发语音 → A/B 座位冒泡 + 实际播放音频 + 下拉框复位 →
 *   冷却期内重复发送被拦截（toast，不清掉所选语音）→ 冷却后可再发 → 不选语音时发送按钮照常发文字聊天 →
 *   B 发送「啊哈」打断 A 正在播的旧语音、气泡自动消失 → B 静音后收到语音只冒泡不出声、恢复音效后重新出声 →
 *   规则第八章说明 → 390×844 手机视口顶栏不换行 + 面板内下拉框/发送按钮布局可用并成功发送新语音 → 截图。
 * 用法: node scripts/ui-quick-voice.js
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

/** 记录页面上所有 HTMLMediaElement.play()/pause() 调用，用于确认语音真的在播/被打断（及是否本地 Blob） */
const INSTRUMENT = `(() => {
  window.__qvPlays = [];
  window.__qvPauses = [];
  const fileOf = (el) => String((el.dataset && el.dataset.voiceFile) || '');
  const op = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    try { window.__qvPlays.push({ src: String(this.src || ''), file: fileOf(this), blob: /^blob:/.test(String(this.src || '')), t: Date.now() }); } catch (e) {}
    return op.apply(this, arguments);
  };
  const opa = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.pause = function () {
    try { if (this.src) window.__qvPauses.push({ src: String(this.src || ''), file: fileOf(this), t: Date.now() }); } catch (e) {}
    return opa.apply(this, arguments);
  };
})()`;

/** 某玩家座位气泡状态 + 座位位于牌桌上/下半区 */
const seatInfoExpr = (name) => `(() => {
  const seat = [...document.querySelectorAll('#seats .seat')].find((s) => (s.querySelector('.nm') || {}).textContent === ${JSON.stringify(name)});
  if (!seat) return null;
  const b = seat.querySelector('.seat-bubble');
  const r = seat.getBoundingClientRect();
  const t = document.getElementById('table').getBoundingClientRect();
  const half = (r.top + r.height / 2 - t.top) < t.height * 0.5 ? 'top' : 'bottom';
  const cls = b ? b.className : '';
  return {
    text: b ? b.textContent : '',
    show: /\\bshow\\b/.test(cls),
    side: /\\bbelow\\b/.test(cls) ? 'below' : (/\\babove\\b/.test(cls) ? 'above' : ''),
    half,
    opacity: b ? Number(getComputedStyle(b).opacity) : 0,
  };
})()`;

function voiceMatchExpr(suffix) {
  return `(x) => { const f = String(x.file || x.src || ''); return f.indexOf('voice-lines/') !== -1${suffix ? ` && /${suffix}$/.test(f)` : ''}; }`;
}
async function countPlays(page, suffix) {
  return page.eval(`(window.__qvPlays || []).filter(${voiceMatchExpr(suffix)}).length`);
}
async function lastPlaySrc(page) {
  return page.eval(`(() => { const a = (window.__qvPlays || []).filter(${voiceMatchExpr('')}); return a.length ? String(a[a.length - 1].file || a[a.length - 1].src) : ''; })()`);
}
/** 页面已请求过的 /voice-lines/ 音频资源数量（按文件名去重，含预加载 fetch） */
async function voiceResourceCount(page) {
  return page.eval(`(() => { const m = new Map(); for (const r of performance.getEntriesByType('resource')) { if (String(r.name).indexOf('/voice-lines/') !== -1) m.set(r.name.split('/voice-lines/')[1], 1); } return m.size; })()`);
}

async function expectBubble(page, seatName, text, label) {
  const t0 = Date.now();
  let info = null;
  while (Date.now() - t0 < 6000) {
    info = await page.eval(seatInfoExpr(seatName));
    if (info && info.show && info.text === text) break;
    await sleep(100);
  }
  if (!info || !info.show || info.text !== text) {
    throw new Error(`[${page.name}] ${label || '座位气泡'} 未出现 ${seatName}「${text}」: ` + JSON.stringify(info));
  }
  const expectSide = info.half === 'top' ? 'below' : 'above';
  if (info.side !== expectSide) {
    throw new Error(`[${page.name}] 气泡方向错误: 座位在 ${info.half} 半区，气泡应 ${expectSide}，实际 ${info.side}`);
  }
  return info;
}

async function waitBubbleGone(page, seatName, timeout = 9000) {
  const t0 = Date.now();
  let info = null;
  while (Date.now() - t0 < timeout) {
    info = await page.eval(seatInfoExpr(seatName));
    if (info && !info.show && info.text === '') return true;
    await sleep(120);
  }
  throw new Error(`[${page.name}] 气泡未自动消失: ${seatName} ` + JSON.stringify(info));
}

/** 在右侧面板的下拉框里选择一条语音（触发 change） */
async function chooseVoice(page, id) {
  await page.eval(`(() => { const s = document.getElementById('quick-voice-select'); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
}
/** 点击「发送」按钮（走表单 submit） */
async function clickSend(page) {
  await page.eval(`document.getElementById('chat-send').click()`);
}
/** 下拉框 + 发送按钮布局（所在面板、同一行、下拉框在按钮左侧、均可见） */
const panelLayoutExpr = `(() => {
  const panel = document.getElementById('panel');
  const form = document.getElementById('chat-form');
  const sel = document.getElementById('quick-voice-select');
  const btn = document.getElementById('chat-send');
  const inp = document.getElementById('chat-input');
  const pr = panel.getBoundingClientRect();
  const fr = form.getBoundingClientRect();
  const sr = sel.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  const ir = inp.getBoundingClientRect();
  const row = document.getElementById('chat-send-row');
  return {
    vw: innerWidth, vh: innerHeight,
    panelOpen: document.getElementById('screen-room').classList.contains('panel-open'),
    panel: { l: pr.left, r: pr.right, t: pr.top, b: pr.bottom, w: pr.width },
    form: { l: fr.left, r: fr.right, t: fr.top, b: fr.bottom },
    sel: { l: sr.left, r: sr.right, t: sr.top, b: sr.bottom, w: sr.width, h: sr.height },
    btn: { l: br.left, r: br.right, t: br.top, b: br.bottom, w: br.width, h: br.height, text: btn.textContent.trim() },
    inp: { l: ir.left, r: ir.right, t: ir.top, b: ir.bottom },
    selVisible: sel.offsetParent !== null && !sel.classList.contains('hidden') && !sel.disabled,
    btnVisible: btn.offsetParent !== null,
    inForm: form.contains(sel) && form.contains(btn) && form.contains(inp),
    optCount: sel.options.length,
    optValues: [...sel.options].map((o) => o.value),
    optTexts: [...sel.options].map((o) => o.textContent),
    selValue: sel.value,
    selActive: sel.classList.contains('active'),
    rowVoiceOn: row.classList.contains('voice-on'),
    rowNoVoice: row.classList.contains('no-voice'),
  };
})()`;

function assertPanelLayout(L, label) {
  if (!L.panelOpen) throw new Error(label + '：面板未打开（panel-open 缺失）');
  if (!L.inForm) throw new Error(label + '：下拉框/发送按钮/输入框应在 #chat-form 内');
  if (!L.selVisible || !L.btnVisible) throw new Error(label + '：下拉框或发送按钮不可见: ' + JSON.stringify({ selVisible: L.selVisible, btnVisible: L.btnVisible }));
  if (L.btn.text !== '发送') throw new Error(label + '：发送按钮文案应为「发送」，实际 ' + L.btn.text);
  if (L.optCount !== 16) throw new Error(label + '：下拉框应有 1 个占位项 + 15 条语音，实际 ' + L.optCount);
  if (L.optValues[0] !== '') throw new Error(label + '：首项应为空值占位项');
  const ids = L.optValues.slice(1);
  const wantIds = [
    'lbw-cappuccino', 'zz1tai-aha', 'lbw-no-cheat', 'lbw-17-cards',
    'dushen-verify', 'dushen-cards-ok', 'dushen-xiaobiesan', 'dushen-buyongkan',
    'dapai-qizhi', 'lbw-duguai',
    'ddz-good-play', 'ddz-super-double', 'ddz-one-card', 'ddz-dedede',
    'wensong-wozha',
  ];
  if (JSON.stringify(ids) !== JSON.stringify(wantIds)) throw new Error(label + '：下拉选项 id/顺序不符: ' + JSON.stringify(ids));
  const kw = ['给阿姨倒一杯卡布奇诺', '啊哈', '我卢本伟没有开挂', '十七张牌你能秒我', '我要验牌', '牌没有问题', '小瘪三', '不用看了', '打牌要的就是这个气质', '赌怪', '你的牌打得也太好了', '超级加倍', '我就一张牌了', '得得得', '脑瓜子是不是嗡嗡的'];
  kw.forEach((k, i) => {
    if (!L.optTexts[i + 1].includes(k)) throw new Error(`${label}：第 ${i + 1} 条选项文案缺少「${k}」: ${L.optTexts[i + 1]}`);
  });
  // 下拉框在「发送」按钮左侧、同一行；输入框在它们上方
  if (L.sel.r > L.btn.l + 0.5) throw new Error(label + `：下拉框应在发送按钮左侧（下拉框右 ${L.sel.r} vs 按钮左 ${L.btn.l}）`);
  const selMid = (L.sel.t + L.sel.b) / 2;
  const btnMid = (L.btn.t + L.btn.b) / 2;
  if (Math.abs(selMid - btnMid) > 2) throw new Error(label + `：下拉框与发送按钮不在同一行（中线 ${selMid.toFixed(1)} vs ${btnMid.toFixed(1)}）`);
  if (L.inp.b > L.sel.t + 0.5) throw new Error(label + '：文字输入框应在上方，不与下拉框/按钮重叠');
  if (L.sel.w < 130) throw new Error(label + '：下拉框过窄，无法看清语音名称: ' + L.sel.w);
  // 全部在面板内
  if (L.sel.l < L.panel.l - 0.5 || L.btn.r > L.panel.r + 0.5) throw new Error(label + '：下拉框/按钮超出面板: ' + JSON.stringify({ panel: L.panel, sel: L.sel, btn: L.btn }));
  if (L.form.l < L.panel.l - 0.5 || L.form.r > L.panel.r + 0.5) throw new Error(label + '：表单超出面板: ' + JSON.stringify({ panel: L.panel, form: L.form }));
  // 在视口内
  if (L.sel.l < -0.5 || L.btn.r > L.vw + 0.5 || L.sel.t < -0.5 || L.sel.b > L.vh + 0.5) throw new Error(label + '：下拉框/按钮超出视口: ' + JSON.stringify({ vw: L.vw, vh: L.vh, sel: L.sel, btn: L.btn }));
}

async function main() {
  const serverPort = 6200 + Math.floor(Math.random() * 500);
  const dbgPort = 9950 + Math.floor(Math.random() * 200);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-qv-chrome-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-ui-qv-'));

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

    const users = [
      { username: 'qv_aming', password: 'pass1234', name: '阿明' },
      { username: 'qv_hong', password: 'pass1234', name: '小红' },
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
    await loginPage(A, 'qv_aming');
    await A.waitFor(`!!document.getElementById('btn-open-create')`, '大厅加载');
    // 顶栏不再有「语音包」按钮/弹层；未入座时下拉框也不在
    const lobbyChk = await A.eval(`(() => ({
      oldBtn: !!document.getElementById('btn-quick-voice'),
      oldPop: !!document.getElementById('quick-voice-pop'),
      selHidden: document.getElementById('quick-voice-select').classList.contains('hidden') && document.getElementById('quick-voice-select').offsetParent === null,
    }))()`);
    if (lobbyChk.oldBtn || lobbyChk.oldPop) throw new Error('顶栏「语音包」按钮/弹层应已移除');
    if (!lobbyChk.selHidden) throw new Error('未入座时快捷语音下拉框应隐藏');
    await A.eval(`document.getElementById('btn-open-create').click()`);
    await A.waitFor(`!document.getElementById('create-modal').classList.contains('hidden')`, '创建弹窗');
    await A.eval(`document.getElementById('btn-create').click()`);
    await A.waitFor(`document.getElementById('screen-room').classList.contains('active') && document.querySelectorAll('#seats .seat').length === 1`, '进入房间');
    const code = await A.eval(`document.getElementById('room-code-label').textContent`);

    // ---------- B 加入 ----------
    const B = await makePage(dbgPort, BASE, { name: 'B-小红' });
    pages.push(B);
    await loginPage(B, 'qv_hong');
    await B.waitFor(`!!document.getElementById('btn-open-join')`, '大厅加载');
    await B.eval(`document.getElementById('btn-open-join').click()`);
    await B.waitFor(`!document.getElementById('join-modal').classList.contains('hidden')`, '加入弹窗');
    await B.eval(`(() => { document.getElementById('room-code').value = ${JSON.stringify(code)}; document.getElementById('btn-join').click(); })()`);
    await A.waitFor(`document.querySelectorAll('#seats .seat').length === 2`, '两人入座');
    await B.waitFor(`document.querySelectorAll('#seats .seat').length === 2`, '小红看到两人入座');

    const selReady = `(() => { const s = document.getElementById('quick-voice-select'); return s && !s.classList.contains('hidden') && s.offsetParent !== null && !s.disabled && s.options.length === 16; })()`;
    await A.waitFor(selReady, 'A 快捷语音下拉框出现 15 条语音');
    await B.waitFor(selReady, 'B 快捷语音下拉框出现 15 条语音');
    for (const p of [A, B]) await p.eval(INSTRUMENT);
    console.log('[ok] 入座后右侧面板出现快捷语音下拉框（15 条），顶栏不再有「语音包」按钮/弹层');

    // ---------- 进入房间即把 15 条语音全部预加载到本地（Blob），后续播放不再走网络 ----------
    for (const [p, label] of [[A, 'A'], [B, 'B']]) {
      const tPre = Date.now();
      let got = 0;
      while (Date.now() - tPre < 10000) {
        got = await voiceResourceCount(p);
        if (got >= 15) break;
        await sleep(100);
      }
      if (got !== 15) throw new Error(`${label} 端进入房间后应预加载全部 15 条语音，实际只请求了 ${got} 条 /voice-lines/ 音频`);
    }
    console.log('[ok] 进入房间即预加载全部 15 条语音（A/B 各 15 个 /voice-lines/ 资源，约 3MB），之后本地调用');

    // ---------- 桌面布局：按钮左侧的下拉框 ----------
    const layA = await A.eval(panelLayoutExpr);
    const layB = await B.eval(panelLayoutExpr);
    assertPanelLayout(layA, '桌面端 A');
    assertPanelLayout(layB, '桌面端 B');
    if (layA.panelOpen) {
      if (layA.panel.r < layA.vw - 2) throw new Error('桌面端面板应贴在视口右侧: ' + JSON.stringify(layA.panel));
      if (layA.panel.l < layA.vw * 0.5) throw new Error('桌面端面板应在右侧: ' + JSON.stringify(layA.panel));
    }
    const topBtns = await A.eval(`[...document.querySelectorAll('#topbar button')].filter((b) => b.offsetParent !== null).map((b) => b.textContent.trim())`);
    if (topBtns.some((t) => t === '语音包')) throw new Error('顶栏不应再出现「语音包」按钮: ' + JSON.stringify(topBtns));
    console.log('[ok] 右侧「牌局记录」面板内：下拉框在「发送」按钮左侧同一行（A 下拉框宽 ' + layA.sel.w.toFixed(0) + 'px），输入框在上方；顶栏无「语音包」');

    // ---------- 输入文字会清掉已选语音；选中语音后高亮 ----------
    await chooseVoice(A, 'dushen-verify');
    await A.waitFor(`(() => { const s = document.getElementById('quick-voice-select'); return s.value === 'dushen-verify' && s.classList.contains('active') && document.getElementById('chat-send-row').classList.contains('voice-on'); })()`, '选中语音后下拉框高亮');
    await A.eval(`(() => { const i = document.getElementById('chat-input'); i.value = '先打几个字'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await A.waitFor(`document.getElementById('quick-voice-select').value === '' && !document.getElementById('chat-send-row').classList.contains('voice-on')`, '输入文字后清掉已选语音');
    await A.eval(`(() => { const i = document.getElementById('chat-input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await chooseVoice(A, 'lbw-cappuccino');
    await A.waitFor(`document.getElementById('quick-voice-select').value === 'lbw-cappuccino' && document.getElementById('quick-voice-select').classList.contains('active')`, '重新选中卡布奇诺');
    console.log('[ok] 输入文字自动取消已选语音；选中下拉项后下拉框高亮、「发送」按钮变为高亮态');
    await A.shot('qv01-panel-select-desktop.png');

    // ---------- A 点「发送」发送「给阿姨倒一杯卡布奇诺」：A/B 都冒泡并播放，下拉框复位 ----------
    const r0 = await A.eval(seatInfoExpr('阿明'));
    await clickSend(A);
    await A.waitFor(`(() => { const s = document.getElementById('quick-voice-select'); return s.value === '' && !s.classList.contains('active') && !document.getElementById('chat-send-row').classList.contains('voice-on'); })()`, '发送后下拉框复位');
    await expectBubble(A, '阿明', '给阿姨倒一杯卡布奇诺', 'A 自己的座位气泡');
    await expectBubble(B, '阿明', '给阿姨倒一杯卡布奇诺', 'B 看到阿明气泡');
    const t0 = Date.now();
    let bPlays = 0;
    while (Date.now() - t0 < 4000) {
      bPlays = await countPlays(B, 'lbw-cappuccino\\.wav');
      if (bPlays >= 1) break;
      await sleep(100);
    }
    if (bPlays < 1) throw new Error('B 端未实际播放 lbw-cappuccino.wav（__qvPlays 无记录）');
    if ((await countPlays(A, 'lbw-cappuccino\\.wav')) < 1) throw new Error('A 端未实际播放 lbw-cappuccino.wav');
    const localPlay = await B.eval(`(() => { const a = (window.__qvPlays || []).filter((x) => /lbw-cappuccino\\.wav$/.test(String(x.file || x.src || ''))); const p = a.length ? a[a.length - 1] : null; return p ? { blob: !!p.blob, srcHead: String(p.src).slice(0, 10), file: p.file } : null; })()`);
    if (!localPlay || !localPlay.blob) throw new Error('B 端应播放本地预加载的 Blob 音频（而不是再去下载）: ' + JSON.stringify(localPlay));
    if ((await voiceResourceCount(B)) !== 15) throw new Error('B 端本地播放后不应再发出 /voice-lines/ 网络请求，实际资源数 ' + (await voiceResourceCount(B)));
    if ((await voiceResourceCount(A)) !== 15) throw new Error('A 端本地播放后不应再发出 /voice-lines/ 网络请求，实际资源数 ' + (await voiceResourceCount(A)));
    await sleep(350);
    await B.shot('qv02-bubble-desktop.png');
    console.log('[ok] 选中语音后点「发送」：双端座位冒泡 + 双端实际播放（座位方向:', r0.half === 'top' ? '上半区→向下冒泡' : '下半区→向上冒泡', '），下拉框自动复位');

    // ---------- 冷却期内重复发送被拦截（所选语音保留） ----------
    const beforeB = await countPlays(B, '');
    const beforeA = await countPlays(A, '');
    await chooseVoice(A, 'lbw-no-cheat');
    await clickSend(A);
    await sleep(250);
    const toast = await A.eval(`(() => ({ text: document.getElementById('toast').textContent, show: document.getElementById('toast').classList.contains('show'), selValue: document.getElementById('quick-voice-select').value, active: document.getElementById('quick-voice-select').classList.contains('active') }))()`);
    if (!/语音冷却中/.test(toast.text) || !toast.show) throw new Error('冷却期内发送未提示「语音冷却中」: ' + JSON.stringify(toast));
    if ((await countPlays(B, '')) !== beforeB) throw new Error('冷却期内发送竟然被广播/播放了');
    if ((await countPlays(A, '')) !== beforeA) throw new Error('冷却期内发送本地竟然播放了');
    if (toast.selValue !== 'lbw-no-cheat' || !toast.active) throw new Error('冷却拦截后应保留下拉框所选语音，便于稍后再点「发送」: ' + JSON.stringify(toast));
    const bInfoCool = await B.eval(seatInfoExpr('阿明'));
    if (bInfoCool.text !== '给阿姨倒一杯卡布奇诺') throw new Error('冷却期内对方气泡不应变化: ' + JSON.stringify(bInfoCool));
    console.log('[ok] 1.5 秒冷却：冷却期内重复点「发送」只弹提示，不广播、不覆盖气泡，所选语音保留');
    await A.shot('qv03-cooldown-toast.png');

    // ---------- 冷却结束：再点「发送」发出去 ----------
    await sleep(1500);
    await clickSend(A);
    await A.waitFor(`document.getElementById('quick-voice-select').value === ''`, '冷却后发送成功并复位');
    await expectBubble(B, '阿明', '我卢本伟没有开挂', 'B 看到第二句气泡');
    const t1 = Date.now();
    let okNoCheat = false;
    while (Date.now() - t1 < 4000) {
      if ((await countPlays(B, 'lbw-no-cheat\\.wav')) >= 1) { okNoCheat = true; break; }
      await sleep(100);
    }
    if (!okNoCheat) throw new Error('B 端未播放第二句 lbw-no-cheat.wav');
    if ((await lastPlaySrc(B)).indexOf('lbw-no-cheat.wav') === -1) throw new Error('B 端最近播放的不是第二句语音: ' + (await lastPlaySrc(B)));
    console.log('[ok] 冷却结束后再点「发送」成功，对方气泡与音频同步更新');

    // ---------- 不选语音时「发送」照常发文字聊天 ----------
    const playsBeforeChat = await countPlays(B, '');
    await A.eval(`(() => { const i = document.getElementById('chat-input'); i.value = '文字聊天也能用'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await clickSend(A);
    await A.waitFor(`document.getElementById('chat-input').value === ''`, '发送文字后输入框清空');
    await B.waitFor(`document.getElementById('log-list').textContent.includes('文字聊天也能用')`, 'B 收到文字聊天');
    if ((await countPlays(B, '')) !== playsBeforeChat) throw new Error('发送文字不应触发快捷语音播放');
    await chooseVoice(B, 'zz1tai-aha');
    await B.eval(`(() => { const i = document.getElementById('chat-input'); i.value = '别发语音'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await B.waitFor(`document.getElementById('quick-voice-select').value === ''`, 'B 输入文字也清掉已选语音');
    await B.eval(`(() => { const i = document.getElementById('chat-input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    console.log('[ok] 未选语音时「发送」照常发送文字聊天，且不触发语音；B 端输入文字同样清掉已选语音');

    // ---------- B 发送「啊哈」：打断 A 正在播的旧语音，气泡约 4 秒后自动消失 ----------
    await chooseVoice(B, 'zz1tai-aha');
    await clickSend(B);
    await expectBubble(A, '小红', '啊哈', 'A 看到小红气泡');
    await expectBubble(B, '小红', '啊哈', 'B 自己的气泡');
    const t2 = Date.now();
    let playAha = false;
    while (Date.now() - t2 < 4000) {
      if ((await countPlays(A, 'zz1tai-aha\\.wav')) >= 1) { playAha = true; break; }
      await sleep(100);
    }
    if (!playAha) throw new Error('A 端未播放 zz1tai-aha.wav');
    await sleep(250);
    const pausedOld = await A.eval(`(window.__qvPauses || []).some((x) => /lbw-no-cheat\\.wav$/.test(String(x.file || x.src || '')))`);
    if (!pausedOld) throw new Error('收到新语音时未暂停/打断上一条正在播放的语音');
    await A.shot('qv04-aha-bubble-desktop.png');
    await waitBubbleGone(A, '小红', 9000);
    await waitBubbleGone(B, '小红', 9000);
    console.log('[ok] B 选「啊哈」点「发送」：A 的旧语音被打断并播放新语音，气泡约 4 秒后自动消失');

    // ---------- B 静音：收到语音只冒泡不出声；恢复音效后重新出声 ----------
    await B.eval(`document.getElementById('btn-sound').click()`);
    await B.waitFor(`document.getElementById('btn-sound').textContent.trim() === '静音' && document.getElementById('btn-sound').getAttribute('aria-pressed') === 'false'`, 'B 静音按钮生效');
    const bBeforeMuted = await countPlays(B, '');
    const bTotalBefore = await B.eval(`(window.__qvPlays || []).length`);
    await chooseVoice(A, 'lbw-17-cards');
    await clickSend(A);
    await expectBubble(B, '阿明', '十七张牌你能秒我？', 'B 静音时仍冒泡');
    await expectBubble(A, '阿明', '十七张牌你能秒我？', 'A 自己冒泡');
    await sleep(600);
    const bTotalAfter = await B.eval(`(window.__qvPlays || []).length`);
    if (bTotalAfter !== bTotalBefore) throw new Error(`B 静音时不应播放语音（play 调用 ${bTotalBefore} → ${bTotalAfter}）`);
    if ((await countPlays(B, '')) !== bBeforeMuted) throw new Error('B 静音时播放计数应不变');
    if ((await countPlays(A, 'lbw-17-cards\\.wav')) < 1) throw new Error('A 未静音，应正常播放十七张牌语音');
    await B.shot('qv05-muted-bubble-only.png');
    console.log('[ok] 静音后收到语音只冒泡不出声（A 未静音仍正常播放）');

    // 恢复 B 音效，由 B 发送一条验证重新出声
    await B.eval(`document.getElementById('btn-sound').click()`);
    await B.waitFor(`document.getElementById('btn-sound').textContent.trim() === '音效' && document.getElementById('btn-sound').getAttribute('aria-pressed') === 'true'`, 'B 恢复音效');
    const bBeforeUnmute = await countPlays(B, '');
    await chooseVoice(B, 'dushen-xiaobiesan');
    await clickSend(B);
    await expectBubble(A, '小红', '小瘪三', 'A 看到小红第二句气泡');
    const t3 = Date.now();
    let resumed = false;
    while (Date.now() - t3 < 4000) {
      if ((await countPlays(B, '')) > bBeforeUnmute) { resumed = true; break; }
      await sleep(100);
    }
    if (!resumed) throw new Error('恢复音效后 B 发送语音未播放');
    if ((await lastPlaySrc(B)).indexOf('dushen-xiaobiesan.wav') === -1) throw new Error('恢复音效后最近播放的不是小瘪三: ' + (await lastPlaySrc(B)));
    console.log('[ok] 恢复音效后发送语音重新出声（新语音 dushen-xiaobiesan.wav 正常播放）');

    // ---------- 规则章节 ----------
    await A.eval(`document.getElementById('btn-rules').click()`);
    await A.waitFor(`!document.getElementById('rules-modal').classList.contains('hidden')`, '规则弹窗打开');
    const rules = await A.eval(`(() => {
      const m = document.getElementById('rules-modal');
      const t = m.querySelector('.rules-body').textContent;
      return { sections: m.querySelectorAll('.rule-sec').length, hasTitle: t.includes('语音聊天与快捷语音'), hasSel: t.includes('快捷语音下拉框') && t.includes('按钮左侧'), hasSend: t.includes('再点「发送」') && t.includes('冒泡'), oldTopbar: t.includes('顶栏还会出现「语音包」') };
    })()`);
    if (rules.sections !== 10) throw new Error('规则章节应为 10 节，实际 ' + rules.sections);
    if (!rules.hasTitle || !rules.hasSel || !rules.hasSend) throw new Error('规则弹窗缺少面板下拉框快捷语音说明: ' + JSON.stringify(rules));
    if (rules.oldTopbar) throw new Error('规则里不应再写顶栏「语音包」按钮');
    await A.shot('qv06-rules-quick-voice.png');
    await A.eval(`document.getElementById('btn-rules-close').click()`);
    console.log('[ok] 规则第八章已说明：右侧面板语音下拉框 +「发送」按钮');

    // ---------- 390×844 手机视口：顶栏不换行、不溢出；面板内下拉框可用并能发送 ----------
    await A.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await A.eval(`document.getElementById('screen-room').classList.remove('panel-open')`);
    await sleep(400);
    await A.eval(`document.getElementById('btn-panel-toggle').click()`);
    await A.waitFor(`document.getElementById('screen-room').classList.contains('panel-open')`, '手机端打开右侧面板');
    await sleep(450); // 等面板滑入过渡结束
    const mob = await A.eval(`(() => {
      const bar = document.getElementById('topbar');
      const br = bar.getBoundingClientRect();
      const btns = [...bar.querySelectorAll('button')].filter((b) => b.offsetParent !== null && !b.classList.contains('hidden'));
      const rects = btns.map((b) => { const r = b.getBoundingClientRect(); return { id: b.id, text: b.textContent.trim(), left: r.left, right: r.right, top: r.top, h: r.height, w: r.width }; });
      const tops = rects.map((r) => r.top);
      return {
        vw: innerWidth, vh: innerHeight,
        barH: br.height, barScrollW: bar.scrollWidth, barClientW: bar.clientWidth,
        docScrollW: document.documentElement.scrollWidth,
        rowSpread: Math.max(...tops) - Math.min(...tops),
        rects,
      };
    })()`);
    for (const rr of mob.rects) {
      if (rr.left < -0.5 || rr.right > mob.vw + 0.5) throw new Error(`手机顶栏按钮「${rr.text}」超出视口: ${JSON.stringify(rr)}`);
      if (rr.text === '语音包') throw new Error('手机顶栏不应有「语音包」按钮');
    }
    if (mob.rowSpread > 8) throw new Error('手机顶栏按钮不在同一行（发生换行）: ' + JSON.stringify({ rowSpread: mob.rowSpread, rects: mob.rects }));
    if (mob.barScrollW > mob.barClientW + 1) throw new Error(`手机顶栏横向溢出: ${mob.barScrollW} > ${mob.barClientW}`);
    if (mob.docScrollW > mob.vw + 1) throw new Error(`手机页面出现横向滚动: ${mob.docScrollW} > ${mob.vw}`);
    const layM = await A.eval(panelLayoutExpr);
    if (layM.panel.l < -0.5 || layM.panel.r > layM.vw + 0.5) throw new Error('手机端面板溢出视口: ' + JSON.stringify(layM.panel));
    assertPanelLayout(layM, '手机端');
    await chooseVoice(A, 'dushen-verify');
    await A.waitFor(`(() => { const s = document.getElementById('quick-voice-select'); return s.value === 'dushen-verify' && s.classList.contains('active'); })()`, '手机端选中「我要验牌！」');
    await A.shot('qv07-mobile-panel.png');
    const bPlaysBefore = await countPlays(B, '');
    await clickSend(A);
    await expectBubble(B, '阿明', '我要验牌！', 'B 收到手机端发出的语音气泡');
    const t4 = Date.now();
    let mobilePlayed = false;
    while (Date.now() - t4 < 4000) {
      if ((await countPlays(B, 'dushen-verify\\.wav')) >= 1) { mobilePlayed = true; break; }
      await sleep(100);
    }
    if (!mobilePlayed) throw new Error('B 端未播放手机端发出的 dushen-verify.wav');
    if ((await countPlays(B, '')) <= bPlaysBefore) throw new Error('B 端播放计数未增加');
    await A.waitFor(`document.getElementById('quick-voice-select').value === ''`, '手机端发送后下拉框复位');
    await sleep(200);
    await A.shot('qv08-mobile-sent.png');
    await A.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    console.log(`[ok] 390×844 手机视口：顶栏 ${mob.rects.length} 个按钮同排不换行（高度 ${mob.barH.toFixed(1)}px，行内顶差 ${mob.rowSpread.toFixed(1)}px）；面板内下拉框宽 ${layM.sel.w.toFixed(0)}px，「我要验牌！」发送成功并冒泡播放`);

    if (pageErrors.length) throw new Error('页面出现 JS 报错:\n' + pageErrors.join('\n'));
    console.log('\n快捷语音界面实测全部通过 ✓');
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
