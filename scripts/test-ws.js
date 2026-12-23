'use strict';

/**
 * 端到端协议测试：真实启动服务器，用 ws 客户端模拟 3 名玩家
 *  - 创建 / 加入 / 开局 / 底牌保密 / 行动 / 摊牌结算
 *  - 断线重连凭证、聊天、错误提示、局中离开、房主转移、空房间回收
 * 用法: node scripts/test-ws.js
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let PORT = 0;

class Client {
  constructor() {
    this.msgs = [];
    this.waiters = [];
    this.state = null;
    this.joined = null;
    this.ws = new WebSocket('ws://127.0.0.1:' + PORT);
    this.ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      if (m.type === 'state') this.state = m.state;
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
  waitFor(pred, label, timeout = 6000) {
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

/** 用随机合法动作把当前手牌打完；clients 为仍在线且参与的客户端数组 */
async function playOneHand(clients, ids) {
  let steps = 0;
  let sawBoard = false;
  const allEnded = () => clients.every((c) => c.state && c.state.phase === 'handEnd');

  while (true) {
    if (allEnded()) break;
    if (++steps > 150) throw new Error('手牌未在合理步数内结束');

    // 找到当前轮到的客户端（等待各端状态同步）
    let cl = null;
    for (let t = 0; t < 120 && !cl; t++) {
      if (allEnded()) break;
      const cands = clients.filter((c) => c.state && c.state.phase !== 'handEnd' && c.state.you && c.state.you.myTurn);
      if (cands.length) {
        cl = cands.reduce((a, b) => (b.state.serverNow > a.state.serverNow ? b : a));
        break;
      }
      await sleep(10);
    }
    if (!cl) {
      if (allEnded()) break;
      throw new Error('没有玩家可以行动，phase=' + clients.map((c) => c.state && c.state.phase).join(','));
    }

    const actorIdx = clients.indexOf(cl);
    const actorId = cl.state.you.id;
    const y = cl.state.you;
    assert.strictEqual(cl.state.actorId, actorId, 'actorId 与 myTurn 应一致');

    let action, amount;
    const r = Math.random();
    if (y.toCall > 0) {
      if (r < 0.16) action = 'fold';
      else if (r < 0.62) action = 'call';
      else if (y.canRaise) {
        action = 'raise';
        amount = r < 0.86 ? y.minRaiseTo * (1 + Math.floor(Math.random() * 3)) : y.maxRaiseTo;
      } else action = 'call';
    } else if (r < 0.5) action = 'check';
    else if (y.canRaise) {
      action = 'raise';
      amount = r < 0.82 ? y.minRaiseTo * (1 + Math.floor(Math.random() * 2)) : y.maxRaiseTo;
    } else action = 'check';
    if (action === 'raise') amount = Math.max(y.minRaiseTo, Math.min(y.maxRaiseTo, amount));

    const curBoard = JSON.stringify(cl.state.board);
    const pState = cl.waitFor(
      (m) => m.type === 'state' && (
        m.state.phase === 'handEnd' ||
        m.state.actorId !== actorId ||
        JSON.stringify(m.state.board) !== curBoard
      ),
      '行动后的新状态'
    );
    const pErr = cl.waitType('error');
    cl.send({ type: 'action', action, amount });
    const got = await Promise.race([pState, pErr]);
    if (got.type === 'error') {
      throw new Error('合法动作被拒绝: ' + action + ' ' + JSON.stringify(amount) + ' -> ' + got.message);
    }
    if (got.state.board.length > 0) sawBoard = true;
    await sleep(15); // 让其它客户端同步到最新状态
    void actorIdx; void ids;
  }
  // 等所有客户端都收到 handEnd 状态
  for (let t = 0; t < 100 && !allEnded(); t++) await sleep(10);
  assert.ok(allEnded(), '所有客户端都应收到结算状态');
  return { steps, sawBoard };
}

