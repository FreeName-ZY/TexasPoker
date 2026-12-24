'use strict';

/**
 * 角色数据统计单元测试（不需要外网/浏览器）：
 *   - 翻前指标：入池率 / 翻前加注率 / 3B率 / 4B率 / allin率（含全下加注按加注计、全下跟注）
 *   - 收池率 / 盈亏 / 大底池与偷鸡率（大底池 = 单手底池严格 > 1 个买入，净亏手数 ÷ 总对局数，累计净亏）
 *   - 玩到河牌率 / 翻牌弃牌率 / 转牌弃牌率 / 摊牌率 / 翻前弃牌率 / 河牌弃牌率
 *   - 河牌被反超率（转牌严格领先、河牌被反超）
 *   - 翻前领先未收池率（起手牌强度 Chen 公式严格领先，进入翻牌后没有收池；并列/底牌不全/未进翻后不计）
 *   - 数据之最（仅 >=20 手有资格）、旧记录兼容（事件缺 id 用文本前缀、缺 startingChips 推断买入）
 * 用法: node scripts/test-player-stats.js
 */

const assert = require('assert');
const { computePlayerStats, inferBuyIn, MIN_LEADER_HANDS } = require('../lib/playerStats');

let seq = 0;

function player(id, name, opts = {}) {
  const startChips = opts.startChips != null ? opts.startChips : 1000;
  return {
    id,
    name,
    startChips,
    endChips: opts.endChips != null ? opts.endChips : startChips + (opts.net || 0),
    net: opts.net || 0,
    totalBet: opts.totalBet != null ? opts.totalBet : 0,
    hole: opts.hole || null,
    folded: !!opts.folded,
    won: opts.won || 0,
  };
}

function ev(street, p, action, amount) {
  return {
    street,
    id: p.id,
    name: p.name,
    action,
    amount: amount == null ? null : amount,
    text: p.name + ' ' + action + (amount != null ? ' ' + amount : ''),
  };
}

function hand(players, events, opts = {}) {
  seq += 1;
  return {
    v: 1,
    sessionId: opts.sessionId || 'sess-stats',
    handNo: seq,
    sb: 10,
    bb: 20,
    startingChips: opts.startingChips != null ? opts.startingChips : 1000,
    board: opts.board || [],
    showdown: !!opts.showdown,
    potTotal: opts.potTotal || 0,
    players,
    events: events || [],
  };
}

function byName(stats, name) {
  const p = stats.players.find((x) => x.name === name);
  assert.ok(p, '统计结果缺少玩家：' + name + '，实际：' + stats.players.map((x) => x.name).join(','));
  return p;
}

function near(a, b, msg) {
  assert.ok(Math.abs(a - b) < 1e-9, (msg ? msg + '；' : '') + '期望 ' + b + '，实际 ' + a);
}

