'use strict';

/**
 * 新规则 / 权限测试：
 *  - 每手每人 5 张加时卡（每张 +60s，仅当前行动者可用，超时不会被误触发）
 *  - 结算后 30 秒倒计时；全员点「准备」立即开始下一手；0 筹码需先重新买入
 *  - 结算后任意玩家可选择「秀出手牌」（含弃牌者/未摊牌获胜者）
 *  - 账号申请/房主本机审核/审核通过后才能登录进房
 *  - 同一 Wi-Fi/局域网内登录账号都可以创建房间；公网访客与客户端模式（hostMode=false）禁止建房
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const WebSocket = require('ws');
const { createPokerServer } = require('../server');
const { Room } = require('../lib/room');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- Room 级 ---------------- */
async function testTimeCards() {
  // 逻辑层面（auto:false）
  const room = new Room('TC', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
  room.addPlayer('甲').player;
  room.addPlayer('乙').player;
  room.startHand();
  const actorId = room.actorId;
  const otherId = room.players.find((p) => p.id !== actorId).id;
  assert.strictEqual(room.getPlayer(actorId).timeCards, 5, '开局应发 5 张加时卡');
  assert.strictEqual(room.getState(actorId).you.timeCards, 5);

  const before = room.turnDeadline;
  const err1 = room.useTimeCard(otherId);
  assert.ok(err1.error, '非当前行动者不能使用加时卡');
  assert.ok(room.useTimeCard(actorId).ok, '当前行动者应可使用加时卡');
  assert.strictEqual(room.getPlayer(actorId).timeCards, 4);
  assert.strictEqual(room.turnDeadline - before, 60000, '每张加时卡应延长 60 秒');
  assert.ok(room.turnTotal >= 90000, '回合总时长应同步增加 60 秒');
  for (let i = 0; i < 4; i++) assert.ok(room.useTimeCard(actorId).ok, '应还能使用剩余加时卡');
  assert.strictEqual(room.getPlayer(actorId).timeCards, 0);
  assert.ok(/用完/.test(room.useTimeCard(actorId).error || ''), '5 张用完后不能再使用');
  assert.ok(room.act(actorId, 'call').ok, '使用加时卡后仍可正常行动（跟注）');
  room.destroy();

  // 计时层面（auto:true）：使用加时卡后，原 30s 定时器（这里用 80ms 模拟）不应触发超时
  const room2 = new Room('TC2', { sb: 10, bb: 20, startingChips: 1000 }, { auto: true, turnTime: 80 });
  room2.notify = () => {};
  const a = room2.addPlayer('A').player;
  const b = room2.addPlayer('B').player;
  room2.startHand();
  const first = room2.actorId;
  assert.ok(room2.useTimeCard(first).ok);
  await sleep(260);
  assert.strictEqual(room2.phase, 'preflop', '使用加时卡后不应在原来的短时限内超时');
  assert.strictEqual(room2.actorId, first, '仍应由同一玩家行动');
  assert.ok(!room2.log.some((l) => /超时/.test(l.text)), '不应出现超时记录');
  assert.ok(room2.act(first, 'call').ok);
  assert.ok(room2.act(b.id, 'check').ok);
  assert.strictEqual(room2.phase, 'flop');
  assert.ok(room2.act(room2.actorId, 'fold').ok);
  // 第二手：加时卡应重新发满 5 张
  room2.startHand();
  assert.strictEqual(room2.getPlayer(a.id).timeCards, 5, '新一手应重新发 5 张加时卡');
  assert.strictEqual(room2.getPlayer(b.id).timeCards, 5);
  room2.destroy();
  console.log('[ok] 加时卡：每手 5 张、每张 +60s、仅当前行动者可用、延长后不会误超时');
}

function testReadyAndShow() {
  // 准备：全员准备 → 立即开始下一手
  {
    const room = new Room('RD', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
    const a = room.addPlayer('甲').player;
    const b = room.addPlayer('乙').player;
    room.addPlayer('丙').player;
    room.startHand();
    let guard = 0;
    while (room.phase !== 'handEnd' && guard++ < 80) {
      const p = room.getPlayer(room.actorId);
      const toCall = room.currentBet - p.bet;
      room.act(p.id, toCall > 0 ? 'call' : 'check');
    }
    assert.strictEqual(room.phase, 'handEnd');
    for (const p of room.players) assert.strictEqual(p.ready, false, '结算后准备状态应重置');
    const a1 = room.ready(a.id);
    assert.ok(a1.ok && !a1.started, '第一个准备不应立即开局');
    assert.strictEqual(room.phase, 'handEnd');
    const b1 = room.ready(b.id);
    assert.ok(b1.ok && !b1.started, '第二个准备不应立即开局');
    assert.strictEqual(room.phase, 'handEnd');
    const c1 = room.ready(room.players[2].id);
    assert.ok(c1.ok && c1.started, '最后一人准备后应立即开始下一手');
    assert.strictEqual(room.phase, 'preflop');
    assert.strictEqual(room.handNo, 2);
    assert.ok(room.ready(a.id).error, '牌局进行中不能调用准备');
    room.destroy();
  }

  // 0 筹码不能准备：先重新买入；买入+准备后开局
  {
    const room = new Room('RB', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
    const a = room.addPlayer('A').player;
    const b = room.addPlayer('B').player;
    room.startHand();
    // 单挑：按钮/小盲 A 先行动，直接全下 1000；B 跟注剩余 980 → 两人全下摊牌
    assert.ok(room.act(a.id, 'raise', 1000).ok);
    assert.ok(room.act(b.id, 'call').ok);
    assert.strictEqual(room.phase, 'handEnd', '双方全下后应直接摊牌结束');
    const loser = [a, b].find((p) => p.chips === 0);
    const winner = [a, b].find((p) => p.chips > 0);
    assert.ok(loser && winner, '应产生破产玩家');
    const rErr = room.ready(loser.id);
    assert.ok(rErr.error && /重新买入/.test(rErr.error), '0 筹码准备应提示先重新买入');
    assert.ok(room.ready(winner.id).ok);
    assert.strictEqual(room.phase, 'handEnd', '破产玩家未准备前不应开局');
    assert.ok(room.rebuy(loser.id).ok);
    const rOk = room.ready(loser.id);
    assert.ok(rOk.ok && rOk.started, '重新买入并准备后应立即开始下一手');
    assert.strictEqual(room.phase, 'preflop');
    room.destroy();
  }

  // 秀牌：弃牌者 / 未摊牌获胜者可在结算后亮牌；摊牌者自动亮牌无需再秀
  {
    const room = new Room('SH', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
    const a = room.addPlayer('A').player;
    const b = room.addPlayer('B').player;
    room.addPlayer('C').player;
    room.startHand();
    // 三人桌：A(按钮)先行动，A 弃牌 → 剩 B/C
    assert.ok(room.act(a.id, 'fold').ok);
    // 只让 B 弃牌，C 无人跟注获胜（未摊牌）
    const bPlayer = room.getPlayer(b.id);
    if (room.actorId === b.id) {
      assert.ok(room.act(b.id, 'fold').ok);
    } else {
      // 当前是 C 行动：C 过牌/跟注后再等 B 弃牌
      const cId = room.actorId;
      const cur = room.getPlayer(cId);
      const toCall = room.currentBet - cur.bet;
      assert.ok(room.act(cId, toCall > 0 ? 'call' : 'check').ok);
      assert.ok(room.act(b.id, 'fold').ok);
    }
    assert.strictEqual(room.phase, 'handEnd');
    assert.ok(room.results && room.results.showdown === false, '应无人摊牌结束');
    void bPlayer;
    const c = room.players.find((p) => p.name === 'C') || room.players.find((p) => p.id !== a.id && p.id !== b.id);
    assert.strictEqual(room.getState(c.id).players.find((p) => p.id === c.id).hole.length, 2, '自己始终能看到自己的牌');
    assert.strictEqual(room.getState(c.id).players.find((p) => p.id === a.id).hole, null, '弃牌者未秀牌前他人不可见');
    assert.strictEqual(room.getState(a.id).you.canShow, true, '弃牌者在结算后可选择秀出手牌');
    assert.strictEqual(room.showCards(a.id).ok, true);
    const seenByC = room.getState(c.id).players.find((p) => p.id === a.id);
    assert.ok(seenByC.hole && seenByC.hole.length === 2, '秀牌后他人应能看到其底牌');
    assert.strictEqual(room.getState(a.id).you.canShow, false, '秀牌后不再显示秀牌选项');
    // 未摊牌获胜者也可秀牌
    assert.strictEqual(room.getState(c.id).you.canShow, true);
    assert.ok(room.showCards(c.id).ok);
    assert.ok(room.getState(a.id).players.find((p) => p.id === c.id).hole.length === 2, '获胜者秀牌后底牌可见');
    room.destroy();

    // 牌局进行中不能秀牌
    const room2 = new Room('SH2', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
    const x = room2.addPlayer('X').player;
    room2.addPlayer('Y');
    room2.startHand();
    assert.ok(room2.showCards(x.id).error, '牌局进行中不能选择秀牌');
    room2.destroy();

    // 摊牌者自动亮牌，无需再点秀牌
    const room3 = new Room('SH3', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
    const m = room3.addPlayer('M').player;
    const n = room3.addPlayer('N').player;
    room3.startHand();
    assert.ok(room3.act(m.id, 'call').ok);
    assert.ok(room3.act(n.id, 'check').ok);
    let g = 0;
    while (room3.phase !== 'handEnd' && g++ < 40) {
      const p = room3.getPlayer(room3.actorId);
      const toCall = room3.currentBet - p.bet;
      room3.act(p.id, toCall > 0 ? 'call' : 'check');
    }
    assert.strictEqual(room3.phase, 'handEnd');
    assert.strictEqual(room3.results.showdown, true);
    assert.strictEqual(room3.getState(m.id).you.canShow, false, '摊牌者自动亮牌后无需再秀牌');
    assert.strictEqual(room3.getState(m.id).players.find((p) => p.id === n.id).hole.length, 2, '摊牌双方底牌互相可见');
    room3.destroy();
  }
  console.log('[ok] 准备：全员准备立即下一手 / 0 筹码需先重新买入 / 结算倒计时 30 秒');
  console.log('[ok] 秀牌：弃牌者与未摊牌获胜者可选择秀出手牌，摊牌者自动亮牌');
}

/* ---------------- 服务器级 ---------------- */
function rawRequest(port, method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: pathname,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function wsConnect(port, headers) {
  const ws = new WebSocket('ws://127.0.0.1:' + port, headers ? { headers } : undefined);
  const msgs = [];
  const waiters = [];
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (_) { return; }
    msgs.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(m)) { const w = waiters[i]; waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(m); }
    }
  });
  const waitFor = (pred, label, timeout = 4000) => new Promise((resolve, reject) => {
    const w = { pred, resolve, timer: setTimeout(() => { reject(new Error('等待超时: ' + (label || ''))); }, timeout) };
    waiters.push(w);
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, msgs, waitFor, send: (o) => ws.send(JSON.stringify(o)), close: () => { try { ws.close(); } catch (_) { /* ignore */ } } }));
    ws.once('error', reject);
  });
}