async function main() {
  // 测试数据（牌局历史）写到临时目录，避免污染真实 data/history
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-ws-'));
  // 避开 fetch 规范中的禁用端口（如 4045/4190）以及常用端口
  const basePort = 5100 + Math.floor(Math.random() * 700);
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(basePort), POKER_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // 从服务器输出中解析实际端口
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
  // 测试环境从本机发起申请 → 自动通过；真实使用时其他玩家申请后需要房主本机审核
  const makeToken = async (username, name) => {
    const reg = await api('/api/accounts/register', { username, password: 'pass1234', name });
    assert.ok(reg.ok || /已存在/.test(reg.error || ''), '账号申请失败: ' + JSON.stringify(reg));
    const login = await api('/api/accounts/login', { username, password: 'pass1234' });
    assert.ok(login.token, '登录失败: ' + JSON.stringify(login));
    return login.token;
  };
  const tokens = {
    aming: await makeToken('aming', '阿明'),
    xiaohong: await makeToken('xiaohong', '小红'),
    aqiang: await makeToken('aqiang', '阿强'),
    luren: await makeToken('luren', '路人'),
    wanla: await makeToken('wanla', '晚到的人'),
  };
  const newClient = async (token) => {
    const c = new Client();
    await c.open();
    opened.push(c);
    if (token) {
      const pAuth = c.waitType('auth_ok');
      c.send({ type: 'auth', token });
      const ok = await pAuth;
      assert.ok(ok.account && ok.account.username, 'auth_ok 应返回账号信息');
    }
    return c;
  };

  try {
    // ---------- 静态资源 / API ----------
    const r1 = await fetch('http://127.0.0.1:' + PORT + '/');
    assert.strictEqual(r1.status, 200);
    const html = await r1.text();
    assert.ok(html.includes('德州扑克') && html.includes('app.js'), '首页应返回游戏页面');
    assert.strictEqual((await fetch('http://127.0.0.1:' + PORT + '/style.css')).status, 200);
    assert.strictEqual((await fetch('http://127.0.0.1:' + PORT + '/app.js')).status, 200);
    const info = await (await fetch('http://127.0.0.1:' + PORT + '/api/info')).json();
    assert.ok(Array.isArray(info.urls), 'api/info 应返回局域网地址列表');
    const r4 = await fetch('http://127.0.0.1:' + PORT + '/%2e%2e/server.js');
    assert.ok(r4.status === 404 || r4.status === 403, '不应能读取 public 目录之外的文件');
    console.log('[ok] HTTP 静态资源与 API 正常');

    // ---------- 创建 / 加入（需要已登录且通过审核的账号） ----------
    const c1 = await newClient(tokens.aming);
    const pJoined1 = c1.waitType('joined');
    c1.send({ type: 'create', config: { sb: 10, bb: 20, startingChips: 1000 } });
    const j1 = await pJoined1;
    const roomId = j1.roomId;
    assert.ok(/^[A-Z]{4}$/.test(roomId), '房间码应为 4 位大写字母');
    assert.strictEqual(j1.state.players.length, 1);
    assert.strictEqual(j1.state.players[0].name, '阿明', '昵称应取自账号资料');
    assert.strictEqual(j1.state.players[0].chips, 1000);
    assert.strictEqual(j1.state.players[0].isHost, true);
    assert.strictEqual(j1.state.phase, 'waiting');

    const c2 = await newClient(tokens.xiaohong);
    const pJ2 = c2.waitType('joined');
    c2.send({ type: 'join', roomId });
    const j2 = await pJ2;
    assert.strictEqual(j2.state.players.find((p) => p.id === j2.playerId).name, '小红');

    const c3 = await newClient(tokens.aqiang);
    const pJ3 = c3.waitType('joined');
    c3.send({ type: 'join', roomId });
    const j3 = await pJ3;

    const ids = [j1.playerId, j2.playerId, j3.playerId];
    const clients = [c1, c2, c3];

    // 等三人各自收到 3 人状态
    await Promise.all(clients.map((c) => c.nextState((s) => s.players.length === 3)));

    // 错误示例：未登录不能加入；已登录但不存在的房间应提示不存在
    const cX0 = await newClient();
    const pX0 = cX0.waitType('error');
    cX0.send({ type: 'join', roomId });
    assert.ok(/登录/.test((await pX0).message), '未登录不能加入房间');
    cX0.close();
    const cX = await newClient(tokens.luren);
    const pX = cX.waitType('error');
    cX.send({ type: 'join', roomId: 'ZZZZ' });
    assert.ok(/不存在/.test((await pX).message));
    cX.close();

    // 非房主不能开局
    const pErrStart = c2.waitType('error');
    c2.send({ type: 'start' });
    assert.ok(/房主/.test((await pErrStart).message), '非房主不能开局');
    console.log('[ok] 建房、加入、权限校验正常，房间码', roomId);

    // 房主修改盲注（等待阶段有效），非房主被拒
    {
      const pCfg = c2.nextState((s) => s.config.sb === 5 && s.config.bb === 10, 3000);
      c1.send({ type: 'config', config: { sb: 5, bb: 10 } });
      await pCfg;
      const pCfg2 = c2.nextState((s) => s.config.sb === 10 && s.config.bb === 20, 3000);
      c1.send({ type: 'config', config: { sb: 10, bb: 20 } });
      await pCfg2;
      const pCfgErr = c2.waitFor((m) => m.type === 'error' && /房主/.test(m.message), 'config 权限');
      c2.send({ type: 'config', config: { sb: 1, bb: 2 } });
      await pCfgErr;
    }
    console.log('[ok] 房主调整盲注 / 非房主被拒');

    // ---------- 开局 ----------
    const pStart = Promise.all(clients.map((c) => c.nextState((s) => s.phase === 'preflop')));
    c1.send({ type: 'start' });
    await pStart;

    clients.forEach((c, idx) => {
      const s = c.state;
      assert.strictEqual(s.phase, 'preflop');
      assert.ok(s.serverNow > 0 && s.turnDeadline > s.serverNow, '应有行动截止时间');
      const mine = s.players.find((p) => p.id === ids[idx]);
      assert.strictEqual(mine.hole.length, 2, '只能看到自己的 2 张底牌');
      assert.strictEqual(s.you.hole.length, 2);
      for (const p of s.players) {
        if (p.id !== ids[idx]) assert.strictEqual(p.hole, null, '不能看到别人的底牌');
        else assert.strictEqual(p.hole.length, 2);
      }
      assert.strictEqual(s.board.length, 0);
      assert.strictEqual(s.pot, 30, '三人桌底池应为 10+20');
      assert.strictEqual(s.you.timeCards, 5, '每手每人应有 5 张加时卡');
      assert.ok(s.turnTotal >= 30000, '回合总时长应至少为 30 秒');
      const sum = s.players.reduce((a, p) => a + p.chips, 0);
      assert.strictEqual(sum + s.pot, 3000, '总筹码 3000');
    });
    const allCards = clients.flatMap((c) => c.state.you.hole);
    assert.strictEqual(new Set(allCards).size, 6, '6 张底牌应各不相同');
    console.log('[ok] 开局发牌、底牌保密、总筹码校验通过');

    // 非法操作：非行动者操作 / 加注过小
    const nonActor = clients.find((c) => c.state.you && !c.state.you.myTurn);
    {
      const p = nonActor.waitType('error');
      nonActor.send({ type: 'action', action: 'call' });
      const e = await p;
      assert.ok(/轮到/.test(e.message) || /不能/.test(e.message));
    }
    const actor0 = clients.find((c) => c.state.you && c.state.you.myTurn);
    {
      const p = actor0.waitType('error');
      actor0.send({ type: 'action', action: 'raise', amount: 1 });
      const e = await p;
      assert.ok(/至少/.test(e.message), '加注过小应被拒绝: ' + e.message);
    }
    console.log('[ok] 非法操作被正确拒绝');

    // ---------- 第一手 ----------
    const res1 = await playOneHand(clients, ids);
    console.log('[ok] 第一手完成，共', res1.steps, '步操作' + (res1.sawBoard ? '' : '（翻牌前结束）'));

    await sleep(80);
    {
      const s = c1.state;
      assert.strictEqual(s.phase, 'handEnd');
      assert.ok(s.results && s.results.winners.length > 0, '应有赢家信息');
      assert.strictEqual(s.pot, 0);
      const sum = s.players.reduce((a, p) => a + p.chips, 0);
      assert.strictEqual(sum, 3000, '结算后三家筹码总和应为 3000，实际 ' + sum);
      const wonSum = s.results.winners.reduce((a, w) => a + w.amount, 0);
      const contrib = s.players.reduce((a, p) => a + p.totalBet, 0);
      assert.strictEqual(wonSum, contrib, '赢家所得应等于本手总投入');
      assert.ok(s.nextDeadline > s.serverNow, '应有下一手倒计时');
      assert.ok(s.nextDeadline - s.serverNow > 20000, '结算倒计时应为 30 秒，实际剩余 ' + (s.nextDeadline - s.serverNow) + 'ms');
      assert.ok(s.log.length > 0, '应有牌局记录');
      if (s.results.showdown) {
        for (const p of s.players) {
          if (p.id === ids[0]) {
            assert.strictEqual(p.hole.length, 2, '自己始终能看到自己的牌');
            continue;
          }
          if (p.status === 'folded' || !s.results.showdown) {
            assert.strictEqual(p.hole, null, '弃牌者 / 未摊牌时不应亮牌');
          } else {
            assert.strictEqual(p.hole.length, 2, '摊牌者应亮牌');
          }
        }
      }
      console.log('[ok] 结算校验通过：' + s.results.winners.map((w) => w.name + ' +' + w.amount + (w.handName ? '(' + w.handName + ')' : '')).join(', ') + (s.results.showdown ? ' [摊牌]' : ' [弃牌获胜]'));
    }

    // rebuy 在有筹码时应返回错误
    {
      const rich = clients.find((c) => {
        const mine = c.state.players.find((p) => p.id === c.state.you.id);
        return mine && mine.chips > 0;
      });
      const p = rich.waitFor((m) => m.type === 'error' && /无需重新买入/.test(m.message), 'rebuy 错误');
      rich.send({ type: 'rebuy' });
      await p;
    }

    // 破产玩家重新买入（同时验证 rebuy 成功路径）
    let totalInjected = 3000;
    for (const c of clients) {
      const mine = c.state.players.find((p) => p.id === c.state.you.id);
      if (mine.chips === 0) {
        const pBuy = c.nextState((s) => s.players.some((p) => p.id === mine.id && p.chips === 1000), 3000);
        c.send({ type: 'rebuy' });
        await pBuy;
        totalInjected += 1000;
        console.log('[ok] 破产玩家重新买入成功:', mine.name);
      }
    }

    // ---------- 聊天 ----------
    {
      const p = c1.waitFor(
        (m) => m.type === 'state' && m.state.log.some((l) => l.kind === 'chat' && l.text.includes('大家好')),
        '聊天广播'
      );
      c3.send({ type: 'chat', text: '大家好，我是阿强' });
      await p;
    }
    console.log('[ok] 聊天广播正常');

    // ---------- 断线重连 ----------
    const token2 = j2.token;
    const pid2 = j2.playerId;
    c2.close();
    await c1.nextState((s) => s.players.some((p) => p.id === pid2 && p.connected === false), 5000);
    {
      const cBad = await newClient();
      const pBad = cBad.waitType('resume_failed');
      cBad.send({ type: 'resume', roomId, playerId: pid2, token: 'deadbeef' });
      await pBad;
      cBad.close();
    }
    const c2b = await newClient(tokens.xiaohong);
    const pRes = c2b.waitType('joined');
    c2b.send({ type: 'resume', roomId, playerId: pid2, token: token2 });
    const jr = await pRes;
    assert.strictEqual(jr.playerId, pid2, '重连应回到原座位');
    assert.strictEqual(jr.state.players.find((p) => p.id === pid2).connected, true);
    clients[1] = c2b;
    console.log('[ok] 断线重连（含错误凭证拒绝）正常');

    // ---------- 第二手：结算阶段必须所有人点「准备」才立即开始 ----------
    {
      // 只让房主一个人点准备：不应立即开始
      c1.send({ type: 'ready' });
      await c1.nextState((s) => s.phase === 'handEnd' && s.players.find((p) => p.id === ids[0]).ready === true);
      await sleep(150);
      assert.strictEqual(c1.state.phase, 'handEnd', '只有部分玩家准备时不应立即开始下一手');
      assert.strictEqual(c1.state.handNo, 1);
      // 其余两人准备后立即进入第二手
      const pNext = Promise.all(clients.map((c) => c.nextState((s) => s.phase === 'preflop' && s.handNo >= 2, 4000)));
      c2b.send({ type: 'ready' });
      c3.send({ type: 'ready' });
      await pNext;
      assert.strictEqual(c1.state.handNo, 2, '第二手编号应为 2');
      assert.strictEqual(c1.state.you.timeCards, 5, '新的一手加时卡应重新发满 5 张');
      console.log('[ok] 结算后全员点「准备」立即开始下一手（部分准备不触发）');
    }

    // c3 局中离开：应立刻被标记为已弃牌/离线（或若因此直接结束则被移除）
    {
      const pLeave = c1.nextState((s) => {
        const p = s.players.find((x) => x.id === ids[2]);
        return !p || (p.connected === false && (p.status === 'folded' || p.status === 'allin'));
      }, 4000);
      c3.send({ type: 'leave' });
      await pLeave;
      const left = c1.state.players.find((p) => p.id === ids[2]);
      if (left) {
        assert.strictEqual(left.connected, false, '离开者应标记离线');
        if (left.status === 'folded') {
          assert.strictEqual(left.hole, null, '离开者不应再看到（或亮出）底牌');
        }
      }
    }
    console.log('[ok] 局中离开立即视为弃牌');

    // 剩下的两人打完这一手（若已因弃牌直接结束则跳过）
    if (c1.state.phase !== 'handEnd' || c2b.state.phase !== 'handEnd') {
      await playOneHand([c1, c2b], [ids[0], ids[1]]);
    }
    {
      if (c1.state.players.length !== 2) {
        await c1.nextState((s) => s.players.length === 2, 3000);
      }
      const sum = c1.state.players.reduce((a, p) => a + p.chips, 0);
      assert.ok(sum > 0 && sum <= totalInjected, '剩余筹码应合理（离开者带走了自己的筹码），实际 ' + sum + '，总量 ' + totalInjected);
      assert.strictEqual(c1.state.players.length, 2, '离开者应在手牌结束后被移除');
    }
    console.log('[ok] 手牌结束后离开者被移除');

    // ---------- 房主离开 → 房主转移；最后一人离开 → 房间回收 ----------
    {
      const pHost = c2b.nextState((s) => s.players.length === 1 && s.players[0].isHost === true, 4000);
      c1.send({ type: 'leave' });
      await pHost;
    }
    c2b.send({ type: 'leave' });
    await sleep(150);
    {
      const cZ = await newClient(tokens.wanla);
      const pZ = cZ.waitType('error');
      cZ.send({ type: 'join', roomId });
      assert.ok(/不存在/.test((await pZ).message), '空房间应被销毁');
      cZ.close();
    }
    console.log('[ok] 房主转移、空房间回收正常');

    console.log('\n全部端到端测试通过 ✓');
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
