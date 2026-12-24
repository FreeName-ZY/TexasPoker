(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const SUIT_SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
  const TURN_TIME = 30000;
  // 桌面应用：牌桌在独立弹窗中打开（?roomwin=1&action=create|join...），主界面留在大厅审核账号申请
  const QUERY = new URLSearchParams(location.search);
  const IS_ROOM_WIN = QUERY.get('roomwin') === '1';

  /* ==================== 状态 ==================== */
  let ws = null;
  let joined = false;
  let state = null;
  let myId = null;
  let myToken = null;
  let roomId = null;
  let pendingResume = null;   // { roomId, playerId, token }
  let pendingRoomAction = null; // 桌面牌桌窗口：初始 create / join 消息（连接断开后可重发）
  let roomWindowFailed = false;
  let outQueue = [];
  let reconnectTimer = null;
  let reconnectAttempts = 0;

  let turnEndsAt = 0;         // performance.now() 基准
  let nextEndsAt = 0;
  let turnTotal = TURN_TIME;  // 当前行动回合总时长（含加时卡，由服务端同步）
  let actionLock = false;
  let actionLockTimer = null;

  let serverInfo = null;      // /api/info 返回（本机地址、公网通道状态、权限）
  let inviteCode = '';        // 邀请链接里带的 4 位房间码（登录后用于自动弹出加入房间弹窗）
  let publicUrl = '';         // 公网联机开启后的公网地址
  let tunnelBusy = false;     // 正在请求开启/关闭公网通道
  let infoTimer = null;

  // 账号登录状态（令牌保存在本机浏览器 localStorage）
  let authToken = '';
  let currentAccount = null;
  let accounts = [];          // 房主本机可见的账号申请列表
  let accountsTimer = null;
  let accountsLoadedOnce = false;
  let lastPendingCount = 0;

  let raiseOpen = false;
  let raiseMin = 0;
  let raiseMax = 0;

  const seatEls = new Map();  // playerId -> { root, bet, ... }
  let boardSig = '';
  let boardShown = [];
  let logSig = '';

  /* ==================== 工具 ==================== */
  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function isStreet(phase) {
    return phase === 'preflop' || phase === 'flop' || phase === 'turn' || phase === 'river';
  }
  function streetName(phase) {
    return { preflop: '翻牌前', flop: '翻牌圈', turn: '转牌圈', river: '河牌圈' }[phase] || '';
  }

  let toastTimer = null;
  function showToast(text) {
    const t = $('toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
  }

  /* ==================== 音效（WebAudio 合成，无外部资源） ==================== */
  const SOUND_KEY = 'poker_sound';
  let soundOn = true;
  try { soundOn = localStorage.getItem(SOUND_KEY) !== '0'; } catch (_) { /* ignore */ }
  let audioCtx = null;

  function audio() {
    if (!soundOn) return null;
    try {
      if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        audioCtx = new Ctx();
      }
      if (audioCtx.state === 'suspended') { audioCtx.resume().catch(() => {}); }
      return audioCtx;
    } catch (_) { return null; }
  }

  function tone(freq, at, dur, type, gain, slide) {
    const ctx = audio();
    if (!ctx) return;
    try {
      const t0 = ctx.currentTime + at;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(freq, t0);
      if (slide) osc.frequency.exponentialRampToValueAtTime(Math.max(40, slide), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.001, gain || 0.05), t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    } catch (_) { /* ignore */ }
  }

  function sfx(name) {
    if (!soundOn) return;
    switch (name) {
      case 'deal':
        tone(620, 0, 0.07, 'triangle', 0.035, 420);
        tone(760, 0.06, 0.06, 'triangle', 0.025, 520);
        break;
      case 'turn':
        tone(880, 0, 0.11, 'sine', 0.05);
        tone(1175, 0.12, 0.16, 'sine', 0.05);
        break;
      case 'chips':
        tone(1350, 0, 0.05, 'square', 0.018);
        tone(1100, 0.05, 0.06, 'triangle', 0.03);
        break;
      case 'check':
        tone(520, 0, 0.06, 'sine', 0.03);
        break;
      case 'fold':
        tone(240, 0, 0.16, 'sawtooth', 0.02, 150);
        break;
      case 'win':
        [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.09, 0.2, 'sine', 0.045));
        break;
      default:
        break;
    }
  }

  function renderSoundBtn() {
    const b = $('btn-sound');
    if (!b) return;
    b.textContent = soundOn ? '音效' : '静音';
    b.classList.toggle('off', !soundOn);
    b.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
    b.title = soundOn ? '音效已开启，点击静音' : '音效已静音，点击开启';
  }

  /** 根据牌局变化播放提示音（首次进入/重连不发声音，避免突然一串噪声） */
  const fx = { inited: false, handNo: 0, phase: '', boardLen: 0, myTurn: false, actors: new Map(), endedHand: 0 };
  function resetFx() {
    fx.inited = false;
    fx.handNo = 0;
    fx.phase = '';
    fx.boardLen = 0;
    fx.myTurn = false;
    fx.endedHand = 0;
    fx.actors.clear();
  }
  function actionKey(p, s) {
    if (!p.lastAction) return '';
    return s.handNo + '|' + s.phase + '|' + p.lastAction.type + '|' + (p.lastAction.amount || 0);
  }
  function runEffects(s, me) {
    if (!fx.inited) {
      fx.inited = true;
      fx.handNo = s.handNo || 0;
      fx.phase = s.phase;
      fx.boardLen = (s.board || []).length;
      fx.myTurn = !!(s.you && s.you.myTurn);
      fx.endedHand = s.phase === 'handEnd' ? (s.handNo || 0) : 0;
      for (const p of s.players) fx.actors.set(p.id, actionKey(p, s));
      return;
    }
    const street = isStreet(s.phase);
    const boardLen = (s.board || []).length;
    const newHand = !!s.handNo && s.handNo !== fx.handNo;
    const newStreet = s.phase !== fx.phase;

    if (street && newHand) sfx('deal');
    else if (street && isStreet(fx.phase) && boardLen > fx.boardLen) sfx('deal');

    const myTurn = !!(s.you && s.you.myTurn);
    if (myTurn && !fx.myTurn) sfx('turn');

    if (newStreet || newHand) {
      fx.actors.clear();
      for (const p of s.players) fx.actors.set(p.id, actionKey(p, s));
    } else if (street) {
      for (const p of s.players) {
        if (!p || p.id === myId) continue;
        const key = actionKey(p, s);
        const old = fx.actors.get(p.id);
        if (old !== undefined && key !== old && key) {
          const type = p.lastAction && p.lastAction.type;
          if (type === 'fold') sfx('fold');
          else if (type === 'check') sfx('check');
          else if (type) sfx('chips');
        }
        fx.actors.set(p.id, key);
      }
    }

    if (s.phase === 'handEnd' && s.handNo && fx.endedHand !== s.handNo) {
      fx.endedHand = s.handNo;
      if (me && me.won > 0) sfx('win');
    }
    if (s.phase !== 'handEnd') fx.endedHand = 0;

    fx.handNo = s.handNo || 0;
    fx.phase = s.phase;
    fx.boardLen = boardLen;
    fx.myTurn = myTurn;
  }

  /* ==================== 牌力提示（只计算自己的底牌 + 公共牌） ==================== */
  const RANK_VAL = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, T: 10, J: 11, Q: 12, K: 13, A: 14 };
  const RANK_TXT = { 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };

  function parseCard(code) {
    return { r: RANK_VAL[code && code[0]] || 0, s: (code && code[1]) || '' };
  }

  function handScore(cat, tie) {
    const slots = [0, 0, 0, 0, 0];
    for (let i = 0; i < tie.length && i < 5; i++) slots[4 - tie.length + 1 + i] = tie[i];
    let v = cat;
    for (let i = 0; i < 5; i++) v = v * 15 + slots[i];
    return v;
  }

  function evalFive(cs) {
    const ranks = cs.map((c) => c.r).sort((a, b) => b - a);
    const flush = cs.every((c) => c.s === cs[0].s);
    const cnt = new Map();
    for (const r of ranks) cnt.set(r, (cnt.get(r) || 0) + 1);
    const groups = [...cnt.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
    const uniq = [...cnt.keys()].sort((a, b) => b - a);
    let straightHigh = 0;
    if (uniq.length === 5) {
      if (uniq[0] - uniq[4] === 4) straightHigh = uniq[0];
      else if (uniq[0] === 14 && uniq[1] === 5) straightHigh = 5;
    }
    let cat, tie;
    if (flush && straightHigh) { cat = 8; tie = [straightHigh]; }
    else if (groups[0][1] === 4) { cat = 7; tie = [groups[0][0], groups[1][0]]; }
    else if (groups[0][1] === 3 && groups[1][1] === 2) { cat = 6; tie = [groups[0][0], groups[1][0]]; }
    else if (flush) { cat = 5; tie = ranks; }
    else if (straightHigh) { cat = 4; tie = [straightHigh]; }
    else if (groups[0][1] === 3) { cat = 3; tie = [groups[0][0], ...groups.slice(1).map((g) => g[0]).sort((a, b) => b - a)]; }
    else if (groups[0][1] === 2 && groups[1][1] === 2) { cat = 2; tie = [groups[0][0], groups[1][0], groups[2][0]]; }
    else if (groups[0][1] === 2) { cat = 1; tie = [groups[0][0], ...groups.slice(1).map((g) => g[0]).sort((a, b) => b - a)]; }
    else { cat = 0; tie = ranks; }
    return { cat: cat, tie: tie, v: handScore(cat, tie) };
  }

  function bestHand(cards) {
    const n = cards.length;
    if (n < 5) return null;
    let best = null;
    for (let a = 0; a < n - 4; a++)
      for (let b = a + 1; b < n - 3; b++)
        for (let c = b + 1; c < n - 2; c++)
          for (let d = c + 1; d < n - 1; d++)
            for (let e = d + 1; e < n; e++) {
              const r = evalFive([cards[a], cards[b], cards[c], cards[d], cards[e]]);
              if (!best || r.v > best.v) best = r;
            }
    return best;
  }

  function handLabel(cat, tie) {
    switch (cat) {
      case 8: return tie[0] === 14 ? '皇家同花顺' : '同花顺 · ' + RANK_TXT[tie[0]] + ' 高';
      case 7: return '四条 · ' + RANK_TXT[tie[0]];
      case 6: return '葫芦 · ' + RANK_TXT[tie[0]] + ' 带 ' + RANK_TXT[tie[1]];
      case 5: return '同花 · ' + RANK_TXT[tie[0]] + ' 高';
      case 4: return '顺子 · ' + RANK_TXT[tie[0]] + ' 高';
      case 3: return '三条 · ' + RANK_TXT[tie[0]];
      case 2: return '两对 · ' + RANK_TXT[tie[0]] + ' 和 ' + RANK_TXT[tie[1]];
      case 1: return '一对 · ' + RANK_TXT[tie[0]];
      default: return '高牌 · ' + RANK_TXT[tie[0]] + ' 高';
    }
  }

  function preflopLabel(face) {
    const a = parseCard(face[0]);
    const b = parseCard(face[1]);
    if (!a.r || !b.r) return '';
    const hi = Math.max(a.r, b.r);
    const lo = Math.min(a.r, b.r);
    if (hi === lo) return '口袋对子 ' + RANK_TXT[hi];
    return (a.s === b.s ? '同花 ' : '杂色 ') + RANK_TXT[hi] + RANK_TXT[lo];
  }

  let heroSig = '';
  function renderHeroHand(s, me) {
    const el = $('hero-hand');
    if (!el) return;
    const face = me && me.hole;
    let sig = '';
    let tag = '';
    let label = '';
    if (face && face.length === 2 && isStreet(s.phase)) {
      const board = s.board || [];
      if (board.length >= 3) {
        const hole = face.map(parseCard).filter((c) => c.r);
        const bd = board.map(parseCard).filter((c) => c.r);
        const best = hole.length === 2 ? bestHand(hole.concat(bd)) : null;
        if (best) {
          sig = 'b|' + face.join(',') + '|' + board.join(',');
          tag = '当前牌型';
          label = handLabel(best.cat, best.tie);
        }
      } else {
        sig = 'p|' + face.join(',');
        tag = '你的手牌';
        label = preflopLabel(face);
      }
    }
    if (sig === heroSig) return;
    heroSig = sig;
    if (!sig) {
      el.classList.add('hidden');
      el.innerHTML = '';
    } else {
      el.innerHTML = '<span class="hh-tag">' + tag + '</span>' + esc(label);
      el.classList.remove('hidden');
    }
  }

  /** 应用 poker.config.json 里的界面名称（/api/info 的 app 字段） */
  function applyAppConfig(app) {
    if (!app) return;
    if (app.windowTitle) document.title = app.windowTitle;
    if (app.lobbyTitle && $('lobby-title')) $('lobby-title').textContent = app.lobbyTitle;
    if (app.lobbySubtitle && $('lobby-sub')) $('lobby-sub').textContent = app.lobbySubtitle;
    if (app.name) {
      if ($('brand-mini-name')) $('brand-mini-name').textContent = app.name;
      if ($('rules-modal-title')) $('rules-modal-title').textContent = app.name + ' · 游戏规则';
    }
  }

  /* ==================== 牌面元素 ==================== */
  function cardEl(code, size, anim) {
    const d = document.createElement('div');
    d.className = 'card' + (size ? ' sz-' + size : '');
    if (anim) d.classList.add('deal');
    if (code === 'back') { d.classList.add('back'); return d; }
    const rankChar = code[0];
    const suit = code[1];
    if (suit === 'h' || suit === 'd') d.classList.add('red');
    const rank = rankChar === 'T' ? '10' : rankChar;
    const sym = SUIT_SYM[suit] || '?';
    d.innerHTML =
      '<span class="c-corner"><span class="c-rank">' + rank + '</span><span class="c-suit-sm">' + sym + '</span></span>' +
      '<span class="c-big">' + sym + '</span>';
    return d;
  }

  /* ==================== WebSocket ==================== */
  function wsUrl() {
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
  }

  function send(obj, queueIfClosed) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    if (queueIfClosed !== false) {
      outQueue.push(obj);
      connect();
      return true;
    }
    showToast('连接已断开，请稍候…');
    return false;
  }

  const CONN_TEXT = '连接已断开，正在重连…';
  const CONN_LONG_TEXT = '连接已断开，正在重连…（若长时间无响应，可能是公网链接已更换，请向房主索要新链接）';

  function connect() {
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    ws = new WebSocket(wsUrl());

    ws.onopen = function () {
      reconnectAttempts = 0;
      $('conn-banner').classList.add('hidden');
      $('conn-banner').textContent = CONN_TEXT;
      // 必须先完成账号认证，服务端才会允许 create/join（同一连接内按顺序处理消息）
      if (authToken) {
        try { ws.send(JSON.stringify({ type: 'auth', token: authToken })); } catch (_) { /* ignore */ }
      }
      if (pendingResume) {
        ws.send(JSON.stringify({
          type: 'resume',
          roomId: pendingResume.roomId,
          playerId: pendingResume.playerId,
          token: pendingResume.token,
        }));
      } else if (IS_ROOM_WIN && !joined) {
        // 独立牌桌窗口：认证后自动发出打开窗口时携带的建房/加入指令
        if (pendingRoomAction && !roomWindowFailed) {
          try { ws.send(JSON.stringify(pendingRoomAction)); } catch (_) { /* ignore */ }
        }
      } else {
        const q = outQueue; outQueue = [];
        q.forEach((m) => ws.send(JSON.stringify(m)));
      }
    };

    ws.onmessage = function (ev) {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      handleMessage(msg);
    };

    ws.onclose = function () {
      ws = null;
      suspendVoiceOnDisconnect(); // 断线先释放麦克风与对端；重连回座后若仍在语音意愿内会自动重新加入
      const waitingRoomWin = IS_ROOM_WIN && !joined && pendingRoomAction && !roomWindowFailed;
      if (joined || pendingResume || waitingRoomWin) {
        // 已在房间内断线：记住当前座位凭证，重连时必须发 resume 才能回到原座位
        if (!pendingResume && joined && roomId && myId && myToken) {
          pendingResume = { roomId: roomId, playerId: myId, token: myToken };
        }
        reconnectAttempts += 1;
        const banner = $('conn-banner');
        banner.textContent = reconnectAttempts >= 4 ? CONN_LONG_TEXT : CONN_TEXT;
        banner.classList.remove('hidden');
        clearTimeout(reconnectTimer);
        const delay = Math.min(5000, 1500 + (reconnectAttempts - 1) * 500);
        reconnectTimer = setTimeout(connect, delay);
      }
    };
    ws.onerror = function () { /* onclose 负责重连 */ };
  }

  function handleMessage(msg) {
    switch (msg.type) {
      case 'joined': {
        joined = true;
        myId = msg.playerId;
        myToken = msg.token;
        roomId = msg.roomId;
        pendingResume = null;
        reconnectAttempts = 0;
        outQueue = [];
        $('conn-banner').classList.add('hidden');
        $('conn-banner').textContent = CONN_TEXT;
        sessionStorage.setItem('poker_session', JSON.stringify({
          roomId: roomId, playerId: myId, token: myToken,
        }));
        state = msg.state || null;
        if (msg.state) updateClocks(msg.state);
        enterRoom();
        render();
        if (vc.desired) startVoice(); // 断线重连回座后自动重新加入语音
        else updateVoiceUI();
        break;
      }
      case 'state': {
        state = msg.state;
        actionLock = false;
        updateClocks(state);
        render();
        break;
      }
      case 'voice_state': {
        handleVoiceState(msg.voice);
        break;
      }
      case 'rtc_signal': {
        handleVoiceSignal(msg.from, msg.data);
        break;
      }
      case 'quick_voice': {
        handleQuickVoice(msg);
        break;
      }
      case 'error': {
        actionLock = false;
        const text = msg.message || '操作失败';
        if (IS_ROOM_WIN && !joined) { showRoomError(text); break; }
        showToast(text);
        if (state) render();
        break;
      }
      case 'resume_failed': {
        pendingResume = null;
        const text = msg.message || '重连失败，请重新加入';
        if (IS_ROOM_WIN) leaveToLobby(text);
        else { showToast(text); leaveToLobby(); }
        break;
      }
      case 'left': {
        leaveToLobby();
        break;
      }
      case 'kicked': {
        const text = msg.message || '你已被房主移出房间';
        if (IS_ROOM_WIN) leaveToLobby(text);
        else { leaveToLobby(); showToast(text); }
        break;
      }
      case 'auth_ok': {
        if (msg.account) {
          currentAccount = msg.account;
          try { localStorage.setItem('poker_account', JSON.stringify(msg.account)); } catch (_) { /* ignore */ }
          renderAccountUI();
        }
        break;
      }
      case 'auth_failed': {
        closeAllLobbyModals();
        clearAuth();
        renderAccountUI();
        const text = msg.message || '登录已失效，请重新登录';
        if (IS_ROOM_WIN && !joined) showRoomError(text);
        else showToast(text);
        break;
      }
      case 'pong':
        break;
      default:
        break;
    }
  }

  function updateClocks(s) {
    const now = performance.now();
    if (isStreet(s.phase) && s.actorId) {
      turnTotal = s.turnTotal || s.turnTime || TURN_TIME;
      turnEndsAt = now + Math.max(0, s.turnDeadline - s.serverNow);
    } else {
      turnEndsAt = 0;
      turnTotal = s.turnTime || TURN_TIME;
    }
    if (s.phase === 'handEnd' && s.nextDeadline) {
      nextEndsAt = now + Math.max(0, s.nextDeadline - s.serverNow);
    } else {
      nextEndsAt = 0;
    }
  }

  /* ==================== 界面切换 ==================== */
  function enterRoom() {
    closeAllLobbyModals();
    $('screen-lobby').classList.remove('active');
    $('screen-room').classList.add('active');
    if (window.innerWidth >= 1180) $('screen-room').classList.add('panel-open');
    else $('screen-room').classList.remove('panel-open');
    raiseOpen = false;
    actionLock = false;
    boardSig = '';
    boardShown = [];
    logSig = '';
    heroSig = '';
    resetFx();
    resetQuickVoiceState();
    seatEls.forEach((el) => { el.root.remove(); el.bet.remove(); });
    seatEls.clear();
    $('seats').innerHTML = '';
    $('board').innerHTML = '';
    $('hero-hand').innerHTML = '';
    $('hero-hand').classList.add('hidden');
    $('result-banner').classList.add('hidden');
    $('result-banner').dataset.sig = '';
    $('log-list').innerHTML = '';
    render();
  }

  function clearRoomDom() {
    state = null;
    raiseOpen = false;
    actionLock = false;
    boardSig = '';
    boardShown = [];
    logSig = '';
    heroSig = '';
    resetFx();
    turnEndsAt = 0;
    nextEndsAt = 0;
    seatEls.forEach((el) => { el.root.remove(); el.bet.remove(); });
    seatEls.clear();
    $('seats').innerHTML = '';
    $('board').innerHTML = '';
    $('hero-hand').innerHTML = '';
    $('hero-hand').classList.add('hidden');
    $('result-banner').classList.add('hidden');
    $('result-banner').dataset.sig = '';
    $('log-list').innerHTML = '';
  }

  function leaveToLobby(message) {
    stopVoice(false); // 离开房间 / 被移出 / 重连失败：停止语音并释放麦克风
    joined = false;
    resetQuickVoiceState(); // 停掉快捷语音、清掉座位气泡并复位面板下拉框（此时 joined=false，下拉框一并隐藏）
    pendingResume = null;
    myId = null;
    myToken = null;
    roomId = null;
    sessionStorage.removeItem('poker_session');
    updateVoiceUI();
    closeAllLobbyModals();
    closeRules();
    clearRoomDom();
    $('screen-room').classList.remove('active', 'panel-open');
    if (IS_ROOM_WIN) {
      // 独立牌桌窗口：被移出/进入失败时在窗口内提示，正常退出直接关闭窗口；主界面始终留在大厅
      if (message) showRoomError(message);
      else closeRoomWindow();
      return;
    }
    $('screen-lobby').classList.add('active');
    $('conn-banner').classList.add('hidden');
  }

  /** 独立牌桌窗口：显示无法进入/被移出的原因（不再停留在空牌桌） */
  function showRoomError(message) {
    roomWindowFailed = true;
    pendingRoomAction = null;
    if (!IS_ROOM_WIN) { showToast(message || '操作失败'); return; }
    const modal = $('room-error');
    if (modal) {
      $('room-error-msg').textContent = message || '无法进入牌桌';
      modal.classList.remove('hidden');
    }
    if (ws && ws.readyState <= 1) { try { ws.close(); } catch (_) { /* ignore */ } }
  }

  /** 关闭当前独立牌桌窗口（由主进程关闭，主窗口不受影响） */
  function closeRoomWindow() {
    const bridge = window.pokerDesktop;
    try {
      if (bridge && typeof bridge.closeRoom === 'function') { bridge.closeRoom(); return; }
    } catch (_) { /* ignore */ }
    try { window.close(); } catch (_) { /* ignore */ }
  }

  /* ==================== 账号：申请 / 登录 / 退出 ==================== */
  function loadAuth() {
    try {
      authToken = localStorage.getItem('poker_auth_token') || '';
      currentAccount = JSON.parse(localStorage.getItem('poker_account') || 'null');
    } catch (_) { authToken = ''; currentAccount = null; }
    if (!authToken) currentAccount = null;
  }

  function saveAuth(token, account) {
    authToken = token || '';
    currentAccount = account || null;
    try {
      if (authToken) localStorage.setItem('poker_auth_token', authToken);
      else localStorage.removeItem('poker_auth_token');
      if (account) localStorage.setItem('poker_account', JSON.stringify(account));
      else localStorage.removeItem('poker_account');
    } catch (_) { /* ignore */ }
    renderAccountUI();
  }

  function clearAuth() {
    saveAuth('', null);
  }

  /* ---------- 记住账号密码：下次打开自动填好，直接点登录 ---------- */
  const SAVED_LOGIN_KEY = 'poker_saved_login';

  function loadSavedLogin() {
    try {
      const saved = JSON.parse(localStorage.getItem(SAVED_LOGIN_KEY) || 'null');
      if (saved && typeof saved.username === 'string' && saved.username) {
        return { username: saved.username, password: typeof saved.password === 'string' ? saved.password : '' };
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  function saveSavedLogin(username, password) {
    try {
      localStorage.setItem(SAVED_LOGIN_KEY, JSON.stringify({ username: username || '', password: password || '' }));
    } catch (_) { /* ignore */ }
  }

  function clearSavedLogin() {
    try { localStorage.removeItem(SAVED_LOGIN_KEY); } catch (_) { /* ignore */ }
  }

  function updateClearSavedBtn() {
    const btn = $('btn-clear-saved');
    if (btn) btn.classList.toggle('hidden', !loadSavedLogin());
  }

  function prefillLoginForm(force) {
    const saved = loadSavedLogin();
    const chk = $('remember-login');
    if (saved) {
      if (chk) chk.checked = true;
      if (force || !$('login-user').value) $('login-user').value = saved.username;
      if (force || !$('login-pass').value) $('login-pass').value = saved.password || '';
    }
    updateClearSavedBtn();
    return saved;
  }

  function setAuthMsg(text, isErr) {
    const el = $('auth-msg');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('err', !!isErr);
    el.classList.toggle('ok', !isErr && !!text);
  }

  function switchAuthTab(name) {
    const login = name !== 'register';
    $('tab-login').classList.toggle('active', login);
    $('tab-register').classList.toggle('active', !login);
    $('auth-login').classList.toggle('hidden', !login);
    $('auth-register').classList.toggle('hidden', login);
    setAuthMsg('');
  }

  function postJson(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then((r) => r.json().catch(() => ({})).then((d) => ({ ok: r.ok, status: r.status, data: d })));
  }

  function renderAccountUI() {
    const logged = !!currentAccount;
    $('auth-box').classList.toggle('hidden', logged);
    $('account-bar').classList.toggle('hidden', !logged);
    if (logged) {
      $('account-name').textContent = currentAccount.name || currentAccount.username;
      $('account-user').textContent = '（账号：' + currentAccount.username + '）';
    } else {
      prefillLoginForm();
    }
    applyVisibility();
  }

  function ensureAuthBound() {
    if (!ws || ws.readyState !== 1) { connect(); return; }
    if (authToken) {
      try { ws.send(JSON.stringify({ type: 'auth', token: authToken })); } catch (_) { /* ignore */ }
    }
  }

  async function doLogin() {
    const username = ($('login-user').value || '').trim();
    const password = $('login-pass').value || '';
    if (!username || !password) { setAuthMsg('请输入账号和密码', true); return; }
    const btn = $('btn-login');
    if (btn.disabled) return;
    btn.disabled = true;
    setAuthMsg('');
    try {
      const r = await postJson('/api/accounts/login', { username, password });
      if (!r.ok || r.data.error) {
        setAuthMsg(r.data.error || '登录失败，请稍后重试', true);
        btn.disabled = false;
        return;
      }
      $('login-pass').value = '';
      const remember = !$('remember-login') || $('remember-login').checked;
      if (remember) saveSavedLogin(username, password);
      else clearSavedLogin();
      updateClearSavedBtn();
      setAuthMsg('');
      saveAuth(r.data.token, r.data.account);
      ensureAuthBound();
      showToast('登录成功，欢迎 ' + (r.data.account.name || r.data.account.username));
      // 通过邀请链接（?room=ABCD）进来且还没登录：登录成功后直接弹出「加入房间」弹窗，房间码已填好
      if (inviteCode && !pendingResume) openJoinModal();
    } catch (_) {
      setAuthMsg('无法连接服务器，请稍后再试', true);
    }
    btn.disabled = false;
  }

  async function doRegister() {
    const name = ($('reg-name').value || '').trim();
    const username = ($('reg-user').value || '').trim();
    const password = $('reg-pass').value || '';
    const password2 = $('reg-pass2').value || '';
    if (!username) { setAuthMsg('请输入要申请的账号', true); return; }
    if (password.length < 4 || password.length > 32) { setAuthMsg('密码长度需为 4–32 位', true); return; }
    if (password !== password2) { setAuthMsg('两次输入的密码不一致', true); return; }
    const btn = $('btn-register');
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const r = await postJson('/api/accounts/register', { username, password, name });
      if (!r.ok || r.data.error) {
        setAuthMsg(r.data.error || '申请提交失败，请稍后重试', true);
        btn.disabled = false;
        return;
      }
      $('reg-pass').value = '';
      $('reg-pass2').value = '';
      const approved = r.data.account && r.data.account.status === 'approved';
      const remember = !$('remember-login') || $('remember-login').checked;
      $('login-user').value = username;
      if (remember) {
        saveSavedLogin(username, password);
        $('login-pass').value = password;
      } else {
        clearSavedLogin();
        $('login-pass').value = '';
      }
      updateClearSavedBtn();
      $('login-pass').focus();
      switchAuthTab('login');
      if (approved) {
        setAuthMsg('账号已通过审核（房主本机自动通过），请直接登录', false);
      } else {
        setAuthMsg('申请已提交！请等待房主在「本机应用」里审核通过后再登录', false);
      }
      // 房主本机的账号面板同步刷新
      refreshAccounts();
    } catch (_) {
      setAuthMsg('无法连接服务器，请稍后再试', true);
    }
    btn.disabled = false;
  }

  async function doLogout() {
    closeAllLobbyModals();
    const token = authToken;
    clearAuth();
    if (token) {
      try { await postJson('/api/accounts/logout', { token }); } catch (_) { /* ignore */ }
    }
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'logout' })); } catch (_) { /* ignore */ }
    }
    switchAuthTab('login');
    setAuthMsg('已退出登录', false);
  }

  /* ==================== 大厅 ==================== */
  /* 创建 / 加入房间都在独立模态弹窗里操作，主界面留给账号申请审核等消息 */
  const LOBBY_MODALS = ['create-modal', 'join-modal'];

  function openLobbyModal(id) {
    for (const other of LOBBY_MODALS) {
      if (other !== id) $(other).classList.add('hidden');
    }
    const m = $(id);
    if (!m) return;
    m.classList.remove('hidden');
    if (id === 'join-modal') {
      setTimeout(() => { try { $('room-code').focus(); $('room-code').select(); } catch (_) { /* ignore */ } }, 30);
    } else if (id === 'create-modal') {
      setTimeout(() => { try { $('sel-blinds').focus(); } catch (_) { /* ignore */ } }, 30);
    }
  }

  function closeLobbyModal(id) {
    const m = $(id);
    if (m) m.classList.add('hidden');
  }

  function closeAllLobbyModals() {
    for (const id of LOBBY_MODALS) closeLobbyModal(id);
  }

  function anyLobbyModalOpen() {
    return LOBBY_MODALS.some((id) => $(id) && !$(id).classList.contains('hidden'));
  }

  function cannotCreateMessage() {
    if (serverInfo && serverInfo.hostMode === false) return '当前为加入端，不能创建房间';
    return '只有同一 Wi-Fi（局域网）内可以创建房间，公网访客请加入已有房间';
  }

  function openCreateModal() {
    if (!currentAccount) { showToast('请先登录账号'); return; }
    if (serverInfo && !serverInfo.canCreate) { showToast(cannotCreateMessage()); return; }
    openLobbyModal('create-modal');
  }

  function openJoinModal() {
    if (!currentAccount) { showToast('请先登录账号'); return; }
    openLobbyModal('join-modal');
  }

  /** 桌面应用：请求主进程把牌桌开在独立弹窗里（主界面留在大厅继续审核账号申请） */
  function openDesktopRoom(params) {
    const bridge = window.pokerDesktop;
    if (!bridge || typeof bridge.openRoom !== 'function') return Promise.resolve(false);
    const qs = new URLSearchParams(Object.assign({ roomwin: '1' }, params));
    let pending;
    try { pending = bridge.openRoom('/?' + qs.toString()); } catch (_) { pending = null; }
    return Promise.resolve(pending)
      .then((res) => {
        if (res && res.ok === false) { showToast(res.error || '无法打开牌桌窗口'); return false; }
        return true;
      })
      .catch(() => { showToast('无法打开牌桌窗口'); return false; });
  }

  function useDesktopRoomWindow() {
    return !IS_ROOM_WIN && !!(window.pokerDesktop && typeof window.pokerDesktop.openRoom === 'function');
  }

  function doCreate() {
    if (!currentAccount) { showToast('请先登录账号'); return; }
    if (serverInfo && !serverInfo.canCreate) { showToast(cannotCreateMessage()); return; }
    const parts = $('sel-blinds').value.split('/').map(Number);
    const chips = Number($('sel-chips').value);
    if (useDesktopRoomWindow()) {
      openDesktopRoom({ action: 'create', sb: String(parts[0]), bb: String(parts[1]), chips: String(chips) })
        .then((ok) => {
          if (!ok) return;
          closeLobbyModal('create-modal');
          showToast('牌桌已在新窗口打开，主界面可继续审核账号申请');
        });
      return;
    }
    pendingResume = null;
    const msg = { type: 'create', config: { sb: parts[0], bb: parts[1], startingChips: chips } };
    closeLobbyModal('create-modal');
    if (!ws || ws.readyState !== 1) {
      connect();
      outQueue = [msg];
    } else {
      send(msg);
    }
  }

  function doJoin() {
    if (!currentAccount) { showToast('请先登录账号'); return; }
    const code = ($('room-code').value || '').trim().toUpperCase();
    if (code.length !== 4) { showToast('请输入 4 位房间码'); $('room-code').focus(); return; }
    if (useDesktopRoomWindow()) {
      openDesktopRoom({ action: 'join', code })
        .then((ok) => {
          if (!ok) return;
          closeLobbyModal('join-modal');
          showToast('牌桌已在独立窗口打开');
        });
      return;
    }
    pendingResume = null;
    const msg = { type: 'join', roomId: code };
    closeLobbyModal('join-modal');
    if (!ws || ws.readyState !== 1) {
      connect();
      outQueue = [msg];
    } else {
      send(msg);
    }
  }

  /* ==================== 房主本机：账号申请审核 ==================== */
  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function refreshAccounts() {
    if (!serverInfo || !serverInfo.isHost) return;
    fetch('/api/accounts', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d || !Array.isArray(d.accounts)) return;
        accounts = d.accounts;
        const pendingCount = accounts.filter((a) => a.status === 'pending').length;
        if (accountsLoadedOnce && pendingCount > lastPendingCount) {
          showToast('有新的账号申请，请在「账号申请审核」中处理');
        }
        accountsLoadedOnce = true;
        lastPendingCount = pendingCount;
        renderAccounts();
      })
      .catch(() => { /* ignore */ });
  }

  function renderAccounts() {
    const list = $('accounts-list');
    if (!list) return;
    const pending = accounts.filter((a) => a.status === 'pending');
    const approved = accounts.filter((a) => a.status === 'approved');
    const rejected = accounts.filter((a) => a.status === 'rejected');
    const countEl = $('accounts-pending-count');
    countEl.textContent = pending.length ? pending.length + ' 条待审核' : '暂无待审核';
    countEl.classList.toggle('has', pending.length > 0);
    let html = '';
    if (!accounts.length) {
      html = '<div class="acc-empty">暂无账号申请。朋友在各自大厅点「申请账号」提交后，会立即显示在这里。</div>';
    } else {
      if (pending.length) {
        html += '<div class="acc-sub">待审核（' + pending.length + '）</div>';
        for (const a of pending) {
          html += '<div class="acc-row pending" data-id="' + esc(a.id) + '">' +
            '<div class="acc-main"><b>' + esc(a.name) + '</b><span class="acc-user">账号：' + esc(a.username) + '</span>' +
            '<span class="acc-time">' + esc(fmtTime(a.createdAt)) + ' 申请</span></div>' +
            '<div class="acc-actions">' +
            '<button class="btn btn-gold btn-xs" type="button" data-act="approve">通过</button>' +
            '<button class="btn btn-ghost btn-xs" type="button" data-act="reject">拒绝</button>' +
            '</div></div>';
        }
      }
      if (approved.length) {
        html += '<div class="acc-sub">已通过（' + approved.length + '）</div>';
        for (const a of approved) {
          html += '<div class="acc-row" data-id="' + esc(a.id) + '">' +
            '<div class="acc-main"><b>' + esc(a.name) + '</b><span class="acc-user">账号：' + esc(a.username) + '</span>' +
            '<span class="acc-time">' + (a.reviewedAt ? esc(fmtTime(a.reviewedAt)) + ' 通过' : '已通过') + '</span></div>' +
            '<span class="acc-tag ok">已通过</span></div>';
        }
      }
      if (rejected.length) {
        html += '<div class="acc-sub">已拒绝（' + rejected.length + '）</div>';
        for (const a of rejected) {
          html += '<div class="acc-row rejected" data-id="' + esc(a.id) + '">' +
            '<div class="acc-main"><b>' + esc(a.name) + '</b><span class="acc-user">账号：' + esc(a.username) + '</span>' +
            '<span class="acc-time">' + (a.reviewedAt ? esc(fmtTime(a.reviewedAt)) + ' 拒绝' : '已拒绝') + '</span></div>' +
            '<span class="acc-tag no">已拒绝</span></div>';
        }
      }
    }
    list.innerHTML = html;
  }

  async function reviewAccount(id, action) {
    if (!id || (action !== 'approve' && action !== 'reject')) return;
    try {
      const r = await postJson('/api/accounts/review', { id, action });
      if (!r.ok || r.data.error) { showToast(r.data.error || '审核失败'); return; }
      showToast(action === 'approve' ? '已通过该账号申请' : '已拒绝该账号申请');
      accountsLoadedOnce = true; // 自己的审核操作不需要再弹新申请提示
      refreshAccounts();
    } catch (_) {
      showToast('无法连接服务器，审核失败');
    }
  }

  function initAccountsAdmin() {
    clearInterval(accountsTimer);
    accountsTimer = setInterval(() => {
      if (document.hidden) return;
      if (serverInfo && serverInfo.isHost) refreshAccounts();
    }, 2500);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && serverInfo && serverInfo.isHost) refreshAccounts();
    });
  }

  /* ==================== 服务器信息与公网联机 ==================== */
  function tunnelInfo() {
    return (serverInfo && serverInfo.tunnel) || { status: 'off' };
  }

  function isRemoteAppPage() {
    const bridge = window.pokerDesktop;
    if (!bridge || !bridge.localUrl) return false;
    try { return new URL(bridge.localUrl).origin !== location.origin; } catch (_) { return false; }
  }

  /**
   * 根据「当前页面身份 + 登录状态」决定大厅各区域的可见性：
   *  - 登录/申请表单：未登录时显示（加入端应用的本地大厅除外，它只负责把用户带到房主服务器）
   *  - 创建房间：同一 Wi-Fi / 局域网内登录后的账号都可见（info.canCreate）；公网访客不可建房
   *  - 公网联机、账号审核：仅房主本机可见
   *  - 加入端应用的本地大厅：只显示「加入异地牌局（粘贴邀请链接）」
   */
  function applyVisibility() {
    const info = serverInfo;
    const logged = !!currentAccount;
    const clientOnly = !!(info && info.clientOnly);
    const remoteApp = isRemoteAppPage();
    const localClientLobby = clientOnly && !remoteApp;

    $('auth-box').classList.toggle('hidden', logged || localClientLobby);
    $('account-bar').classList.toggle('hidden', !logged || localClientLobby);
    $('lobby-main').classList.toggle('hidden', !(logged || localClientLobby));

    if (!info) return;
    const canCreate = !!info.canCreate;
    const isHost = !!info.isHost;
    // 创建房间 / 加入房间入口（具体设置与房间码在各自的模态弹窗里填写）
    const showCreate = canCreate;
    const showJoin = !localClientLobby;
    const actions = $('lobby-actions');
    if (actions) {
      actions.classList.toggle('hidden', !(showCreate || showJoin));
      actions.classList.toggle('single', !(showCreate && showJoin));
      $('btn-open-create').classList.toggle('hidden', !showCreate);
      $('btn-open-join').classList.toggle('hidden', !showJoin);
    }
    if (!showCreate) closeLobbyModal('create-modal');
    if (!showJoin) closeLobbyModal('join-modal');
    const bridge = window.pokerDesktop;
    $('remote-box').classList.toggle('hidden', !(bridge && !remoteApp && localClientLobby));
    const hostPanels = isHost && !info.remote;
    $('accounts-box').classList.toggle('hidden', !hostPanels);
    if (!hostPanels) {
      $('public-box').classList.add('hidden');
      $('public-result').classList.add('hidden');
    }
  }

  function initServerInfo() {
    refreshServerInfo();
    clearInterval(infoTimer);
    infoTimer = setInterval(() => {
      if (document.hidden) return;
      // 公网访客的 /api/info 不会变化（公网面板本就隐藏），无需经免费隧道反复轮询占用带宽
      if (serverInfo && serverInfo.remote) return;
      const lobbyActive = $('screen-lobby').classList.contains('active');
      const inRoom = $('screen-room').classList.contains('active');
      const t = tunnelInfo();
      const tunnelLive = t.status === 'on' || t.status === 'starting';
      if (!lobbyActive && !tunnelBusy && !(inRoom && tunnelLive)) return;
      refreshServerInfo();
    }, 2000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshServerInfo();
    });
  }

  let lastTunnelUrl = '';

  function refreshServerInfo() {
    fetch('/api/info', { cache: 'no-store' })
      .then((r) => r.json())
      .then((info) => {
        const prev = tunnelInfo();
        const next = info.tunnel || { status: 'off' };
        const wasHost = !!(serverInfo && serverInfo.isHost);
        serverInfo = info;
        renderServerInfo();
        // 快捷语音清单随 /api/info 下发：首次拿到或变化时刷新右侧面板下拉框
        renderQuickVoiceSelect();
        if (info.isHost && !wasHost) refreshAccounts();

        const inRoom = $('screen-room').classList.contains('active');
        if (inRoom && prev.status === 'on' && next.status === 'starting' && /自动重连/.test(next.stage || '')) {
          showToast('公网通道断线，正在自动重连…');
        }
        if (next.status === 'on' && next.url && lastTunnelUrl && next.url !== lastTunnelUrl && inRoom) {
          showToast('公网链接已更新，请把新链接重新发给朋友');
        }
        if (next.status === 'on' && next.url) lastTunnelUrl = next.url;
        else if (next.status === 'off') lastTunnelUrl = '';
      })
      .catch(() => {
        if (!serverInfo) $('lan-hint').textContent = '本机访问地址：' + location.origin;
      });
  }

  function renderServerInfo() {
    if (!serverInfo) return;
    const info = serverInfo;
    if (info.app) applyAppConfig(info.app);
    const t = tunnelInfo();
    publicUrl = t.status === 'on' && t.url ? t.url : '';
    applyVisibility();

    const hint = $('lan-hint');
    if (info.remote) {
      // 通过公网链接访问的玩家：不显示房主的本机信息，也不允许控制隧道
      hint.innerHTML = '你正在通过公网链接访问房主的牌局，登录并填好房间码即可加入';
      return;
    }
    if (info.clientOnly) {
      hint.innerHTML = '当前为加入端应用：把房主发来的邀请链接粘贴到下方，即可进入房主的牌局服务器（账号在房主服务器上登录/申请）';
      return;
    }
    if (!info.isHost) {
      hint.innerHTML = info.canCreate
        ? '已连接到房主的牌局服务器：登录后可以创建自己的房间，或输入房间码加入牌局'
        : '已连接到房主的牌局服务器：登录后输入房间码加入牌局';
      return;
    }
    if (info.urls && info.urls.length) {
      hint.innerHTML = '同一 Wi-Fi 下的朋友在浏览器打开 <b>' + esc(info.urls[0]) + '</b><br>登录并输入房间码即可加入你的牌局';
    } else {
      hint.textContent = '本机访问地址：' + location.origin;
    }

    const box = $('public-box');
    const result = $('public-result');
    const badge = $('public-badge');
    const desc = $('public-desc');
    const btn = $('btn-public');
    box.classList.remove('hidden');
    badge.className = 'public-badge ' + (t.status || 'off');

    if (t.status === 'on') {
      badge.textContent = '已开启';
      badge.classList.add('on');
      if (t.provider === 'tailscale') {
        desc.innerHTML = '已通过 <b>Tailscale Funnel</b> 开启公网联机。地址固定不变、没有提示页；关闭后地址失效。';
      } else if (t.provider === 'serveo') {
        desc.innerHTML = '已通过 <b>Serveo 临时通道</b> 开启公网联机。朋友首次打开若看到英文提示页，点 “Continue to Site” 即可；关闭后地址失效。';
      } else if (t.provider === 'localhostrun') {
        desc.innerHTML = '已通过 <b>localhost.run 备用通道</b> 开启公网联机。该通道速度较慢，仅在其它通道不可用时使用；关闭后地址失效。';
      } else {
        desc.innerHTML = '已通过 <b>Cloudflare</b> 开启公网联机。把下方地址发给不在同一 Wi-Fi 的朋友；关闭后地址失效。';
      }
      if (t.notice) desc.innerHTML += '<span class="public-note">' + esc(t.notice) + '</span>';
      btn.textContent = '关闭';
      btn.className = 'btn btn-ghost btn-sm';
      btn.disabled = tunnelBusy;
      result.classList.remove('hidden');
      const inp = $('public-url');
      if (inp.value !== t.url) inp.value = t.url;
    } else if (t.status === 'starting') {
      badge.textContent = '开启中…';
      desc.textContent = t.stage || '正在建立公网通道…';
      btn.textContent = '开启中…';
      btn.className = 'btn btn-blue btn-sm';
      btn.disabled = true;
      result.classList.add('hidden');
    } else if (t.status === 'error') {
      badge.textContent = '未开启';
      desc.textContent = (t.error || '公网通道建立失败') + '。可稍后点「重试」。';
      btn.textContent = '重试';
      btn.className = 'btn btn-blue btn-sm';
      btn.disabled = tunnelBusy;
      result.classList.add('hidden');
    } else {
      badge.textContent = '未开启';
      desc.textContent = '不在同一 Wi-Fi 也能玩：自动生成公网链接（已装 Tailscale 时优先用 Funnel），发给朋友点开即可加入';
      btn.textContent = '开启';
      btn.className = 'btn btn-blue btn-sm';
      btn.disabled = tunnelBusy;
      result.classList.add('hidden');
    }
  }

  async function toggleTunnel() {
    if (tunnelBusy) return;
    const t = tunnelInfo();
    if (t.status === 'starting') return;
    tunnelBusy = true;

    if (t.status === 'on') {
      try {
        const r = await fetch('/api/tunnel/stop', { method: 'POST' });
        const d = await r.json().catch(() => ({}));
        if (d.tunnel && serverInfo) serverInfo.tunnel = d.tunnel;
      } catch (e) { /* 忽略，下面刷新状态 */ }
      tunnelBusy = false;
      refreshServerInfo();
      showToast('公网联机已关闭');
      return;
    }

    // 开启：先在界面上切到「开启中」，再等服务端结果
    if (!serverInfo) serverInfo = {};
    serverInfo.tunnel = { status: 'starting', stage: '正在建立公网通道…' };
    renderServerInfo();
    try {
      const r = await fetch('/api/tunnel/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const d = await r.json().catch(() => ({}));
      if (d.tunnel && serverInfo) serverInfo.tunnel = d.tunnel;
      if (d.error) showToast(d.error);
    } catch (e) {
      if (serverInfo) serverInfo.tunnel = { status: 'error', error: '无法连接本机服务器' };
    }
    tunnelBusy = false;
    refreshServerInfo();
    const now = tunnelInfo();
    if (now.status === 'on') showToast('公网联机已开启，把链接发给朋友吧');
    else if (now.status === 'error') showToast(now.error || '公网通道建立失败');
  }

  /* ==================== 渲染主入口 ==================== */
  function render() {
    if (!state) return;
    const s = state;
    const me = s.players.find((p) => p.id === myId) || null;

    $('room-code-label').textContent = s.roomId;
    const online = s.players.filter((p) => p.connected).length;
    $('room-info').textContent = '盲注 ' + s.config.sb + '/' + s.config.bb + ' · ' + online + ' 人在线';
    $('panel-sub').textContent = s.handNo ? '第 ' + s.handNo + ' 手' : '等待开局';

    renderSeats(s, me);
    renderBoard(s);
    renderCenter(s, me);
    renderResult(s);
    renderActionBar(s, me);
    renderLog(s);
    runEffects(s, me);
  }

  /* ==================== 座位 ==================== */
  function createSeatEl() {
    const root = document.createElement('div');
    root.className = 'seat';
    root.innerHTML =
      '<div class="seat-cards"></div>' +
      '<div class="seat-badge hidden"></div>' +
      '<div class="seat-body">' +
        '<span class="seat-voice" aria-hidden="true"></span>' +
        '<div class="avatar"><span class="av-letter"></span><span class="timer-ring"></span></div>' +
        '<div class="seat-text">' +
          '<div class="seat-name"><span class="nm"></span><i class="host-tag hidden">房主</i></div>' +
          '<div class="seat-chips"></div>' +
        '</div>' +
        '<span class="seat-pos hidden"></span>' +
        '<div class="seat-dealer hidden">D</div>' +
        '<button class="seat-kick hidden" type="button" aria-label="移出该玩家" title="移出该玩家">×</button>' +
      '</div>' +
      '<div class="seat-action"></div>' +
      '<div class="seat-win hidden"></div>' +
      '<div class="seat-handname hidden"></div>' +
      '<div class="seat-bubble" aria-hidden="true"></div>';
    const bet = document.createElement('div');
    bet.className = 'bet-chip hidden';

    const kick = root.querySelector('.seat-kick');
    kick.addEventListener('click', (e) => {
      e.stopPropagation();
      const pid = root.dataset.pid;
      if (!pid || !state || !state.you || !state.you.isHost) return;
      const pl = state.players.find((x) => x.id === pid);
      if (!pl) return;
      const tip = pl.connected ? '确定把「' + pl.name + '」移出房间吗？' : '「' + pl.name + '」已离线，确定移出房间吗？';
      if (!confirm(tip)) return;
      send({ type: 'kick', playerId: pid });
    });

    return {
      root: root,
      bet: bet,
      kick: kick,
      voice: root.querySelector('.seat-voice'),
      badge: root.querySelector('.seat-badge'),
      pos: root.querySelector('.seat-pos'),
      cards: root.querySelector('.seat-cards'),
      letter: root.querySelector('.av-letter'),
      ring: root.querySelector('.timer-ring'),
      nm: root.querySelector('.nm'),
      hostTag: root.querySelector('.host-tag'),
      chips: root.querySelector('.seat-chips'),
      dealer: root.querySelector('.seat-dealer'),
      action: root.querySelector('.seat-action'),
      win: root.querySelector('.seat-win'),
      handname: root.querySelector('.seat-handname'),
      bubble: root.querySelector('.seat-bubble'),
      cardsSig: '',
      betSig: '',
      badgeSig: '',
      posSig: '',
    };
  }

  function actionLabel(la) {
    if (!la) return '';
    switch (la.type) {
      case 'fold': return '弃牌';
      case 'check': return '过牌';
      case 'call': return '跟注 ' + fmt(la.amount);
      case 'bet': return '下注 ' + fmt(la.amount);
      case 'raise': return '加注到 ' + fmt(la.amount);
      case 'allin': return '全下 ' + fmt(la.amount);
      default: return '';
    }
  }

  function renderSeats(s, me) {
    const n = s.players.length;
    if (!n) return;
    const street = isStreet(s.phase);
    const heroIdx = me ? s.players.indexOf(me) : 0;
    const tableW = $('table').getBoundingClientRect().width || 900;
    const narrow = tableW < 640;
    const RX = narrow ? 36 : 41;
    const RY = narrow ? 37.5 : 34;

    const seen = new Set();

    for (let i = 0; i < n; i++) {
      const p = s.players[i];
      seen.add(p.id);
      let el = seatEls.get(p.id);
      if (!el) {
        el = createSeatEl();
        seatEls.set(p.id, el);
        $('seats').appendChild(el.root);
        $('seats').appendChild(el.bet);
      }

      // 位置：自己永远在正下方，其余按顺时针排布
      const rot = ((i - heroIdx) % n + n) % n;
      const ang = (90 - (rot * 360) / n) * Math.PI / 180;
      const x = 50 + RX * Math.cos(ang);
      const y = 50 + RY * Math.sin(ang);
      el.root.style.left = x.toFixed(2) + '%';
      el.root.style.top = y.toFixed(2) + '%';

      // 下注筹码：向桌心方向偏移
      const bx = x + (50 - x) * 0.45;
      const by = y + (50 - y) * 0.43;
      el.bet.style.left = bx.toFixed(2) + '%';
      el.bet.style.top = by.toFixed(2) + '%';

      // 外观类
      const cls = ['seat'];
      if (p.id === myId) cls.push('me');
      if (street && s.actorId === p.id) cls.push('acting');
      if (p.status === 'folded') cls.push('folded');
      if (p.status === 'out') cls.push('out');
      if (!p.connected) cls.push('offline');
      if (s.phase === 'handEnd' && p.won > 0) cls.push('winner');
      if (p.shown && s.phase === 'handEnd') cls.push('shown');
      const clsStr = cls.join(' ');
      if (el.cls !== clsStr) {
        el.cls = clsStr;
        el.root.className = clsStr;
      }

      // 文本
      el.nm.textContent = p.name;
      el.root.dataset.pid = p.id;
      // 房主可移出其他玩家（离线玩家同样可移出）
      const canKick = !!(me && me.isHost && p.id !== myId);
      el.kick.classList.toggle('hidden', !canKick);
      if (canKick) {
        el.kick.classList.toggle('offline', !p.connected);
        el.kick.title = p.connected ? '移出该玩家' : '移出离线玩家';
      }
      const nameChars = Array.from(p.name);
      el.letter.textContent = nameChars.length <= 2 ? p.name : nameChars[0];
      el.letter.classList.toggle('two', nameChars.length === 2);
      el.hostTag.classList.toggle('hidden', !p.isHost);
      el.chips.textContent = fmt(p.chips);
      el.chips.classList.toggle('broke', p.chips === 0);

      // 位置（庄位 / 小盲 / 大盲 / CO / HJ / UTG 等，仅本手参与玩家）
      const pos = p.position;
      if (pos && pos.label) {
        const posSig = pos.key + '|' + pos.label;
        if (el.posSig !== posSig) {
          el.posSig = posSig;
          el.pos.textContent = pos.label;
          el.pos.dataset.key = pos.key;
          el.pos.className = 'seat-pos pos-' + String(pos.key).toLowerCase().replace(/[^a-z0-9]+/g, '');
          el.root.dataset.position = pos.key;
        }
      } else if (el.posSig) {
        el.posSig = '';
        el.pos.textContent = '';
        el.pos.className = 'seat-pos hidden';
        delete el.root.dataset.position;
      }

      // 徽章（由服务器按历史数据库统计分配，带光效）
      const badge = p.badge;
      if (badge && badge.label) {
        const badgeSig = badge.key + '|' + badge.label + '|' + (badge.desc || '');
        if (el.badgeSig !== badgeSig) {
          el.badgeSig = badgeSig;
          el.badge.textContent = badge.label;
          el.badge.className = 'seat-badge b-' + badge.key;
          el.badge.dataset.badge = badge.key;
          el.badge.title = badge.label + ' · ' + (badge.title || '') + (badge.desc ? '（' + badge.desc + '）' : '');
          el.root.dataset.badge = badge.key;
        }
      } else if (el.badgeSig) {
        el.badgeSig = '';
        el.badge.textContent = '';
        el.badge.className = 'seat-badge hidden';
        el.badge.removeAttribute('title');
        delete el.badge.dataset.badge;
        delete el.root.dataset.badge;
      }

      // 庄家 / 盲注标记
      if (s.phase !== 'waiting' && s.handNo > 0) {
        if (p.blind === 'SB' || p.blind === 'BB') {
          el.dealer.textContent = p.blind;
          el.dealer.className = 'seat-dealer blind';
        } else if (p.id === s.buttonId) {
          el.dealer.textContent = 'D';
          el.dealer.className = 'seat-dealer';
        } else {
          el.dealer.className = 'seat-dealer hidden';
        }
      } else {
        el.dealer.className = 'seat-dealer hidden';
      }

      // 底牌
      const face = p.hole; // null 表示不可见
      const showBacks = street && !face && p.holeCount > 0;
      let sig = '';
      let faceArr = null;
      if (face && face.length) { sig = face.join(','); faceArr = face; }
      else if (showBacks) sig = 'back'.repeat(p.holeCount);

      if (sig !== el.cardsSig) {
        el.cardsSig = sig;
        el.cards.innerHTML = '';
        if (faceArr) {
          const size = p.id === myId ? 'l' : 's';
          faceArr.forEach((c, idx) => {
            const ce = cardEl(c, size, true);
            ce.style.animationDelay = (idx * 70) + 'ms';
            el.cards.appendChild(ce);
          });
        } else if (showBacks) {
          for (let k = 0; k < p.holeCount; k++) {
            const ce = cardEl('back', 's', true);
            ce.style.animationDelay = (k * 70) + 'ms';
            el.cards.appendChild(ce);
          }
        }
      }

      // 行动标签
      let actText = '';
      let actCls = '';
      if (street) {
        if (p.lastAction) {
          actText = actionLabel(p.lastAction);
          actCls = 'act-' + p.lastAction.type;
        } else if (p.status === 'out') {
          actText = p.chips === 0 ? '已出局' : '旁观中';
          actCls = 'act-fold';
        }
      }
      if (!actText && !p.connected) { actText = '离线'; actCls = 'act-offline'; }
      el.action.textContent = actText;
      el.action.className = 'seat-action' + (actText ? ' show ' + actCls : '');

      // 赢得筹码
      if (s.phase === 'handEnd' && p.won > 0) {
        el.win.textContent = '+' + fmt(p.won);
        el.win.classList.remove('hidden');
      } else {
        el.win.classList.add('hidden');
      }

      // 摊牌时的牌型名
      if (s.phase === 'handEnd' && p.handName) {
        el.handname.textContent = p.handName;
        el.handname.classList.remove('hidden');
      } else {
        el.handname.classList.add('hidden');
      }

      // 下注筹码显示
      if (street && p.bet > 0) {
        const txt = fmt(p.bet);
        if (el.betSig !== txt) {
          el.betSig = txt;
          el.bet.textContent = txt;
          el.bet.classList.remove('fly');
          void el.bet.offsetWidth;
          el.bet.classList.add('fly');
        }
        el.bet.classList.remove('hidden');
      } else {
        el.bet.classList.add('hidden');
        el.betSig = '';
      }
    }

    // 移除已离开的玩家
    seatEls.forEach((el, id) => {
      if (!seen.has(id)) {
        hideSeatBubble(id);
        el.root.remove();
        el.bet.remove();
        seatEls.delete(id);
        vc.speaking.delete(id);
      }
    });
    refreshSeatVoiceBadges();
  }

  /* ==================== 公共牌 ==================== */
  function renderBoard(s) {
    const sig = s.board.join(',') + '#' + s.phase;
    if (sig === boardSig) return;
    const prev = boardShown;
    boardSig = sig;
    const arr = s.board;
    const grew = prev.length > 0 && arr.length > prev.length && prev.every((c, i) => c === arr[i]);
    const b = $('board');
    b.innerHTML = '';
    arr.forEach((c, i) => {
      const isNew = grew ? i >= prev.length : true;
      const el = cardEl(c, '', isNew);
      if (grew && i >= prev.length) el.style.animationDelay = ((i - prev.length) * 110) + 'ms';
      else if (!grew) el.style.animationDelay = (Math.min(i, 4) * 70) + 'ms';
      b.appendChild(el);
    });
    for (let i = arr.length; i < 5; i++) {
      const d = document.createElement('div');
      d.className = 'card-slot';
      b.appendChild(d);
    }
    boardShown = arr.slice();
  }

  function renderCenter(s, me) {
    const potEl = $('pot-chip');
    $('board').style.visibility = s.phase === 'waiting' ? 'hidden' : 'visible';
    if (isStreet(s.phase)) {
      potEl.classList.remove('hidden');
      $('pot-value').textContent = fmt(s.pot);
    } else {
      potEl.classList.add('hidden');
    }
    renderHeroHand(s, me);

    const note = $('center-note');
    if (s.phase === 'waiting') {
      note.textContent = '房间码 ' + s.roomId + ' · 等待开局';
    } else if (isStreet(s.phase)) {
      note.textContent = streetName(s.phase) + (s.handNo ? ' · 第 ' + s.handNo + ' 手' : '');
    } else {
      note.textContent = '本手结束';
    }
    // 手机竖屏空间紧张：结算时由横幅 + 座位标签展示结果，隐藏中间提示
    note.style.display = (s.phase === 'handEnd' && window.innerWidth <= 720) ? 'none' : '';
  }

  /* ==================== 结算横幅 ==================== */
  function renderResult(s) {
    const rb = $('result-banner');
    if (s.phase !== 'handEnd' || !s.results) {
      rb.classList.add('hidden');
      return;
    }
    const r = s.results;
    const sig = s.handNo + '|' + r.winners.map((w) => w.id + ':' + w.amount).join(',');
    if (rb.dataset.sig !== sig) {
      rb.dataset.sig = sig;
      let html = '<div class="res-title">' + (r.showdown ? '摊牌结果' : '本手结束') + '</div>';
      r.winners.forEach((w) => {
        html += '<div class="res-line"><b>' + esc(w.name) + '</b> 赢得 <em>' + fmt(w.amount) + '</em>' +
          (w.handName ? '<span class="res-hand"> · ' + esc(w.handName) + '</span>' : '') + '</div>';
      });
      if (!r.showdown) html += '<div class="res-sub">其他玩家均已弃牌</div>';
      rb.innerHTML = html;
    }
    rb.classList.remove('hidden');
  }

  /* ==================== 操作栏 ==================== */
  const BAR_MODES = ['bar-turn', 'bar-wait', 'bar-end', 'bar-lobby'];
  function showBar(id) {
    BAR_MODES.forEach((m) => $(m).classList.toggle('hidden', m !== id));
  }

  function renderActionBar(s, me) {
    if (s.phase === 'waiting') {
      showBar('bar-lobby');
      raiseOpen = false;
      const isHost = !!(me && me.isHost);
      $('btn-start').classList.toggle('hidden', !isHost);
      $('lobby-cfg').classList.toggle('hidden', !isHost);
      const cur = s.config.sb + '/' + s.config.bb;
      const sel = $('cfg-blinds');
      if (Array.from(sel.options).some((o) => o.value === cur)) sel.value = cur;
      const ready = s.players.filter((p) => p.connected && !p.leaving && p.chips > 0).length;
      $('btn-start').disabled = ready < 2;
      if (isHost) {
        $('lobby-hint').innerHTML = ready < 2
          ? '把房间码 <b>' + s.roomId + '</b> 告诉朋友，至少 2 人才能开始'
          : '已就绪 ' + ready + ' 人，调整好盲注后开始游戏';
      } else {
        $('lobby-hint').innerHTML = me
          ? '等待房主开始游戏… 房间码 <b>' + s.roomId + '</b>'
          : '';
      }
      return;
    }

    if (s.phase === 'handEnd') {
      showBar('bar-end');
      raiseOpen = false;
      const w = s.results && s.results.winners && s.results.winners[0];
      let html = w ? '本手 <b>' + esc(w.name) + '</b> 赢得 <b>' + fmt(w.amount) + '</b>' : '本手结束';
      if (me && me.chips === 0 && me.canRebuy) html += '　你的筹码用完了，可以重新买入';

      // 准备进度：所有在线且有筹码的玩家都准备后立即开始下一手
      const eligible = s.players.filter((p) => p.connected && !p.leaving && p.chips > 0);
      const readyN = eligible.filter((p) => p.ready).length;
      html += '<div class="ready-line">已准备 <b>' + readyN + ' / ' + eligible.length + '</b></div>';
      html += '<span class="count" id="next-count"></span>';
      $('end-summary').innerHTML = html;

      const nextBtn = $('btn-next');
      nextBtn.classList.remove('hidden');
      if (!me) {
        nextBtn.textContent = '准备';
        nextBtn.disabled = true;
      } else if (me.ready) {
        nextBtn.textContent = '已准备 · 等待其他玩家';
        nextBtn.disabled = true;
      } else if (me.chips <= 0) {
        nextBtn.textContent = '请先重新买入';
        nextBtn.disabled = true;
      } else {
        nextBtn.textContent = '准备';
        nextBtn.disabled = false;
      }
      $('btn-rebuy').classList.toggle('hidden', !(me && me.canRebuy));

      // 本手结束后任意玩家都可以选择秀出自己的底牌（摊牌时已自动亮牌的不显示）
      const showBtn = $('btn-show');
      const canShow = !!(s.you && s.you.canShow);
      showBtn.classList.toggle('hidden', !canShow);
      showBtn.disabled = false;
      showBtn.textContent = '秀出手牌';
      return;
    }

    // 牌局进行中
    const y = s.you;
    if (!me || !y) {
      showBar('bar-wait');
      raiseOpen = false;
      $('wait-text').textContent = '你正在旁观本局…';
      return;
    }

    if (y.myTurn) {
      showBar('bar-turn');
      const th = $('turn-hint');
      th.innerHTML = '轮到你行动<span id="turn-count"></span>';
      th.classList.remove('hidden');

      // 加时卡：每手 5 张，每张 +60 秒
      const tcb = $('btn-timecard');
      const cards = y.timeCards != null ? y.timeCards : 0;
      tcb.textContent = '加时卡 ×' + cards;
      tcb.disabled = cards <= 0;
      tcb.title = cards > 0 ? '使用一张加时卡，本回合延长 1 分钟（剩余 ' + cards + ' 张）' : '本手加时卡已用完';

      const cc = $('btn-checkcall');
      if (y.toCall > 0) {
        cc.textContent = y.toCall >= me.chips ? '全下跟注 ' + fmt(y.toCall) : '跟注 ' + fmt(y.toCall);
      } else {
        cc.textContent = '过牌';
      }

      const rb = $('btn-raise');
      rb.disabled = !y.canRaise;
      rb.textContent = s.currentBet === 0 ? '下注' : '加注';
      rb.classList.toggle('hidden', raiseOpen);

      $('controls-main').classList.toggle('hidden', raiseOpen);
      $('controls-raise').classList.toggle('hidden', !raiseOpen);

      if (raiseOpen) {
        // 面板已打开时同步一下边界（例如刚收到新状态）
        raiseMin = y.minRaiseTo;
        raiseMax = y.maxRaiseTo;
        const sl = $('raise-slider');
        sl.min = raiseMin; sl.max = raiseMax;
      }
      return;
    }

    // 等待别人行动
    showBar('bar-wait');
    raiseOpen = false;
    const actor = s.players.find((p) => p.id === s.actorId);
    $('wait-text').textContent = actor ? '等待 ' + actor.name + ' 行动…' : '等待中…';
  }

  /* ==================== 加注面板 ==================== */
  function raiseUnit() {
    return Math.max(1, Math.floor(state.config.bb / 2)); // 半个大盲作为加注步进
  }

  function presetTargets() {
    const s = state, y = s.you;
    const unit = raiseUnit();
    const roundUnit = (v) => Math.round(v / unit) * unit;
    const clampT = (v) => Math.max(y.minRaiseTo, Math.min(y.maxRaiseTo, v));
    const potAfterCall = s.pot + y.toCall;
    return {
      min: y.minRaiseTo,
      half: clampT(roundUnit(s.currentBet + potAfterCall * 0.5)),
      pot: clampT(roundUnit(s.currentBet + potAfterCall)),
      allin: y.maxRaiseTo,
    };
  }

  function snapRaise(v) {
    v = Math.round(Number(v));
    if (!Number.isFinite(v)) v = raiseMin;
    v = Math.max(raiseMin, Math.min(raiseMax, v));
    if (v >= raiseMax - 1) return raiseMax;
    const unit = state ? raiseUnit() : 1;
    if (raiseMax - raiseMin >= unit) {
      const snapped = raiseMin + Math.round((v - raiseMin) / unit) * unit;
      if (snapped <= raiseMax) v = snapped;
    }
    return v;
  }

  function syncRaiseLabel(val) {
    const s = state, y = s.you;
    const isAllIn = val >= y.maxRaiseTo;
    $('btn-raise-confirm').textContent = isAllIn
      ? '全下 ' + fmt(val)
      : (s.currentBet === 0 ? '下注 ' : '加注到 ') + fmt(val);
  }

  function updatePresetHighlight(val) {
    const t = presetTargets();
    $('btn-raise-min').classList.toggle('active', val === t.min);
    $('btn-raise-half').classList.toggle('active', val === t.half && t.half !== t.min);
    $('btn-raise-pot').classList.toggle('active', val === t.pot && t.pot !== t.half);
    $('btn-raise-allin').classList.toggle('active', val === t.allin && t.allin !== t.pot);
  }

  function setRaiseValue(v) {
    if (!state || !state.you) return;
    const val = snapRaise(v);
    $('raise-slider').value = val;
    $('raise-input').value = val;
    syncRaiseLabel(val);
    updatePresetHighlight(val);
  }

  function openRaise() {
    if (!state || !state.you || !state.you.myTurn) return;
    const y = state.you;
    raiseOpen = true;
    raiseMin = y.minRaiseTo;
    raiseMax = y.maxRaiseTo;
    const sl = $('raise-slider');
    sl.min = raiseMin; sl.max = raiseMax; sl.step = 1;
    render();
    const t = presetTargets();
    let def = state.currentBet === 0 ? t.half : t.min;
    if (!Number.isFinite(def) || def < raiseMin) def = raiseMin;
    setRaiseValue(def);
  }

  /* ==================== 记录 ==================== */
  function renderLog(s) {
    const list = $('log-list');
    const last = s.log.length ? s.log[s.log.length - 1] : null;
    const sig = s.log.length + '|' + (last ? last.t + last.text : '');
    if (sig === logSig) return;
    logSig = sig;
    let html = '';
    for (const e of s.log) {
      let cls = 'log-item';
      if (e.kind === 'chat') cls += ' chat';
      else if (e.text.startsWith('——')) cls += ' head';
      html += '<div class="' + cls + '"><span class="t">' + esc(e.t) + '</span>' + esc(e.text) + '</div>';
    }
    list.innerHTML = html;
    list.scrollTop = list.scrollHeight;
  }

  /* ==================== 语音聊天（WebRTC 网状直连，房主服务器只转发信令） ==================== */
  // 麦克风只在安全上下文可用：https 公网链接、本机 localhost、桌面应用；http 局域网入口不提供语音
  let voiceSupported = false;
  try {
    voiceSupported = !!(window.isSecureContext && navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function' && window.RTCPeerConnection);
  } catch (_) { voiceSupported = false; }

  const vc = {
    desired: false,        // 用户希望保持在语音里（断线重连回座后自动重新加入）
    active: false,         // 已加入语音（麦克风已获取、已向服务器登记）
    starting: false,       // 正在请求麦克风权限
    muted: false,
    popOpen: false,
    localStream: null,
    peers: new Map(),      // peerId -> { pc, audio, initiator, makingOffer, pending, timer, closed, failed }
    voiceList: [],         // 服务端广播的语音成员 [{ id, muted }]
    prevIds: new Set(),    // 上一次成员表（识别新加入的语音成员以重置重试计数）
    retryCount: new Map(), // peerId -> 已重建次数
    speaking: new Map(),   // playerId -> boolean
    analysers: new Map(),  // playerId -> { src, analyser, data }
    audioCtx: null,
    speakTimer: null,
  };
  const VOICE_FALLBACK_ICE = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  function voiceIceServers() {
    const v = serverInfo && serverInfo.voice;
    if (v && Array.isArray(v.iceServers) && v.iceServers.length) return v.iceServers;
    return VOICE_FALLBACK_ICE;
  }

  function voiceSend(obj) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(obj)); return true; } catch (_) { /* ignore */ }
    }
    return false;
  }

  function voiceConnectedCount() {
    let n = 0;
    for (const v of vc.voiceList) {
      if (v.id === myId) continue;
      const e = vc.peers.get(v.id);
      if (e && !e.closed && e.pc && e.pc.connectionState === 'connected') n++;
    }
    return n;
  }

  function voiceStatusText() {
    if (vc.starting) return '正在请求麦克风权限…';
    if (!vc.active) return '未加入语音';
    const others = vc.voiceList.filter((v) => v.id !== myId);
    if (!others.length) return '已开麦，等待其他人加入语音';
    const connected = voiceConnectedCount();
    let text = '已连接 ' + connected + ' / ' + others.length + ' 人';
    if (connected < others.length) {
      const failed = others.some((v) => { const e = vc.peers.get(v.id); return e && e.failed; });
      text += failed ? '（部分玩家直连失败，可继续文字聊天）' : '（正在连接…）';
    }
    return text;
  }

  function renderVoicePop() {
    const pop = $('voice-pop');
    if (!pop) return;
    pop.classList.toggle('hidden', !(vc.popOpen && vc.active));
    const mode = $('voice-mode');
    if (mode) {
      const v = serverInfo && serverInfo.voice;
      mode.textContent = v ? (v.turn ? '直连 · TURN 兜底' : 'P2P 直连') : '';
    }
    const status = $('voice-status');
    if (status) {
      const text = voiceStatusText();
      if (status.textContent !== text) status.textContent = text;
      status.classList.toggle('warn', /失败/.test(text));
    }
    const mb = $('btn-voice-mute');
    if (mb) {
      mb.textContent = vc.muted ? '开麦' : '静音';
      mb.setAttribute('aria-pressed', vc.muted ? 'true' : 'false');
    }
  }

  function renderVoiceBtn() {
    const b = $('btn-voice');
    if (!b) return;
    const show = voiceSupported && joined;
    b.classList.toggle('hidden', !show);
    b.classList.toggle('on', show && vc.active);
    b.classList.toggle('muted', show && vc.active && vc.muted);
    b.disabled = vc.starting;
    b.setAttribute('aria-pressed', vc.active ? 'true' : 'false');
    if (!show) vc.popOpen = false;
    if (show) {
      if (vc.starting) b.title = '正在连接语音…';
      else if (!vc.active) b.title = '加入语音聊天（点击后允许麦克风）';
      else if (vc.muted) b.title = '语音聊天中（已静音），点击打开语音菜单';
      else b.title = '语音聊天中，点击打开语音菜单（静音 / 退出）';
    }
    renderVoicePop();
  }

  function seatVoiceClass(pid) {
    const v = vc.voiceList.find((x) => x.id === pid);
    if (pid === myId) {
      if (!vc.active) return '';
      if (vc.muted) return 'muted';
      return vc.speaking.get(pid) ? 'speaking' : 'on';
    }
    if (!v) return '';
    if (v.muted) return 'muted';
    return vc.speaking.get(pid) ? 'speaking' : 'on';
  }

  function refreshSeatVoiceBadges() {
    if (!seatEls.size) return;
    seatEls.forEach((el, pid) => {
      const badge = el && el.voice;
      if (!badge) return;
      const st = seatVoiceClass(pid);
      const cls = 'seat-voice' + (st ? ' ' + st : '');
      if (badge.className !== cls) badge.className = cls;
      const title = st === 'speaking' ? '正在说话' : (st === 'muted' ? '语音中（已静音）' : (st === 'on' ? '语音中' : ''));
      if (st && badge.title !== title) badge.title = title;
    });
  }

  function updateVoiceUI() {
    renderVoiceBtn();
    refreshSeatVoiceBadges();
  }

  function ensureVoiceAudioCtx() {
    if (vc.audioCtx) {
      if (vc.audioCtx.state === 'suspended') { vc.audioCtx.resume().catch(() => {}); }
      return vc.audioCtx;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try { vc.audioCtx = new Ctx(); } catch (_) { vc.audioCtx = null; }
    return vc.audioCtx;
  }

  function detachVoiceAnalyser(id) {
    const a = vc.analysers.get(id);
    if (!a) return;
    try { a.src.disconnect(); } catch (_) { /* ignore */ }
    try { a.analyser.disconnect(); } catch (_) { /* ignore */ }
    vc.analysers.delete(id);
    if (vc.speaking.get(id)) vc.speaking.set(id, false);
  }

  function attachVoiceAnalyser(id, stream) {
    detachVoiceAnalyser(id);
    const ctx = ensureVoiceAudioCtx();
    if (!ctx || !stream) return;
    try {
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.35;
      src.connect(analyser); // 只做音量检测，不连到 destination（避免本地回声）
      vc.analysers.set(id, { src: src, analyser: analyser, data: new Uint8Array(analyser.fftSize) });
    } catch (_) { /* ignore */ }
  }

  function startVoiceSpeakingLoop() {
    clearInterval(vc.speakTimer);
    vc.speakTimer = setInterval(() => {
      if (document.hidden || !vc.active) return;
      let changed = false;
      vc.analysers.forEach((a, id) => {
        let speaking = false;
        const info = vc.voiceList.find((v) => v.id === id);
        const muted = id === myId ? vc.muted : !!(info && info.muted);
        if (!muted) {
          try {
            a.analyser.getByteTimeDomainData(a.data);
            let sum = 0;
            for (let i = 0; i < a.data.length; i++) { const v = (a.data[i] - 128) / 128; sum += v * v; }
            speaking = Math.sqrt(sum / a.data.length) > 0.035;
          } catch (_) { speaking = false; }
        }
        if (!!vc.speaking.get(id) !== speaking) { vc.speaking.set(id, speaking); changed = true; }
      });
      if (changed) {
        refreshSeatVoiceBadges();
        if (vc.popOpen) renderVoicePop();
      }
    }, 140);
  }

  function closeVoicePeer(pid) {
    const e = vc.peers.get(pid);
    if (!e) return;
    e.closed = true;
    vc.peers.delete(pid);
    clearTimeout(e.timer);
    try {
      if (e.pc) {
        e.pc.onicecandidate = null;
        e.pc.ontrack = null;
        e.pc.onnegotiationneeded = null;
        e.pc.onconnectionstatechange = null;
        e.pc.close();
      }
    } catch (_) { /* ignore */ }
    try {
      if (e.audio) {
        e.audio.pause();
        e.audio.srcObject = null;
        if (e.audio.parentNode) e.audio.parentNode.removeChild(e.audio);
      }
    } catch (_) { /* ignore */ }
    detachVoiceAnalyser(pid);
  }

  async function negotiateVoiceOffer(entry, pid) {
    const pc = entry.pc;
    if (entry.closed || entry.makingOffer) return;
    try {
      entry.makingOffer = true;
      const offer = await pc.createOffer();
      if (entry.closed) return;
      await pc.setLocalDescription(offer);
      if (entry.closed) return;
      voiceSend({ type: 'rtc_signal', to: pid, data: { description: pc.localDescription.toJSON() } });
    } catch (_) {
      /* 失败由 connectionState / 重试兜底 */
    } finally {
      entry.makingOffer = false;
    }
  }

  function createVoicePeer(pid) {
    if (!pid || pid === myId || !vc.localStream || !vc.active) return null;
    const old = vc.peers.get(pid);
    if (old && !old.closed) return old;
    // 约定：玩家 ID 较大的一方主动发 offer，避免双方同时发起冲突
    const initiator = String(myId) > String(pid);
    let pc;
    try { pc = new RTCPeerConnection({ iceServers: voiceIceServers() }); } catch (_) { return null; }
    const entry = { pc: pc, audio: null, initiator: initiator, makingOffer: false, pending: [], timer: null, closed: false, failed: false };
    vc.peers.set(pid, entry);

    try {
      for (const track of vc.localStream.getAudioTracks()) pc.addTrack(track, vc.localStream);
    } catch (_) { /* ignore */ }

    const audio = new Audio();
    audio.autoplay = true;
    audio.setAttribute('playsinline', '');
    audio.style.display = 'none';
    entry.audio = audio;
    try { document.body.appendChild(audio); } catch (_) { /* ignore */ }

    pc.onicecandidate = (ev) => {
      if (entry.closed) return;
      voiceSend({ type: 'rtc_signal', to: pid, data: { candidate: ev.candidate ? ev.candidate.toJSON() : null } });
    };
    pc.ontrack = (ev) => {
      if (entry.closed) return;
      try {
        const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
        audio.srcObject = stream;
        const p = audio.play();
        if (p && p.catch) p.catch(() => { /* 点击语音按钮已获得用户手势，极少被拦截 */ });
        attachVoiceAnalyser(pid, stream);
      } catch (_) { /* ignore */ }
    };
    pc.onnegotiationneeded = () => {
      if (entry.closed || !entry.initiator) return;
      negotiateVoiceOffer(entry, pid);
    };
    pc.onconnectionstatechange = () => {
      if (entry.closed) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        entry.failed = false;
        clearTimeout(entry.timer);
        entry.timer = null;
        vc.retryCount.set(pid, 0);
      } else if (st === 'failed') {
        retryVoicePeer(pid, entry);
      } else if (st === 'disconnected') {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          if (!entry.closed && pc.connectionState !== 'connected' && pc.connectionState !== 'closed') retryVoicePeer(pid, entry);
        }, 4000);
      }
      renderVoicePop();
    };
    renderVoicePop();
    return entry;
  }

  function retryVoicePeer(pid, entry) {
    if (entry.closed) return;
    const n = vc.retryCount.get(pid) || 0;
    if (n >= 4) {
      entry.failed = true;
      renderVoicePop();
      return;
    }
    vc.retryCount.set(pid, n + 1);
    closeVoicePeer(pid);
    setTimeout(() => {
      if (!vc.active || !vc.voiceList.some((v) => v.id === pid)) return;
      if (vc.retryCount.get(pid) !== n + 1) return;
      createVoicePeer(pid);
    }, 900);
  }

  async function flushVoiceCandidates(entry) {
    const list = entry.pending.splice(0);
    for (const c of list) {
      try { await entry.pc.addIceCandidate(c); } catch (_) { /* ignore */ }
    }
  }

  async function handleVoiceDescription(entry, from, desc) {
    if (entry.closed) return;
    const pc = entry.pc;
    const type = desc.type;
    if (type !== 'offer' && type !== 'answer') return;
    try {
      if (type === 'offer') {
        const collision = entry.makingOffer || pc.signalingState !== 'stable';
        if (collision) {
          if (entry.initiator) return; // 发起方忽略冲突 offer（正常流程不会发生）
          try { await pc.setLocalDescription({ type: 'rollback' }); } catch (_) { /* ignore */ }
        }
        await pc.setRemoteDescription({ type: desc.type, sdp: desc.sdp });
        await flushVoiceCandidates(entry);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (!entry.closed && pc.localDescription) {
          voiceSend({ type: 'rtc_signal', to: from, data: { description: pc.localDescription.toJSON() } });
        }
      } else {
        if (pc.signalingState !== 'have-local-offer') return;
        await pc.setRemoteDescription({ type: desc.type, sdp: desc.sdp });
        await flushVoiceCandidates(entry);
      }
    } catch (_) { /* ignore */ }
  }

  function handleVoiceSignal(from, data) {
    if (!vc.active || !from || !data || typeof data !== 'object') return;
    if (!vc.voiceList.some((v) => v.id === from)) return;
    let entry = vc.peers.get(from);
    if (!entry || entry.closed) entry = createVoicePeer(from);
    if (!entry || entry.closed) return;
    if (data.description && typeof data.description === 'object') {
      handleVoiceDescription(entry, from, data.description);
      return;
    }
    if (data.candidate) {
      if (entry.pc.remoteDescription && entry.pc.remoteDescription.type) {
        entry.pc.addIceCandidate(data.candidate).catch(() => { /* ignore */ });
      } else {
        entry.pending.push(data.candidate);
      }
    }
  }

  function handleVoiceState(list) {
    vc.voiceList = Array.isArray(list) ? list.filter((v) => v && v.id) : [];
    if (vc.active) {
      const mine = vc.voiceList.some((v) => v.id === myId);
      if (!mine && joined) voiceSend({ type: 'voice_join', muted: vc.muted }); // 重新登记（幂等）
      const ids = new Set(vc.voiceList.map((v) => v.id));
      for (const pid of [...vc.peers.keys()]) {
        if (pid === myId || !ids.has(pid)) {
          closeVoicePeer(pid);
          vc.retryCount.delete(pid);
        }
      }
      for (const v of vc.voiceList) {
        if (!v.id || v.id === myId) continue;
        if (!vc.prevIds.has(v.id)) vc.retryCount.delete(v.id);
        if (!vc.peers.has(v.id)) createVoicePeer(v.id);
      }
    } else {
      for (const pid of [...vc.peers.keys()]) closeVoicePeer(pid);
      vc.retryCount.clear();
    }
    vc.prevIds = new Set(vc.voiceList.map((v) => v.id));
    updateVoiceUI();
  }

  async function startVoice() {
    if (!voiceSupported) {
      showToast('当前页面不支持语音（局域网 HTTP 地址没有麦克风权限），请改用公网 HTTPS 链接或桌面应用');
      return;
    }
    if (!joined || !myId) return;
    if (vc.active || vc.starting) return;
    vc.desired = true;
    vc.starting = true;
    renderVoiceBtn();
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (err) {
      vc.starting = false;
      vc.desired = false;
      renderVoiceBtn();
      const name = err && err.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') showToast('麦克风权限被拒绝，请在浏览器或系统设置里允许后重试');
      else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') showToast('没有检测到麦克风设备');
      else if (name === 'NotReadableError' || name === 'TrackStartError') showToast('麦克风被其他程序占用，无法使用');
      else showToast('无法打开麦克风：' + ((err && err.message) || '未知错误'));
      return;
    }
    if (!joined || !vc.desired || !ws || ws.readyState !== 1) {
      // 授权期间已离开房间、取消加入或连接断开（重连回座后会自动重新加入）
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
      vc.starting = false;
      renderVoiceBtn();
      return;
    }
    vc.starting = false;
    vc.localStream = stream;
    vc.active = true;
    vc.muted = false;
    vc.speaking.clear();
    ensureVoiceAudioCtx();
    attachVoiceAnalyser(myId, stream);
    startVoiceSpeakingLoop();
    voiceSend({ type: 'voice_join', muted: false });
    updateVoiceUI();
  }

  function teardownVoice(clearList) {
    clearInterval(vc.speakTimer);
    vc.speakTimer = null;
    for (const pid of [...vc.peers.keys()]) closeVoicePeer(pid);
    vc.retryCount.clear();
    vc.speaking.clear();
    for (const id of [...vc.analysers.keys()]) detachVoiceAnalyser(id);
    try {
      if (vc.localStream) vc.localStream.getTracks().forEach((t) => { try { t.stop(); } catch (_) { /* ignore */ } });
    } catch (_) { /* ignore */ }
    vc.localStream = null;
    try { if (vc.audioCtx) vc.audioCtx.close().catch(() => {}); } catch (_) { /* ignore */ }
    vc.audioCtx = null;
    vc.active = false;
    vc.starting = false;
    vc.muted = false;
    vc.popOpen = false;
    if (clearList) { vc.voiceList = []; vc.prevIds = new Set(); }
    updateVoiceUI();
  }

  /** 退出语音（notify=true 时通知服务器移除自己；离开房间/被踢/重连失败时不发） */
  function stopVoice(notify) {
    vc.desired = false;
    if (notify) voiceSend({ type: 'voice_leave' });
    teardownVoice(!notify);
  }

  /** WebSocket 断开：释放麦克风与所有对端，但保留 desired，重连回座后自动重新加入语音 */
  function suspendVoiceOnDisconnect() {
    if (!vc.active && !vc.starting && !vc.peers.size) return;
    teardownVoice(true);
  }

  function toggleVoiceMute() {
    if (!vc.active) return;
    vc.muted = !vc.muted;
    if (vc.localStream) {
      try { vc.localStream.getAudioTracks().forEach((t) => { t.enabled = !vc.muted; }); } catch (_) { /* ignore */ }
    }
    if (vc.muted) vc.speaking.set(myId, false);
    voiceSend({ type: 'voice_mute', muted: vc.muted });
    updateVoiceUI();
    showToast(vc.muted ? '麦克风已静音' : '麦克风已开启');
  }

  /* ==================== 快捷语音（固定语音包，斗地主式快捷喊话） ==================== */
  const QUICK_VOICE_COOLDOWN = 1500; // 与服务器 lib/quickVoices.js 的冷却保持一致
  const qv = {
    lastSentAt: 0,
    audio: null,          // 当前正在播放的 Audio（新语音会打断旧语音）
    audios: new Map(),    // voiceId -> HTMLAudioElement（进房时全量预加载的本地 Blob 音频）
    loading: new Map(),   // voiceId -> Promise（预加载进行中）
    blobUrls: new Map(),  // voiceId -> objectURL（清单变化时回收）
    loadSig: '',          // 已启动预加载的清单签名（避免重复拉取）
    playToken: 0,         // 递增令牌：新语音/静音/离房时作废尚未开始的等待播放
    bubbles: new Map(),   // playerId -> { timer } 座位气泡自动消失定时器
  };

  /** 服务端 /api/info 下发的固定语音清单（未取到前为空数组） */
  function quickVoiceList() {
    const list = serverInfo && serverInfo.quickVoices;
    return Array.isArray(list) ? list.filter((v) => v && v.id) : [];
  }

  function quickVoiceFind(id) {
    for (const v of quickVoiceList()) if (v.id === id) return v;
    return null;
  }

  function quickVoiceUrl(v) {
    if (!v || !v.file) return '';
    return '/' + String(v.file).replace(/^\/+/, '');
  }

  function makeQuickVoiceAudio(v, src) {
    const a = new Audio(src || quickVoiceUrl(v));
    a.preload = 'auto';
    a.volume = 0.95;
    try {
      a.dataset.voiceId = v.id;
      a.dataset.voiceFile = v.file;
    } catch (_) { /* ignore */ }
    return a;
  }

  /** 清掉已缓存的本地音频（语音清单变化时） */
  function clearQuickVoiceCache() {
    stopQuickVoiceAudio();
    for (const a of qv.audios.values()) {
      try { a.pause(); a.removeAttribute('src'); a.load(); } catch (_) { /* ignore */ }
    }
    for (const u of qv.blobUrls.values()) {
      try { URL.revokeObjectURL(u); } catch (_) { /* ignore */ }
    }
    qv.audios.clear();
    qv.loading.clear();
    qv.blobUrls.clear();
  }

  /** 拉取一条语音为本地 Blob（成功则放入 qv.audios，之后播放完全走内存，不再请求网络） */
  async function loadQuickVoiceBlob(v) {
    const url = quickVoiceUrl(v);
    if (!url || typeof fetch !== 'function' || typeof URL === 'undefined' || !URL.createObjectURL) return null;
    const res = await fetch(url, { cache: 'force-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    if (!blob || !blob.size) throw new Error('empty audio');
    const objUrl = URL.createObjectURL(blob);
    qv.blobUrls.set(v.id, objUrl);
    const a = makeQuickVoiceAudio(v, objUrl);
    qv.audios.set(v.id, a);
    return a;
  }

  /**
   * 预加载快捷语音音频：首次进入房间时把清单内全部音频一次性拉成 Blob 缓存在本地，
   * 之后收到广播直接本地播放，不再每次走网络；onlyId 仅用于下拉选择时的单条兜底重试。
   */
  function preloadQuickVoices(onlyId) {
    if (typeof Audio === 'undefined') return;
    const list = quickVoiceList();
    if (!list.length) return;
    const sig = list.map((v) => v.id + '|' + v.file).join('\n');
    if (qv.loadSig !== sig) {
      clearQuickVoiceCache();
      qv.loadSig = sig;
    } else if (!onlyId) {
      return; // 全量预加载只做一次；失败的单条在选中该语音时再重试
    }
    for (const v of list) {
      if (onlyId && v.id !== onlyId) continue;
      if (!v.file || qv.audios.has(v.id) || qv.loading.has(v.id)) continue;
      const task = loadQuickVoiceBlob(v)
        .catch(() => null)
        .then((a) => {
          if (qv.loading.get(v.id) === task) qv.loading.delete(v.id);
          return a;
        });
      qv.loading.set(v.id, task);
    }
  }

  function stopQuickVoiceAudio() {
    qv.playToken++;
    const a = qv.audio;
    qv.audio = null;
    if (!a) return;
    try { a.pause(); a.currentTime = 0; } catch (_) { /* ignore */ }
  }

  function startQuickVoiceAudio(a) {
    qv.audio = a;
    try {
      a.currentTime = 0;
      const p = a.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) { /* 自动播放被拦截时静默失败，气泡仍会显示 */ }
  }

  function playQuickVoiceAudio(line) {
    if (!soundOn || !line || !line.file) return; // 「音效」关闭时只冒泡不出声
    stopQuickVoiceAudio();
    const token = qv.playToken;
    const ready = qv.audios.get(line.id);
    if (ready) { startQuickVoiceAudio(ready); return; }
    // 还没预加载完（刚进房就收到语音）：等本地缓存就绪再播；期间若有新语音/静音/离房则放弃
    const pending = qv.loading.get(line.id);
    if (pending) {
      pending.then((a) => {
        if (token !== qv.playToken || !soundOn) return;
        startQuickVoiceAudio(a || makeQuickVoiceAudio(line));
      });
      return;
    }
    // 预加载失败或未启动时才退回按 URL 播放
    startQuickVoiceAudio(makeQuickVoiceAudio(line));
  }

  function hideSeatBubble(pid) {
    const el = seatEls.get(pid);
    if (el && el.bubble && el.bubble.className !== 'seat-bubble') {
      el.bubble.className = 'seat-bubble';
      el.bubble.textContent = '';
    }
    const b = qv.bubbles.get(pid);
    if (b && b.timer) clearTimeout(b.timer);
    qv.bubbles.delete(pid);
  }

  function clearSeatBubbles() {
    for (const pid of [...qv.bubbles.keys()]) hideSeatBubble(pid);
  }

  /** 在玩家座位旁冒泡显示快捷语音台词（上半区座位向下冒、下半区座位向上冒，避免被裁掉） */
  function showSeatBubble(pid, text, durationMs) {
    const el = seatEls.get(pid);
    if (!el || !el.bubble || !text) return;
    hideSeatBubble(pid);
    let below = true;
    try {
      const r = el.root.getBoundingClientRect();
      const t = $('table').getBoundingClientRect();
      below = (r.top + r.height / 2 - t.top) < t.height * 0.5;
    } catch (_) { /* ignore */ }
    const bubble = el.bubble;
    bubble.className = 'seat-bubble ' + (below ? 'below' : 'above');
    bubble.textContent = text;
    void bubble.offsetWidth; // 强制回流以重启入场过渡
    bubble.classList.add('show');
    const ms = Math.max(2200, Math.min(6000, Number(durationMs) || 2600));
    qv.bubbles.set(pid, { timer: setTimeout(() => hideSeatBubble(pid), ms) });
  }

  function handleQuickVoice(msg) {
    if (!msg) return;
    const line = quickVoiceFind(msg.voiceId);
    if (!line) return;
    const text = line.short || line.text || '';
    const dur = (Number(line.duration) || 2.5) * 1000 + 1200;
    showSeatBubble(msg.from, text, dur);
    playQuickVoiceAudio(line);
  }

  function sendQuickVoice(id) {
    if (!joined) return;
    const line = quickVoiceFind(id);
    if (!line) return;
    const now = Date.now();
    const left = QUICK_VOICE_COOLDOWN - (now - qv.lastSentAt);
    if (left > 0) {
      showToast('语音冷却中，' + (left / 1000).toFixed(1) + ' 秒后再发');
      return;
    }
    if (!send({ type: 'quick_voice', id: line.id })) return;
    qv.lastSentAt = now;
    const sel = $('quick-voice-select');
    if (sel) sel.value = '';
    syncQuickVoiceSendBtn();
    if (!soundOn) showToast('已发送「' + (line.short || line.text) + '」（音效已静音，只冒泡不出声）');
  }

  /** 右侧牌局记录面板：快捷语音下拉框与「发送」按钮状态联动（有选中语音时高亮下拉框） */
  function syncQuickVoiceSendBtn() {
    const sel = $('quick-voice-select');
    const row = $('chat-send-row');
    const active = !!(sel && !sel.classList.contains('hidden') && sel.value);
    if (sel) sel.classList.toggle('active', active);
    if (row) row.classList.toggle('voice-on', active);
  }

  /** 按 /api/info 下发的清单渲染右侧面板的下拉框（未入座或没有清单时隐藏） */
  function renderQuickVoiceSelect() {
    const sel = $('quick-voice-select');
    if (!sel) return;
    const list = quickVoiceList();
    const show = joined && list.length > 0;
    sel.classList.toggle('hidden', !show);
    sel.disabled = !show;
    if (!show) {
      sel.value = '';
      sel.dataset.sig = '';
      sel.innerHTML = '';
      const row = $('chat-send-row');
      if (row) row.classList.add('no-voice');
      syncQuickVoiceSendBtn();
      return;
    }
    const sig = list.map((v) => [v.id, v.speaker, v.short, v.text, v.note || ''].join('|')).join('\n');
    if (sel.dataset.sig !== sig) {
      const keep = sel.value;
      sel.innerHTML = '';
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = '快捷语音…';
      sel.appendChild(ph);
      list.forEach((v) => {
        const opt = document.createElement('option');
        opt.value = v.id;
        opt.textContent = v.speaker + ' · ' + (v.short || v.text || '');
        opt.title = v.speaker + '：' + (v.text || v.short || '') + (v.note ? '（' + v.note + '）' : '');
        sel.appendChild(opt);
      });
      sel.dataset.sig = sig;
      sel.value = list.some((v) => v.id === keep) ? keep : '';
    }
    preloadQuickVoices(); // 首次进入房间即把全部语音拉到本地缓存（已加载过则直接跳过）
    const row = $('chat-send-row');
    if (row) row.classList.remove('no-voice');
    syncQuickVoiceSendBtn();
  }

  /** 进入/离开房间、断线时复位快捷语音状态（停掉正在播的语音、清掉气泡、清空下拉选择） */
  function resetQuickVoiceState() {
    const sel = $('quick-voice-select');
    if (sel) sel.value = '';
    stopQuickVoiceAudio();
    clearSeatBubbles();
    renderQuickVoiceSelect();
  }

  /* ==================== 游戏规则 ==================== */
  function openRules() {
    $('rules-modal').classList.remove('hidden');
    const body = $('rules-modal').querySelector('.rules-body');
    if (body) body.scrollTop = 0;
  }

  function closeRules() {
    const m = $('rules-modal');
    if (m) m.classList.add('hidden');
  }

  /* ==================== 计时动画 ==================== */
  function tick() {
    requestAnimationFrame(tick);
    if (document.hidden || !state) return;
    const now = performance.now();

    if (turnEndsAt && state.actorId && isStreet(state.phase)) {
      const remain = Math.max(0, turnEndsAt - now);
      const frac = Math.max(0, Math.min(1, remain / Math.max(1, turnTotal)));
      const el = seatEls.get(state.actorId);
      if (el) {
        const fracText = frac.toFixed(3);
        if (el.lastFrac !== fracText) {
          el.lastFrac = fracText;
          el.ring.style.setProperty('--p', fracText);
        }
      }
      // 只在秒数变化（或提示元素被重新渲染）时写 DOM，避免每秒 60 次重排
      const sec = Math.ceil(remain / 1000);
      const tc = document.getElementById('turn-count');
      if (tc && tc.dataset.sec !== String(sec)) {
        tc.dataset.sec = String(sec);
        tc.textContent = '（' + sec + ' 秒）';
      }
    }

    if (state.phase === 'handEnd' && nextEndsAt) {
      const sec = Math.max(0, Math.ceil((nextEndsAt - now) / 1000));
      const nc = document.getElementById('next-count');
      if (nc && nc.dataset.sec !== String(sec)) {
        nc.dataset.sec = String(sec);
        nc.textContent = '· ' + sec + ' 秒后自动开始下一手';
      }
    }
  }

  /* ==================== 玩家操作 ==================== */
  function sendAction(action, amount) {
    if (actionLock) return;
    if (!state || !state.you || !state.you.myTurn) return;
    const ok = send({ type: 'action', action: action, amount: amount });
    if (!ok) return;
    actionLock = true;
    clearTimeout(actionLockTimer);
    actionLockTimer = setTimeout(() => { actionLock = false; }, 2000);
  }

  function bindEvents() {
    // 大厅 · 账号
    $('tab-login').addEventListener('click', () => switchAuthTab('login'));
    $('tab-register').addEventListener('click', () => switchAuthTab('register'));
    $('btn-login').addEventListener('click', doLogin);
    $('login-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
    $('login-user').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('login-pass').focus(); });
    $('btn-clear-saved').addEventListener('click', () => {
      clearSavedLogin();
      $('login-user').value = '';
      $('login-pass').value = '';
      const chk = $('remember-login');
      if (chk) chk.checked = true;
      updateClearSavedBtn();
      setAuthMsg('已清除记住的账号和密码', false);
      $('login-user').focus();
    });
    $('btn-register').addEventListener('click', doRegister);
    $('reg-pass2').addEventListener('keydown', (e) => { if (e.key === 'Enter') doRegister(); });
    $('btn-logout').addEventListener('click', doLogout);
    $('accounts-list').addEventListener('click', (e) => {
      const btn = e.target.closest ? e.target.closest('button[data-act]') : null;
      if (!btn) return;
      const row = btn.closest('.acc-row');
      if (!row) return;
      reviewAccount(row.dataset.id, btn.dataset.act);
    });

    // 大厅 · 创建 / 加入房间（入口按钮打开模态弹窗，弹窗里填写并确认）
    $('btn-open-create').addEventListener('click', openCreateModal);
    $('btn-open-join').addEventListener('click', openJoinModal);
    $('btn-create').addEventListener('click', doCreate);
    $('btn-join').addEventListener('click', doJoin);
    $('room-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });
    $('btn-create-close').addEventListener('click', () => closeLobbyModal('create-modal'));
    $('btn-create-cancel').addEventListener('click', () => closeLobbyModal('create-modal'));
    $('create-modal').addEventListener('click', (e) => { if (e.target === $('create-modal')) closeLobbyModal('create-modal'); });
    $('btn-join-close').addEventListener('click', () => closeLobbyModal('join-modal'));
    $('btn-join-cancel').addEventListener('click', () => closeLobbyModal('join-modal'));
    $('join-modal').addEventListener('click', (e) => { if (e.target === $('join-modal')) closeLobbyModal('join-modal'); });
    $('btn-public').addEventListener('click', toggleTunnel);
    $('btn-copy-public').addEventListener('click', () => {
      if (!publicUrl) return;
      const inRoom = roomId && $('screen-room').classList.contains('active');
      if (inRoom) {
        copyText('来打德州扑克！打开 ' + publicUrl + '/r/' + roomId + ' ，房间码 ' + roomId, '公网链接已复制，发给朋友吧');
      } else {
        copyText('来打德州扑克！打开 ' + publicUrl + '/ ，我建好房间后把房间码发给你', '公网链接已复制，发给朋友吧');
      }
    });
    $('public-url').addEventListener('focus', (e) => { try { e.target.select(); } catch (_) { /* ignore */ } });

    // 游戏规则
    $('btn-rules').addEventListener('click', openRules);
    $('btn-lobby-rules').addEventListener('click', openRules);
    $('btn-rules-close').addEventListener('click', closeRules);
    $('rules-modal').addEventListener('click', (e) => {
      if (e.target === $('rules-modal')) closeRules();
    });

    // 语音聊天：未加入时点击直接加入；已加入时点击弹出菜单（静音 / 退出语音）
    $('btn-voice').addEventListener('click', () => {
      if (vc.starting) return;
      if (!vc.active) { startVoice(); return; }
      vc.popOpen = !vc.popOpen;
      renderVoicePop();
    });
    $('btn-voice-mute').addEventListener('click', () => {
      toggleVoiceMute();
      renderVoicePop();
    });
    $('btn-voice-leave').addEventListener('click', () => {
      stopVoice(true);
      showToast('已退出语音');
    });
    document.addEventListener('pointerdown', (e) => {
      if (!vc.popOpen) return;
      const pop = $('voice-pop');
      const btn = $('btn-voice');
      if (pop && (pop === e.target || pop.contains(e.target))) return;
      if (btn && (btn === e.target || btn.contains(e.target))) return;
      vc.popOpen = false;
      renderVoicePop();
    }, true);

    // 快捷语音（语音包）：右侧面板下拉框选一条 + 点「发送」按钮发给房间所有人
    $('quick-voice-select').addEventListener('change', () => {
      const sel = $('quick-voice-select');
      if (sel.value) {
        const inp = $('chat-input');
        if (inp) inp.value = '';
        preloadQuickVoices(sel.value);
      }
      syncQuickVoiceSendBtn();
    });
    $('chat-input').addEventListener('input', () => {
      const inp = $('chat-input');
      const sel = $('quick-voice-select');
      if (sel && sel.value && (inp.value || '').trim()) {
        sel.value = '';
        syncQuickVoiceSendBtn();
      }
    });

    // 音效开关（首次任意点击/按键时解锁浏览器音频）
    $('btn-sound').addEventListener('click', () => {
      soundOn = !soundOn;
      try { localStorage.setItem(SOUND_KEY, soundOn ? '1' : '0'); } catch (_) { /* ignore */ }
      renderSoundBtn();
      if (!soundOn) stopQuickVoiceAudio(); // 静音时立刻停掉正在播放的快捷语音
      if (soundOn) sfx('check');
      showToast(soundOn ? '音效已开启' : '音效已静音');
    });
    document.addEventListener('pointerdown', () => { if (soundOn) audio(); }, { passive: true });
    document.addEventListener('keydown', () => { if (soundOn) audio(); });

    // 顶栏
    $('btn-copy-code').addEventListener('click', () => {
      // 公网地址用路径式链接 /r/ABCD：经备用通道提示页后房间码也不会丢
      const link = publicUrl ? (publicUrl + '/r/' + roomId) : (location.origin + '/?room=' + roomId);
      copyText('来打德州扑克！打开 ' + link + ' ，房间码 ' + roomId, '邀请链接已复制，发给朋友吧');
    });
    $('btn-panel-toggle').addEventListener('click', () => {
      $('screen-room').classList.toggle('panel-open');
    });
    $('btn-leave').addEventListener('click', () => {
      if (!confirm('确定要退出房间吗？')) return;
      joined = false;
      pendingResume = null;
      try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'leave' })); } catch (e) { /* ignore */ }
      leaveToLobby();
    });

    // 操作按钮
    $('btn-fold').addEventListener('click', () => { raiseOpen = false; render(); sendAction('fold'); });
    $('btn-checkcall').addEventListener('click', () => {
      if (!state || !state.you) return;
      if (state.you.toCall > 0) sendAction('call');
      else sendAction('check');
    });
    $('btn-raise').addEventListener('click', openRaise);
    $('btn-raise-cancel').addEventListener('click', () => { raiseOpen = false; render(); });
    $('btn-raise-confirm').addEventListener('click', () => {
      if (!state || !state.you) return;
      const v = snapRaise(Number($('raise-input').value));
      raiseOpen = false;
      render();
      sendAction('raise', v);
    });

    $('raise-slider').addEventListener('input', () => setRaiseValue($('raise-slider').value));
    $('raise-input').addEventListener('input', () => {
      if (!state || !state.you) return;
      const v = Number($('raise-input').value);
      if (!Number.isFinite(v) || $('raise-input').value === '') return;
      const c = Math.max(raiseMin, Math.min(raiseMax, Math.round(v)));
      $('raise-slider').value = c;
      syncRaiseLabel(c);
      updatePresetHighlight(c);
    });
    $('raise-input').addEventListener('blur', () => { if (raiseOpen) setRaiseValue($('raise-input').value); });
    $('raise-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); $('btn-raise-confirm').click(); }
    });

    [['btn-raise-min', 'min'], ['btn-raise-half', 'half'], ['btn-raise-pot', 'pot'], ['btn-raise-allin', 'allin']]
      .forEach(([id, key]) => {
        $(id).addEventListener('click', () => {
          if (!state || !state.you) return;
          setRaiseValue(presetTargets()[key]);
        });
      });

    // 结算栏
    $('btn-next').addEventListener('click', () => {
      if (!state || state.phase !== 'handEnd') return;
      if (state.you && state.you.ready) return;
      send({ type: 'nextHand' });
    });
    $('btn-show').addEventListener('click', () => {
      if (!state || state.phase !== 'handEnd') return;
      send({ type: 'showCards' });
    });
    $('btn-rebuy').addEventListener('click', () => send({ type: 'rebuy' }));
    // 加时卡（轮到自己行动时 +60 秒）
    $('btn-timecard').addEventListener('click', () => {
      if (!state || !state.you || !state.you.myTurn) return;
      send({ type: 'timeCard' });
    });

    // 等待开局
    $('btn-start').addEventListener('click', () => send({ type: 'start' }));
    $('cfg-blinds').addEventListener('change', () => {
      if (!state || !state.you || !state.you.isHost) return;
      const parts = $('cfg-blinds').value.split('/').map(Number);
      send({ type: 'config', config: { sb: parts[0], bb: parts[1] } });
    });

    // 聊天 / 快捷语音：下拉框选中了语音就发语音，否则发文字
    $('chat-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const sel = $('quick-voice-select');
      const voiceId = sel && !sel.classList.contains('hidden') ? sel.value : '';
      if (voiceId) {
        sendQuickVoice(voiceId);
        return;
      }
      const inp = $('chat-input');
      const text = (inp.value || '').trim();
      if (!text) return;
      send({ type: 'chat', text: text });
      inp.value = '';
    });

    // Esc 关闭大厅的创建/加入房间弹窗、语音菜单与游戏规则弹窗（不依赖是否轮到自己行动）
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (vc.popOpen) { vc.popOpen = false; renderVoicePop(); return; }
      if (anyLobbyModalOpen()) { closeAllLobbyModals(); return; }
      if (!$('rules-modal').classList.contains('hidden')) closeRules();
    });

    // 键盘快捷键（非输入状态）
    document.addEventListener('keydown', (e) => {
      if (!state || !state.you || !state.you.myTurn) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'f' || e.key === 'F') { $('btn-fold').click(); }
      else if (e.key === 'c' || e.key === 'C') { $('btn-checkcall').click(); }
      else if (e.key === 'r' || e.key === 'R') { if (!raiseOpen) openRaise(); }
      else if (e.key === 'Escape' && raiseOpen) { raiseOpen = false; render(); }
    });

    window.addEventListener('resize', () => { if (state) render(); });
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
      showToast('复制失败，请手动分享：' + text);
    }
  }

  function copyText(text, okMsg) {
    const done = () => showToast(okMsg);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  /* ==================== 桌面应用：连接异地的牌局服务器 ==================== */
  function setupDesktop() {
    if (IS_ROOM_WIN) return; // 独立牌桌窗口由主窗口管理，不显示「返回本机大厅」
    const bridge = window.pokerDesktop;
    if (!bridge || !bridge.localUrl) return;
    let remote = false;
    try { remote = new URL(bridge.localUrl).origin !== location.origin; } catch (_) { remote = false; }

    if (remote) {
      // 当前窗口打开的是朋友（房主）的服务器页面：显示「返回本机大厅」
      const back = $('btn-back-local');
      if (back) {
        back.classList.remove('hidden');
        back.addEventListener('click', () => bridge.goLocal());
      }
      return;
    }

    // 本机桌面应用大厅：绑定「加入异地牌局」输入框（仅加入端应用的本地大厅会显示它）
    const box = $('remote-box');
    if (!box) return;
    const inp = $('remote-url');
    const btn = $('btn-remote-join');
    let busy = false;
    const go = () => {
      if (busy) return;
      const raw = (inp.value || '').trim();
      if (!raw) { showToast('请先粘贴朋友发来的邀请链接'); inp.focus(); return; }
      busy = true;
      btn.disabled = true;
      btn.textContent = '连接中…';
      Promise.resolve(bridge.openRemote(raw))
        .then((res) => {
          if (res && res.ok === false) {
            busy = false;
            btn.disabled = false;
            btn.textContent = '连接并加入';
            showToast(res.error || '链接无法识别，请检查后重试');
          }
          // 成功时会直接跳转到对方页面，无需恢复按钮
        })
        .catch(() => {
          busy = false;
          btn.disabled = false;
          btn.textContent = '连接并加入';
          showToast('无法连接，请检查链接是否完整');
        });
    };
    btn.addEventListener('click', go);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  }

  /* ==================== 桌面应用：独立牌桌窗口 ==================== */
  /**
   * 牌桌窗口（?roomwin=1&action=create&sb=..&bb=..&chips=.. 或 action=join&code=ABCD）
   * 只负责连接 WS、认证并创建/加入房间，不开大厅界面；退出/被移出时关闭自己，主窗口留在大厅。
   */
  function initRoomWindow() {
    $('screen-lobby').classList.remove('active');
    $('screen-room').classList.add('active');
    if (window.innerWidth >= 1180) $('screen-room').classList.add('panel-open');
    bindEvents();
    renderSoundBtn();
    initServerInfo();
    $('btn-room-error-close').addEventListener('click', closeRoomWindow);

    const action = QUERY.get('action') || '';
    if (action === 'create') {
      const sb = Math.max(1, Math.round(Number(QUERY.get('sb')) || 10));
      const bb = Math.max(sb, Math.round(Number(QUERY.get('bb')) || sb * 2));
      const startingChips = Math.max(100, Math.round(Number(QUERY.get('chips')) || 1000));
      pendingRoomAction = { type: 'create', config: { sb, bb, startingChips } };
    } else if (action === 'join') {
      const code = (QUERY.get('code') || '').trim().toUpperCase();
      if (!/^[A-Za-z0-9]{1,8}$/.test(code)) { showRoomError('房间码无效，请关闭窗口后从主界面重新加入'); return; }
      pendingRoomAction = { type: 'join', roomId: code };
    } else {
      showRoomError('缺少房间参数，请关闭窗口后从主界面重新进入');
      return;
    }
    if (!authToken) { showRoomError('登录已失效，请回到主界面重新登录后再进入牌桌'); return; }

    // 用户直接关掉牌桌窗口同样视为退出房间（避免留下离线占座）
    window.addEventListener('beforeunload', () => {
      if (joined && ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'leave' })); } catch (_) { /* ignore */ }
      }
    });
    connect();
  }

  /* ==================== 启动 ==================== */
  function init() {
    // 爱心形状的等待点
    const dots = document.querySelector('.wait-dots');
    if (dots) dots.innerHTML = '<span></span><span></span><span></span>';

    // 恢复本机保存的登录令牌
    loadAuth();

    // 桌面应用独立牌桌窗口：不进大厅，直接连接并建房/加入
    if (IS_ROOM_WIN) { initRoomWindow(); return; }

    // 邀请链接中的房间码（支持 ?room=ABCD 与路径式 /r/ABCD）
    const params = new URLSearchParams(location.search);
    const pathRoom = (location.pathname.match(/^\/r\/([A-Za-z0-9]{1,8})/i) || [])[1] || '';
    const inviteRoom = (params.get('room') || pathRoom).trim().toUpperCase();
    if (inviteRoom) {
      if (/^[A-Z]{4}$/.test(inviteRoom.slice(0, 4))) {
        inviteCode = inviteRoom.slice(0, 4);
        $('room-code').value = inviteCode;
      }
    }

    bindEvents();
    setupDesktop();
    renderSoundBtn();
    initServerInfo();
    initAccountsAdmin();
    renderAccountUI();
    // 已记住的账号密码：预填到登录框（若当前已登录则不覆盖表单，退出/失效后会再填）
    const savedLogin = prefillLoginForm(true);
    requestAnimationFrame(tick);

    // 刷新页面后自动重连回原座位；已登录时顺便让服务端校验并绑定登录态
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem('poker_session') || 'null');
    } catch (e) { saved = null; }
    if (saved && saved.roomId && saved.playerId && saved.token) {
      pendingResume = saved;
      connect();
    } else if (authToken) {
      connect();
      // 已登录 + 通过邀请链接进来：直接弹出加入房间弹窗（房间码已填好）
      if (inviteCode) openJoinModal();
    } else if (inviteRoom) {
      // 已记住账号密码时直接把焦点放到「登录」按钮，按回车即可登录并弹出加入房间弹窗
      const target = (savedLogin && savedLogin.username && savedLogin.password) ? $('btn-login') : $('login-user');
      if (target) target.focus();
    } else if (savedLogin) {
      const b = $('btn-login');
      if (b) b.focus();
    }
  }

  init();
})();
