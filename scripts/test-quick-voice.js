'use strict';

/**
 * 快捷语音（固定语音包）端到端测试：真实启动服务器，模拟多名玩家验证
 *  - lib/quickVoices.js 白名单 / 公开清单 / 音频文件存在且为合法 WAV
 *  - /api/info.quickVoices 下发清单；/voice-lines/*.wav 可静态访问（audio/wav）
 *  - WS quick_voice：白名单校验（非法 id 忽略）、冷却 1.5 秒、广播给同房间所有人（含发送者）
 *  - 不跨房间广播；未入座 / 离房 / 被踢后收不到；离开后冷却状态清理
 * 用法: node scripts/test-quick-voice.js
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');
const { QUICK_VOICES, QUICK_VOICE_COOLDOWN_MS, getQuickVoice, publicQuickVoices } = require('../lib/quickVoices');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let PORT = 0;

class Client {
  constructor() {
    this.msgs = [];
    this.waiters = [];
    this.joined = null;
    this.ws = new WebSocket('ws://127.0.0.1:' + PORT);
    this.ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      if (m.type === 'joined') this.joined = m;
      this.msgs.push(m);
      const still = [];
      for (const w of this.waiters) {
        if (w.pred(m)) { clearTimeout(w.timer); w.resolve(m); }
        else still.push(w);
      }
      this.waiters = still;
    });
    this.ws.on('error', () => {});
  }
  open() {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === 1) return resolve();
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  waitFor(pred, label, timeout = 4000) {
    const tag = label + (pred && pred.source ? ' [' + pred.source + ']' : '');
    return new Promise((resolve, reject) => {
      const w = {
        pred, resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          const tail = this.msgs.slice(-6).map((m) => m.type + (m.voiceId ? ':' + m.voiceId : '') + (m.message ? ':' + m.message : '')).join(', ');
          reject(new Error('等待超时: ' + tag + (tail ? '（最近消息: ' + tail + '）' : '')));
        }, timeout),
      };
      this.waiters.push(w);
    });
  }
  /** 从 fromIndex 开始找满足条件的消息（先扫已收到的，再等后续到达的），避免「消息比 await 先到」的竞态 */
  waitMsg(pred, label, timeout = 4000, fromIndex = 0) {
    for (let i = fromIndex; i < this.msgs.length; i++) {
      if (pred(this.msgs[i])) return Promise.resolve(this.msgs[i]);
    }
    return this.waitFor(pred, label, timeout);
  }
  waitType(type, extra, timeout, fromIndex = 0) {
    return this.waitMsg((m) => m.type === type && (!extra || extra(m)), type, timeout, fromIndex);
  }
  mark() { return this.msgs.length; }
  quickMessages() { return this.msgs.filter((m) => m.type === 'quick_voice'); }
  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

/** 断言在 ms 毫秒内没有新的 quick_voice 到达（排除已存在的条数） */
async function expectNoQuick(c, before, ms, label) {
  await sleep(ms);
  const now = c.quickMessages().length;
  assert.strictEqual(now, before, label + '：不应收到新的 quick_voice（实际多收到 ' + (now - before) + ' 条）');
}