/* ==================== 1. 翻前指标 ==================== */
function testPreflopRates() {
  const A = player('a', '甲');
  const B = player('b', '乙');
  const C = player('c', '丙');
  const D = player('d', '丁');
  // 甲 SB 10、乙 BB 20 → 丙开池 60（第 1 次加注）→ 丁 3-bet 180（第 2 次）→ 甲弃牌 → 乙 4-bet 520（第 3 次）
  // → 丙面对 4-bet 弃牌 → 丁跟注 340
  const events = [
    ev('preflop', A, 'blind', 10),
    ev('preflop', B, 'blind', 20),
    ev('preflop', C, 'raise', 60),
    ev('preflop', D, 'raise', 180),
    ev('preflop', A, 'fold'),
    ev('preflop', B, 'raise', 520),
    ev('preflop', C, 'fold'),
    ev('preflop', D, 'call', 340),
  ];
  const rec = hand([A, B, C, D], events, { potTotal: 10 + 20 + 60 + 180 + 520 + 340 });
  const stats = computePlayerStats([rec], { minLeaderHands: 20 });

  const pC = byName(stats, '丙');
  assert.strictEqual(pC.hands, 1);
  near(pC.vpipRate, 1);
  near(pC.pfrRate, 1);
  assert.strictEqual(pC.threeBetOpps, 0, '开池时未面对加注，不应算 3B 机会');
  assert.strictEqual(pC.threeBetRate, null);
  assert.strictEqual(pC.fourBetOpps, 0, '开池后直到再次行动时已面对 4-bet（raiseCount=3），不算 4B 机会');
  near(pC.fourBetRate, 0);

  const pD = byName(stats, '丁');
  near(pD.vpipRate, 1);
  near(pD.pfrRate, 1);
  assert.strictEqual(pD.threeBetHands, 1);
  assert.strictEqual(pD.threeBetOpps, 1);
  near(pD.threeBetRate, 1);
  assert.strictEqual(pD.fourBetOpps, 0);
  near(pD.fourBetRate, 0);
  assert.strictEqual(pD.fourBetHands, 0);

  const pB = byName(stats, '乙');
  near(pB.vpipRate, 1, '大盲面对加注后 4-bet，计入入池');
  near(pB.pfrRate, 1);
  assert.strictEqual(pB.fourBetHands, 1);
  assert.strictEqual(pB.fourBetOpps, 1);
  near(pB.fourBetRate, 1);
  assert.strictEqual(pB.threeBetHands, 0);
  assert.strictEqual(pB.threeBetOpps, 0);

  const pA = byName(stats, '甲');
  near(pA.vpipRate, 0, '弃牌/盲注不算入池');
  assert.strictEqual(pA.preflopFolds, 1);
  near(pA.preflopFoldRate, 1);
  assert.strictEqual(pA.fourBetOpps, 1, '面对 3-bet 弃牌属于 4B 机会');
  assert.strictEqual(pA.threeBetOpps, 0);

  // 仅过牌/弃牌不计入入池：乙大盲过牌、丙跟注
  const E = player('e', '戊');
  const F = player('f', '己');
  const rec2 = hand([E, F], [
    ev('preflop', E, 'blind', 10),
    ev('preflop', F, 'blind', 20),
    ev('preflop', E, 'call', 10),
    ev('preflop', F, 'check'),
  ], { potTotal: 40, board: ['2c', '7d', '9h'] });
  const st2 = computePlayerStats([rec2]);
  near(byName(st2, '戊').vpipRate, 1, '补跟注计入入池');
  near(byName(st2, '己').vpipRate, 0, '大盲过牌不算入池');

  console.log('[ok] 翻前指标：入池率 / 翻前加注率 / 3B率 / 4B率（开池、3-bet、4-bet、弃牌机会与全下）');
}

/* ==================== 2. allin率 ==================== */
function testAllinAndThreeBetAllin() {
  const X = player('x', '全下甲');
  const Y = player('y', '全下乙');
  const Z = player('z', '全下丙');
  const rec1 = hand([X, Y, Z], [
    ev('preflop', X, 'blind', 10),
    ev('preflop', Y, 'blind', 20),
    ev('preflop', Z, 'raise', 60),
    ev('preflop', X, 'allin', 1000), // 全下加注（> 当前注 60）→ 算 3-bet 与翻前加注
    ev('preflop', Y, 'call', 980),
    ev('preflop', Z, 'fold'),
  ], { potTotal: 1000 + 1000 + 60 });

  const rec2 = hand([X, Y, Z], [
    ev('preflop', X, 'blind', 10),
    ev('preflop', Y, 'blind', 20),
    ev('preflop', Z, 'raise', 200),
    ev('preflop', X, 'fold'),
    ev('preflop', Y, 'allin', 80), // 筹码不足的全下跟注（80 < 当前注 200）→ 不算加注，只算入池 + 全下
  ], { potTotal: 10 + 100 + 200 });

  const stats = computePlayerStats([rec1, rec2]);

  const pX = byName(stats, '全下甲');
  assert.strictEqual(pX.hands, 2);
  assert.strictEqual(pX.allinHands, 1);
  near(pX.allinRate, 0.5);
  assert.strictEqual(pX.threeBetHands, 1, '全下加注构成 3-bet');
  assert.strictEqual(pX.threeBetOpps, 2, '第 1 手面对开池加注 + 第 2 手面对开池加注弃牌');
  near(pX.threeBetRate, 0.5);
  assert.strictEqual(pX.wins, 0);

  const pY = byName(stats, '全下乙');
  assert.strictEqual(pY.hands, 2);
  assert.strictEqual(pY.allinHands, 1);
  near(pY.allinRate, 0.5);
  near(pY.vpipRate, 1, '跟注 980 与全下跟注 80 都计入入池');
  assert.strictEqual(pY.pfrHands, 0, '全下跟注不算翻前加注');
  near(pY.pfrRate, 0);
  assert.strictEqual(pY.fourBetOpps, 1);
  assert.strictEqual(pY.fourBetHands, 0);
  assert.strictEqual(pY.threeBetOpps, 1);
  near(pY.threeBetRate, 0);

  const pZ = byName(stats, '全下丙');
  assert.strictEqual(pZ.hands, 2);
  assert.strictEqual(pZ.allinHands, 0);
  near(pZ.pfrRate, 1, '两手都开池加注');
  assert.strictEqual(pZ.fourBetOpps, 1, '第 1 手面对全下加注弃牌（面对 3-bet 局面）');

  console.log('[ok] allin率：全下加注算 3-bet/翻前加注，筹码不足的全下跟注只算入池与全下');
}

