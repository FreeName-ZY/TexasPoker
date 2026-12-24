'use strict';

/**
 * 牌桌徽章：根据持久化的牌局历史（<dataDir>/history/*.jsonl，即“数据库”）统计每位角色表现并评选徽章。
 *
 * 佩戴资格与评选（所有历史场次合并，按桌上昵称 name 聚合）：
 *  - 只有累计参与 >= MIN_HANDS(20) 手的角色才有徽章佩戴资格；不足 20 手不佩戴任何徽章。
 *  - 五枚徽章在全体有资格的角色中按对应指标评选（不是只在当前房间/当前牌局的玩家之间比较），
 *    每枚徽章的得主对全局固定；房间内只有昵称与得主一致的玩家才显示对应徽章。
 *  - 同一角色同时符合多枚时按优先级只佩戴靠前的一枚，其余徽章顺延给下一位符合条件且未佩戴的有资格者。
 *
 * 统计口径：
 *  - 入池率：翻牌前主动投入筹码（跟注/加注/下注/全下，不含盲注）的手数 ÷ 参与的手数
 *  - 大底池：单手总底池 > 1 个买入（startingChips）；大底池输最多 = 大底池中净亏损之和最大
 *  - 翻前领先未收池率：摊牌且双方底牌可见时，起手牌强度（Chen 公式）严格领先其他可见底牌、
 *    进入翻牌后最终没有收池（won<=0）的手数 ÷ 翻前领先的手数
 *  - 河牌被反超率：翻牌/转牌后未弃牌进入摊牌（双方底牌可见）且转牌时牌力严格领先，
 *    河牌被对手反超（河牌牌力严格落后）的手数 ÷ 转牌时严格领先的手数
 *  - 胜率：赢得底池（won > 0）的手数 ÷ 参与的手数
 *
 * 优先级：鲇鱼王 > 稳如老狗 > 鸡王 > 翻后的蛆 > 金手链；指标并列时参与手数多者优先，
 * 仍并列按昵称固定排序（与房间座位顺序无关）。
 */

const { strToCard, evaluateBest, preflopStrength } = require('./poker');

const MIN_HANDS = 20;
const DEFAULT_BUY_IN = 1000;

const BADGE_DEFS = [
  { key: 'fish', label: '鲇鱼王', title: '入池率最高', stat: 'vpip', dir: 'max' },
  { key: 'rock', label: '稳如老狗', title: '入池率最低', stat: 'vpip', dir: 'min' },
  { key: 'chicken', label: '鸡王', title: '大底池输最多', stat: 'bigPotLost', dir: 'max' },
  { key: 'riverfish', label: '翻后的蛆', title: '翻前领先未收池率最高', stat: 'preflopLeadLostRate', dir: 'max' },
  { key: 'bracelet', label: '金手链', title: '胜率最高', stat: 'winRate', dir: 'max' },
];

const VPIP_ACTIONS = new Set(['call', 'raise', 'bet', 'allin']);

