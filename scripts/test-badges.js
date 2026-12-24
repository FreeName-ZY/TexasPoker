'use strict';

/**
 * 徽章 + 座位位置测试
 *  - lib/badges：仅累计 >=20 手的有资格角色参与评选；五枚徽章在全体有资格者中评选（与房间内玩家无关）；
 *    入池率（最高/最低）、大底池输最多、翻前领先未收池率最高、胜率最高；优先级、每人一枚顺延、大底池严格大于 1 个买入
 *  - Room：2–9 人位置命名（庄位/小盲/大盲/CO/HJ/LJ/MP/UTG/UTG+1）、单挑庄位兼小盲、
 *    旁观者不显示、庄家轮转
 *  - 服务器：进入房间时从历史 JSONL 计算徽章；每手结束落盘后自动刷新
 * 用法: node scripts/test-badges.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');
const { Room } = require('../lib/room');
const { assignBadges, computeStats, computeWinners, MIN_HANDS, inferBuyIn } = require('../lib/badges');
const { createPokerServer } = require('../server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 合成牌局记录 ---------------- */
function mkRec(deck) {
  return Object.assign({
    sb: 10, bb: 20, startingChips: 1000, potTotal: 100, board: [], events: [],
    players: [],
  }, deck);
}
function mkPlayer(name, opts = {}) {
  return Object.assign({
    id: name + '-seat',
    name,
    startChips: 1000,
    endChips: 1000,
    net: 0,
    totalBet: 0,
    hole: null,
    folded: false,
    won: 0,
  }, opts);
}
function vpipEvent(name, action = 'call') {
  return { street: 'preflop', id: name + '-seat', name, action, amount: 20, text: '' };
}

