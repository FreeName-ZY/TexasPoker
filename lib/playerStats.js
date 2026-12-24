'use strict';

/**
 * 角色数据统计（牌局历史查看器 / 测试共用）：
 * 汇总历史手牌记录（<dataDir>/history/*.jsonl，即“数据库”）中每个昵称（角色）的常用指标。
 * 所有指标都按“手数”为分母统计，样本不足时比率返回 null（界面显示 —）。
 *
 * 指标口径：
 *  - 参与手数：记录 players[] 中出现的手数
 *  - 入池率（VPIP）：翻牌前主动投入筹码（跟注/加注/下注/全下，不含盲注）的手数 ÷ 参与手数
 *  - 翻前加注率（PFR）：翻牌前主动加注/下注/全下加注的手数 ÷ 参与手数
 *  - 3B率：翻前做出第二次加注（3-bet）的手数 ÷ 翻前轮到行动时面对过加注的手数
 *  - 4B率：翻前做出第三次及以上加注（4-bet+）的手数 ÷ 翻前轮到行动时面对过再加注的手数
 *  - allin率：本手任意时刻全下的手数 ÷ 参与手数
 *  - 玩到河牌率：看到河牌（公共牌发满 5 张且未在翻前/翻牌/转牌弃牌）的手数 ÷ 参与手数
 *  - 翻牌弃牌率：在翻牌圈弃牌的手数 ÷ 看到翻牌的手数
 *  - 转牌弃牌率：在转牌圈弃牌的手数 ÷ 看到转牌的手数
 *  - 收池率：收下底池（won > 0）的手数 ÷ 参与手数（与徽章「金手链」的胜率一致）
 *  - 摊牌率（WTSD）：进入摊牌（未弃牌且公开摊牌）的手数 ÷ 看到翻牌的手数
 *  - 翻前领先未收池率：摊牌且双方底牌可见时，起手牌强度（Chen 公式）严格领先其他可见底牌、
 *    进入翻牌后最终没有收池（won<=0）的手数 ÷ 翻前领先的手数（徽章「翻后的蛆」评选依据）
 *  - 河牌被反超率：摊牌且双方底牌可见的玩家中，转牌时牌力严格领先、河牌牌力反而落后的手数
 *    ÷ 转牌时牌力严格领先的手数
 *  - 偷鸡率：本人在大底池（单手总底池严格大于 1 个买入）中净亏的手数 ÷ 总对局数（参与手数）；
 *    同时累计大底池净亏 bigPotLost（最多者即徽章「鸡王」）
 *  - 盈亏：所有参与手数的净盈亏之和，附带场均盈亏、最高单局盈利/亏损
 */

const { strToCard, evaluateBest, preflopStrength } = require('./poker');

const DEFAULT_BUY_IN = 1000;
const MIN_LEADER_HANDS = 20;
const FOLD_STREETS = new Set(['preflop', 'flop', 'turn', 'river']);
const SKIP_ACTIONS = new Set(['board', 'timecard', 'timeout', 'kicked']);

function rate(num, den) {
  return den > 0 ? num / den : null;
}

function pct(n, d) {
  if (!d) return '—';
  return (Math.round((n / d) * 1000) / 10).toFixed(1) + '%';
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

/** 旧记录没有 startingChips 字段时，用各家开局筹码的中位数近似一个买入 */
function inferBuyIn(rec) {
  const direct = Number(rec && (rec.startingChips || rec.buyIn));
  if (Number.isFinite(direct) && direct > 0) return direct;
  const starts = (rec && Array.isArray(rec.players) ? rec.players : [])
    .map((p) => Number(p && p.startChips))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
  if (!starts.length) return DEFAULT_BUY_IN;
  return starts[Math.floor(starts.length / 2)];
}

/**
 * 兼容旧记录 / 测试记录：事件可能缺少 id 或 name，按 id → name → 文本前缀（“昵称 …”）依次匹配玩家。
 */
function makeEventResolver(players) {
  const byId = new Map();
  const byName = new Map();
  for (const p of players) {
    if (!p) continue;
    if (p.id != null) byId.set(p.id, p);
    if (p.name) byName.set(String(p.name), p);
  }
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);
  return (ev) => {
    if (!ev) return null;
    if (ev.id != null && byId.has(ev.id)) return byId.get(ev.id);
    if (ev.name && byName.has(String(ev.name))) return byName.get(String(ev.name));
    const text = String(ev.text || '');
    if (!text) return null;
    for (const name of names) {
      if (text === name || text.startsWith(name + ' ')) return byName.get(name);
    }
    return null;
  };
}