/* ==================== 3. 收池率 / 盈亏 / 大底池 / 偷鸡率 ==================== */
function testWinAndChicken() {
  const j = (opts) => player('j', '玩家甲', opts);
  const y = (opts) => player('y', '玩家乙', opts);

  const recs = [
    // 大底池（1500 > 1000）净亏 600
    hand([j({ net: -600, totalBet: 600, folded: true })], [], { potTotal: 1500 }),
    // 底池总额恰等于 1 个买入（1000）→ 不算大底池
    hand([j({ net: -500, totalBet: 500, folded: true })], [], { potTotal: 1000 }),
    // 大底池净亏 800
    hand([j({ net: -800, totalBet: 800, folded: true })], [], { potTotal: 2500 }),
    // 小底池收池 +300
    hand([j({ net: 300, totalBet: 200, won: 500 })], [], { potTotal: 700 }),
    // 玩家乙：大底池一胜一负
    hand([y({ net: 400, totalBet: 400, won: 1200 })], [], { potTotal: 2000 }),
    hand([y({ net: -100, totalBet: 300, folded: true })], [], { potTotal: 2000 }),
  ];
  const stats = computePlayerStats(recs);
  assert.strictEqual(stats.meta.hands, 6);
  assert.strictEqual(stats.meta.sessions, 1);
  assert.strictEqual(stats.meta.buyIn, 1000);

  const pj = byName(stats, '玩家甲');
  assert.strictEqual(pj.hands, 4);
  assert.strictEqual(pj.wins, 1);
  near(pj.winRate, 0.25);
  assert.strictEqual(pj.net, -600 - 500 - 800 + 300);
  near(pj.avgNet, -1600 / 4);
  assert.strictEqual(pj.maxWin, 300);
  assert.strictEqual(pj.maxLoss, -800);
  assert.strictEqual(pj.bigPotHands, 2, '底池恰等于 1 个买入不算大底池');
  assert.strictEqual(pj.bigPotLossHands, 2);
  assert.strictEqual(pj.bigPotLost, 1400);
  near(pj.chickenRate, 0.5, '2 手大底池净亏 ÷ 总对局 4 手 = 50%');

  const py = byName(stats, '玩家乙');
  assert.strictEqual(py.bigPotHands, 2);
  assert.strictEqual(py.bigPotLossHands, 1);
  assert.strictEqual(py.bigPotLost, 100);
  near(py.chickenRate, 0.5, '1 手大底池净亏 ÷ 总对局 2 手 = 50%');
  near(py.winRate, 0.5);
  assert.strictEqual(py.net, 300);

  // 买入推断：有 startingChips 用 startChips；旧记录用开局筹码中位数；缺省 1000
  assert.strictEqual(inferBuyIn({ startingChips: 2000 }), 2000);
  assert.strictEqual(inferBuyIn({ players: [{ startChips: 500 }, { startChips: 5000 }, { startChips: 1000 }] }), 1000);
  assert.strictEqual(inferBuyIn({}), 1000);

  console.log('[ok] 收池率 / 盈亏 / 场均 / 大底池（严格 > 1 个买入）与偷鸡率（大底池净亏手数 ÷ 总对局数 + 累计净亏）');
}