async function main() {
  // ---------- 1. 清单与音频文件（纯本地检查） ----------
  assert.strictEqual(QUICK_VOICES.length, 15, '应内置 15 条语音');
  const ids = QUICK_VOICES.map((v) => v.id);
  assert.deepStrictEqual(ids, [
    'lbw-cappuccino', 'zz1tai-aha', 'lbw-no-cheat', 'lbw-17-cards',
    'dushen-verify', 'dushen-cards-ok', 'dushen-xiaobiesan', 'dushen-buyongkan',
    'dapai-qizhi', 'lbw-duguai',
    'ddz-good-play', 'ddz-super-double', 'ddz-one-card', 'ddz-dedede',
    'wensong-wozha',
  ], '白名单 id 顺序应与需求一致（原 4 条 + 新增 11 条）');
  assert.strictEqual(new Set(ids).size, ids.length, '语音 id 不应重复');
  for (const v of QUICK_VOICES) {
    assert.ok(v.speaker && v.text && v.short && v.file, '条目字段应完整: ' + v.id);
    assert.ok(/^voice-lines\/[\w.-]+\.(wav|mp3)$/.test(v.file), '音频路径应在 voice-lines/ 下: ' + v.file);
    const fp = path.join(ROOT, 'public', v.file);
    assert.ok(fs.existsSync(fp), '音频文件应存在: ' + v.file);
    const buf = fs.readFileSync(fp);
    if (v.file.endsWith('.wav')) {
      assert.strictEqual(buf.slice(0, 4).toString('ascii'), 'RIFF', v.file + ' 应为 RIFF/WAV');
      assert.strictEqual(buf.slice(8, 12).toString('ascii'), 'WAVE', v.file + ' 应为 WAVE');
      const sr = buf.readUInt32LE(24);
      assert.ok(sr >= 16000 && sr <= 48000, v.file + ' 采样率异常: ' + sr);
    }
    assert.ok(buf.length > 8000, v.file + ' 文件过小，疑似空音频');
    assert.ok(Number(v.duration) > 0.5, v.id + ' 应标注时长（供气泡展示）');
  }
  // 逐条核对台词与音频文件对应（新增 11 条）
  const textExpect = {
    'dushen-verify': '我要验牌',
    'dushen-cards-ok': '牌没有问题',
    'dushen-xiaobiesan': '小瘪三',
    'dushen-buyongkan': '不用看了',
    'dapai-qizhi': '打牌要的就是这个气质',
    'lbw-duguai': '578 万',
    'ddz-good-play': '你的牌打得也太好了',
    'ddz-super-double': '超级加倍',
    'ddz-one-card': '我就一张牌了',
    'ddz-dedede': '得得得得得得',
    'wensong-wozha': '脑瓜子是不是嗡嗡的',
  };
  for (const [id, kw] of Object.entries(textExpect)) {
    const v = getQuickVoice(id);
    assert.ok(v, '缺少新增语音: ' + id);
    assert.ok(v.text.includes(kw), id + ' 台词应包含「' + kw + '」，实际: ' + v.text);
    assert.ok(v.short && v.short.length <= v.text.length + 2, id + ' short 应为台词短句');
    assert.ok(v.file === 'voice-lines/' + id + '.wav', id + ' 音频文件名应与 id 对应: ' + v.file);
  }
  assert.ok(getQuickVoice('lbw-duguai').text.includes('20 万赢到 578 万'), '赌怪台词应含「20 万赢到 578 万」');
  assert.ok(getQuickVoice('lbw-duguai').text.includes('赌怪'), '赌怪台词结尾应为「赌怪」');
  assert.ok(getQuickVoice('dushen-verify').text.includes('我要验牌'), '赌神台词应为「我要验牌！」');
  assert.strictEqual(getQuickVoice('lbw-17-cards').speaker, '卢本伟');
  assert.ok(/十七张牌你能秒我/.test(getQuickVoice('lbw-17-cards').text), '十七张牌原文应补全');
  assert.strictEqual(getQuickVoice('nope'), null);
  assert.strictEqual(getQuickVoice(''), null);
  assert.strictEqual(getQuickVoice(undefined), null);
  const pub = publicQuickVoices();
  assert.strictEqual(pub.length, 15);
  assert.ok(pub.every((v) => v.id && v.speaker && v.text && v.short && v.file && v.duration > 0), '公开清单字段应完整');
  assert.ok(QUICK_VOICE_COOLDOWN_MS >= 1000 && QUICK_VOICE_COOLDOWN_MS <= 3000, '冷却应在合理范围');
  console.log('[ok] 白名单 15 条语音、文本与 WAV 文件校验通过（原 4 条 + 新增 11 条）');

  // ---------- 2. 启动服务器 ----------
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-quick-voice-'));
  const basePort = 6200 + Math.floor(Math.random() * 1800); // 避开 5357 等 Windows 保留端口段
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(basePort), POKER_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  PORT = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('服务器启动超时: ' + buf)), 8000);
    server.stdout.on('data', (d) => {
      buf += d.toString();
      const m = buf.match(/localhost:(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    server.stderr.on('data', (d) => { buf += d.toString(); });
    server.on('exit', (code) => { clearTimeout(timer); reject(new Error('服务器退出 code=' + code + ' ' + buf)); });
  });
  const baseUrl = 'http://127.0.0.1:' + PORT;
  const opened = [];
  const api = async (pathname, body) => {
    const r = await fetch(baseUrl + pathname, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    });
    return r.json().catch(() => ({}));
  };
  const makeToken = async (username, name) => {
    const reg = await api('/api/accounts/register', { username, password: 'pass1234', name });
    assert.ok(reg.ok || /已存在/.test(reg.error || ''), '账号申请失败: ' + JSON.stringify(reg));
    const login = await api('/api/accounts/login', { username, password: 'pass1234' });
    assert.ok(login.token, '登录失败: ' + JSON.stringify(login));
    return login.token;
  };
  const newClient = async (token) => {
    const c = new Client();
    await c.open();
    opened.push(c);
    if (token) {
      c.send({ type: 'auth', token });
      await c.waitType('auth_ok', null, 3000);
    }
    return c;
  };

  try {
    // /api/info 下发清单
    const info = await (await fetch(baseUrl + '/api/info')).json();
    assert.ok(Array.isArray(info.quickVoices), '/api/info 应包含 quickVoices');
    assert.deepStrictEqual(info.quickVoices.map((v) => v.id), ids, '/api/info.quickVoices 应与白名单一致');

    // 音频静态访问：200 + audio/wav + 内容与磁盘一致
    for (const v of QUICK_VOICES) {
      const r = await fetch(baseUrl + '/' + v.file);
      assert.strictEqual(r.status, 200, v.file + ' 应可访问');
      const ct = String(r.headers.get('content-type') || '');
      assert.ok(/^audio\/(wav|mpeg)/.test(ct), v.file + ' Content-Type 应为音频，实际 ' + ct);
      const buf = Buffer.from(await r.arrayBuffer());
      assert.strictEqual(buf.length, fs.statSync(path.join(ROOT, 'public', v.file)).size, v.file + ' 返回内容应与文件一致');
    }
    // 不存在的语音文件 404
    const nf = await fetch(baseUrl + '/voice-lines/not-exist.wav');
    assert.strictEqual(nf.status, 404);
    console.log('[ok] /api/info.quickVoices 下发清单，/voice-lines/*.wav 以音频类型正常访问');

    // ---------- 3. 建房 / 加入 ----------
    const tokA = await makeToken('qv_host', '阿明');
    const tokB = await makeToken('qv_guest', '小红');
    const tokC = await makeToken('qv_other', '路人');
    const A = await newClient(tokA);
    const B = await newClient(tokB);
    const C = await newClient(tokC);

    A.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
    const ja = await A.waitType('joined');
    B.send({ type: 'join', roomId: ja.roomId });
    const jb = await B.waitType('joined');
    // C 另开一桌，验证不串房
    C.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
    const jc = await C.waitType('joined');
    assert.notStrictEqual(jc.roomId, ja.roomId);
    await sleep(120);

    // ---------- 4. 正常广播（含发送者） ----------
    let m = A.mark(); let mB = B.mark();
    A.send({ type: 'quick_voice', id: 'lbw-cappuccino' });
    const qa = await A.waitType('quick_voice', null, 4000, m);
    const qb = await B.waitType('quick_voice', null, 4000, mB);
    for (const q of [qa, qb]) {
      assert.strictEqual(q.from, ja.playerId, 'from 应为发送者 playerId');
      assert.strictEqual(q.name, '阿明', 'name 应为发送者昵称');
      assert.strictEqual(q.voiceId, 'lbw-cappuccino');
      assert.ok(typeof q.at === 'number' && q.at > 0, 'at 应为时间戳');
    }
    assert.strictEqual(qa.voiceId, qb.voiceId, '发送者与同房玩家应收到同一条广播');
    assert.strictEqual(A.quickMessages().length, 1, '发送者应且只应收到 1 条');
    assert.strictEqual(B.quickMessages().length, 1, '同房玩家应且只应收到 1 条');
    await expectNoQuick(C, 0, 250, '其他房间不应收到');
    console.log('[ok] 发送快捷语音：同房玩家（含发送者）收到广播，其他房间不受影响');

    // 不同玩家连续发送互不占用冷却（A 刚发过仍在冷却，B 立刻发应正常广播）
    m = A.mark(); mB = B.mark();
    B.send({ type: 'quick_voice', id: 'zz1tai-aha' });
    const qb2 = await B.waitType('quick_voice', (x) => x.voiceId === 'zz1tai-aha', 4000, mB);
    const qa2 = await A.waitType('quick_voice', (x) => x.voiceId === 'zz1tai-aha', 4000, m);
    assert.strictEqual(qb2.from, jb.playerId);
    assert.strictEqual(qb2.name, '小红');
    assert.strictEqual(qa2.voiceId, 'zz1tai-aha');
    console.log('[ok] 其他玩家发送：自己的冷却不影响别人');

    // ---------- 5. 冷却：同一玩家 1.5 秒内重复发送被忽略 ----------
    const aBefore = A.quickMessages().length;
    const bBefore = B.quickMessages().length;
    A.send({ type: 'quick_voice', id: 'lbw-no-cheat' });
    await expectNoQuick(A, aBefore, 350, '冷却内重复发送（A）');
    await expectNoQuick(B, bBefore, 10, '冷却内重复发送（B）');
    await sleep(QUICK_VOICE_COOLDOWN_MS - 350 + 150);
    m = A.mark(); mB = B.mark();
    A.send({ type: 'quick_voice', id: 'lbw-17-cards' });
    const qa3 = await A.waitType('quick_voice', (x) => x.voiceId === 'lbw-17-cards', 4000, m);
    assert.strictEqual(qa3.from, ja.playerId);
    const qb3 = await B.waitType('quick_voice', (x) => x.voiceId === 'lbw-17-cards', 4000, mB);
    assert.strictEqual(qb3.voiceId, 'lbw-17-cards');
    console.log('[ok] 冷却：1.5 秒内重复发送被忽略，冷却结束后可再次发送');

    // ---------- 6. 白名单校验：非法 id / 缺 id / 非字符串都不广播 ----------
    await sleep(QUICK_VOICE_COOLDOWN_MS + 100); // 让 A 脱离冷却，确认被忽略是因为白名单而不是冷却
    const aN = A.quickMessages().length;
    const bN = B.quickMessages().length;
    for (const bad of [
      { type: 'quick_voice', id: 'not-in-list' },
      { type: 'quick_voice', id: '../../etc/passwd' },
      { type: 'quick_voice' },
      { type: 'quick_voice', id: { evil: true } },
      { type: 'quick_voice', id: 123 },
    ]) A.send(bad);
    await expectNoQuick(A, aN, 300, '非法 id 不应广播（A）');
    await expectNoQuick(B, bN, 10, '非法 id 不应广播（B）');

    // 未入座（只认证未进房）的客户端发送：忽略且不影响房间
    await sleep(QUICK_VOICE_COOLDOWN_MS + 100);
    const D0 = await newClient(await makeToken('qv_lobby', '大厅哥'));
    D0.send({ type: 'quick_voice', id: 'lbw-no-cheat' });
    await expectNoQuick(A, aN, 250, '未入座客户端发送不应广播');
    D0.close();
    console.log('[ok] 白名单校验：不在清单里的 id / 未入座发送一律忽略');

    // ---------- 7. 离房后不再接收 ----------
    const bNow = B.quickMessages().length;
    B.send({ type: 'leave' });
    await B.waitType('left', null, 4000, bNow);
    await sleep(QUICK_VOICE_COOLDOWN_MS + 100);
    m = A.mark();
    A.send({ type: 'quick_voice', id: 'lbw-cappuccino' });
    await A.waitType('quick_voice', (x) => x.voiceId === 'lbw-cappuccino', 4000, m);
    await expectNoQuick(B, bNow, 250, '离房后不应再收到广播');
    console.log('[ok] 离房后不再收到快捷语音');

    // ---------- 8. 被踢后不再接收；新加入者能收到 ----------
    const tokE = await makeToken('qv_kick', '小刚');
    const E = await newClient(tokE);
    E.send({ type: 'join', roomId: ja.roomId });
    const je = await E.waitType('joined');
    A.send({ type: 'kick', playerId: je.playerId });
    await E.waitType('kicked');
    await sleep(QUICK_VOICE_COOLDOWN_MS + 100);
    const eNow = E.quickMessages().length;
    m = A.mark();
    A.send({ type: 'quick_voice', id: 'lbw-no-cheat' });
    await A.waitType('quick_voice', (x) => x.voiceId === 'lbw-no-cheat', 4000, m);
    await expectNoQuick(E, eNow, 250, '被踢后不应再收到广播');

    const tokF = await makeToken('qv_late', '小美');
    const F = await newClient(tokF);
    F.send({ type: 'join', roomId: ja.roomId });
    const jf = await F.waitType('joined');
    await sleep(120);
    const fBefore = F.quickMessages().length;
    await sleep(QUICK_VOICE_COOLDOWN_MS + 100);
    m = F.mark();
    A.send({ type: 'quick_voice', id: 'lbw-17-cards' });
    const qf = await F.waitType('quick_voice', null, 4000, m);
    assert.strictEqual(qf.from, ja.playerId);
    assert.strictEqual(qf.name, '阿明');
    assert.strictEqual(fBefore, 0, '新加入者不应收到加入前的旧广播');
    assert.notStrictEqual(jf.playerId, ja.playerId);
    console.log('[ok] 被踢后不再接收；后加入的玩家只收到入座后的广播');

    // 关闭
    for (const c of opened) c.close();
    console.log('\n全部快捷语音测试通过');
  } finally {
    for (const c of opened) c.close();
    try { server.kill(); } catch (e) { /* ignore */ }
    await sleep(250);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
