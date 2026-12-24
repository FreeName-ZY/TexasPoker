'use strict';

// ---------- 牌与牌堆 ----------
const SUITS = ['s', 'h', 'd', 'c'];
const RANK_CHARS = '23456789TJQKA'; // 下标 0 => 2, 12 => A

function makeDeck() {
  const deck = [];
  for (let r = 2; r <= 14; r++) {
    for (const s of SUITS) deck.push({ r, s });
  }
  return deck;
}

function shuffle(deck, rng = Math.random) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function cardToStr(c) {
  return RANK_CHARS[c.r - 2] + c.s;
}

function strToCard(str) {
  return { r: RANK_CHARS.indexOf(str[0]) + 2, s: str[1] };
}

// ---------- 牌型评估 ----------
const CAT_NAMES = ['高牌', '一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺'];
const CAT_UNIT = 759375; // 15^5

function encode(cat, tie) {
  const slots = [0, 0, 0, 0, 0];
  for (let i = 0; i < tie.length; i++) slots[5 - tie.length + i] = tie[i];
  let v = cat;
  for (let i = 0; i < 5; i++) v = v * 15 + slots[i];
  return v; // cat * 15^5 + 5 个比较位（高位对齐）
}

function evaluate5(cards) {
  const ranks = cards.map((c) => c.r).sort((a, b) => b - a);
  const flush = cards.every((c) => c.s === cards[0].s);

  const cnt = new Map();
  for (const r of ranks) cnt.set(r, (cnt.get(r) || 0) + 1);
  const groups = [...cnt.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);

  const uniq = [...cnt.keys()].sort((a, b) => b - a);
  let straightHigh = 0;
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) straightHigh = uniq[0];
    else if (uniq[0] === 14 && uniq[1] === 5) straightHigh = 5; // A-2-3-4-5
  }

  let cat, tie;
  if (flush && straightHigh) {
    cat = 8; tie = [straightHigh];
  } else if (groups[0][1] === 4) {
    cat = 7; tie = [groups[0][0], groups[1][0]];
  } else if (groups[0][1] === 3 && groups[1][1] === 2) {
    cat = 6; tie = [groups[0][0], groups[1][0]];
  } else if (flush) {
    cat = 5; tie = ranks;
  } else if (straightHigh) {
    cat = 4; tie = [straightHigh];
  } else if (groups[0][1] === 3) {
    cat = 3; tie = [groups[0][0], ...groups.slice(1).map((g) => g[0]).sort((a, b) => b - a)];
  } else if (groups[0][1] === 2 && groups[1][1] === 2) {
    cat = 2; tie = [groups[0][0], groups[1][0], groups[2][0]];
  } else if (groups[0][1] === 2) {
    cat = 1; tie = [groups[0][0], ...groups.slice(1).map((g) => g[0]).sort((a, b) => b - a)];
  } else {
    cat = 0; tie = ranks;
  }
  return encode(cat, tie);
}

// 从 5~7 张牌中选出最好的 5 张，返回 { score, cat, name }
function evaluateBest(cards) {
  const n = cards.length;
  let best = -1;
  if (n < 5) return { score: 0, cat: 0, name: '' };
  if (n === 5) {
    best = evaluate5(cards);
  } else {
    // 穷举 C(n,5)
    for (let a = 0; a < n - 4; a++)
      for (let b = a + 1; b < n - 3; b++)
        for (let c = b + 1; c < n - 2; c++)
          for (let d = c + 1; d < n - 1; d++)
            for (let e = d + 1; e < n; e++) {
              const s = evaluate5([cards[a], cards[b], cards[c], cards[d], cards[e]]);
              if (s > best) best = s;
            }
  }
  const cat = Math.floor(best / CAT_UNIT);
  let name = CAT_NAMES[cat];
  if (cat === 8) {
    const high = best % 15; // 同花顺只有一个比较位，落在最低位
    if (high === 14) name = '皇家同花顺';
  }
  return { score: best, cat, name };
}

/**
 * 起手牌（2 张底牌）强度评分：采用 Chen 公式，分值越高越强；无法识别的牌返回 null。
 * AA=20、KK=16、AKs=12、AKo=10…用于判断“翻前起手牌牌力严格领先”（同分视为并列，不算领先）。
 * @param {{r:number,s:string}[]} cards 2 张牌（strToCard 的结果）
 */
function preflopStrength(cards) {
  if (!Array.isArray(cards) || cards.length !== 2) return null;
  const a = cards[0];
  const b = cards[1];
  if (!a || !b || !Number.isFinite(a.r) || !Number.isFinite(b.r) || !a.s || !b.s) return null;
  if (a.r < 2 || a.r > 14 || b.r < 2 || b.r > 14) return null;
  const high = Math.max(a.r, b.r);
  const low = Math.min(a.r, b.r);
  const base = (r) => (r === 14 ? 10 : r === 13 ? 8 : r === 12 ? 7 : r === 11 ? 6 : r / 2);
  if (high === low) return Math.max(base(high) * 2, 5); // 对子
  let score = base(high);
  if (a.s === b.s) score += 2; // 同花
  let gap = high - low - 1;
  if (high === 14 && low === 2) gap = 0; // A-2 视为连张
  if (gap === 1) score -= 1;
  else if (gap === 2) score -= 2;
  else if (gap === 3) score -= 4;
  else if (gap >= 4) score -= 5;
  if (high < 12 && gap <= 1) score += 1; // 两张都小于 Q 且相连/隔一张
  return score;
}

module.exports = {
  SUITS, RANK_CHARS, makeDeck, shuffle, cardToStr, strToCard,
  evaluate5, evaluateBest, CAT_NAMES, preflopStrength,
};