/* ==================== 4. 后街弃牌与摊牌率 ==================== */
function testPostflopFolds() {
  const mk = (opts) => player('c', '翻后君', opts);
  const B = (list) => ({ board: list });
  const pA = mk({ net: -20, totalBet: 20, folded: true });
  const pB = mk({ net: -80, totalBet: 80, folded: true });
  const pC = mk({ net: -10, totalBet: 10, folded: true });
  const pD = mk({ net: -200, totalBet: 200, folded: true });
  const pE = mk({ net: 100, totalBet: 200, won: 300 });
  const pF = mk({ net: 30, totalBet: 20, won: 50 });
  const recs = [
    // A：翻牌圈弃牌
    hand([pA], [ev('preflop', pA, 'call', 20), ev('flop', pA, 'fold')], { ...B(['2c', '7d', '9h']), potTotal: 60 }),
    // B：转牌圈弃牌（看到翻牌与转牌）
    hand([pB], [ev('preflop', pB, 'call', 20), ev('flop', pB, 'call', 20), ev('turn', pB, 'fold')], { ...B(['2c', '7d', '9h', 'Ts']), potTotal: 200 }),
    // C：翻前弃牌
    hand([pC], [ev('preflop', pC, 'blind', 10), ev('preflop', pC, 'fold')], { potTotal: 40 }),
    // D：河牌圈弃牌（看到河牌，但不算摊牌）
    hand([pD], [ev('preflop', pD, 'call', 20), ev('flop', pD, 'call', 40), ev('turn', pD, 'call', 60), ev('river', pD, 'fold')], { ...B(['2c', '7d', '9h', 'Ts', '3s']), showdown: true, potTotal: 600 }),
    // E：一路打到摊牌并收池
    hand([pE], [ev('preflop', pE, 'call', 20), ev('flop', pE, 'check'), ev('turn', pE, 'check'), ev('river', pE, 'check')], { ...B(['2c', '7d', '9h', 'Ts', '3s']), showdown: true, potTotal: 600 }),
    // F：翻牌圈对手弃牌，自己收池（未弃牌、未摊牌）
    hand([pF], [ev('preflop', pF, 'call', 20), ev('flop', pF, 'check')], { ...B(['2c', '7d', '9h']), potTotal: 80 }),
  ];
  const stats = computePlayerStats(recs);
  const p = byName(stats, '翻后君');
  assert.strictEqual(p.hands, 6);
  assert.strictEqual(p.sawFlopHands, 5, '翻前弃牌不进入翻牌分母');
  assert.strictEqual(p.sawTurnHands, 3, '翻牌弃牌不进入转牌分母');
  assert.strictEqual(p.sawRiverHands, 2, '转牌弃牌不算看到河牌');
  assert.strictEqual(p.showdownHands, 1, '河牌弃牌即使 rec.showdown=true 也不算摊牌');
  assert.strictEqual(p.showdownWins, 1);
  near(p.wtsdRate, 1 / 5);
  near(p.showdownWinRate, 1);
  near(p.riverRate, 2 / 6);
  assert.strictEqual(p.flopFolds, 1);
  near(p.flopFoldRate, 1 / 5);
  assert.strictEqual(p.turnFolds, 1);
  near(p.turnFoldRate, 1 / 3);
  assert.strictEqual(p.riverFolds, 1);
  near(p.riverFoldRate, 0.5);
  assert.strictEqual(p.preflopFolds, 1);
  near(p.preflopFoldRate, 1 / 6);
  assert.strictEqual(p.wins, 2);
  near(p.winRate, 2 / 6);
  assert.strictEqual(p.net, -20 - 80 - 10 - 200 + 100 + 30);

  console.log('[ok] 玩到河牌率 / 翻牌弃牌率 / 转牌弃牌率 / 摊牌率 / 翻前弃牌率 / 河牌弃牌率');
}

/* ==================== 5. 河牌被反超率 ==================== */
function testRiverOvertaken() {
  const d = (opts) => player('d', '玩家丁', opts);
  const v = (opts) => player('v', '对手', opts);
  const show = (heroHole, villainHole, board, heroWins) => hand([
    d({ hole: heroHole, net: heroWins ? 100 : -100, totalBet: 100, won: heroWins ? 200 : 0 }),
    v({ hole: villainHole, net: heroWins ? -100 : 100, totalBet: 100, won: heroWins ? 0 : 200 }),
  ], [], { board, showdown: true, potTotal: 200 });

  // 第 1 手：丁 AA 转牌领先，河牌对手击中同花被反超
  const h1 = show(['Ac', 'Ad'], ['Kh', 'Qh'], ['2h', '7h', '9c', 'Js', '4h'], false);
  // 第 2 手：丁 AA 转牌领先，河牌仍领先
  const h2 = show(['As', 'Ad'], ['Kh', 'Qd'], ['2c', '7d', '9s', 'Tc', '3h'], true);
  // 其余 3 手未参与摊牌（翻前弃牌）
  const rest = [];
  for (let i = 0; i < 3; i++) {
    const pd = d({ net: -20, totalBet: 20, folded: true });
    rest.push(hand([pd], [ev('preflop', pd, 'blind', 10), ev('preflop', pd, 'fold')], { potTotal: 40 }));
  }
  const stats = computePlayerStats([h1, h2, ...rest]);
  const pd = byName(stats, '玩家丁');
  assert.strictEqual(pd.hands, 5);
  assert.strictEqual(pd.riverAhead, 2);
  assert.strictEqual(pd.riverOvertaken, 1);
  near(pd.riverOvertakenRate, 0.5);

  const pv = byName(stats, '对手');
  assert.strictEqual(pv.riverAhead, 0, '对手转牌落后，不计入领先/被反超');
  assert.strictEqual(pv.riverOvertakenRate, null);

  console.log('[ok] 河牌被反超率：转牌严格领先的手数中，河牌牌力反而落后的比例');
}

