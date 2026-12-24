(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const api = window.pokerHistory;
  const SUIT_SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
  const STREET_LABELS = { preflop: '翻牌前', flop: '翻牌圈', turn: '转牌圈', river: '河牌圈', showdown: '摊牌' };

  let dirs = [];
  let sessions = [];
  let currentId = null;
  let current = null;          // { sessionId, sourceDir, sourceLabel, records }
  let openHands = new Set();   // 当前场次中展开的手号
  let lastFp = '';
  let pollTimer = null;
  let toastTimer = null;
  let statsScope = 'all';      // 'all' 全部场次 / 'session' 当前场次
  let statsData = null;
  let statsLoading = false;
  let statsErr = '';
  let statsSeq = 0;

  /* ==================== 工具 ==================== */
  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtTime(ts) {
    const d = new Date(ts || Date.now());
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function fmtDateTime(ts) {
    const d = new Date(ts || Date.now());
    return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function fmtDuration(ms) {
    const sec = Math.max(0, Math.round((ms || 0) / 1000));
    if (sec < 60) return sec + ' 秒';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + ' 分钟';
    return Math.floor(min / 60) + ' 小时 ' + (min % 60) + ' 分钟';
  }
  function cardToken(c) {
    if (!c || c.length < 2) return '';
    const suit = c[1];
    const rank = c[0] === 'T' ? '10' : c[0];
    return '<span class="hcard' + ((suit === 'h' || suit === 'd') ? ' red' : '') + '">' +
      esc(rank + (SUIT_SYM[suit] || '')) + '</span>';
  }
  function cardsInline(arr) { return (arr || []).map(cardToken).join(''); }
  function cardLabel(c) {
    if (!c || c.length < 2) return '';
    return (c[0] === 'T' ? '10' : c[0]) + (SUIT_SYM[c[1]] || '');
  }
  function errMsg(e) { return (e && e.message) ? e.message : String(e); }
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }
  function sessionMeta(id) { return sessions.find((s) => s.sessionId === id) || null; }

  function pctStr(r) { return r == null ? '—' : (r * 100).toFixed(1) + '%'; }
  function fmtSigned(n) {
    const v = Math.round(Number(n) || 0);
    return (v > 0 ? '+' : '') + fmt(v);
  }
  function rateCell(rate, num, den, extra) {
    if (!den || rate == null) {
      return '<div class="st-cell"><span class="st-na">—</span>' +
        (extra ? '<small class="st-sub">' + esc(extra) + '</small>' : '') + '</div>';
    }
    return '<div class="st-cell"><b class="st-val">' + pctStr(rate) + '</b>' +
      '<small class="st-sub">' + num + '/' + den + (extra ? ' · ' + esc(extra) : '') + '</small></div>';
  }

  /* ==================== 数据加载 ==================== */
  function fingerprint(res) {
    return JSON.stringify([
      (res.sessions || []).map((s) => [s.sessionId, s.hands, s.mtime]),
      (res.dirs || []).map((d) => [d.path, !!d.exists]),
    ]);
  }

  function applyList(res) {
    dirs = res.dirs || [];
    sessions = res.sessions || [];
    renderDirs();
    renderSessions();
  }

  async function reload(opts = {}) {
    let res;
    try {
      res = await api.list();
    } catch (e) {
      toast('读取记录失败：' + errMsg(e));
      return;
    }
    lastFp = fingerprint(res);
    applyList(res);
    if (!sessions.length) {
      currentId = null; current = null;
      statsData = null; statsLoading = false; statsErr = '';
      renderSummary(); renderHands(); renderStats();
      return;
    }
    if (opts.selectId && sessions.some((s) => s.sessionId === opts.selectId)) {
      if (opts.selectId !== currentId) openHands = new Set();
      currentId = opts.selectId;
    } else if (!currentId || !sessions.some((s) => s.sessionId === currentId)) {
      currentId = sessions[0].sessionId;
      openHands = new Set();
    }
    await loadCurrent({ keepOpen: !!opts.keepOpen });
  }

  async function loadCurrent(opts = {}) {
    const id = currentId;
    if (!id) { current = null; renderSummary(); renderHands(); loadStats(); return; }
    renderSessions();
    let d;
    try {
      d = await api.session(id);
    } catch (e) {
      d = { sessionId: id, records: [] };
    }
    if (currentId !== id) return; // 期间已切换到其他场次
    current = {
      sessionId: id,
      sourceDir: d.sourceDir || '',
      sourceLabel: d.sourceLabel || '',
      records: d.records || [],
    };
    if (!opts.keepOpen && !current.records.length) openHands = new Set();
    renderSummary();
    renderHands();
    loadStats();
  }

  async function poll() {
    if (document.hidden) return;
    let res;
    try { res = await api.list(); } catch (_) { return; }
    const fp = fingerprint(res);
    if (fp === lastFp) return;
    lastFp = fp;
    applyList(res);
    if (!sessions.length) {
      currentId = null; current = null;
      statsData = null; statsLoading = false; statsErr = '';
      renderSummary(); renderHands(); renderStats();
      return;
    }
    if (!currentId || !sessions.some((s) => s.sessionId === currentId)) {
      currentId = sessions[0].sessionId;
      openHands = new Set();
    }
    await loadCurrent({ keepOpen: true });
  }

  /* ==================== 左侧：场次与目录 ==================== */
  function renderSessions() {
    const box = $('sessions');
    $('session-count').textContent = sessions.length ? sessions.length + ' 场' : '';
    box.innerHTML = '';
    if (!sessions.length) {
      box.innerHTML = '<div class="sessions-empty">还没有记录</div>';
      return;
    }
    for (const s of sessions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'session' + (s.sessionId === currentId ? ' active' : '');
      btn.dataset.sessionId = s.sessionId;
      const src = s.sourceLabel || '记录';
      btn.innerHTML = '<b>房间 ' + esc(s.roomId || '????') + '</b>' +
        '<span class="s-sub">' + esc(fmtTime(s.startedAt)) + ' · <i>' + esc(String(s.hands || 0)) + ' 手</i> · ' + esc(src) + '</span>';
      btn.addEventListener('click', () => {
        if (currentId === s.sessionId) return;
        currentId = s.sessionId;
        openHands = new Set();
        loadCurrent();
      });
      box.appendChild(btn);
    }
  }

  function renderDirs() {
    const box = $('dirs');
    box.innerHTML = '';
    for (const d of dirs) {
      const item = document.createElement('div');
      item.className = 'dir-item' + (d.exists ? '' : ' missing');

      const top = document.createElement('div');
      top.className = 'dir-top';
      const kind = document.createElement('span');
      kind.className = 'dir-kind';
      kind.textContent = d.label || '目录';
      const state = document.createElement('span');
      state.className = 'dir-state' + (d.exists ? ' ok' : '');
      state.textContent = d.exists ? '有记录' : '尚未生成';
      top.appendChild(kind);
      top.appendChild(state);

      const p = document.createElement('div');
      p.className = 'dir-path';
      p.textContent = d.path;
      p.title = d.path;

      const ops = document.createElement('div');
      ops.className = 'dir-ops';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.textContent = '打开';
      openBtn.addEventListener('click', async () => {
        const err = await api.openDir(d.path);
        if (err) toast('无法打开：' + err);
      });
      ops.appendChild(openBtn);
      if (d.kind === 'custom') {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'danger';
        rm.textContent = '移除';
        rm.title = '从查看器的搜索目录中移除（不会删除文件）';
        rm.addEventListener('click', async () => {
          try {
            const res = await api.removeDir(d.path);
            lastFp = fingerprint(res);
            applyList(res);
            if (!sessions.length) {
              currentId = null; current = null;
              statsData = null; statsLoading = false; statsErr = '';
              renderSummary(); renderHands(); renderStats();
            } else await reload({ keepOpen: true });
            toast('已移除该目录（文件仍保留在原处）');
          } catch (e) {
            toast('移除失败：' + errMsg(e));
          }
        });
        ops.appendChild(rm);
      }

      item.appendChild(top);
      item.appendChild(p);
      item.appendChild(ops);
      box.appendChild(item);
    }
  }

  /* ==================== 右侧：场次汇总 ==================== */
  function renderSummary() {
    const box = $('summary');
    const recs = (current && current.records) || [];
    if (!recs.length) { box.innerHTML = ''; return; }

    const first = recs[0];
    const last = recs[recs.length - 1];
    let totalPot = 0;
    let maxPot = 0;
    const byPlayer = new Map();
    for (const rec of recs) {
      const pot = Number(rec.potTotal || 0);
      totalPot += pot;
      if (pot > maxPot) maxPot = pot;
      for (const p of rec.players || []) {
        const key = p.name || '?';
        if (!byPlayer.has(key)) byPlayer.set(key, { name: key, net: 0, hands: 0, wins: 0 });
        const agg = byPlayer.get(key);
        agg.hands += 1;
        agg.net += Number(p.net || 0);
        if (Number(p.net || 0) > 0) agg.wins += 1;
      }
    }
    const board = [...byPlayer.values()].sort((a, b) => b.net - a.net || a.name.localeCompare(b.name, 'zh'));
    const avgPot = Math.round(totalPot / recs.length);
    const duration = (last.endedAt || 0) - (first.startedAt || 0);

    const meta = sessionMeta(current.sessionId);
    const roomId = first.roomId || (meta && meta.roomId) || '????';

    let html = '<div class="sum-top">' +
      '<span class="sum-title">房间 ' + esc(roomId) + '<small>' + esc(fmtDateTime(first.startedAt)) + ' 开始</small></span>' +
      '<span class="sum-src" title="' + esc(current.sourceDir || '') + '">' +
        esc(current.sourceLabel || '记录') + (current.sourceDir ? ' · ' + esc(current.sourceDir) : '') +
      '</span>' +
      '</div>';
    html += '<div class="sum-meta">共 ' + recs.length + ' 手 · 用时约 ' + esc(fmtDuration(duration)) +
      ' · 盲注 ' + esc(first.sb) + '/' + esc(first.bb) + '</div>';
    html += '<div class="sum-stats">' +
      '<div class="stat"><span>总底池</span><b>' + fmt(totalPot) + '</b></div>' +
      '<div class="stat"><span>最大底池</span><b>' + fmt(maxPot) + '</b></div>' +
      '<div class="stat"><span>平均底池</span><b class="gold">' + fmt(avgPot) + '</b></div>' +
      '</div>';
    if (board.length) {
      html += '<div class="players">' + board.map((p) => {
        const cls = p.net > 0 ? 'win' : (p.net < 0 ? 'lose' : 'zero');
        const netTxt = (p.net > 0 ? '+' : '') + fmt(p.net);
        return '<span class="pchip"><b>' + esc(p.name) + '</b>' +
          '<span class="p-net ' + cls + '">' + netTxt + '</span>' +
          '<small>' + p.hands + ' 手' + (p.wins ? ' · 赢 ' + p.wins + ' 次' : '') + '</small></span>';
      }).join('') + '</div>';
    }
    box.innerHTML = html;
  }

  /* ==================== 右侧：角色数据统计 ==================== */
  const STAT_COLS = [
    { key: 'hands', label: '手数', tip: '参与的手牌总数（跨场次合计）', cell: (p) =>
      '<div class="st-cell"><b class="st-val">' + p.hands + '</b>' +
      (p.sessions > 1 ? '<small class="st-sub">' + p.sessions + ' 场</small>' : '') + '</div>' },
    { key: 'vpip', label: '入池率', tip: '翻牌前主动投入筹码（跟注/加注/下注/全下，不含盲注）的手数 ÷ 参与手数', cell: (p) =>
      rateCell(p.vpipRate, p.vpipHands, p.hands) },
    { key: 'pfr', label: '翻前加注率', tip: '翻牌前主动加注/下注/全下加注的手数 ÷ 参与手数', cell: (p) =>
      rateCell(p.pfrRate, p.pfrHands, p.hands) },
    { key: 'threeBet', label: '3B率', tip: '翻前做出第二次加注（3-bet，含全下加注）的手数 ÷ 翻前轮到行动时面对过加注的手数', cell: (p) =>
      rateCell(p.threeBetRate, p.threeBetHands, p.threeBetOpps) },
    { key: 'fourBet', label: '4B率', tip: '翻前做出第三次及以上加注（4-bet+）的手数 ÷ 翻前轮到行动时面对过再加注的手数', cell: (p) =>
      rateCell(p.fourBetRate, p.fourBetHands, p.fourBetOpps) },
    { key: 'allin', label: 'allin率', tip: '本手任意时刻全下（全下加注或全下跟注）的手数 ÷ 参与手数', cell: (p) =>
      rateCell(p.allinRate, p.allinHands, p.hands) },
    { key: 'river', label: '玩到河牌率', tip: '看到河牌（公共牌发满 5 张且未在翻前/翻牌/转牌弃牌）的手数 ÷ 参与手数', cell: (p) =>
      rateCell(p.riverRate, p.sawRiverHands, p.hands) },
    { key: 'flopFold', label: '翻牌弃牌率', tip: '在翻牌圈弃牌的手数 ÷ 看到翻牌的手数', cell: (p) =>
      rateCell(p.flopFoldRate, p.flopFolds, p.sawFlopHands) },
    { key: 'turnFold', label: '转牌弃牌率', tip: '在转牌圈弃牌的手数 ÷ 看到转牌的手数', cell: (p) =>
      rateCell(p.turnFoldRate, p.turnFolds, p.sawTurnHands) },
    { key: 'win', label: '收池率', tip: '收下底池（won > 0）的手数 ÷ 参与手数（与徽章「金手链」胜率同口径）', cell: (p) =>
      rateCell(p.winRate, p.wins, p.hands) },
    { key: 'wtsd', label: '摊牌率', tip: '进入摊牌（未弃牌且公开摊牌）的手数 ÷ 看到翻牌的手数', cell: (p) =>
      rateCell(p.wtsdRate, p.showdownHands, p.sawFlopHands) },
    { key: 'riverOvertaken', label: '河牌被反超率', tip: '摊牌且双方底牌可见时，转牌牌力严格领先、河牌反而落后的手数 ÷ 转牌严格领先的手数', cell: (p) =>
      rateCell(p.riverOvertakenRate, p.riverOvertaken, p.riverAhead) },
    { key: 'preflopLeadLost', label: '翻前领先未收池率', tip: '摊牌且双方底牌可见时，起手牌强度（Chen 公式）严格领先其他可见底牌、进入翻牌后没有收池的手数 ÷ 翻前领先的手数；用于评选徽章「翻后的蛆」', cell: (p) =>
      rateCell(p.preflopLeadLostRate, p.preflopLeadLostHands, p.preflopLeadHands) },
    { key: 'chicken', label: '偷鸡率', tip: '本人在大底池（单手底池总额严格大于 1 个买入）净亏的手数 ÷ 总对局数（参与手数）；副标为大底池累计净亏（最多者即徽章「鸡王」）', cell: (p) =>
      rateCell(p.chickenRate, p.bigPotLossHands, p.hands,
        p.bigPotHands > 0 ? ('大底池亏 ' + fmt(p.bigPotLost)) : '未参与大底池') },
    { key: 'net', label: '盈亏', tip: '所有参与手数的净盈亏之和；副标为场均盈亏', cell: (p) => {
      const cls = p.net > 0 ? ' s-win' : (p.net < 0 ? ' s-lose' : '');
      return '<div class="st-cell"><b class="st-val' + cls + '">' + fmtSigned(p.net) + '</b>' +
        '<small class="st-sub">场均 ' + fmtSigned(p.avgNet) + '</small></div>';
    } },
  ];

  const STAT_HELP = [
    ['入池率（VPIP）', '翻牌前主动投入筹码（跟注/加注/下注/全下，不含盲注）的手数 ÷ 参与手数。'],
    ['翻前加注率（PFR）', '翻牌前主动加注/下注/全下加注的手数 ÷ 参与手数。'],
    ['3B率', '翻前做出第二次加注（3-bet，全下加注同样计入）的手数 ÷ 翻前轮到行动时面对过加注的手数。'],
    ['4B率', '翻前做出第三次及以上加注（4-bet+）的手数 ÷ 翻前轮到行动时面对过再加注的手数。'],
    ['allin率', '本手任意时刻全下（全下加注或筹码不足的全下跟注）的手数 ÷ 参与手数。'],
    ['玩到河牌率', '看到河牌（公共牌发满 5 张，且本人未在翻前/翻牌/转牌弃牌）的手数 ÷ 参与手数。'],
    ['翻牌弃牌率', '在翻牌圈首次弃牌的手数 ÷ 看到翻牌的手数（翻前已弃牌的不计入分母）。'],
    ['转牌弃牌率', '在转牌圈首次弃牌的手数 ÷ 看到转牌的手数（翻前/翻牌已弃牌的不计入分母）。'],
    ['收池率', '收下底池（won > 0）的手数 ÷ 参与手数；与徽章「金手链」的胜率口径一致。'],
    ['摊牌率（WTSD）', '进入摊牌（未弃牌且公开摊牌）的手数 ÷ 看到翻牌的手数。'],
    ['河牌被反超率', '摊牌且双方底牌可见时，转牌牌力严格领先、河牌牌力反而落后的手数 ÷ 转牌严格领先的手数。'],
    ['翻前领先未收池率', '摊牌且双方底牌可见时，起手牌强度（Chen 公式）严格领先其他可见底牌、进入翻牌后最终没有收池（won ≤ 0）的手数 ÷ 翻前领先的手数；与徽章「翻后的蛆」口径一致（仅统计至少两名可见底牌的摊牌手牌）。'],
    ['偷鸡率', '本人在大底池（单手底池总额严格大于 1 个买入积分）中净亏的手数 ÷ 总对局数（参与手数）；单元格副标同时显示大底池累计净亏，累计净亏最多者即徽章「鸡王」。'],
    ['盈亏', '所有参与手数的净盈亏之和（+ 为赢、- 为输）；副标为场均盈亏。'],
    ['数据之最', '仅在累计参与达到 20 手（与徽章资格相同）的角色中评选；不足 20 手的新角色只显示数据、不参与之最。'],
  ];

  function playerDetail(p) {
    return [
      p.name + '：参与 ' + p.hands + ' 手（' + p.sessions + ' 场）',
      '入池率 ' + pctStr(p.vpipRate) + '（' + p.vpipHands + '/' + p.hands + '）',
      '翻前加注率 ' + pctStr(p.pfrRate) + '（' + p.pfrHands + '/' + p.hands + '）',
      '3B率 ' + pctStr(p.threeBetRate) + '（' + p.threeBetHands + '/' + p.threeBetOpps + '）',
      '4B率 ' + pctStr(p.fourBetRate) + '（' + p.fourBetHands + '/' + p.fourBetOpps + '）',
      'allin率 ' + pctStr(p.allinRate) + '（' + p.allinHands + '/' + p.hands + '）',
      '玩到河牌率 ' + pctStr(p.riverRate) + '（' + p.sawRiverHands + '/' + p.hands + '）',
      '翻牌弃牌率 ' + pctStr(p.flopFoldRate) + '（' + p.flopFolds + '/' + p.sawFlopHands + '）',
      '转牌弃牌率 ' + pctStr(p.turnFoldRate) + '（' + p.turnFolds + '/' + p.sawTurnHands + '）',
      '收池率 ' + pctStr(p.winRate) + '（' + p.wins + '/' + p.hands + '）',
      '摊牌率 ' + pctStr(p.wtsdRate) + '（' + p.showdownHands + '/' + p.sawFlopHands + '）',
      '河牌被反超率 ' + pctStr(p.riverOvertakenRate) + '（' + p.riverOvertaken + '/' + p.riverAhead + '）',
      '翻前领先未收池率 ' + pctStr(p.preflopLeadLostRate) + '（' + p.preflopLeadLostHands + '/' + p.preflopLeadHands + '）',
      '偷鸡率 ' + pctStr(p.chickenRate) + '（' + p.bigPotLossHands + '/' + p.hands + ' 手，大底池参与 ' + p.bigPotHands + ' 手、净亏 ' + fmt(p.bigPotLost) + '）',
      '盈亏 ' + fmtSigned(p.net) + '（场均 ' + fmtSigned(p.avgNet) + '，最高 ' + fmtSigned(p.maxWin) + '，最低 ' + fmtSigned(p.maxLoss) + '）',
    ].join('\n');
  }

  function bindScopeButtons(box) {
    box.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.scope === 'session' ? 'session' : 'all';
        if (next === statsScope) return;
        statsScope = next;
        loadStats();
      });
    });
  }

  function renderStats() {
    const box = $('stats');
    if (!box) return;
    if (!sessions.length && !current) {
      box.innerHTML = '';
      box.classList.remove('show');
      return;
    }
    box.classList.add('show');

    const scopeBtns = '<div class="stats-scope">' +
      '<button type="button" class="seg-btn' + (statsScope === 'all' ? ' active' : '') + '" data-scope="all" title="汇总所有记录文件夹里的全部场次">全部场次</button>' +
      '<button type="button" class="seg-btn' + (statsScope === 'session' ? ' active' : '') + '" data-scope="session" title="只统计当前选中的场次">当前场次</button>' +
      '</div>';

    const meta = (statsData && statsData.meta) || null;
    const info = meta
      ? '<small>共 ' + meta.players + ' 个角色 · ' + meta.hands + ' 手 · ' + meta.sessions + ' 场 · 大底池门槛：单手底池 &gt; 1 个买入（' + fmt(meta.buyIn) + '）</small>'
      : '';
    let html = '<div class="stats-head"><div class="stats-title">角色数据统计' + info + '</div>' + scopeBtns + '</div>';

    if (statsLoading && !statsData) {
      box.innerHTML = html + '<div class="stats-msg">正在统计…</div>';
      bindScopeButtons(box);
      return;
    }
    if (statsErr) {
      box.innerHTML = html + '<div class="stats-msg">' + esc(statsErr) + '</div>';
      bindScopeButtons(box);
      return;
    }
    if (!statsData || !Array.isArray(statsData.players) || !statsData.players.length) {
      box.innerHTML = html + '<div class="stats-msg">' + (statsScope === 'session' ? '当前场次还没有可统计的手牌记录' : '还没有可统计的牌局记录') + '</div>';
      bindScopeButtons(box);
      return;
    }

    if (Array.isArray(statsData.leaders) && statsData.leaders.length) {
      html += '<div class="stats-leaders">' +
        statsData.leaders.map((l) =>
          '<span class="sl-chip" title="' + esc(l.title + ' · ' + l.desc) + '"><i>' + esc(l.label) + '</i>' +
          '<b>' + esc(l.name) + '</b><em>' + esc(l.desc) + '</em></span>'
        ).join('') + '</div>';
    }

    html += '<div class="stats-scroll"><table class="stats-table"><thead><tr>' +
      '<th class="st-name" title="角色昵称（按参与手数排序）">角色</th>' +
      STAT_COLS.map((c) => '<th title="' + esc(c.tip) + '">' + esc(c.label) + '</th>').join('') +
      '</tr></thead><tbody>';
    for (const p of statsData.players) {
      html += '<tr title="' + esc(playerDetail(p)) + '">' +
        '<td class="st-name"><b>' + esc(p.name) + '</b></td>' +
        STAT_COLS.map((c) => '<td>' + c.cell(p) + '</td>').join('') +
        '</tr>';
    }
    html += '</tbody></table></div>';

    html += '<details class="stats-help"><summary>指标口径说明</summary><ul>' +
      STAT_HELP.map(([k, v]) => '<li><b>' + esc(k) + '</b>：' + esc(v) + '</li>').join('') +
      '</ul></details>';

    box.innerHTML = html;
    bindScopeButtons(box);
  }

  async function loadStats() {
    if (!api || !api.stats) return;
    if (!sessions.length && !current) {
      statsData = null; statsLoading = false; statsErr = '';
      renderStats();
      return;
    }
    const seq = ++statsSeq;
    statsLoading = true;
    statsErr = '';
    statsData = null;
    renderStats();
    let res;
    try {
      res = await api.stats({ scope: statsScope, sessionId: currentId || '' });
    } catch (e) {
      if (seq !== statsSeq) return;
      statsLoading = false;
      statsErr = '读取统计失败：' + errMsg(e);
      renderStats();
      return;
    }
    if (seq !== statsSeq) return;
    statsLoading = false;
    if (res && Array.isArray(res.players)) {
      statsData = res;
    } else {
      statsData = null;
      statsErr = '统计结果为空';
    }
    renderStats();
  }

  /* ==================== 右侧：手牌列表 ==================== */
  function buildHandItem(rec) {
    const item = document.createElement('div');
    item.className = 'hand-item' + (openHands.has(rec.handNo) ? ' open' : '');
    item.dataset.handNo = String(rec.handNo);

    const boardHtml = rec.board && rec.board.length
      ? '<span class="hist-muted">' + cardsInline(rec.board) + '</span>' : '';
    const winTxt = (rec.winners || []).map((w) =>
      '<b>' + esc(w.name) + '</b> +' + fmt(w.amount) +
      (w.handName ? '（' + esc(w.handName) + '）' : '')
    ).join('，') || '—';

    let html = '<div class="hand-summary">' +
      '<span class="hand-no">第 ' + esc(String(rec.handNo)) + ' 手</span>' +
      '<span class="hand-time">' + esc(fmtTime(rec.endedAt || rec.startedAt)) + '</span>' +
      '<span class="hand-tag' + (rec.showdown ? ' sd' : '') + '">' + (rec.showdown ? '摊牌' : '弃牌结束') + '</span>' +
      boardHtml +
      '<span class="hand-winners">' + winTxt + '</span>' +
      '<span class="hand-arrow">' + (openHands.has(rec.handNo) ? '收起 ▴' : '展开 ▾') + '</span>' +
      '</div>';

    html += '<div class="hand-body">';
    if (rec.button && rec.button.name) {
      html += '<div class="hist-pots">庄家：<b>' + esc(rec.button.name) + '</b> · 盲注 ' + esc(rec.sb) + '/' + esc(rec.bb) + '</div>';
    }
    if (rec.board && rec.board.length) {
      html += '<div class="hist-pots">公共牌：' + cardsInline(rec.board) + '</div>';
    }
    html += '<table class="hist-table"><thead><tr><th>玩家</th><th>底牌</th><th>筹码变化</th><th>盈亏</th><th>结果</th></tr></thead><tbody>';
    (rec.players || []).forEach((p) => {
      const hole = p.hole && p.hole.length
        ? cardsInline(p.hole)
        : '<span class="hist-muted">' + (p.folded ? '已弃牌' : '未亮牌') + '</span>';
      const stack = '<span class="hist-stack">' + fmt(p.startChips) + ' → ' + fmt(p.endChips) + '</span>';
      const netCls = p.net > 0 ? 'hist-win' : (p.net < 0 ? 'hist-lose' : 'hist-net0');
      const netTxt = (p.net > 0 ? '+' : '') + fmt(p.net);
      const res = p.handName ? esc(p.handName) : (p.folded ? '<span class="hist-muted">弃牌</span>' : '<span class="hist-muted">—</span>');
      html += '<tr><td>' + esc(p.name) + '</td><td>' + hole + '</td><td>' + stack + '</td><td class="' + netCls + '">' + netTxt + '</td><td>' + res + '</td></tr>';
    });
    html += '</tbody></table>';

    if (rec.potTotal) {
      let potTxt = '总底池 <b>' + fmt(rec.potTotal) + '</b>';
      if (rec.pots && rec.pots.length > 1) {
        potTxt += '（' + rec.pots.map((pt, i) =>
          (i === 0 ? '主池 ' : '边池' + i + ' ') + fmt(pt.amount) + ' → ' + esc((pt.winners || []).join('、'))
        ).join('；') + '）';
      } else if (rec.pots && rec.pots.length === 1 && (rec.pots[0].winners || []).length) {
        potTxt += ' → ' + esc(rec.pots[0].winners.join('、'));
      }
      html += '<div class="hist-pots">' + potTxt + '</div>';
    }

    let cur = null;
    (rec.events || []).forEach((ev) => {
      if (ev.street !== cur) {
        cur = ev.street;
        html += '<div class="tl-street">' + esc(STREET_LABELS[cur] || cur) + '</div>';
      }
      const cls = 'tl-line' + (ev.action === 'board' ? ' board' : '') + (ev.action === 'kicked' ? ' kick' : '');
      html += '<div class="' + cls + '">' + esc(ev.text || '') + '</div>';
    });
    html += '</div>';

    item.innerHTML = html;
    const sum = item.querySelector('.hand-summary');
    sum.addEventListener('click', () => {
      const isOpen = item.classList.toggle('open');
      if (isOpen) openHands.add(rec.handNo); else openHands.delete(rec.handNo);
      item.querySelector('.hand-arrow').textContent = isOpen ? '收起 ▴' : '展开 ▾';
    });
    return item;
  }

  function renderHands() {
    const box = $('hands');
    const recs = (current && current.records) || [];
    if (!recs.length) {
      if (!sessions.length) {
        box.innerHTML = '<div class="empty">' +
          '<h3>还没有牌局记录</h3>' +
          '打过的每一手牌结束后，记录会自动保存到本机。<br>' +
          '<div class="empty-tips">' +
          '• 桌面版（德州扑克.exe）：<code>%APPDATA%\\TexasPoker\\history</code><br>' +
          '• 网页版（npm start）：项目目录下的 <code>data\\history</code><br>' +
          '• 记录放在其他位置时，点右上角「添加文件夹」选择它<br>' +
          '• 也可以把记录文件夹或 .jsonl 文件所在的目录拖到本窗口' +
          '</div><br>' +
          '左侧列出了当前查找的所有文件夹；点「打开」可直接查看目录内容。' +
          '</div>';
      } else {
        box.innerHTML = '<div class="empty"><h3>这个场次还没有打完的手牌</h3>每打完一手，这里会自动出现记录。</div>';
      }
      return;
    }
    box.innerHTML = '';
    recs.slice().reverse().forEach((rec) => box.appendChild(buildHandItem(rec)));
  }

  /* ==================== 导出 ==================== */
  function buildMarkdown() {
    const recs = (current && current.records) || [];
    if (!recs.length) return '';
    const first = recs[0];
    const last = recs[recs.length - 1];
    const roomId = first.roomId || '????';
    const lines = [];
    lines.push('# 德州扑克牌局记录 · 房间 ' + roomId);
    lines.push('');
    lines.push('- 场次：' + current.sessionId);
    lines.push('- 时间：' + fmtDateTime(first.startedAt) + ' ~ ' + fmtDateTime(last.endedAt || last.startedAt));
    lines.push('- 手数：' + recs.length + ' 手');
    lines.push('');
    for (const rec of recs) {
      lines.push('## 第 ' + rec.handNo + ' 手（' + fmtTime(rec.startedAt) + ' · 盲注 ' + rec.sb + '/' + rec.bb +
        (rec.button && rec.button.name ? ' · 庄家 ' + rec.button.name : '') + '）');
      if (rec.board && rec.board.length) lines.push('- 公共牌：' + rec.board.map(cardLabel).join(' '));
      lines.push('- 底池：' + fmt(rec.potTotal) +
        (rec.pots && rec.pots.length ? '（' + rec.pots.map((pt, i) =>
          (i === 0 ? '主池 ' : '边池' + i + ' ') + fmt(pt.amount) + ' → ' + ((pt.winners || []).join('、'))
        ).join('；') + '）' : ''));
      (rec.players || []).forEach((p) => {
        const hole = p.hole && p.hole.length ? p.hole.map(cardLabel).join(' ') : (p.folded ? '已弃牌' : '未亮牌');
        lines.push('- ' + p.name + '：底牌 ' + hole + ' · 投入 ' + p.totalBet + ' · 筹码 ' + p.startChips + ' → ' + p.endChips +
          ' · 盈亏 ' + (p.net > 0 ? '+' : '') + p.net + (p.handName ? '（' + p.handName + '）' : ''));
      });
      if (rec.events && rec.events.length) {
        lines.push('- 行动：');
        rec.events.forEach((ev) => lines.push('  - [' + (STREET_LABELS[ev.street] || ev.street) + '] ' + ev.text));
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  function fallbackCopy(text, done) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      done();
    } catch (e) {
      toast('复制失败，请使用「导出 JSON」保存文件');
    }
  }

  function buildStatsMarkdown(st) {
    if (!st || !Array.isArray(st.players) || !st.players.length) return '';
    const f = (r, n, d) => (d > 0 && r != null ? (r * 100).toFixed(1) + '%' : '—');
    const lines = [];
    lines.push('## 角色数据统计（当前场次）');
    lines.push('');
    lines.push('| 角色 | 手数 | 入池率 | 翻前加注率 | 3B率 | 4B率 | allin率 | 玩到河牌率 | 翻牌弃牌率 | 转牌弃牌率 | 收池率 | 摊牌率 | 河牌被反超率 | 翻前领先未收池率 | 偷鸡率 | 大底池净亏 | 盈亏 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const p of st.players) {
      lines.push('| ' + [
        p.name, p.hands,
        f(p.vpipRate, p.vpipHands, p.hands),
        f(p.pfrRate, p.pfrHands, p.hands),
        f(p.threeBetRate, p.threeBetHands, p.threeBetOpps),
        f(p.fourBetRate, p.fourBetHands, p.fourBetOpps),
        f(p.allinRate, p.allinHands, p.hands),
        f(p.riverRate, p.sawRiverHands, p.hands),
        f(p.flopFoldRate, p.flopFolds, p.sawFlopHands),
        f(p.turnFoldRate, p.turnFolds, p.sawTurnHands),
        f(p.winRate, p.wins, p.hands),
        f(p.wtsdRate, p.showdownHands, p.sawFlopHands),
        f(p.riverOvertakenRate, p.riverOvertaken, p.riverAhead),
        f(p.preflopLeadLostRate, p.preflopLeadLostHands, p.preflopLeadHands),
        f(p.chickenRate, p.bigPotLossHands, p.hands),
        fmt(p.bigPotLost),
        (p.net > 0 ? '+' : '') + p.net,
      ].join(' | ') + ' |');
    }
    return lines.join('\n');
  }

  async function copyMarkdown() {
    const md = buildMarkdown();
    if (!md) { toast('当前场次还没有可复制的记录'); return; }
    let full = md;
    if (api.stats && current && current.sessionId) {
      try {
        const st = await api.stats({ scope: 'session', sessionId: current.sessionId });
        const extra = buildStatsMarkdown(st);
        if (extra) full = md + '\n\n' + extra;
      } catch (_) { /* 统计失败不影响复制手牌记录 */ }
    }
    const done = () => toast('已复制 ' + ((current && current.records.length) || 0) + ' 手牌记录与角色统计（Markdown 文本）');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(full).then(done).catch(() => fallbackCopy(full, done));
    } else {
      fallbackCopy(full, done);
    }
  }

  async function exportJson() {
    const recs = (current && current.records) || [];
    if (!recs.length) { toast('当前场次还没有可导出的记录'); return; }
    const first = recs[0];
    let sessionStats = null;
    try {
      if (api.stats) sessionStats = await api.stats({ scope: 'session', sessionId: current.sessionId });
    } catch (_) { /* 统计失败不影响导出记录 */ }
    const payload = {
      exportedAt: new Date().toISOString(),
      roomId: first.roomId || '',
      sessionId: current.sessionId,
      stats: sessionStats,
      hands: recs,
    };
    const name = 'poker-history-' + (first.roomId || 'room') + '-' + current.sessionId + '.json';
    let res;
    try {
      res = await api.saveFile(name, JSON.stringify(payload, null, 2), 'json');
    } catch (e) {
      toast('导出失败：' + errMsg(e));
      return;
    }
    if (!res || res.canceled) return;
    if (res.saved) toast('已导出 ' + recs.length + ' 手牌记录：' + res.filePath);
    else toast('导出失败：' + (res.error || '未知错误'));
  }

  /* ==================== 事件 ==================== */
  function bindEvents() {
    $('btn-refresh').addEventListener('click', async () => {
      await reload({ keepOpen: true });
      toast('已刷新');
    });
    $('btn-copy').addEventListener('click', copyMarkdown);
    $('btn-export-json').addEventListener('click', exportJson);

    const onAddDir = async () => {
      let res;
      try { res = await api.chooseDir(); } catch (e) { toast('打开文件夹失败：' + errMsg(e)); return; }
      if (!res || res.canceled) return;
      lastFp = fingerprint(res);
      applyList(res);
      const added = (res.sessions || [])
        .filter((s) => s.sourceDir === res.added)
        .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0];
      if (added) {
        currentId = added.sessionId;
        openHands = new Set();
        await loadCurrent();
        toast('已添加文件夹，并打开其中最新的场次');
      } else {
        if (currentId && sessions.some((s) => s.sessionId === currentId)) await loadCurrent({ keepOpen: true });
        else if (sessions.length) { currentId = sessions[0].sessionId; await loadCurrent(); }
        else {
          currentId = null; current = null;
          statsData = null; statsLoading = false; statsErr = '';
          renderSummary(); renderHands(); renderStats();
        }
        toast('已添加文件夹（其中没有找到 .jsonl 记录文件）');
      }
    };
    $('btn-add-dir').addEventListener('click', onAddDir);
    $('btn-add-dir-mini').addEventListener('click', onAddDir);

    // 支持把记录文件夹 / .jsonl 文件拖进窗口：取所在文件夹作为自定义目录
    document.addEventListener('dragover', (e) => { e.preventDefault(); });
    document.addEventListener('drop', async (e) => {
      e.preventDefault();
      const files = [...(e.dataTransfer && e.dataTransfer.files || [])];
      if (!files.length) return;
      let dir = '';
      try {
        const f = files[0];
        const p = api.pathForFile ? api.pathForFile(f) : (f.path || '');
        if (p) dir = /\.jsonl$/i.test(p) ? p.replace(/[\\/][^\\/]+$/, '') : p;
      } catch (_) { /* ignore */ }
      if (!dir) { toast('未能识别拖入的路径，请使用「添加文件夹」'); return; }
      try {
        const res = await api.addDir(dir);
        if (res && res.error) { toast(res.error); return; }
        lastFp = fingerprint(res);
        applyList(res);
        const added = (res.sessions || []).filter((s) => s.sourceDir === res.added)
          .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0];
        if (added) { currentId = added.sessionId; openHands = new Set(); await loadCurrent(); toast('已添加文件夹并打开最新场次'); }
        else { await reload({ keepOpen: true }); toast('已添加文件夹（没有找到 .jsonl 记录）'); }
      } catch (err) {
        toast('添加文件夹失败：' + errMsg(err));
      }
    });

    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  }

  function init() {
    if (!api) {
      $('hands').innerHTML = '<div class="empty"><h3>读取接口不可用</h3>请通过「牌局历史.exe」或 <code>npm run history-viewer</code> 启动本页面。</div>';
      return;
    }
    bindEvents();
    reload();
    pollTimer = setInterval(poll, 4000);
    window.addEventListener('beforeunload', () => clearInterval(pollTimer));
  }

  init();
})();
