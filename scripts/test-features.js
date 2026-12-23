'use strict';

/**
 * 功能测试：牌局历史记录 + 房主踢人
 *  - Room 级：已弃牌玩家局中离开，筹码守恒、记录完整、底牌不泄露
 *  - 服务器级：/api/history 接口、踢离线/在线玩家、权限校验、落盘 JSONL
 * 用法: node scripts/test-features.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');
const { createPokerServer } = require('../server');
const { Room } = require('../lib/room');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- Room 级测试 ---------------- */
function testRoomLeaveAfterFold() {
  const room = new Room('TEST', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
  const a = room.addPlayer('甲', true).player;
  const b = room.addPlayer('乙').player;
  const c = room.addPlayer('丙').player;
  const total = 3000;
  room.startHand();

  // 当前行动者弃牌后立刻离开房间
  const actor = room.getPlayer(room.actorId);
  assert.ok(actor, '应有行动者');
  const rFold = room.act(actor.id, 'fold');
  assert.ok(rFold && !rFold.error, '弃牌应成功: ' + JSON.stringify(rFold));
  room.leave(actor.id);
  assert.ok(room.players.includes(actor), '局中离开的已弃牌玩家应保留到本手结算');
  const leaverChips = actor.chips;

  // 剩余两人跟注/过牌到摊牌
  let guard = 0;
  while (room.isStreet()) {
    const p = room.getPlayer(room.actorId);
    assert.ok(p && p.id !== actor.id, '离开者不应再行动');
    const toCall = room.currentBet - p.bet;
    const r = room.act(p.id, toCall > 0 ? 'call' : 'check');
    assert.ok(r && !r.error, '行动失败: ' + JSON.stringify(r));
    if (++guard > 60) throw new Error('手牌未在合理步数内结束');
  }
  assert.strictEqual(room.phase, 'handEnd');
  assert.strictEqual(room.players.includes(actor), false, '结算后应移除离开者');

  const sum = room.players.reduce((s, p) => s + p.chips, 0) + leaverChips;
  assert.strictEqual(sum, total, '筹码应守恒（离开者 ' + leaverChips + ' + 桌上 ' + room.players.reduce((s, p) => s + p.chips, 0) + ' ≠ ' + total + '）');

  assert.strictEqual(room.history.length, 1, '应生成 1 条手牌记录');
  const rec = room.history[0];
  assert.strictEqual(rec.handNo, 1);
  assert.strictEqual(rec.roomId, 'TEST');
  assert.strictEqual(rec.showdown, true, '剩余两人应摊牌');
  assert.strictEqual(rec.players.length, 3, '记录应包含 3 名参与者');
  assert.strictEqual(rec.board.length, 5, '摊牌公共牌应为 5 张');
  assert.ok(rec.events.length >= 5, '应记录盲注与各轮行动，实际 ' + rec.events.length);
  assert.strictEqual(rec.events[0].action, 'blind', '第一个事件应为下盲注');

  const leaver = rec.players.find((p) => p.id === actor.id);
  assert.strictEqual(leaver.folded, true);
  assert.strictEqual(leaver.hole, null, '已弃牌玩家底牌不应写入记录');
  assert.strictEqual(leaver.net, leaver.totalBet ? -leaver.totalBet : 0, '弃牌者亏损应等于其投入');

  const alive = rec.players.filter((p) => p.id !== actor.id);
  alive.forEach((p) => assert.ok(p.hole && p.hole.length === 2, '摊牌者底牌应记录'));
  assert.strictEqual(rec.players.reduce((s, p) => s + p.net, 0), 0, '盈亏之和应为 0');
  assert.strictEqual(rec.potTotal, rec.players.reduce((s, p) => s + p.totalBet, 0), '总底池应等于总投入');
  assert.strictEqual(rec.winners.reduce((s, w) => s + w.amount, 0), rec.potTotal, '赢家所得应等于总底池');
  void a; void b; void c;
  console.log('[ok] Room：局中离开已弃牌玩家筹码守恒，手牌记录完整且不泄露弃牌者底牌');
}

/* ---------------- 服务器级测试 ---------------- */
class Client {
  constructor(port) {
    this.msgs = [];
    this.waiters = [];
    this.state = null;
    this.ws = new WebSocket('ws://127.0.0.1:' + port);
    this.ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      if (m.type === 'state') this.state = m.state;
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
    return new Promise((res, rej) => {
      if (this.ws.readyState === 1) return res();
      this.ws.once('open', res);
      this.ws.once('error', rej);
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
  nextState(extra, timeout) {
    return this.waitFor((m) => m.type === 'state' && (!extra || extra(m.state)), 'state', timeout);
  }
  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

async function playRaiseOrCheckHand(clients) {
  let guard = 0;
  while (guard++ < 100) {
    if (clients.every((c) => c.state && c.state.phase === 'handEnd')) return;
    const c = clients.find((x) => x.state && x.state.phase !== 'handEnd' && x.state.you && x.state.you.myTurn);
    if (!c) { await sleep(10); continue; }
    const actorId = c.state.actorId;
    const phase = c.state.phase;
    const boardLen = c.state.board.length;
    const action = c.state.you.toCall > 0 ? 'call' : 'check';
    const pState = c.waitFor(
      (m) => m.type === 'state' && (
        m.state.phase === 'handEnd' || m.state.actorId !== actorId ||
        m.state.board.length !== boardLen || m.state.phase !== phase
      ), 'action-state', 4000
    );
    c.send({ type: 'action', action });
    await pState;
    await sleep(15);
  }
  throw new Error('手牌未在合理步数内结束');
}

async function testServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-feat-'));
  const app = createPokerServer({ dataDir });
  const info = await app.listen(0);
  const port = info.port;
  const base = 'http://127.0.0.1:' + port;
  const opened = [];

  try {
    const api = async (pathname, body) => {
      const r = await fetch(base + pathname, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
      });
      return r.json().catch(() => ({}));
    };
    const makeToken = async (username, name) => {
      const reg = await api('/api/accounts/register', { username, password: 'pass1234', name });
      assert.ok(reg.ok, '账号申请失败: ' + JSON.stringify(reg));
      const login = await api('/api/accounts/login', { username, password: 'pass1234' });
      assert.ok(login.token, '登录失败: ' + JSON.stringify(login));
      return login.token;
    };
    const tHost = await makeToken('host1', '房主');
    const tB = await makeToken('player_b', '离线玩家');
    const tC = await makeToken('player_c', '在线玩家');
    const mk = async (token) => {
      const c = new Client(port); await c.open(); opened.push(c);
      if (token) {
        const pAuth = c.waitType('auth_ok');
        c.send({ type: 'auth', token });
        await pAuth;
      }
      return c;
    };
    const host = await mk(tHost);
    const pHost = host.waitType('joined');
    host.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
    const jHost = await pHost;
    const roomId = jHost.roomId;

    // 未登录的连接不能建房/加入，也不显示任何底牌
    const b = await mk(tB);
    const pB = b.waitType('joined');
    b.send({ type: 'join', roomId });
    const jB = await pB;

    const c = await mk(tC);
    const pC = c.waitType('joined');
    c.send({ type: 'join', roomId });
    const jC = await pC;

    await host.nextState((s) => s.players.length === 3);

    // 权限：非房主 / 自己 都不能踢
    {
      const pErr = b.waitFor((m) => m.type === 'error' && /房主/.test(m.message), 'kick 权限');
      b.send({ type: 'kick', playerId: jHost.playerId });
      await pErr;
      const pSelf = host.waitFor((m) => m.type === 'error' && /自己/.test(m.message), 'kick self');
      host.send({ type: 'kick', playerId: jHost.playerId });
      await pSelf;
    }
    console.log('[ok] 踢人权限校验：非房主 / 不能移出自己');

    // B 离线后仍占座；房主可踢出
    b.close();
    await host.nextState((s) => s.players.some((p) => p.id === jB.playerId && p.connected === false));
    {
      const pGone = host.nextState((s) => s.players.length === 2 && !s.players.some((p) => p.id === jB.playerId), 4000);
      host.send({ type: 'kick', playerId: jB.playerId });
      await pGone;
    }
    console.log('[ok] 房主可移出离线玩家，离线座位已清理');

    // 剩余房主与 C 打完一手（只用跟注/过牌，必到摊牌）
    const pStart = Promise.all([host, c].map((x) => x.nextState((s) => s.phase === 'preflop')));
    host.send({ type: 'start' });
    await pStart;
    await playRaiseOrCheckHand([host, c]);
    await sleep(60);

    // 历史 API：当前房间（内存实时）
    const roomHist = await (await fetch(base + '/api/history/room/' + roomId)).json();
    assert.strictEqual(roomHist.live, true, '房间进行中应返回 live 场次');
    assert.strictEqual(roomHist.records.length, 1, '应记录 1 手牌');
    const rec = roomHist.records[0];
    assert.strictEqual(rec.showdown, true);
    assert.strictEqual(rec.players.length, 2);
    assert.ok(rec.players.every((p) => p.hole && p.hole.length === 2), '摊牌双方底牌应入档');
    assert.ok(rec.events.some((e) => e.action === 'blind'), '应有盲注事件');
    assert.ok(rec.events.some((e) => e.street === 'river' || e.street === 'showdown'), '应到河牌/摊牌');
    assert.strictEqual(rec.players.reduce((s, p) => s + p.net, 0), 0, '盈亏之和为 0');
    assert.strictEqual(rec.winners.reduce((s, w) => s + w.amount, 0), rec.potTotal, '赢家所得 = 总底池');
    console.log('[ok] /api/history/room 返回完整手牌记录（底牌、公共牌、行动、盈亏）');

    // 等待落盘后校验 sessions / session 接口与 JSONL 文件
    let sessions = [];
    for (let i = 0; i < 30; i++) {
      const d = await (await fetch(base + '/api/history/sessions')).json();
      sessions = d.sessions || [];
      if (sessions.some((s) => s.sessionId === roomHist.sessionId && s.hands >= 1)) break;
      await sleep(50);
    }
    const ses = sessions.find((s) => s.sessionId === roomHist.sessionId);
    assert.ok(ses, 'sessions 应包含当前场次');
    assert.strictEqual(ses.roomId, roomId);
    assert.ok(ses.hands >= 1);

    const file = path.join(dataDir, 'history', roomHist.sessionId + '.jsonl');
    assert.ok(fs.existsSync(file), '应写入 JSONL 文件: ' + file);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 1, '文件应恰好 1 行');
    assert.strictEqual(JSON.parse(lines[0]).handNo, 1);

    const sessData = await (await fetch(base + '/api/history/session/' + encodeURIComponent(roomHist.sessionId))).json();
    assert.strictEqual(sessData.records.length, 1, '按场次读取应返回 1 手牌');
    assert.strictEqual(sessData.records[0].handNo, 1);
    console.log('[ok] 牌局历史已落盘 JSONL，sessions / session 接口正常');

    // 历史接口只允许房主本机访问：带代理头或公网域名的请求应返回 403
    {
      const httpMod = require('http');
      const statusWithHeaders = (headers) => new Promise((resolve, reject) => {
        const req = httpMod.get({ host: '127.0.0.1', port, path: '/api/history/sessions', headers }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
      });
      assert.strictEqual(await statusWithHeaders({}), 200, '本机直连应可访问历史');
      assert.strictEqual(await statusWithHeaders({ 'x-forwarded-for': '203.0.113.9' }), 403, '经代理转发的历史请求应被拒绝');
      assert.strictEqual(await statusWithHeaders({ Host: 'demo.lhr.life' }), 403, '经公网域名访问历史应被拒绝');
      assert.strictEqual(await statusWithHeaders({ 'cf-connecting-ip': '203.0.113.9' }), 403, '经 Cloudflare 隧道的历史请求应被拒绝');
      assert.strictEqual(await (await fetch(base + '/api/history/sessions')).status, 200, '本机 fetch 仍可访问历史接口');
      console.log('[ok] 历史接口仅房主本机可访问（公网代理/域名/Cloudflare 请求返回 403）');
    }

    // 在线玩家被踢：收到 kicked 通知，房主状态移除该玩家
    {
      const pKicked = c.waitType('kicked', null, 3000);
      const pGone = host.nextState((s) => s.players.length === 1 && !s.players.some((p) => p.id === jC.playerId), 4000);
      host.send({ type: 'kick', playerId: jC.playerId });
      const k = await pKicked;
      assert.ok(/移出/.test(k.message), '被踢玩家应收到移出提示');
      await pGone;
    }
    console.log('[ok] 房主可移出在线玩家，对方会收到被移出通知');
  } finally {
    opened.forEach((x) => x.close());
    await app.close();
    await sleep(100);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

(async () => {
  testRoomLeaveAfterFold();
  await testServer();
  console.log('\n牌局历史 + 踢人 功能测试通过 ✓');
})().catch((err) => {
  console.error('\n功能测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