function newHandState(player) {
  return {
    p: player,
    vpip: false,
    pfr: false,
    threeBet: false,
    fourBet: false,
    opp3bet: false,
    opp4bet: false,
    wentAllin: false,
    foldedStreet: null,
    preflopLead: false,
    preflopLeadLost: false,
  };
}

/**
 * 分析单手牌，返回该手每位参与玩家的手级标记。
 * @param {object} rec 手牌记录
 */
function analyzeHand(rec) {
  const players = Array.isArray(rec.players) ? rec.players.filter((p) => p && p.name) : [];
  const events = Array.isArray(rec.events) ? rec.events : [];
  const board = Array.isArray(rec.board) ? rec.board : [];
  const boardLen = board.length;
  const potTotal = Number(rec.potTotal) || 0;
  const bb = Number(rec.bb) || 0;
  const buyIn = inferBuyIn(rec);

  const states = new Map();
  for (const p of players) states.set(p, newHandState(p));
  const resolve = makeEventResolver(players);

  let currentBet = bb;
  let raiseCount = 0;
  const invested = new Map();

  for (const ev of events) {
    if (!ev) continue;
    const action = String(ev.action || '');
    if (!action || SKIP_ACTIONS.has(action)) continue;
    const p = resolve(ev);
    if (!p) continue;
    let st = states.get(p);
    if (!st) { st = newHandState(p); states.set(p, st); }
    const street = String(ev.street || '');
    const amt = Number(ev.amount);
    const hasAmt = Number.isFinite(amt);

    if (action === 'allin') st.wentAllin = true;

    if (street === 'preflop') {
      if (action === 'blind') {
        const v = (invested.get(p) || 0) + (hasAmt ? amt : 0);
        invested.set(p, v);
        if (v > currentBet) currentBet = v;
        continue;
      }
      if (st.foldedStreet) continue;

      // 面对加注 / 再加注的机会（在本人行动前统计）
      if (raiseCount === 1) st.opp3bet = true;
      if (raiseCount === 2) st.opp4bet = true;

      if (action === 'fold') {
        st.foldedStreet = 'preflop';
      } else if (action === 'check') {
        // 过牌（包括大盲过牌）不计入入池
      } else if (action === 'call') {
        st.vpip = true;
        invested.set(p, (invested.get(p) || 0) + (hasAmt ? amt : 0));
      } else if (action === 'raise' || action === 'bet') {
        const target = hasAmt ? amt : currentBet;
        st.vpip = true;
        st.pfr = true;
        if (target > currentBet) {
          if (raiseCount === 1) st.threeBet = true;
          if (raiseCount >= 2) st.fourBet = true;
          raiseCount += 1;
          currentBet = target;
        }
        invested.set(p, Math.max(invested.get(p) || 0, target));
      } else if (action === 'allin') {
        const val = hasAmt ? amt : 0;
        st.vpip = true;
        if (val > currentBet) {
          // 全下加注：按一次加注计
          st.pfr = true;
          if (raiseCount === 1) st.threeBet = true;
          if (raiseCount >= 2) st.fourBet = true;
          raiseCount += 1;
          currentBet = val;
          invested.set(p, Math.max(invested.get(p) || 0, val));
        } else {
          // 全下跟注（筹码不足完整跟注额）
          invested.set(p, (invested.get(p) || 0) + val);
        }
      }
      continue;
    }

    // 翻牌后：记录首次弃牌的街
    if (action === 'fold' && FOLD_STREETS.has(street) && !st.foldedStreet) {
      st.foldedStreet = street;
    }
  }

  // 翻前起手牌强度领先（只在摊牌且底牌可见的未弃牌玩家之间比较；严格领先才算）：
  // 进入翻牌后最终没有收池 → 翻前领先未收池
  if (boardLen >= 3) {
    const showdownPlayers = [];
    for (const p of players) {
      if (p.folded) continue;
      if (!Array.isArray(p.hole) || p.hole.length !== 2) continue;
      try {
        const hole = p.hole.map(strToCard);
        if (hole.some((c) => !c || !Number.isFinite(c.r))) continue;
        const score = preflopStrength(hole);
        if (score == null) continue;
        showdownPlayers.push({ p, score });
      } catch (_) { /* 忽略损坏的底牌数据 */ }
    }
    if (showdownPlayers.length >= 2) {
      for (const c of showdownPlayers) {
        let maxOther = -Infinity;
        for (const o of showdownPlayers) {
          if (o !== c && o.score > maxOther) maxOther = o.score;
        }
        if (c.score > maxOther) {
          const st = states.get(c.p);
          if (st) {
            st.preflopLead = true;
            if (!(Number(c.p.won) > 0)) st.preflopLeadLost = true;
          }
        }
      }
    }
  }

  // 摊牌时的牌力对比：转牌严格领先 → 河牌是否被反超
  if (boardLen >= 5) {
    const contenders = [];
    for (const p of players) {
      if (p.folded) continue;
      if (!Array.isArray(p.hole) || p.hole.length !== 2) continue;
      try {
        const hole = p.hole.map(strToCard);
        const bd = board.slice(0, 5).map(strToCard);
        if (hole.some((c) => !c || !Number.isFinite(c.r)) || bd.some((c) => !c || !Number.isFinite(c.r))) continue;
        const turnScore = evaluateBest([...hole, ...bd.slice(0, 4)]).score;
        const riverScore = evaluateBest([...hole, ...bd]).score;
        contenders.push({ p, turnScore, riverScore });
      } catch (_) { /* 忽略损坏的牌面数据 */ }
    }
    if (contenders.length >= 2) {
      for (const c of contenders) {
        let maxTurnOther = -Infinity;
        let maxRiverOther = -Infinity;
        for (const o of contenders) {
          if (o === c) continue;
          if (o.turnScore > maxTurnOther) maxTurnOther = o.turnScore;
          if (o.riverScore > maxRiverOther) maxRiverOther = o.riverScore;
        }
        if (c.turnScore > maxTurnOther) {
          const st = states.get(c.p);
          if (st) {
            st.riverAhead = true;
            if (c.riverScore < maxRiverOther) st.riverOvertaken = true;
          }
        }
      }
    }
  }

  const out = [];
  for (const st of states.values()) {
    const p = st.p;
    if (st.foldedStreet == null && p.folded) st.foldedStreet = 'preflop';
    const fs = st.foldedStreet;
    const net = Number(p.net) || 0;
    const won = Number(p.won) || 0;
    const sawFlop = boardLen >= 3 && fs !== 'preflop';
    const sawTurn = boardLen >= 4 && fs !== 'preflop' && fs !== 'flop';
    const sawRiver = boardLen >= 5 && fs !== 'preflop' && fs !== 'flop' && fs !== 'turn';
    const isBigPot = potTotal > buyIn;
    out.push({
      name: String(p.name),
      vpip: st.vpip,
      pfr: st.pfr,
      threeBet: st.threeBet,
      fourBet: st.fourBet,
      opp3bet: st.opp3bet,
      opp4bet: st.opp4bet,
      wentAllin: st.wentAllin,
      sawFlop,
      sawTurn,
      sawRiver,
      flopFold: fs === 'flop',
      turnFold: fs === 'turn',
      riverFold: fs === 'river',
      preflopFold: fs === 'preflop',
      showdown: !!rec.showdown && !fs,
      preflopLead: !!st.preflopLead,
      preflopLeadLost: !!st.preflopLeadLost,
      riverAhead: !!st.riverAhead,
      riverOvertaken: !!st.riverOvertaken,
      won: won > 0,
      net,
      totalBet: Number(p.totalBet) || 0,
      bigPot: isBigPot,
      bigPotLoss: isBigPot && net < 0,
      bigPotLost: isBigPot && net < 0 ? -net : 0,
    });
  }
  return out;
}

