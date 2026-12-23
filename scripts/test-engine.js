'use strict';

/**
 * 引擎随机压力测试：
 *  - 牌型评估正确性抽查
 *  - 大量随机对局：筹码守恒、底池/边池结算守恒、底牌保密、无死循环
 * 用法: node scripts/test-engine.js
 */

const assert = require('assert');
const { Room } = require('../lib/room');
const { evaluateBest, strToCard } = require('../lib/poker');

/* ---------- 1. 牌型评估 ---------- */
function ev(str) {
  return evaluateBest(str.split(' ').map(strToCard));
}
(function testEvaluation() {
  const royal = ev('As Ks Qs Js Ts 2d 3c');
  assert.strictEqual(royal.name, '皇家同花顺');
  assert.strictEqual(royal.cat, 8);

  const sf = ev('As 2s 3s 4s 5s Kd Qh');
  assert.strictEqual(sf.cat, 8);
  assert.ok(royal.score > sf.score, '皇家同花顺 > 5 高同花顺');

  // A-2-3-4-5 小顺子，应小于 2-3-4-5-6
  const wheel = ev('Ah 2d 3c 4s 5h 9c Kd');
  const sixHigh = ev('2h 3d 4c 5s 6h 9c Kd');
  assert.strictEqual(wheel.cat, 4);
  assert.strictEqual(sixHigh.cat, 4);
  assert.ok(sixHigh.score > wheel.score, '6 高顺 > A-5 顺');

  // 葫芦 > 同花 > 顺子
  const fh = ev('Kh Kd Ks 7c 7d 2s 3h');
  const fl = ev('Ah 9h 6h 3h 2h Kd Qc');
  const st = ev('9h Td Jc Qs Kh 2c 3d');
  assert.strictEqual(fh.cat, 6);
  assert.strictEqual(fl.cat, 5);
  assert.strictEqual(st.cat, 4);
  assert.ok(fh.score > fl.score && fl.score > st.score);

  // 四条 > 葫芦
  const quads = ev('5h 5d 5s 5c 7d 2s 3h');
  assert.strictEqual(quads.cat, 7);
  assert.ok(quads.score > fh.score);

  // 踢脚牌比较
  const pairA = ev('Ah Ad Kc 9s 4d 2c 3h');
  const pairB = ev('Ah Ad Qc Js 8d 2c 3h');
  assert.strictEqual(pairA.cat, 1);
  assert.ok(pairA.score > pairB.score, 'K 踢脚 > Q 踢脚');

  // 两对：大对子优先，其次小对子，再到踢脚
  const tp1 = ev('Ah Ad Kc Ks 4d 2c 3h');
  const tp2 = ev('Ah Ad Qc Qs Jd 2c 3h');
  const tp3 = ev('Ah Ad Kc Ks 3d 5c 2h'); // 踢脚 5
  assert.ok(tp1.score > tp2.score, 'AA KK > AA QQ');
  assert.ok(tp3.score > tp1.score, '踢脚 5 > 4 (7 张选 5 张)');
  assert.strictEqual(tp1.score, ev('Ac As Kd Kh 4s 2d 3c').score, '相同牌力平局');

  // 7 张中选最好 5 张
  const best = ev('Ah Kh Qh Jh Th 2h 3h');
  assert.strictEqual(best.name, '皇家同花顺');
  console.log('[ok] 牌型评估抽查通过');
})();

/* ---------- 2. 随机模拟 ---------- */
function pickRaise(y) {
  const span = y.maxRaiseTo - y.minRaiseTo;
  if (span <= 0) return y.maxRaiseTo;
  if (Math.random() < 0.28) return y.maxRaiseTo; // 全下
  return y.minRaiseTo + Math.floor(Math.random() * (span + 1));
}

function randomAction(room, actorId) {
  const st = room.getState(actorId);
  const y = st.you;
  const r = Math.random();
  if (y.toCall > 0) {
    if (r < 0.2) return ['fold'];
    if (r < 0.68) return ['call'];
    if (y.canRaise) return ['raise', r < 0.93 ? pickRaise(y) : y.maxRaiseTo];
    return ['call'];
  }
  if (r < 0.52) return ['check'];
  if (y.canRaise) return ['raise', r < 0.9 ? pickRaise(y) : y.maxRaiseTo];
  return ['check'];
}