function testStatsAndAssign() {
  assert.strictEqual(MIN_HANDS, 20);
  const N = MIN_HANDS;
  // 基础角色各 N(=20) 手：均达到佩戴资格，且各有一项指标第一
  const records = [];
  // 鱼王：N/N 入池，不赢
  for (let i = 0; i < N; i++) {
    records.push(mkRec({
      players: [mkPlayer('鱼王')],
      events: [vpipEvent('鱼王', i % 2 ? 'raise' : 'call')],
    }));
  }
  // 石头：0/N 入池
  for (let i = 0; i < N; i++) {
    records.push(mkRec({ players: [mkPlayer('石头')], events: [] }));
  }
  // 鸡王：共 N 手，其中 1 手大底池严格超过 1000：总池 1500，净亏 700；
  // 另 1 手总池刚好等于 1000 的亏损不应计入大底池
  records.push(mkRec({
    potTotal: 1500,
    players: [mkPlayer('鸡王', { net: -700, totalBet: 700, folded: true })],
    events: [vpipEvent('鸡王', 'call')],
  }));
  records.push(mkRec({
    potTotal: 1000, // 等于 1 个买入：不算大底池
    players: [mkPlayer('鸡王', { net: -500, totalBet: 500, folded: true })],
    events: [],
  }));
  for (let i = 0; i < N - 2; i++) records.push(mkRec({ players: [mkPlayer('鸡王')], events: [] }));
  // 河怪：共 N 手，其中一手翻前 AA 领先对手 KQs、进入翻牌后没收到池（对手河牌同花反超）；
  // 其余未参与摊牌或未摊牌 → 翻前领先未收池率 1/1 = 100% → 翻后的蛆
  const boardTurn = ['2h', '7h', '9c', 'Js', '4h'];
  records.push(mkRec({
    board: boardTurn,
    potTotal: 200,
    players: [
      mkPlayer('河怪', { hole: ['Ac', 'Ad'], net: -100, totalBet: 100, endChips: 900 }),
      mkPlayer('对手', { hole: ['Kh', 'Qh'], won: 200, net: 100, totalBet: 100, endChips: 1100 }),
    ],
    events: [vpipEvent('河怪', 'raise'), { street: 'preflop', id: '对手-seat', name: '对手', action: 'call', amount: 40 }],
  }));
  for (let i = 0; i < N - 1; i++) records.push(mkRec({ players: [mkPlayer('河怪')], events: [] }));
  // 赢家：N 手中 12 手获胜 → 胜率 60%
  for (let i = 0; i < N; i++) {
    records.push(mkRec({
      players: [mkPlayer('赢家', { won: i < 12 ? 100 : 0, net: i < 12 ? 50 : -50 })],
      events: i < 12 ? [vpipEvent('赢家', 'call')] : [],
    }));
  }
  // 中庸：有资格（20 手）但没有任何一项第一（50% 入池、25% 胜率、无大底池亏损、无河牌被反超）
  for (let i = 0; i < N; i++) {
    records.push(mkRec({
      players: [mkPlayer('中庸', { won: i < 5 ? 100 : 0, net: i < 5 ? 40 : -10 })],
      events: i < 10 ? [vpipEvent('中庸', 'call')] : [],
    }));
  }

  const stats = computeStats(records);
  assert.strictEqual(stats.get('鱼王').vpipRate, 1);
  assert.strictEqual(stats.get('石头').vpipRate, 0);
  assert.strictEqual(stats.get('鸡王').bigPotLost, 700, '等于 1 个买入的底池不应计入大底池');
  assert.strictEqual(stats.get('河怪').preflopLeadHands, 1);
  assert.strictEqual(stats.get('河怪').preflopLeadLostHands, 1);
  assert.strictEqual(stats.get('河怪').preflopLeadLostRate, 1);
  assert.strictEqual(stats.get('河怪').riverAhead, 1);
  assert.strictEqual(stats.get('河怪').riverOvertaken, 1);
  assert.strictEqual(stats.get('河怪').riverOvertakenRate, 1);
  assert.strictEqual(stats.get('赢家').winRate, 0.6);
  assert.strictEqual(stats.get('鱼王').hands, N);
  assert.strictEqual(stats.get('中庸').hands, N);

  // 得主从全体有资格者（数据库角色）中评选
  const players = ['中庸', '赢家', '河怪', '鸡王', '石头', '鱼王'].map((n) => ({ id: 'id-' + n, name: n }));
  const badges = assignBadges(records, players);
  assert.strictEqual(badges['id-鱼王'].key, 'fish');
  assert.strictEqual(badges['id-石头'].key, 'rock');
  assert.strictEqual(badges['id-鸡王'].key, 'chicken');
  assert.strictEqual(badges['id-河怪'].key, 'riverfish');
  assert.strictEqual(badges['id-赢家'].key, 'bracelet');
  assert.strictEqual(badges['id-中庸'], undefined, '有资格但未拿到任何第一的角色不佩戴徽章');
  assert.strictEqual(badges['id-鱼王'].label, '鲇鱼王');
  assert.strictEqual(badges['id-石头'].label, '稳如老狗');
  assert.strictEqual(badges['id-鸡王'].label, '鸡王');
  assert.strictEqual(badges['id-河怪'].label, '翻后的蛆');
  assert.ok(/翻前领先未收池率/.test(badges['id-河怪'].desc) && /1\/1/.test(badges['id-河怪'].desc), '徽章说明应为翻前领先未收池率数值: ' + badges['id-河怪'].desc);
  assert.strictEqual(badges['id-赢家'].label, '金手链');

  // 关键：评选看全体有资格者，而不是房间里的人——房间里只有「中庸」时也不会拿到任何徽章；
  // 房间里没有其他得主时，「石头」仍然凭全局入池率最低拿稳如老狗
  assert.deepStrictEqual(assignBadges(records, [{ id: 'solo', name: '中庸' }]), {}, '不是从牌局中的人去计算数据');
  const onlyRock = assignBadges(records, [{ id: 'solo', name: '中庸' }, { id: 's', name: '石头' }]);
  assert.strictEqual(onlyRock.s.key, 'rock');
  assert.strictEqual(onlyRock.solo, undefined);
  // 同一批得主不受房间座位顺序影响
  const reversed = assignBadges(records, [{ id: '1', name: '鱼王' }]);
  assert.strictEqual(reversed['1'].key, 'fish');

  // 资格门槛：19 手即使 100% 入池/全胜也没有资格；补到第 20 手才可参与评选
  const nineteen = [];
  for (let i = 0; i < MIN_HANDS - 1; i++) {
    nineteen.push(mkRec({
      players: [mkPlayer('新手', { won: 100, net: 50 })],
      events: [vpipEvent('新手', 'call')],
    }));
  }
  assert.strictEqual(computeWinners(nineteen).size, 0, '不足 20 手不参与评选');
  assert.deepStrictEqual(assignBadges(nineteen, [{ id: 'n', name: '新手' }]), {}, '不足 20 手不佩戴徽章');
  const twenty = nineteen.concat([mkRec({
    players: [mkPlayer('新手', { won: 100, net: 50 })],
    events: [vpipEvent('新手', 'call')],
  })]);
  const at20 = assignBadges(twenty, [{ id: 'n', name: '新手' }]);
  assert.strictEqual(at20.n.key, 'fish', '满 20 手且入池率 100% 可参与评选（按优先级先拿鲇鱼王）');

  // 优先级与顺延：全能同时是入池率最高(21/21) / 胜率最高(20/21) / 大底池输最多(2000) →
  // 只显示最靠前的鲇鱼王，其余徽章顺延给还没佩戴的有资格者
  const records2 = records.concat([mkRec({
    potTotal: 5000,
    players: [
      mkPlayer('全能', { net: -2000, totalBet: 2000, won: 0, endChips: 3000 }),
      mkPlayer('鱼王', { net: 2000, won: 3000, totalBet: 0, endChips: 3000 }),
    ],
    events: [vpipEvent('全能', 'raise')],
  })]);
  // 让全能凑满 21 手且手手入池（含上面的大底池亏损手）：其余 20 手全部获胜
  for (let i = 0; i < 20; i++) {
    records2.push(mkRec({
      players: [mkPlayer('全能', { won: 100, net: 50, totalBet: 50 })],
      events: [vpipEvent('全能', 'call')],
    }));
  }
  const players2 = [{ id: 'all', name: '全能' }]
    .concat(players.map((p) => ({ id: 'x-' + p.id, name: p.name })));
  const badges2 = assignBadges(records2, players2);
  assert.strictEqual(badges2['all'].key, 'fish', '符合多枚时只显示优先级最高的鲇鱼王');
  assert.strictEqual(badges2['x-id-石头'].key, 'rock');
  assert.strictEqual(badges2['x-id-鸡王'].key, 'chicken', '全能已占鲇鱼王，鸡王顺延给大底池亏损次高的鸡王');
  assert.strictEqual(badges2['x-id-河怪'].key, 'riverfish');
  assert.strictEqual(badges2['x-id-赢家'].key, 'bracelet', '全能已佩戴鲇鱼王，金手链顺延给胜率次高的赢家');
  assert.strictEqual(badges2['x-id-鱼王'], undefined, '每人最多一枚，鱼王被全能挤掉后不重复佩戴');
  assert.strictEqual(badges2['x-id-中庸'], undefined, '有资格但未入选者不佩戴徽章');

  // 旧记录缺少 startingChips：用开局筹码中位数推断买入
  assert.strictEqual(inferBuyIn({ players: [{ startChips: 5000 }, { startChips: 5000 }, { startChips: 5000 }] }), 5000);
  assert.strictEqual(inferBuyIn({ startingChips: 2000 }), 2000);
  console.log('[ok] 徽章统计与评选：全体有资格者（≥20 手）中评选 / 五类指标（翻后的蛆=翻前领先未收池率最高） / 优先级顺延 / 大底池严格超过 1 个买入 / 20 手门槛');
}

