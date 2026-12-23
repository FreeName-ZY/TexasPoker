'use strict';

/**
 * 语音信令端到端测试：真实启动服务器，模拟多名玩家验证
 *  - /api/info 的 voice.iceServers（公共 STUN + 可选 TURN 配置）
 *  - voice_join / voice_mute / voice_leave 状态广播
 *  - rtc_signal 仅在同房间、双方都在语音中时单播转发；屏蔽自转发 / 超大包 / 非语音成员 / 跨房间
 *  - 断线、重连回座（resume）、被踢、离房后的语音成员清理
 * 用法: node scripts/test-voice.js
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');
const { normalizeVoiceConfig, applyEnv, DEFAULT_STUN } = require('../lib/voiceIce');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let PORT = 0;

class Client {
  constructor() {
    this.msgs = [];
    this.waiters = [];
    this.state = null;
    this.joined = null;
    this.voice = null;
    this.signals = [];
    this.ws = new WebSocket('ws://127.0.0.1:' + PORT);
    this.ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      if (m.type === 'state') this.state = m.state;
      if (m.type === 'joined') this.joined = m;
      if (m.type === 'voice_state') this.voice = m.voice;
      if (m.type === 'rtc_signal') this.signals.push(m);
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
  waitFor(pred, label, timeout = 5000) {
    return new Promise((resolve, reject) => {
      const w = {
        pred, resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(new Error('等待超时: ' + (label || '')));
        }, timeout),
      };
      this.waiters.push(w);
    });
  }
  waitType(type, extra, timeout) {
    return this.waitFor((m) => m.type === type && (!extra || extra(m)), type, timeout);
  }
  /** 等待满足条件的语音成员表广播 */
  waitVoice(pred, label, timeout = 4000) {
    return this.waitFor((m) => m.type === 'voice_state' && Array.isArray(m.voice) && pred(m.voice), label || 'voice_state', timeout);
  }
  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

const idsOf = (voice) => voice.map((v) => v.id);
const mutedOf = (voice, id) => (voice.find((v) => v.id === id) || {}).muted;