function pct(n, d) {
  if (!d) return '0.0%';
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

function emptyStats(name) {
  return {
    name,
    hands: 0,
    vpipHands: 0,
    wins: 0,
    bigPotLost: 0,
    bigPotLossHands: 0,
    preflopLeadHands: 0,
    preflopLeadLostHands: 0,
    riverAhead: 0,
    riverOvertaken: 0,
  };
}

/**
 * 汇总历史记录，返回 Map<name, stats>。
 * @param {object[]} records 手牌记录数组
 */
function computeStats(records) {
  const stats = new Map();
  const ensure = (name) => {
    let s = stats.get(name);
    if (!s) { s = emptyStats(name); stats.set(name, s); }
    return s;
  };
  if (!Array.isArray(records)) return stats;

  for (const rec of records) {
    if (!rec || !Array.isArray(rec.players) || !rec.players.length) continue;
    const buyIn = inferBuyIn(rec);
    const potTotal = Number(rec.potTotal) || 0;
    const board = Array.isArray(rec.board) ? rec.board : [];
    const events = Array.isArray(rec.events) ? rec.events : [];

    const vpipIds = new Set();
    for (const ev of events) {
      if (ev && ev.street === 'preflop' && VPIP_ACTIONS.has(ev.action) && ev.id != null) vpipIds.add(ev.id);
    }

    // 翻前起手牌强度领先（摊牌且底牌可见的未弃牌玩家之间比较，严格领先才算）：进入翻牌后没有收池
    if (board.length >= 3) {
      const scored = [];
      for (const p of rec.players) {
        if (!p || p.folded) continue;
        if (!Array.isArray(p.hole) || p.hole.length !== 2) continue;
        try {
          const hole = p.hole.map(strToCard);
          if (hole.some((c) => !c || !Number.isFinite(c.r))) continue;
          const score = preflopStrength(hole);
          if (score == null) continue;
          scored.push({ p, score });
        } catch (_) { /* 忽略损坏的底牌数据 */ }
      }
      if (scored.length >= 2) {
        for (const c of scored) {
          let maxOther = -Infinity;
          for (const o of scored) {
            if (o !== c && o.score > maxOther) maxOther = o.score;
          }
          if (c.score > maxOther) {
            const s = ensure(c.p.name);
            s.preflopLeadHands += 1;
            if (!(Number(c.p.won) > 0)) s.preflopLeadLostHands += 1;
          }
        }
      }
    }

    // 摊牌且双方底牌可见的玩家：用于判断转牌领先、河牌被反超
    const contenders = [];
    if (board.length === 5) {
      for (const p of rec.players) {
        if (!p || p.folded) continue;
        if (!Array.isArray(p.hole) || p.hole.length !== 2) continue;
        try {
          const hole = p.hole.map(strToCard);
          const boardCards = board.map(strToCard);
          if (hole.some((c) => !c || !Number.isFinite(c.r)) || boardCards.some((c) => !c || !Number.isFinite(c.r))) continue;
          const turnScore = evaluateBest([...hole, ...boardCards.slice(0, 4)]).score;
          const riverScore = evaluateBest([...hole, ...boardCards]).score;
          contenders.push({ p, turnScore, riverScore });
        } catch (_) { /* 忽略损坏的牌面数据 */ }
      }
    }

    for (const p of rec.players) {
      if (!p || !p.name) continue;
      const s = ensure(p.name);
      s.hands += 1;
      if (p.id != null && vpipIds.has(p.id)) s.vpipHands += 1;
      if (Number(p.won) > 0) s.wins += 1;
      const net = Number(p.net) || 0;
      if (potTotal > buyIn && net < 0) {
        s.bigPotLost += -net;
        s.bigPotLossHands += 1;
      }
    }

    if (contenders.length >= 2) {
      for (const c of contenders) {
        let maxTurnOther = -1;
        let maxRiverOther = -1;
        for (const o of contenders) {
          if (o === c) continue;
          if (o.turnScore > maxTurnOther) maxTurnOther = o.turnScore;
          if (o.riverScore > maxRiverOther) maxRiverOther = o.riverScore;
        }
        if (c.turnScore > maxTurnOther) {
          const s = ensure(c.p.name);
          s.riverAhead += 1;
          if (c.riverScore < maxRiverOther) s.riverOvertaken += 1;
        }
      }
    }
  }

  for (const s of stats.values()) {
    s.vpipRate = s.hands ? s.vpipHands / s.hands : 0;
    s.winRate = s.hands ? s.wins / s.hands : 0;
    s.preflopLeadLostRate = s.preflopLeadHands ? s.preflopLeadLostHands / s.preflopLeadHands : 0;
    s.riverOvertakenRate = s.riverAhead ? s.riverOvertaken / s.riverAhead : 0;
  }
  return stats;
}

function valueOf(def, s) {
  switch (def.stat) {
    case 'vpip': return s.vpipRate;
    case 'bigPotLost': return s.bigPotLost;
    case 'preflopLeadLostRate': return s.preflopLeadLostRate;
    case 'riverOvertakenRate': return s.riverOvertakenRate;
    case 'winRate': return s.winRate;
    default: return 0;
  }
}

function qualifies(def, s) {
  // 是否达到参与手数门槛由候选池（computeWinners）统一判断
  if (!s) return false;
  switch (def.key) {
    case 'fish': return s.vpipHands > 0;
    case 'rock': return true;
    case 'chicken': return s.bigPotLost > 0;
    case 'riverfish': return s.preflopLeadHands > 0 && s.preflopLeadLostHands > 0;
    case 'bracelet': return s.wins > 0;
    default: return false;
  }
}

function isBetter(def, a, b) {
  const va = valueOf(def, a);
  const vb = valueOf(def, b);
  if (va !== vb) return def.dir === 'max' ? va > vb : va < vb;
  if (a.hands !== b.hands) return a.hands > b.hands;
  // 完全并列时按昵称固定排序，保证不同房间、不同入座顺序下得主一致
  const na = String(a.name || '');
  const nb = String(b.name || '');
  if (na !== nb) return na < nb;
  return false;
}

function describeBadge(def, s) {
  switch (def.key) {
    case 'fish': return '入池率 ' + pct(s.vpipHands, s.hands) + '（' + s.vpipHands + '/' + s.hands + ' 手）';
    case 'rock': return '入池率 ' + pct(s.vpipHands, s.hands) + '（' + s.vpipHands + '/' + s.hands + ' 手）';
    case 'chicken': return '大底池累计输 ' + fmtNum(s.bigPotLost) + '（' + s.bigPotLossHands + ' 次）';
    case 'riverfish': return '翻前领先未收池率 ' + pct(s.preflopLeadLostHands, s.preflopLeadHands) + '（' + s.preflopLeadLostHands + '/' + s.preflopLeadHands + ' 次翻前领先）';
    case 'bracelet': return '胜率 ' + pct(s.wins, s.hands) + '（' + s.wins + '/' + s.hands + ' 手）';
    default: return '';
  }
}

/**
 * 在数据库中所有“有资格”的角色（累计参与 >= minHands 手）之间评选五枚徽章。
 * @param {object[]} records 历史手牌记录
 * @param {number} [minHands=MIN_HANDS] 资格门槛
 * @returns {Map<string, object>} 角色昵称 -> badge
 */
function computeWinners(records, minHands = MIN_HANDS) {
  const stats = computeStats(records);
  const pool = [];
  for (const s of stats.values()) {
    if (s.hands >= minHands) pool.push(s);
  }
  const winners = new Map();
  const usedNames = new Set();
  for (const def of BADGE_DEFS) {
    let best = null;
    for (const s of pool) {
      if (usedNames.has(s.name)) continue;
      if (!qualifies(def, s)) continue;
      if (!best || isBetter(def, s, best)) best = s;
    }
    if (!best) continue;
    usedNames.add(best.name);
    winners.set(best.name, {
      key: def.key,
      label: def.label,
      title: def.title,
      desc: describeBadge(def, best),
      stat: def.stat,
      value: valueOf(def, best),
    });
  }
  return winners;
}

/**
 * 给当前房间里的玩家佩戴徽章：得主先在全体有资格角色中评出（computeWinners），
 * 房间内昵称与得主一致的玩家才佩戴；每人最多一枚（同昵称多人入座时只给座位序靠前者）。
 * @param {object[]} records 历史手牌记录
 * @param {{id:string,name:string}[]} players 房间内玩家（按座位顺序）
 * @returns {Object<string, object>} playerId -> badge
 */
function assignBadges(records, players) {
  const list = Array.isArray(players) ? players.filter((p) => p && p.id && p.name) : [];
  if (!list.length) return {};
  const winners = computeWinners(records);
  const usedNames = new Set();
  const out = {};
  for (const pl of list) {
    if (usedNames.has(pl.name)) continue;
    const badge = winners.get(pl.name);
    if (!badge) continue;
    usedNames.add(pl.name);
    out[pl.id] = badge;
  }
  return out;
}

module.exports = {
  MIN_HANDS,
  DEFAULT_BUY_IN,
  BADGE_DEFS,
  computeStats,
  computeWinners,
  assignBadges,
  inferBuyIn,
};