/* ==================== 5b. 翻前领先未收池率 ==================== */
function testPreflopLeadLost() {
  const { preflopStrength, strToCard } = require('../lib/poker');
  const score = (a, b) => preflopStrength([strToCard(a), strToCard(b)]);
  assert.strictEqual(score('Ac', 'Ad'), 20, 'AA 起手牌强度应为 20');
  assert.strictEqual(score('Kc', 'Kd'), 16, 'KK 起手牌强度应为 16');
  assert.ok(score('Ah', 'Kh') > score('Ac', 'Kd'), '同花 AK 应强于非同花 AK');

  const hero = (opts) => player('h', '主角', opts);
  const villain = (opts) => player('v', '对手', opts);
  const show = (hHole, vHole, opts = {}) => hand([
    hero({ hole: hHole, won: opts.heroWon || 0, net: opts.heroWon ? 100 : -100, totalBet: 100 }),
    villain({ hole: vHole, won: opts.villainWon || 0, net: opts.villainWon ? 100 : -100, totalBet: 100 }),
  ], [], { board: opts.board || ['7c', '7d', '2s', '9h', '3d'], showdown: true, potTotal: 200 });
  const recs = [
    // 1. AA 翻前严格领先 76s，进入翻牌后输掉（没收到池）
    show(['Ac', 'Ad'], ['7h', '6h'], { villainWon: 200 }),
    // 2. AA 翻前领先 KK，进入翻牌后收池
    show(['Ac', 'Ad'], ['Kh', 'Kd'], { heroWon: 200, board: ['2c', '5d', '9h', 'Ts', '3s'] }),
    // 3. KK 对 AA 不是翻前领先，即使翻后中三条收池也不计入
    show(['Kc', 'Kd'], ['Ac', 'Ad'], { heroWon: 200, board: ['Kh', '2d', '9c', 'Ts', '3s'] }),
    // 4. 同分并列（同花 AK 对同花 AK）不算严格领先
    show(['Ah', 'Kh'], ['As', 'Ks'], { board: ['2c', '5d', '9h', 'Ts', '3s'] }),
    // 5. 只有一名玩家底牌可见（另一人弃牌不留底牌）：无法判断领先，不计
    hand([
      hero({ hole: ['Ac', 'Ad'], won: 80, net: 30, totalBet: 20 }),
      player('f', '弃牌者', { folded: true }),
    ], [], { board: ['2c', '5d', '9h'], potTotal: 100 }),
    // 6. 未发到翻牌（board 为空）不算“进入翻后”
    hand([
      hero({ hole: ['Ac', 'Ad'], won: 200, net: 100, totalBet: 100 }),
      villain({ hole: ['Kh', 'Kd'], net: -100, totalBet: 100 }),
    ], [], { board: [], showdown: true, potTotal: 200 }),
  ];
  const stats = computePlayerStats(recs);
  const ph = byName(stats, '主角');
  assert.strictEqual(ph.preflopLeadHands, 2, '只有第 1、2 手严格翻前领先并进入翻牌');
  assert.strictEqual(ph.preflopLeadLostHands, 1, '第 1 手翻前领先但没收到池');
  near(ph.preflopLeadLostRate, 0.5);
  const pv = byName(stats, '对手');
  assert.strictEqual(pv.preflopLeadHands, 1, '第 3 手对手 AA 翻前领先进入翻牌');
  assert.strictEqual(pv.preflopLeadLostHands, 1, '对手 AA 翻后输给三条 K，未收池');
  near(pv.preflopLeadLostRate, 1);
  console.log('[ok] 翻前领先未收池率：起手牌强度严格领先（Chen 公式），进入翻牌后未收池占比；并列/底牌不全/未进翻后不计');
}