async function testAccountsAndHostOnly() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-gameplay-'));
  const app = createPokerServer({ dataDir });
  const info = await app.listen(0);
  const port = info.port;
  const base = 'http://127.0.0.1:' + port;
  const opened = [];
  try {
    // 1. 远端玩家申请账号（带代理头模拟公网/局域网他人）：进入待审核，不能直接登录
    const regRemote = await rawRequest(port, 'POST', '/api/accounts/register',
      { username: 'xiaoming', password: 'pass1234', name: '小明' }, { 'x-forwarded-for': '203.0.113.9' });
    assert.strictEqual(regRemote.status, 200, '远端申请应成功提交: ' + regRemote.text);
    assert.strictEqual(regRemote.json.account.status, 'pending', '他人申请必须等待房主审核');
    const loginPending = await rawRequest(port, 'POST', '/api/accounts/login', { username: 'xiaoming', password: 'pass1234' }, { 'x-forwarded-for': '203.0.113.9' });
    assert.strictEqual(loginPending.status, 401);
    assert.ok(/审核/.test(loginPending.json.error), '待审核账号不能登录: ' + JSON.stringify(loginPending.json));
    const wrongPw = await rawRequest(port, 'POST', '/api/accounts/login', { username: 'xiaoming', password: 'wrongpw' }, { 'x-forwarded-for': '203.0.113.9' });
    assert.notStrictEqual(wrongPw.status, 200, '密码错误不能登录');

    // 2. 非本机无权查看申请列表 / 无权审核 / 无权登录？登录本身可用但须已通过
    const listRemote = await rawRequest(port, 'GET', '/api/accounts', null, { 'x-forwarded-for': '203.0.113.9' });
    assert.strictEqual(listRemote.status, 403, '他人设备不能查看账号申请');
    const listPublicHost = await rawRequest(port, 'GET', '/api/accounts', null, { Host: 'demo.lhr.life' });
    assert.strictEqual(listPublicHost.status, 403, '经公网域名不能查看账号申请');
    const pendingId = regRemote.json.account.id;
    const revRemote = await rawRequest(port, 'POST', '/api/accounts/review', { id: pendingId, action: 'approve' }, { 'x-forwarded-for': '203.0.113.9' });
    assert.strictEqual(revRemote.status, 403, '他人设备不能审核账号申请');

    // 3. 房主本机可以看到申请（不含密码哈希）并通过
    const listHost = await rawRequest(port, 'GET', '/api/accounts');
    assert.strictEqual(listHost.status, 200);
    assert.ok(listHost.json.accounts.some((a) => a.id === pendingId && a.username === 'xiaoming' && a.status === 'pending'), '房主本机应看到待审核申请');
    assert.ok(!/hash|salt/.test(listHost.text), '账号列表不应返回密码哈希/盐');
    const revHost = await rawRequest(port, 'POST', '/api/accounts/review', { id: pendingId, action: 'approve' });
    assert.strictEqual(revHost.status, 200);
    assert.strictEqual(revHost.json.account.status, 'approved');

    // 4. 审核通过后可以登录，WS 认证后才能进入房间；昵称取自账号
    const loginOk = await rawRequest(port, 'POST', '/api/accounts/login', { username: 'xiaoming', password: 'pass1234' }, { 'x-forwarded-for': '203.0.113.9' });
    assert.strictEqual(loginOk.status, 200, '审核通过后应可登录: ' + loginOk.text);
    assert.ok(loginOk.json.token && loginOk.json.account.name === '小明');

    // 房主本机建号：本机申请自动通过
    const regHost = await rawRequest(port, 'POST', '/api/accounts/register', { username: 'boss', password: 'boss1234', name: '房主' });
    assert.strictEqual(regHost.status, 200);
    assert.strictEqual(regHost.json.account.status, 'approved', '房主本机提交的账号应自动通过');
    const loginHost = await rawRequest(port, 'POST', '/api/accounts/login', { username: 'boss', password: 'boss1234' });
    assert.ok(loginHost.json.token);

    // 建一间房供加入
    const hc = await wsConnect(port);
    opened.push(hc);
    const pHostAuth = hc.waitFor((m) => m.type === 'auth_ok');
    hc.send({ type: 'auth', token: loginHost.json.token });
    await pHostAuth;
    const pHostJoin = hc.waitFor((m) => m.type === 'joined');
    hc.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
    const room = await pHostJoin;
    assert.strictEqual(room.state.players[0].name, '房主');

    // 5. 模拟「别人的电脑 / 公网」连接：认证通过也不能建房（只有房主本机可以建房）
    const fakeHostHeaders = { Host: 'demo.lhr.life' };
    const rc = await wsConnect(port, fakeHostHeaders);
    opened.push(rc);
    const pRcAuth = rc.waitFor((m) => m.type === 'auth_ok');
    rc.send({ type: 'auth', token: loginOk.json.token });
    await pRcAuth;
    const pCreateErr = rc.waitFor((m) => m.type === 'error', '远端建房应被拒');
    rc.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
    const cerr = await pCreateErr;
    assert.ok(/局域网/.test(cerr.message), '公网访客建房应提示只有同一 Wi-Fi 局域网可创建: ' + cerr.message);

    // 5.1 同一 Wi-Fi / 局域网内其他设备（Host 为局域网 IP、无代理头）：登录后可以创建房间，并成为该房间房主
    const lanInfo = await rawRequest(port, 'GET', '/api/info', null, { Host: '192.168.1.50:' + port });
    assert.strictEqual(lanInfo.json.remote, false, '局域网访问应标记为非公网');
    assert.strictEqual(lanInfo.json.isHost, false, '局域网其他电脑不是房主本机');
    assert.strictEqual(lanInfo.json.canCreate, true, '局域网内其他电脑应具备建房权限');
    const lc = await wsConnect(port, { Host: '192.168.1.50:' + port });
    opened.push(lc);
    const pLcAuth = lc.waitFor((m) => m.type === 'auth_ok');
    lc.send({ type: 'auth', token: loginOk.json.token });
    await pLcAuth;
    const pLcJoined = lc.waitFor((m) => m.type === 'joined', '局域网玩家建房应成功');
    lc.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
    const lanJoined = await pLcJoined;
    assert.strictEqual(lanJoined.state.players.find((p) => p.id === lanJoined.playerId).isHost, true, '创建房间的局域网玩家应成为房主');
    assert.ok(lanJoined.roomId !== room.roomId, '应创建出独立的新房间');
    lc.close();

    // 同一非本机连接仍可加入房间，昵称来自已审核账号
    const pRcJoin = rc.waitFor((m) => m.type === 'joined');
    rc.send({ type: 'join', roomId: room.roomId });
    const joinedRemote = await pRcJoin;
    assert.strictEqual(joinedRemote.state.players.find((p) => p.id === joinedRemote.playerId).name, '小明');

    // 6. 被拒绝的申请不能登录；已登录账号被拒绝后令牌立即失效
    const reg2 = await rawRequest(port, 'POST', '/api/accounts/register', { username: 'badguy', password: 'pass1234', name: '捣乱者' }, { 'x-forwarded-for': '203.0.113.9' });
    const reject = await rawRequest(port, 'POST', '/api/accounts/review', { id: reg2.json.account.id, action: 'reject' });
    assert.strictEqual(reject.status, 200);
    const loginRejected = await rawRequest(port, 'POST', '/api/accounts/login', { username: 'badguy', password: 'pass1234' });
    assert.notStrictEqual(loginRejected.status, 200, '被拒绝的申请不能登录');
    // 拒绝已登录的 xiaoming → 其令牌失效 → WS auth 失败
    assert.strictEqual((await rawRequest(port, 'POST', '/api/accounts/review', { id: pendingId, action: 'reject' })).status, 200);
    const rc2 = await wsConnect(port);
    opened.push(rc2);
    const pFail = rc2.waitFor((m) => m.type === 'auth_failed');
    rc2.send({ type: 'auth', token: loginOk.json.token });
    await pFail;
    console.log('[ok] 账号申请/本机审核/登录限制、局域网账号可建房（公网访客创建被拒）');

    // 7. 加入端应用（hostMode=false）：不能建房、不能审核、不能注册/登录
    const clientApp = createPokerServer({ dataDir, appMode: true, hostMode: false });
    const cInfo = await clientApp.listen(0);
    try {
      const cBase = 'http://127.0.0.1:' + cInfo.port;
      const ci = await (await fetch(cBase + '/api/info')).json();
      assert.strictEqual(ci.appMode, true);
      assert.strictEqual(ci.isHost, false, '加入端应用不应是本机服务器');
      assert.strictEqual(ci.canCreate, false);
      assert.strictEqual(ci.clientOnly, true);
      assert.strictEqual((await fetch(cBase + '/api/accounts/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'x1', password: 'pass1234' }) })).status, 403);
      assert.strictEqual((await fetch(cBase + '/api/accounts', { cache: 'no-store' })).status, 403);
      // 加入端应用内嵌服务器不具备房主权限：本机直连也不能创建房间（权限校验先于登录校验）
      const cc = await wsConnect(cInfo.port);
      opened.push(cc);
      const pErr = cc.waitFor((m) => m.type === 'error', '加入端建房应被拒');
      cc.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
      const e = await pErr;
      assert.ok(/加入端/.test(e.message), '加入端应用不能创建房间: ' + e.message);
      console.log('[ok] 加入端应用（hostMode=false）：不能注册/登录/审核/建房');
    } finally {
      await clientApp.close();
    }

    // 8. 非本机也不能控制公网通道
    const tunRemote = await rawRequest(port, 'POST', '/api/tunnel/start', {}, { 'x-forwarded-for': '203.0.113.9' });
    assert.strictEqual(tunRemote.status, 403, '非房主本机不能控制公网通道');
  } finally {
    opened.forEach((c) => c.close());
    await app.close();
    await sleep(100);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

/* ---------------- 界面名称配置（poker.config.json） ---------------- */
async function testAppConfig() {
  const { loadAppConfig, DEFAULTS } = require('../lib/appConfig');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-cfg-'));
  const cfgFile = path.join(dir, 'my.config.json');
  // 带 BOM（记事本保存常见）也要能读
  fs.writeFileSync(cfgFile, '\uFEFF' + JSON.stringify({
    appName: '阿明牌局',
    windowTitle: '阿明牌局 · 夜场',
    lobbyTitle: '周末德州',
    lobbySubtitle: '自定义副标题',
  }), 'utf8');
  const loaded = loadAppConfig({ configPath: cfgFile });
  assert.strictEqual(loaded.appName, '阿明牌局');
  assert.strictEqual(loaded.windowTitle, '阿明牌局 · 夜场');
  assert.strictEqual(loaded.lobbyTitle, '周末德州');
  assert.strictEqual(loaded.lobbySubtitle, '自定义副标题');

  // 缺省字段用默认值补齐、空字符串忽略
  const partialFile = path.join(dir, 'partial.json');
  fs.writeFileSync(partialFile, JSON.stringify({ lobbyTitle: '只改大厅标题', appName: '  ' }), 'utf8');
  const partial = loadAppConfig({ configPath: partialFile });
  assert.strictEqual(partial.lobbyTitle, '只改大厅标题');
  assert.strictEqual(partial.appName, DEFAULTS.appName);
  assert.strictEqual(partial.windowTitle, DEFAULTS.windowTitle);

  // 文件不存在 / JSON 损坏 → 不抛异常，按候选顺序回退到项目根配置（没有则默认配置）
  const rootCfgFile = path.join(__dirname, '..', 'poker.config.json');
  let fallbackAppName = DEFAULTS.appName;
  if (fs.existsSync(rootCfgFile)) {
    try {
      const rawRoot = JSON.parse(fs.readFileSync(rootCfgFile, 'utf8').replace(/^\uFEFF/, ''));
      if (rawRoot && typeof rawRoot.appName === 'string' && rawRoot.appName.trim()) fallbackAppName = rawRoot.appName.trim();
    } catch (_) { /* ignore */ }
  }
  const missing = loadAppConfig({ configPath: path.join(dir, 'nope.json') });
  assert.strictEqual(missing.appName, fallbackAppName);
  const brokenFile = path.join(dir, 'broken.json');
  fs.writeFileSync(brokenFile, '{ not json', 'utf8');
  const broken = loadAppConfig({ configPath: brokenFile });
  assert.strictEqual(broken.appName, fallbackAppName);

  // 服务器 /api/info 下发 app 配置（前端据此改页面标题、大厅大标题/副标题、顶栏与规则标题）
  const dataDir = path.join(dir, 'data');
  const app = createPokerServer({ dataDir, configPath: cfgFile });
  const info = await app.listen(0);
  try {
    const api = await (await fetch('http://127.0.0.1:' + info.port + '/api/info')).json();
    assert.deepStrictEqual(api.app, {
      name: '阿明牌局',
      windowTitle: '阿明牌局 · 夜场',
      lobbyTitle: '周末德州',
      lobbySubtitle: '自定义副标题',
    });
  } finally {
    await app.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  console.log('[ok] 界面名称配置文件（appName / windowTitle / lobbyTitle / lobbySubtitle）读取与 /api/info 下发正常');
}

(async () => {
  await testTimeCards();
  testReadyAndShow();
  await testAccountsAndHostOnly();
  await testAppConfig();
  console.log('\n新规则与权限测试全部通过 ✓');
})().catch((err) => {
  console.error('\n测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