function emptyAgg(name) {
  return {
    name,
    hands: 0,
    vpipHands: 0,
    pfrHands: 0,
    threeBetHands: 0,
    threeBetOpps: 0,
    fourBetHands: 0,
    fourBetOpps: 0,
    allinHands: 0,
    wins: 0,
    showdownHands: 0,
    showdownWins: 0,
    sawFlopHands: 0,
    sawTurnHands: 0,
    sawRiverHands: 0,
    flopFolds: 0,
    turnFolds: 0,
    riverFolds: 0,
    preflopFolds: 0,
    preflopLeadHands: 0,
    preflopLeadLostHands: 0,
    riverAhead: 0,
    riverOvertaken: 0,
    bigPotHands: 0,
    bigPotLossHands: 0,
    bigPotLost: 0,
    net: 0,
    totalBet: 0,
    maxWin: 0,
    maxLoss: 0,
    sessions: new Set(),
  };
}

/**
 * 汇总全部历史记录，计算每个角色的数据。
 * @param {object[]} records 手牌记录数组
 * @param {{minLeaderHands?: number}} [opts]
 */
function computePlayerStats(records, opts = {}) {
  const minLeaderHands = Number.isFinite(opts.minLeaderHands) ? opts.minLeaderHands : MIN_LEADER_HANDS;
  const map = new Map();
  const buyInCount = new Map();
  let handCount = 0;
  const sessionIds = new Set();

  if (Array.isArray(records)) {
    for (const rec of records) {
      if (!rec || !Array.isArray(rec.players) || !rec.players.length) continue;
      handCount += 1;
      if (rec.sessionId) sessionIds.add(String(rec.sessionId));
      const bi = inferBuyIn(rec);
      buyInCount.set(bi, (buyInCount.get(bi) || 0) + 1);

      for (const h of analyzeHand(rec)) {
        let a = map.get(h.name);
        if (!a) { a = emptyAgg(h.name); map.set(h.name, a); }
        if (rec.sessionId) a.sessions.add(String(rec.sessionId));
        a.hands += 1;
        if (h.vpip) a.vpipHands += 1;
        if (h.pfr) a.pfrHands += 1;
        if (h.threeBet) a.threeBetHands += 1;
        if (h.opp3bet) a.threeBetOpps += 1;
        if (h.fourBet) a.fourBetHands += 1;
        if (h.opp4bet) a.fourBetOpps += 1;
        if (h.wentAllin) a.allinHands += 1;
        if (h.won) a.wins += 1;
        if (h.sawFlop) {
          a.sawFlopHands += 1;
          if (h.flopFold) a.flopFolds += 1;
          if (h.showdown) {
            a.showdownHands += 1;
            if (h.won) a.showdownWins += 1;
          }
        }
        if (h.sawTurn) {
          a.sawTurnHands += 1;
          if (h.turnFold) a.turnFolds += 1;
        }
        if (h.sawRiver) {
          a.sawRiverHands += 1;
          if (h.riverFold) a.riverFolds += 1;
        }
        if (h.preflopFold) a.preflopFolds += 1;
        if (h.preflopLead) {
          a.preflopLeadHands += 1;
          if (h.preflopLeadLost) a.preflopLeadLostHands += 1;
        }
        if (h.riverAhead) {
          a.riverAhead += 1;
          if (h.riverOvertaken) a.riverOvertaken += 1;
        }
        if (h.bigPot) {
          a.bigPotHands += 1;
          if (h.bigPotLoss) a.bigPotLossHands += 1;
          a.bigPotLost += h.bigPotLost;
        }
        a.net += h.net;
        a.totalBet += h.totalBet;
        if (h.net > a.maxWin) a.maxWin = h.net;
        if (h.net < a.maxLoss) a.maxLoss = h.net;
      }
    }
  }

  let mainBuyIn = DEFAULT_BUY_IN;
  let mainCount = -1;
  for (const [bi, cnt] of buyInCount) {
    if (cnt > mainCount || (cnt === mainCount && bi < mainBuyIn)) { mainBuyIn = bi; mainCount = cnt; }
  }

  const players = [...map.values()].map((a) => ({
    name: a.name,
    hands: a.hands,
    sessions: a.sessions.size,
    vpipHands: a.vpipHands,
    vpipRate: rate(a.vpipHands, a.hands),
    pfrHands: a.pfrHands,
    pfrRate: rate(a.pfrHands, a.hands),
    threeBetHands: a.threeBetHands,
    threeBetOpps: a.threeBetOpps,
    threeBetRate: rate(a.threeBetHands, a.threeBetOpps),
    fourBetHands: a.fourBetHands,
    fourBetOpps: a.fourBetOpps,
    fourBetRate: rate(a.fourBetHands, a.fourBetOpps),
    allinHands: a.allinHands,
    allinRate: rate(a.allinHands, a.hands),
    wins: a.wins,
    winRate: rate(a.wins, a.hands),
    showdownHands: a.showdownHands,
    showdownWins: a.showdownWins,
    wtsdRate: rate(a.showdownHands, a.sawFlopHands),
    showdownWinRate: rate(a.showdownWins, a.showdownHands),
    sawFlopHands: a.sawFlopHands,
    sawTurnHands: a.sawTurnHands,
    sawRiverHands: a.sawRiverHands,
    riverRate: rate(a.sawRiverHands, a.hands),
    flopFolds: a.flopFolds,
    flopFoldRate: rate(a.flopFolds, a.sawFlopHands),
    turnFolds: a.turnFolds,
    turnFoldRate: rate(a.turnFolds, a.sawTurnHands),
    riverFolds: a.riverFolds,
    riverFoldRate: rate(a.riverFolds, a.sawRiverHands),
    preflopFolds: a.preflopFolds,
    preflopFoldRate: rate(a.preflopFolds, a.hands),
    preflopLeadHands: a.preflopLeadHands,
    preflopLeadLostHands: a.preflopLeadLostHands,
    preflopLeadLostRate: rate(a.preflopLeadLostHands, a.preflopLeadHands),
    riverAhead: a.riverAhead,
    riverOvertaken: a.riverOvertaken,
    riverOvertakenRate: rate(a.riverOvertaken, a.riverAhead),
    bigPotHands: a.bigPotHands,
    bigPotLossHands: a.bigPotLossHands,
    bigPotLost: a.bigPotLost,
    // 偷鸡率：大底池（单手底池严格大于 1 个买入）中本人净亏的手数 ÷ 总对局数（参与手数）
    chickenRate: rate(a.bigPotLossHands, a.hands),
    net: a.net,
    totalBet: a.totalBet,
    avgNet: a.hands ? a.net / a.hands : 0,
    maxWin: a.maxWin,
    maxLoss: a.maxLoss,
  }));

  players.sort((a, b) => b.hands - a.hands || b.net - a.net || a.name.localeCompare(b.name, 'zh'));

  // 「数据之最」：仅在累计参与 >= minLeaderHands 手的角色中评选（与徽章资格一致）
  const pool = players.filter((p) => p.hands >= minLeaderHands);
  const pick = (def) => {
    let best = null;
    for (const p of pool) {
      if (!def.eligible(p)) continue;
      if (!best) { best = p; continue; }
      const va = def.value(p);
      const vb = def.value(best);
      if (def.dir === 'max' ? va > vb : va < vb) best = p;
      else if (va === vb) {
        if (p.hands > best.hands) best = p;
        else if (p.hands === best.hands && p.name.localeCompare(best.name, 'zh') < 0) best = p;
      }
    }
    return best;
  };
  const leaderDefs = [
    { key: 'fish', label: '鲇鱼王', title: '入池率最高', dir: 'max', value: (p) => p.vpipRate, eligible: (p) => p.vpipHands > 0 && p.vpipRate != null, desc: (p) => '入池率 ' + pct(p.vpipHands, p.hands) + '（' + p.vpipHands + '/' + p.hands + ' 手）' },
    { key: 'rock', label: '稳如老狗', title: '入池率最低', dir: 'min', value: (p) => p.vpipRate, eligible: (p) => p.vpipRate != null, desc: (p) => '入池率 ' + pct(p.vpipHands, p.hands) + '（' + p.vpipHands + '/' + p.hands + ' 手）' },
    { key: 'chicken', label: '鸡王', title: '大底池输最多', dir: 'max', value: (p) => p.bigPotLost, eligible: (p) => p.bigPotLost > 0, desc: (p) => '大底池累计净亏 ' + fmtNum(p.bigPotLost) + '（' + p.bigPotLossHands + ' 次）' },
    { key: 'riverfish', label: '翻后的蛆', title: '翻前领先未收池率最高', dir: 'max', value: (p) => p.preflopLeadLostRate, eligible: (p) => p.preflopLeadHands > 0 && p.preflopLeadLostHands > 0, desc: (p) => '翻前领先未收池率 ' + pct(p.preflopLeadLostHands, p.preflopLeadHands) + '（' + p.preflopLeadLostHands + '/' + p.preflopLeadHands + ' 次翻前领先）' },
    { key: 'bracelet', label: '金手链', title: '收池率最高', dir: 'max', value: (p) => p.winRate, eligible: (p) => p.wins > 0 && p.winRate != null, desc: (p) => '收池率 ' + pct(p.wins, p.hands) + '（' + p.wins + '/' + p.hands + ' 手）' },
  ];
  const leaders = [];
  for (const def of leaderDefs) {
    const best = pick(def);
    if (best) leaders.push({ key: def.key, label: def.label, title: def.title, name: best.name, desc: def.desc(best) });
  }

  return {
    meta: {
      hands: handCount,
      sessions: sessionIds.size,
      players: players.length,
      buyIn: mainBuyIn,
      minLeaderHands,
    },
    players,
    leaders,
  };
}

module.exports = {
  DEFAULT_BUY_IN,
  MIN_LEADER_HANDS,
  inferBuyIn,
  computePlayerStats,
};