/* ==================== 6. 数据之最（>=20 手资格） ==================== */
function testLeaders() {
  assert.strictEqual(MIN_LEADER_HANDS, 20);
  const recs = [];
  for (let i = 0; i < 25; i++) {
    const 高 = player('g', '高手', { won: i < 15 ? 100 : 0, net: i < 15 ? 50 : -10, totalBet: 20 });
    recs.push(hand([高], [ev('preflop', 高, i % 2 ? 'raise' : 'call', 20)], { potTotal: 100 }));
  }
  for (let i = 0; i < 5; i++) {
    // 低手数据极端但只有 5 手，不参与之最
    const 低 = player('l', '低手', { won: 300, net: 300, totalBet: 100 });
    recs.push(hand([低], [ev('preflop', 低, 'raise', 100)], { potTotal: 5000 }));
  }
  const stats = computePlayerStats(recs);
  const high = byName(stats, '高手');
  const low = byName(stats, '低手');
  assert.strictEqual(high.hands, 25);
  assert.strictEqual(low.hands, 5);
  near(high.winRate, 15 / 25);
  near(low.winRate, 1);
  assert.strictEqual(stats.meta.minLeaderHands, 20);
  assert.ok(stats.leaders.length >= 2, '应有数据之最');
  for (const l of stats.leaders) {
    assert.strictEqual(l.name, '高手', '不足 20 手的角色不应参与数据之最：' + JSON.stringify(l));
  }
  const keys = stats.leaders.map((l) => l.key);
  for (const need of ['fish', 'rock', 'bracelet']) {
    assert.ok(keys.includes(need), '缺少之最 ' + need + '：' + keys.join(','));
  }
  // 降低门槛后低手因 100% 收池率拿下金手链
  const wide = computePlayerStats(recs, { minLeaderHands: 5 });
  const bracelet = wide.leaders.find((l) => l.key === 'bracelet');
  assert.ok(bracelet && bracelet.name === '低手', '门槛放宽后金手链应归低手：' + JSON.stringify(bracelet));

  console.log('[ok] 数据之最：仅累计 >=20 手的角色参与评选（与徽章资格一致）');
}

/* ==================== 7. 旧记录兼容 ==================== */
function testLegacyRecords() {
  const legacy = {
    sessionId: 'legacy-1',
    potTotal: 1500,
    board: [],
    players: [{ name: '老记录', startChips: 1000, net: -200, totalBet: 200, folded: true, won: 0 }],
    // 旧记录事件没有 id/name，只能靠文本前缀匹配
    events: [{ street: 'preflop', action: 'call', amount: 50, text: '老记录 跟注 50' }],
  };
  const stats = computePlayerStats([legacy]);
  const p = byName(stats, '老记录');
  assert.strictEqual(p.hands, 1);
  assert.strictEqual(p.vpipHands, 1, '事件缺 id 时按文本前缀识别玩家');
  near(p.vpipRate, 1);
  assert.strictEqual(p.bigPotHands, 1, '缺 startingChips 时用开局筹码中位数（1000）推断买入');
  assert.strictEqual(p.bigPotLossHands, 1);
  assert.strictEqual(p.bigPotLost, 200);
  near(p.chickenRate, 1);
  assert.strictEqual(p.preflopFolds, 1, 'folded=true 且无弃牌事件时按翻前弃牌兜底');
  assert.strictEqual(p.sawFlopHands, 0);

  const empty = computePlayerStats([]);
  assert.deepStrictEqual(empty.players, []);
  assert.deepStrictEqual(empty.leaders, []);
  assert.strictEqual(empty.meta.hands, 0);

  console.log('[ok] 兼容旧记录：事件缺 id 用昵称文本前缀匹配、缺 startingChips 用开局筹码中位数推断买入');
}

testPreflopRates();
testAllinAndThreeBetAllin();
testWinAndChicken();
testPostflopFolds();
testRiverOvertaken();
testPreflopLeadLost();
testLeaders();
testLegacyRecords();
console.log('\n角色数据统计单元测试通过 ✓');