/* ---------------- Room：位置命名 ---------------- */
function newRoomWith(n, opts = {}) {
  const room = new Room('TEST', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
  const ps = [];
  for (let i = 0; i < n; i++) ps.push(room.addPlayer('P' + i, i === 0).player);
  if (opts.broke) ps[ps.length - 1].chips = 0;
  room.startHand();
  return { room, ps };
}
function posMap(room) {
  const s = room.getState(room.players[0].id);
  const out = {};
  for (const p of s.players) out[p.name] = p.position ? p.position.label : null;
  return out;
}

function testPositions() {
  // 2 人单挑：庄家同时是小盲，另一位大盲
  let { room } = newRoomWith(2);
  let m = posMap(room);
  assert.strictEqual(m.P0, '庄位/小盲');
  assert.strictEqual(m.P1, '大盲');

  // 3 人：庄位 / 小盲 / 大盲
  ({ room } = newRoomWith(3));
  m = posMap(room);
  assert.deepStrictEqual(Object.values(m).sort(), ['大盲', '小盲', '庄位'].sort());

  // 4 人：庄位 / 小盲 / 大盲 / CO位
  ({ room } = newRoomWith(4));
  m = posMap(room);
  assert.strictEqual(m.P0, '庄位');
  assert.strictEqual(m.P1, '小盲');
  assert.strictEqual(m.P2, '大盲');
  assert.strictEqual(m.P3, 'CO位');

  // 6 人：UTG / HJ / CO
  ({ room } = newRoomWith(6));
  m = posMap(room);
  assert.strictEqual(m.P3, 'UTG位');
  assert.strictEqual(m.P4, 'HJ位');
  assert.strictEqual(m.P5, 'CO位');

  // 9 人：UTG / UTG+1 / MP / LJ / HJ / CO + 庄位 / 小盲 / 大盲
  ({ room } = newRoomWith(9));
  m = posMap(room);
  const expect9 = {
    P0: '庄位', P1: '小盲', P2: '大盲',
    P3: 'UTG位', P4: 'UTG+1位', P5: 'MP位', P6: 'LJ位', P7: 'HJ位', P8: 'CO位',
  };
  for (const k of Object.keys(expect9)) assert.strictEqual(m[k], expect9[k], k + ' 位置应为 ' + expect9[k] + '，实际 ' + m[k]);
  assert.strictEqual(m.P4, 'UTG+1位');
  assert.strictEqual(Object.keys(room.getState('x').players[0].position).length, 2);

  // 旁观者（筹码为 0 未参与本手）不显示位置
  const r4 = new Room('TEST', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
  const a = r4.addPlayer('A', true).player;
  const b = r4.addPlayer('B').player;
  const c = r4.addPlayer('C').player;
  c.chips = 0;
  r4.startHand();
  const s4 = r4.getState(a.id);
  const cState = s4.players.find((p) => p.id === c.id);
  assert.strictEqual(cState.position, null, '筹码为 0 旁观玩家不显示位置');
  assert.ok(s4.players.find((p) => p.id === a.id).position);
  assert.ok(s4.players.find((p) => p.id === b.id).position);

  // 等待阶段（未开局）不显示位置
  const rw = new Room('TEST', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
  const wa = rw.addPlayer('A', true).player;
  rw.addPlayer('B');
  assert.strictEqual(rw.getState(wa.id).players[0].position, null);

  // 庄家轮转：上一手结束后按钮移到下一位参与玩家，位置随之旋转
  const { room: r9 } = newRoomWith(9);
  const prevBtn = r9.buttonId;
  const prevSb = r9.getState(r9.players[0].id).players.find((p) => p.position && p.position.label === '小盲').id;
  r9.phase = 'handEnd';
  r9.startHand();
  assert.notStrictEqual(r9.buttonId, prevBtn, '下一手庄家应轮转到下一位');
  const nextSb = r9.getState(r9.players[0].id).players.find((p) => p.position && p.position.label === '小盲').id;
  assert.notStrictEqual(nextSb, prevSb, '小盲位随庄家轮转');
  const newBtnState = r9.getState(r9.players[0].id).players.find((p) => p.id === r9.buttonId);
  assert.strictEqual(newBtnState.position.label, '庄位');

  // 徽章从 getState 下发
  r9.setBadges({ [r9.buttonId]: { key: 'fish', label: '鲇鱼王', title: '入池率最高', desc: '入池率 100.0%（5/5 手）' } });
  const bstate = r9.getState(r9.players[0].id).players.find((p) => p.id === r9.buttonId);
  assert.strictEqual(bstate.badge.key, 'fish');
  assert.strictEqual(bstate.badge.label, '鲇鱼王');
  console.log('[ok] Room 位置：2/3/4/6/9 人桌命名、单挑庄位兼小盲、旁观者隐藏、庄家轮转、徽章下发');
}

/* ---------------- 服务器：数据库徽章刷新 ---------------- */
class Client {
  constructor(port) {
    this.msgs = [];
    this.waiters = [];
    this.state = null;
    this.joined = null;
    this.ws = new WebSocket('ws://127.0.0.1:' + port);
    this.ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (_) { return; }
      if (m.type === 'state') this.state = m.state;
      if (m.type === 'joined') { this.joined = m; this.state = m.state; }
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
  waitFor(pred, label, timeout = 8000) {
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
  /** 先检查当前已收到的 state，再等待后续满足条件的状态（避免动作后状态先到导致错过） */
  waitState(pred, label, timeout = 8000) {
    if (this.state && pred(this.state)) return Promise.resolve(this.state);
    return this.waitFor((m) => m.type === 'state' && pred(m.state), label, timeout).then((m) => m.state);
  }
  close() { try { this.ws.close(); } catch (_) { /* ignore */ } }
}

async function registerAndLogin(port, name, username, password = 'pass1234') {
  const r1 = await (await fetch('http://127.0.0.1:' + port + '/api/accounts/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, name }),
  })).json();
  assert.ok(r1.ok && r1.account && r1.account.status === 'approved', '本机注册应自动通过: ' + JSON.stringify(r1));
  const r2 = await (await fetch('http://127.0.0.1:' + port + '/api/accounts/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })).json();
  assert.ok(r2.ok && r2.token, '登录失败: ' + JSON.stringify(r2));
  return r2.token;
}

async function testServerBadges() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-badges-'));
  const histDir = path.join(dataDir, 'history');
  fs.mkdirSync(histDir, { recursive: true });
  const port = 5600 + Math.floor(Math.random() * 250);
  const server = createPokerServer({ dataDir });
  await server.listen(port);
  try {
    const tokenA = await registerAndLogin(port, '房主A', 'hb_' + Date.now().toString(36).slice(-8));
    const tokenB = await registerAndLogin(port, '玩家B', 'gb_' + Date.now().toString(36).slice(-8));

    // 数据库里先写 19 手「房主A」主动入池的记录（不足 20 手，不应有徽章）
    const histFile = path.join(histDir, 'seed-session.jsonl');
    const seed = [];
    for (let i = 0; i < 19; i++) {
      seed.push(mkRec({
        sessionId: 'seed-session',
        players: [mkPlayer('房主A', { id: 'seed-a', startChips: 1000, endChips: 1000, net: 0, totalBet: 20 })],
        events: [{ street: 'preflop', id: 'seed-a', name: '房主A', action: 'call', amount: 20, text: '' }],
      }));
    }
    fs.writeFileSync(histFile, seed.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const a = new Client(port);
    await a.open();
    a.send({ type: 'auth', token: tokenA });
    await a.waitType('auth_ok');
    a.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
    const joinedA = await a.waitType('joined');
    const roomId = joinedA.roomId;
    assert.strictEqual(joinedA.state.players[0].badge, null, '不足 20 手时不应有徽章');
    assert.strictEqual(joinedA.state.players[0].position, null, '等待阶段不显示位置');

    // 再给房主A补 1 手（变成 20 手，达到佩戴资格），然后玩家B进入房间 → 进入时刷新数据库徽章
    seed.push(mkRec({
      sessionId: 'seed-session',
      players: [mkPlayer('房主A', { id: 'seed-a', startChips: 1000, endChips: 1100, net: 100, totalBet: 50, won: 150 })],
      events: [{ street: 'preflop', id: 'seed-a', name: '房主A', action: 'raise', amount: 50, text: '' }],
    }));
    fs.writeFileSync(histFile, seed.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const b = new Client(port);
    await b.open();
    b.send({ type: 'auth', token: tokenB });
    await b.waitType('auth_ok');
    b.send({ type: 'join', roomId });
    const joinedB = await b.waitType('joined');
    const aState = joinedB.state.players.find((p) => p.name === '房主A');
    assert.ok(aState.badge, '有人进入房间时应刷新数据库徽章');
    assert.strictEqual(aState.badge.key, 'fish', '20/20 入池的房主A应佩戴鲇鱼王，实际 ' + JSON.stringify(aState.badge));
    assert.ok(/20\/20/.test(aState.badge.desc), '徽章说明应含统计数值: ' + aState.badge.desc);
    assert.strictEqual(joinedB.state.players.find((p) => p.name === '玩家B').badge, null, '样本不足（1 手未参与）的玩家不佩戴徽章');

    // 开局：位置下发
    a.send({ type: 'start' });
    const stStarted = await a.waitState((s) => s.phase === 'preflop', 'preflop');
    const posA = stStarted.players.find((p) => p.name === '房主A').position;
    const posB = stStarted.players.find((p) => p.name === '玩家B').position;
    assert.ok(posA && posB, '开局后应有位置');
    assert.strictEqual(posA.label, '庄位/小盲');
    assert.strictEqual(posB.label, '大盲');

    // 打一手：房主A（庄/小盲）全下、玩家B跟注全下 → 摊牌结束；
    // 本手落盘后徽章重新统计：房主A 参与第 21 手且主动入池（21/21）→ 仍为鲇鱼王；玩家B 只有 1 手不参与
    const turn = await a.waitState((s) => s.phase === 'preflop' && s.you && s.you.myTurn, '房主A行动');
    assert.ok(turn.you.maxRaiseTo >= 1000, '全下额度异常');
    a.send({ type: 'action', action: 'raise', amount: turn.you.maxRaiseTo });
    const bTurn = await b.waitState((s) => s.phase === 'preflop' && s.you && s.you.myTurn, '玩家B行动');
    const callAmt = bTurn.you.toCall;
    b.send({ type: 'action', action: 'call', amount: callAmt });
    const ended = await a.waitState((s) => s.phase === 'handEnd', '本手结束', 10000);
    assert.strictEqual(ended.players.find((p) => p.name === '房主A').position.label, '庄位/小盲', '结算后仍显示本手位置');

    // 等待落盘 + 刷新的广播（appendFile 异步完成后 refreshRoomBadges 会再广播一次）
    let updated;
    try {
      updated = await a.waitState((s) => s.phase === 'handEnd' && (() => {
        const p = s.players.find((x) => x.name === '房主A');
        return p && p.badge && p.badge.key === 'fish' && /21\/21/.test(p.badge.desc || '');
      })(), '结算后徽章刷新', 8000);
    } catch (_) {
      const cur = a.state && a.state.players.find((p) => p.name === '房主A');
      throw new Error('结算后徽章未刷新，当前: ' + JSON.stringify(cur && cur.badge));
    }
    assert.strictEqual(updated.players.find((p) => p.name === '房主A').badge.key, 'fish');

    // 历史记录已带上 startingChips（大底池判定字段）
    const files = fs.readdirSync(histDir).filter((f) => f.endsWith('.jsonl'));
    assert.ok(files.length >= 2, '应生成新的场次历史文件');
    const newFile = files.find((f) => f !== 'seed-session.jsonl');
    const lines = fs.readFileSync(path.join(histDir, newFile), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0].startingChips, 1000, '手牌记录应写入 startingChips（1 个买入积分）');

    a.close();
    b.close();
    await sleep(100);
    console.log('[ok] 服务器：进入房间/每手结束落盘后自动刷新徽章；开局下发位置；记录含 startingChips');
  } finally {
    await server.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

(async () => {
  testStatsAndAssign();
  testPositions();
  await testServerBadges();
  console.log('\n徽章与位置测试全部通过 ✓');
})().catch((err) => {
  console.error('\n徽章与位置测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
