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

module.exports = {
  SUITS, RANK_CHARS, makeDeck, shuffle, cardToStr, strToCard,
  evaluate5, evaluateBest, CAT_NAMES,
};