const stats = { hands: 0, showdowns: 0, foldWins: 0, allins: 0, raises: 0, splits: 0 };

function checkHidden(room) {
  // 任意一名玩家视角下，牌局进行中其他人都看不到底牌
  if (!['preflop', 'flop', 'turn', 'river'].includes(room.phase)) return;
  for (const viewer of room.players) {
    if (!viewer.connected) continue;
    const st = room.getState(viewer.id);
    for (const p of st.players) {
      if (p.id === viewer.id) {
        if (p.status === 'active' || p.status === 'allin') assert.strictEqual(p.hole.length, 2, '自己的底牌应可见');
      } else if (p.hole !== null) {
        // 仅允许已摊牌（handEnd）——此处是牌局进行中，不应可见
        if (['preflop', 'flop', 'turn', 'river'].includes(room.phase)) {
          // 注意：中途加入者的 hole 为空数组时也是 null
          throw new Error('底牌泄露：' + viewer.name + ' 看到了 ' + p.name + ' 的底牌');
        }
      }
    }
  }
}

function runSim(name, { players, hands, chips, sb = 10, bb = 20, rebuy = true }) {
  let expectedTotal = 0;
  const room = new Room('TEST', { sb, bb, startingChips: chips[0] }, { auto: false });
  room.config.startingChips = chips[0];
  room.notify = () => {};

  for (let i = 0; i < players; i++) {
    const p = room.addPlayer('P' + i).player;
    p.chips = chips[i % chips.length];
    expectedTotal += p.chips;
  }

  let doneHands = 0;
  let guardHands = 0;
  while (doneHands < hands) {
    if (++guardHands > hands * 4 + 50) throw new Error(name + ': 牌局未推进，疑似死循环');

    if (room.hasChipsCount() < 2) {
      // 给破产玩家重新买入，让模拟继续
      for (const p of room.players) {
        if (p.chips === 0) {
          const r = room.rebuy(p.id);
          assert.ok(r.ok, 'rebuy 应成功: ' + JSON.stringify(r));
          expectedTotal += room.config.startingChips;
        }
      }
    }

    room.startHand();
    if (room.phase !== 'preflop') { throw new Error('startHand 后应进入 preflop，实际 ' + room.phase); }

    // 每个玩家本手开始时都应有正确状态
    let steps = 0;
    while (room.phase !== 'handEnd') {
      if (++steps > 600) throw new Error(name + ': 单手持牌行动步数超限');

      checkHidden(room);

      const sumChips = room.players.reduce((a, p) => a + p.chips, 0);
      assert.strictEqual(sumChips + room.pot, expectedTotal, '行动前筹码+底池应守恒');

      const actorId = room.actorId;
      assert.ok(actorId, '进行中必须有行动者，phase=' + room.phase);
      const [action, amount] = randomAction(room, actorId);
      if (action === 'raise') stats.raises++;
      const res = room.act(actorId, action, amount);
      if (res.error) {
        const y = room.getState(actorId).you;
        throw new Error(`动作被拒: ${action} ${amount} -> ${res.error} | you=${JSON.stringify(y)} | phase=${room.phase}`);
      }

      for (const p of room.players) assert.ok(p.chips >= 0, '筹码不能为负');
      const sumAfter = room.players.reduce((a, p) => a + p.chips, 0);
      if (room.phase !== 'handEnd') {
        assert.strictEqual(sumAfter + room.pot, expectedTotal, '行动后筹码+底池应守恒');
      }
    }

    // ---- 一手结束后的校验 ----
    // 1) 筹码守恒
    const sumEnd = room.players.reduce((a, p) => a + p.chips, 0);
    assert.strictEqual(sumEnd, expectedTotal, name + ': 手牌结束后筹码应守恒');
    assert.strictEqual(room.pot, 0, '结束后底池应清零');

    // 2) 赢得的筹码 = 本手所有投入
    const contributed = room.players.reduce((a, p) => a + p.totalBet, 0);
    const wonTotal = room.players.reduce((a, p) => a + (p.won || 0), 0);
    assert.strictEqual(wonTotal, contributed, name + ': 发出的筹码应等于本手总投入');

    // 3) 弃牌者不能赢钱
    for (const p of room.players) {
      if (p.status === 'folded') assert.strictEqual(p.won || 0, 0, '弃牌玩家不应赢得底池');
    }

    // 4) 结果结构完整
    assert.ok(room.results && room.results.winners.length > 0, 'results.winners 不能为空');
    const winSum = room.results.winners.reduce((a, w) => a + w.amount, 0);
    assert.strictEqual(winSum, contributed, 'results.winners 金额之和应等于总投入');

    if (room.results.showdown) {
      stats.showdowns++;
      const alive = room.players.filter((p) => p.status === 'active' || p.status === 'allin');
      for (const p of alive) {
        assert.strictEqual(p.revealHole.length, 2, '摊牌玩家应亮出底牌');
        assert.ok(p.handName, '摊牌玩家应有牌型名');
      }
      for (const w of room.results.winners) {
        if (w.handName === null) throw new Error('摊牌赢家应有牌型');
      }
      if (room.results.pots.length > 1) stats.splits++;
      for (const p of room.players) if (p.hole.length) { /* noop */ }
      for (const p of room.players) if (p.totalBet >= p.chips + p.totalBet) stats.allins++;
    } else {
      stats.foldWins++;
    }

    // 5) 未弃牌的摊牌玩家手牌可见，其余人（本手结束视角）不泄露
    const st = room.getState(room.players[0].id);
    for (const p of st.players) {
      const real = room.getPlayer(p.id);
      if (p.id !== room.players[0].id && real.hole.length && p.hole !== null) {
        assert.ok(room.results.showdown, '非摊牌情况下不应亮出他人底牌');
      }
    }

    doneHands++;
    stats.hands++;
  }

  console.log(`[ok] ${name}: ${doneHands} 手完成，筹码守恒（总量 ${expectedTotal}）`);
}