async function main() {
  // ---------- 纯函数：ICE 配置规整 ----------
  {
    const def = normalizeVoiceConfig(null);
    assert.deepStrictEqual(def.stun, DEFAULT_STUN);
    assert.strictEqual(def.turn.length, 0);
    assert.strictEqual(def.cloudflare, null);
    const cfg = normalizeVoiceConfig({
      stun: ['stun:a.example:3478', ' stun:a.example:3478 ', 'stun:b.example:3478'],
      turn: [{ urls: ['turn:t.example:3478', 'turns:t.example:5349'], username: 'u', credential: 'p' }, { urls: '' }],
      cloudflare: { keyId: 'kid', apiToken: 'tok' },
    });
    assert.deepStrictEqual(cfg.stun, ['stun:a.example:3478', 'stun:b.example:3478'], 'STUN 应去空白去重');
    assert.strictEqual(cfg.turn.length, 1);
    assert.deepStrictEqual(cfg.turn[0].urls, ['turn:t.example:3478', 'turns:t.example:5349']);
    assert.deepStrictEqual(cfg.cloudflare, { keyId: 'kid', apiToken: 'tok' });
    const envCfg = applyEnv(cfg, { POKER_STUN_URLS: 'stun:env.example:3478', POKER_TURN_URLS: 'turn:e.example:3478', POKER_TURN_USERNAME: 'eu', POKER_TURN_CREDENTIAL: 'ep' });
    assert.deepStrictEqual(envCfg.stun, ['stun:env.example:3478']);
    assert.strictEqual(envCfg.turn.length, 2);
    assert.deepStrictEqual(envCfg.turn[1], { urls: 'turn:e.example:3478', username: 'eu', credential: 'ep' });
    console.log('[ok] ICE 配置规整 / 环境变量覆盖通过');
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-voice-'));
  const basePort = 5200 + Math.floor(Math.random() * 600);
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(basePort),
      POKER_DATA_DIR: dataDir,
      POKER_TURN_URLS: 'turn:127.0.0.1:3478?transport=udp',
      POKER_TURN_USERNAME: 'voice-user',
      POKER_TURN_CREDENTIAL: 'voice-pass',
    },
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
  console.log('[ok] 服务器已启动，端口', PORT);

  const opened = [];
  const baseUrl = 'http://127.0.0.1:' + PORT;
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
      const pAuth = c.waitType('auth_ok');
      c.send({ type: 'auth', token });
      await pAuth;
    }
    return c;
  };

  try {
    // ---------- /api/info 的语音 ICE 配置 ----------
    {
      const info = await (await fetch(baseUrl + '/api/info')).json();
      assert.ok(info.voice && Array.isArray(info.voice.iceServers), '/api/info 应返回 voice.iceServers');
      assert.strictEqual(info.voice.turn, true, '配置了 TURN 时 voice.turn 应为 true');
      const stun = info.voice.iceServers.filter((s) => /^stuns?:/.test(String(Array.isArray(s.urls) ? s.urls[0] : s.urls)));
      const turn = info.voice.iceServers.find((s) => s.username === 'voice-user');
      assert.ok(stun.length >= 1, '应包含公共 STUN');
      assert.ok(stun.some((s) => String(Array.isArray(s.urls) ? s.urls.join(',') : s.urls).includes(DEFAULT_STUN[0])), '应包含默认公共 STUN');
      assert.ok(turn, '应包含环境变量配置的 TURN');
      assert.strictEqual(turn.credential, 'voice-pass');
      console.log('[ok] /api/info 返回 STUN + TURN 配置（turn=true）');
    }

    const tokens = {
      p1: await makeToken('v_host', '语音房主'),
      p2: await makeToken('v_p2', '语音甲'),
      p3: await makeToken('v_p3', '语音乙'),
      p4: await makeToken('v_other', '隔壁房'),
    };

    // ---------- 建房 / 加入 ----------
    const c1 = await newClient(tokens.p1);
    const pJ1 = c1.waitType('joined');
    c1.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
    const j1 = await pJ1;
    const roomId = j1.roomId;
    const p1 = j1.playerId;
    // 入座后服务端会同步一份空的语音成员表
    await c1.waitVoice((v) => v.length === 0, '初始语音表为空');

    const c2 = await newClient(tokens.p2);
    const pJ2 = c2.waitType('joined');
    c2.send({ type: 'join', roomId });
    const j2 = await pJ2;
    const p2 = j2.playerId;
    await c2.waitVoice((v) => v.length === 0, 'p2 初始语音表为空');

    const c3 = await newClient(tokens.p3);
    const pJ3 = c3.waitType('joined');
    c3.send({ type: 'join', roomId });
    const j3 = await pJ3;
    const p3 = j3.playerId;
    await c3.waitVoice((v) => v.length === 0, 'p3 初始语音表为空');
    for (let t = 0; t < 100 && ![c1, c2, c3].every((c) => c.state && c.state.players.length === 3); t++) await sleep(20);
    assert.ok([c1, c2, c3].every((c) => c.state && c.state.players.length === 3), '三人应各自收到 3 人状态');
    console.log('[ok] 建房、加入与初始语音成员表同步正常');

    // ---------- 语音加入 / 静音广播 ----------
    {
      const all1 = [c1, c2, c3].map((c) => c.waitVoice((v) => idsOf(v).length === 1 && idsOf(v)[0] === p1, 'p1 加入语音'));
      c1.send({ type: 'voice_join', muted: false });
      const got = await Promise.all(all1);
      assert.deepStrictEqual(got[0].voice, [{ id: p1, muted: false }]);

      const all2 = [c1, c2, c3].map((c) => c.waitVoice((v) => idsOf(v).length === 2 && idsOf(v).includes(p2), 'p2 加入语音（静音）'));
      c2.send({ type: 'voice_join', muted: true });
      for (const m of await Promise.all(all2)) {
        assert.strictEqual(mutedOf(m.voice, p1), false);
        assert.strictEqual(mutedOf(m.voice, p2), true);
      }
      // 重复加入且状态不变：只给本人回一份最新成员表，不重复广播
      const before = c3.msgs.filter((m) => m.type === 'voice_state').length;
      const selfState = c1.waitVoice((v) => idsOf(v).length === 2, '重复加入回执');
      c1.send({ type: 'voice_join', muted: false });
      await selfState;
      await sleep(80);
      assert.strictEqual(c3.msgs.filter((m) => m.type === 'voice_state').length, before, '重复加入不应再次广播');
      console.log('[ok] voice_join 广播与重复加入幂等正常');
    }

    // ---------- 信令单播转发与隔离 ----------
    {
      // p1 -> p2：p2 收到且 from 正确，p3（不在语音）不收
      const pRecv = c2.waitFor((m) => m.type === 'rtc_signal' && m.from === p1, 'p2 收到 p1 信令');
      c1.send({ type: 'rtc_signal', to: p2, data: { description: { type: 'offer', sdp: 'v=0-test-offer' } } });
      const recv = await pRecv;
      assert.deepStrictEqual(recv.data, { description: { type: 'offer', sdp: 'v=0-test-offer' } });
      const pCand = c1.waitFor((m) => m.type === 'rtc_signal' && m.from === p2, 'p1 收到 p2 候选');
      c2.send({ type: 'rtc_signal', to: p1, data: { candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', sdpMid: '0' } } });
      const candMsg = await pCand;
      assert.ok(candMsg.data.candidate && /candidate:1/.test(candMsg.data.candidate.candidate));

      // 未加入语音的 p3 发送：不转发；发给未加入语音的 p3：不转发；发给自己 / 不存在 / 超大包：不转发
      const sigCount = (c) => c.msgs.filter((m) => m.type === 'rtc_signal').length;
      const c1Before = sigCount(c1); const c2Before = sigCount(c2); const c3Before = sigCount(c3);
      c3.send({ type: 'rtc_signal', to: p1, data: { description: { type: 'offer', sdp: 'x' } } });
      c1.send({ type: 'rtc_signal', to: p3, data: { description: { type: 'offer', sdp: 'x' } } });
      c1.send({ type: 'rtc_signal', to: p1, data: { description: { type: 'offer', sdp: 'self' } } });
      c1.send({ type: 'rtc_signal', to: 'NO_SUCH_PLAYER', data: { description: { type: 'offer', sdp: 'x' } } });
      c1.send({ type: 'rtc_signal', to: p2, data: { description: { type: 'offer', sdp: 'x'.repeat(25000) } } });
      c1.send({ type: 'rtc_signal', to: p2, data: null });
      await sleep(180);
      assert.strictEqual(sigCount(c1), c1Before, 'p1 不应收到非法/超大/自身信令');
      assert.strictEqual(sigCount(c2), c2Before, 'p2 不应收到超大或空信令');
      assert.strictEqual(sigCount(c3), c3Before, 'p3 不应收到信令');
      console.log('[ok] rtc_signal 同房间单播，自转发/超大包/非语音成员均被忽略');
    }

    // ---------- 静音切换 / 退出语音 ----------
    {
      const pMute = [c1, c2, c3].map((c) => c.waitVoice((v) => mutedOf(v, p2) === false, 'p2 开麦'));
      c2.send({ type: 'voice_mute', muted: false });
      await Promise.all(pMute);

      const pLeave = [c1, c2, c3].map((c) => c.waitVoice((v) => idsOf(v).length === 1 && idsOf(v)[0] === p1, 'p2 退出语音'));
      c2.send({ type: 'voice_leave' });
      await Promise.all(pLeave);
      // 退出后不再互相转发
      const before1 = c1.msgs.filter((m) => m.type === 'rtc_signal').length;
      const before2 = c2.msgs.filter((m) => m.type === 'rtc_signal').length;
      c1.send({ type: 'rtc_signal', to: p2, data: { candidate: null } });
      c2.send({ type: 'rtc_signal', to: p1, data: { candidate: null } });
      await sleep(150);
      assert.strictEqual(c1.msgs.filter((m) => m.type === 'rtc_signal').length, before1, 'p2 退出后不应收到信令');
      assert.strictEqual(c2.msgs.filter((m) => m.type === 'rtc_signal').length, before2, 'p2 退出后发出的信令不应转发');
      console.log('[ok] voice_mute / voice_leave 广播与退出后的信令屏蔽正常');
    }

    // ---------- 断线：语音成员随连接关闭清理；重连回座重新同步成员表 ----------
    {
      const pJoin2 = [c1, c2, c3].map((c) => c.waitVoice((v) => idsOf(v).includes(p2), 'p2 重新加入语音'));
      c2.send({ type: 'voice_join', muted: false });
      await Promise.all(pJoin2);

      const pDrop = [c1, c3].map((c) => c.waitVoice((v) => !idsOf(v).includes(p2) && idsOf(v).includes(p1), 'p2 断线后移出语音表'));
      c2.close();
      await Promise.all(pDrop);

      const c2b = await newClient(tokens.p2);
      const pJ2b = c2b.waitType('joined');
      const pV2b = c2b.waitVoice((v) => idsOf(v).length === 1 && idsOf(v)[0] === p1, '重连后同步语音表');
      c2b.send({ type: 'resume', roomId, playerId: p2, token: j2.token });
      const j2b = await pJ2b;
      assert.strictEqual(j2b.playerId, p2, '重连应回到原座位');
      await pV2b;

      const pRejoin = c1.waitVoice((v) => idsOf(v).includes(p2), '重连后重新加入语音');
      c2b.send({ type: 'voice_join', muted: true });
      await pRejoin;
      console.log('[ok] 断线清理语音成员、resume 后重新加入语音正常');
      opened.push(c2b);
      c2b.__resumed = true;
    }

    // ---------- 被踢：语音成员被移除、被踢者不再收到信令 ----------
    {
      const c2b = opened[opened.length - 1];
      const pKicked = c2b.waitType('kicked');
      const pVoiceAfterKick = c1.waitVoice((v) => idsOf(v).length === 1 && idsOf(v)[0] === p1, '被踢后语音表仅剩 p1');
      const before2 = c2b.msgs.filter((m) => m.type === 'rtc_signal').length;
      c1.send({ type: 'kick', playerId: p2 });
      await Promise.all([pKicked, pVoiceAfterKick]);
      c1.send({ type: 'rtc_signal', to: p2, data: { candidate: null } });
      await sleep(150);
      assert.strictEqual(c2b.msgs.filter((m) => m.type === 'rtc_signal').length, before2, '被踢者不应再收到信令');
      console.log('[ok] 被踢玩家的语音成员身份与信令被清理');
    }

    // ---------- 跨房间隔离 ----------
    {
      const c4 = await newClient(tokens.p4);
      const pJ4 = c4.waitType('joined');
      c4.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
      const j4 = await pJ4;
      const p4 = j4.playerId;
      await c4.waitVoice((v) => v.length === 0, '隔壁房初始语音表');
      const p4Join = c4.waitVoice((v) => idsOf(v).length === 1 && idsOf(v)[0] === p4, '隔壁房 p4 加入语音');
      c4.send({ type: 'voice_join', muted: false });
      await p4Join;

      const s1 = c1.msgs.filter((m) => m.type === 'rtc_signal').length;
      const s4 = c4.msgs.filter((m) => m.type === 'rtc_signal').length;
      c1.send({ type: 'rtc_signal', to: p4, data: { candidate: { candidate: 'cross' } } });
      c4.send({ type: 'rtc_signal', to: p1, data: { candidate: { candidate: 'cross' } } });
      await sleep(180);
      assert.strictEqual(c1.msgs.filter((m) => m.type === 'rtc_signal').length, s1, '不应向其他房间玩家转发信令');
      assert.strictEqual(c4.msgs.filter((m) => m.type === 'rtc_signal').length, s4, '其他房间玩家不应能把信令发进本房');
      assert.deepStrictEqual(idsOf(c1.voice), [p1], '隔壁房开语音不应影响本房成员表');
      c4.close();
      console.log('[ok] 跨房间语音与信令隔离正常');
    }

    // ---------- 离房后语音清理 + 房间回收 ----------
    {
      const pLeaveV = c1.waitVoice((v) => idsOf(v).length === 0, '最后一人离开语音表清空');
      c1.send({ type: 'voice_leave' });
      await pLeaveV;
      const pLeft = c3.waitType('left');
      c3.send({ type: 'leave' });
      await pLeft;
      for (let t = 0; t < 100 && !(c1.state && c1.state.players.length === 1); t++) await sleep(20);
      assert.strictEqual(c1.state.players.length, 1, 'c3 离开后房间应只剩房主');
      c1.send({ type: 'leave' });
      await sleep(150);
      const cZ = await newClient(tokens.p4);
      const pZ = cZ.waitType('error');
      cZ.send({ type: 'join', roomId });
      assert.ok(/不存在/.test((await pZ).message), '空房间应被销毁');
      console.log('[ok] 离房清理与空房间回收正常');
    }

    console.log('\n语音信令测试全部通过 ✓');
  } finally {
    opened.forEach((c) => c.close());
    server.kill();
    await sleep(120);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('\n测试失败:', err);
  process.exit(1);
});