/* ---------- 3. 运行组合 ---------- */
runSim('2 人桌', { players: 2, hands: 700, chips: [1000] });
runSim('3 人桌', { players: 3, hands: 600, chips: [1000] });
runSim('6 人桌', { players: 6, hands: 420, chips: [1000, 1500, 800, 2000, 500, 1200] });
runSim('9 人桌', { players: 9, hands: 260, chips: [1000, 700, 1300, 400, 1800, 900, 1100, 600, 1500] });
runSim('4 人短码（边池压力）', { players: 4, hands: 700, chips: [55, 90, 130, 200], sb: 10, bb: 20 });
runSim('6 人超短码小盲注', { players: 6, hands: 500, chips: [25, 35, 45, 60, 80, 100], sb: 5, bb: 10 });

console.log('\n统计:', JSON.stringify(stats));

/* ---------- 4. 盲注位置 / 单挑规则 ---------- */
(function testPositions() {
  const room = new Room('POS', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
  const a = room.addPlayer('A').player;
  const b = room.addPlayer('B').player;
  const c = room.addPlayer('C').player;

  // 3 人：按钮= A(先随机首个参与者)，SB=B，BB=C，UTG=A 先行动
  room.startHand();
  assert.strictEqual(room.buttonId, a.id);
  assert.strictEqual(b.blind, 'SB');
  assert.strictEqual(c.blind, 'BB');
  assert.strictEqual(b.bet, 10);
  assert.strictEqual(c.bet, 20);
  assert.strictEqual(room.actorId, a.id, '三人桌翻牌前按钮位先行动');

  // A 跟注，B 跟注，C 过牌 -> 进入翻牌
  assert.ok(room.act(a.id, 'call').ok);
  assert.strictEqual(room.actorId, b.id);
  assert.ok(room.act(b.id, 'call').ok);
  assert.strictEqual(room.actorId, c.id, '大盲还有过牌/加注选择权');
  assert.ok(room.act(c.id, 'check').ok);
  assert.strictEqual(room.phase, 'flop');
  assert.strictEqual(room.board.length, 3);
  assert.strictEqual(room.pot, 60);
  assert.strictEqual(room.actorId, b.id, '翻牌后从按钮下家（小盲）开始行动');

  // 新的一手按钮移到 B
  room.act(room.actorId, 'fold');
  // 仅剩两人，继续到结束
  let g = 0;
  while (room.phase !== 'handEnd' && g++ < 50) {
    const st = room.getState(room.actorId).you;
    room.act(room.actorId, st.toCall > 0 ? 'fold' : 'check', st.toCall > 0 ? undefined : undefined);
  }
  assert.strictEqual(room.phase, 'handEnd');

  room.startHand();
  assert.strictEqual(room.buttonId, b.id, '按钮应顺时针移动');
  assert.strictEqual(room.players.find((p) => p.id === c.id).blind, 'SB', '三人桌：新按钮下家为小盲');
  assert.strictEqual(room.players.find((p) => p.id === a.id).blind, 'BB', '三人桌：大盲移到原按钮位');
  assert.strictEqual(room.actorId, b.id, '三人桌翻牌前按钮位先行动');
  assert.strictEqual(room.players.find((p) => p.id === b.id).blind, null);

  console.log('[ok] 盲注与行动顺序（3 人桌）检查通过');

  // ---- 单挑规则 ----
  const hu = new Room('HU', { sb: 10, bb: 20, startingChips: 1000 }, { auto: false });
  const x = hu.addPlayer('X').player;
  const y = hu.addPlayer('Y').player;
  hu.startHand();
  assert.strictEqual(hu.buttonId, x.id);
  assert.strictEqual(x.blind, 'SB');
  assert.strictEqual(y.blind, 'BB');
  assert.strictEqual(hu.actorId, x.id, '单挑时庄家/小盲翻牌前先行动');
  hu.act(x.id, 'call');
  assert.strictEqual(hu.actorId, y.id);
  hu.act(y.id, 'check');
  assert.strictEqual(hu.phase, 'flop');
  assert.strictEqual(hu.actorId, y.id, '单挑时翻牌后大盲先行动');
  console.log('[ok] 单挑（heads-up）规则检查通过');
})();

/* ---------- 5. 超时托管 ---------- */
async function testTimeout() {
  const room = new Room('TMO', { sb: 10, bb: 20, startingChips: 1000 }, { auto: true, turnTime: 80 });
  room.notify = () => {};
  const a = room.addPlayer('A').player;
  const b = room.addPlayer('B').player;
  const c = room.addPlayer('C').player;
  room.startHand();
  assert.strictEqual(room.phase, 'preflop');
  const firstActor = room.actorId;
  assert.strictEqual(firstActor, a.id);
  await new Promise((r) => setTimeout(r, 520));

  // A 需跟注 20 → 超时弃牌；B 需补 10 → 超时弃牌；C(大盲) 直接赢得底池
  const sum = room.players.reduce((x, p) => x + p.chips, 0);
  assert.strictEqual(sum, 3000, '超时托管后筹码守恒');
  assert.strictEqual(room.phase, 'handEnd', '应已在本手结束，实际 ' + room.phase);
  assert.strictEqual(c.chips, 1010, '大盲先投 20 再赢得 30 底池，净剩 1010');
  assert.ok(c.won === 30 && room.results.winners[0].id === c.id);
  assert.ok(room.log.some((l) => l.text.includes('操作超时')));
  room.destroy();
  console.log('[ok] 操作超时自动过牌/弃牌（托管）检查通过');

  // 无人下注时超时应自动过牌而不是弃牌
  const room2 = new Room('TMO2', { sb: 10, bb: 20, startingChips: 1000 }, { auto: true, turnTime: 80 });
  room2.notify = () => {};
  const x = room2.addPlayer('X').player;
  const y = room2.addPlayer('Y').player;
  room2.startHand();
  room2.act(x.id, 'call');
  room2.act(y.id, 'check');
  assert.strictEqual(room2.phase, 'flop');
  await new Promise((r) => setTimeout(r, 340)); // 翻牌后先行动者可免费过牌 → 超时应自动过牌
  assert.strictEqual(room2.phase, 'flop', '免费过牌不应结束牌局');
  assert.ok(
    room2.log.some((l, i) => l.text.includes('操作超时') && room2.log[i + 1] && room2.log[i + 1].text.includes('过牌')),
    '超时应自动过牌: ' + room2.log.map((l) => l.text).join(' | ')
  );
  assert.strictEqual(room2.players.reduce((s, p) => s + p.chips, 0) + room2.pot, 2000, '筹码守恒');
  room2.destroy();
  console.log('[ok] 无需跟注时超时自动过牌');
}

testTimeout().then(() => {
  console.log('\n全部引擎测试通过 ✓');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
