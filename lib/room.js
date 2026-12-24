'use strict';

const crypto = require('crypto');
const { makeDeck, shuffle, evaluateBest, cardToStr } = require('./poker');

const TURN_TIME = 30000;        // 每次行动限时 (ms)
const NEXT_HAND_DELAY = 30000;  // 结算后等待准备 / 自动开下一手 (ms)
const TIME_CARDS_PER_HAND = 5;  // 每人每手加时卡数量
const TIME_CARD_EXTEND = 60000; // 每张加时卡延长本回合时间 (ms)
const STREETS = ['preflop', 'flop', 'turn', 'river'];

// 非盲注/非庄家的位置名（按翻牌前行动顺序，从大盲下家到庄家上家）
// 索引 = 参与人数 - 3；最多 9 人桌（m=6）
const EARLY_POSITIONS = {
  0: [],
  1: [{ key: 'CO', label: 'CO位' }],
  2: [{ key: 'UTG', label: 'UTG位' }, { key: 'CO', label: 'CO位' }],
  3: [{ key: 'UTG', label: 'UTG位' }, { key: 'HJ', label: 'HJ位' }, { key: 'CO', label: 'CO位' }],
  4: [{ key: 'UTG', label: 'UTG位' }, { key: 'MP', label: 'MP位' }, { key: 'HJ', label: 'HJ位' }, { key: 'CO', label: 'CO位' }],
  5: [{ key: 'UTG', label: 'UTG位' }, { key: 'UTG+1', label: 'UTG+1位' }, { key: 'MP', label: 'MP位' }, { key: 'HJ', label: 'HJ位' }, { key: 'CO', label: 'CO位' }],
  6: [{ key: 'UTG', label: 'UTG位' }, { key: 'UTG+1', label: 'UTG+1位' }, { key: 'MP', label: 'MP位' }, { key: 'LJ', label: 'LJ位' }, { key: 'HJ', label: 'HJ位' }, { key: 'CO', label: 'CO位' }],
};

class Room {
  constructor(id, config, opts = {}) {
    this.id = id;
    this.config = {
      sb: config.sb,
      bb: config.bb,
      startingChips: config.startingChips,
    };
    this.players = [];       // 按入座顺序排列
    this.hostId = null;
    this.phase = 'waiting';  // waiting | preflop | flop | turn | river | handEnd
    this.handNo = 0;
    this.deck = [];
    this.board = [];
    this.pot = 0;
    this.currentBet = 0;
    this.minRaise = this.config.bb;
    this.actorId = null;
    this.turnDeadline = 0;
    this.nextDeadline = 0;
    this.buttonId = null;
    this.results = null;
    this.log = [];
    this.sessionId = Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    this.startedAt = Date.now();
    this.history = [];       // 本场次已结束的手牌记录
    this.onHandEnd = null;   // 每手结算后的回调（用于落盘）
    this.badges = {};        // playerId -> 徽章（由服务器根据历史数据库计算注入）
    this._hand = null;       // 当前手临时记录（行动结束后组装为 history 记录）
    this.turnTimer = null;
    this.nextTimer = null;
    this.auto = opts.auto !== false;
    this.turnTime = opts.turnTime || TURN_TIME;
    this.turnTotal = 0;      // 当前回合总时长（含已使用的加时卡）
    this.notify = opts.notify || (() => {});
  }

  // ---------- 基础 ----------
  addLog(text) {
    const t = new Date();
    const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    this.log.push({ t: hm, text, kind: 'sys' });
    if (this.log.length > 80) this.log.splice(0, this.log.length - 80);
  }

  addChat(player, text) {
    const clean = String(text || '').slice(0, 120).trim();
    if (!clean) return;
    const t = new Date();
    const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    this.log.push({ t: hm, text: `${player.name}: ${clean}`, kind: 'chat' });
    if (this.log.length > 80) this.log.splice(0, this.log.length - 80);
    this.notify();
  }

  getPlayer(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  isStreet() {
    return STREETS.includes(this.phase);
  }

  isHost(id) {
    return this.hostId === id;
  }

  /** 注入玩家徽章（playerId -> badge），由服务器在有人进入/每手结束后刷新 */
  setBadges(map) {
    this.badges = map && typeof map === 'object' ? map : {};
  }

  /**
   * 当前手牌每位参与玩家的位置（庄位 / 小盲 / 大盲 / CO / HJ / UTG 等）。
   * 按参与本手的玩家顺序（跳过旁观/出局玩家）相对庄家按钮计算；两人单挑时庄家同时是小盲。
   */
  getPositions() {
    const parts = this.players.filter((p) => p.inHand && p.status !== 'out');
    const n = parts.length;
    if (n < 2 || !this.buttonId) return {};
    const bIdx = parts.findIndex((p) => p.id === this.buttonId);
    if (bIdx === -1) return {};
    const at = (k) => parts[(((bIdx + k) % n) + n) % n];
    const res = {};
    if (n === 2) {
      res[at(0).id] = { key: 'BTN', label: '庄位/小盲' };
      res[at(1).id] = { key: 'BB', label: '大盲' };
      return res;
    }
    res[at(0).id] = { key: 'BTN', label: '庄位' };
    res[at(1).id] = { key: 'SB', label: '小盲' };
    res[at(2).id] = { key: 'BB', label: '大盲' };
    const m = n - 3;
    const early = EARLY_POSITIONS[m] || EARLY_POSITIONS[6];
    for (let k = 0; k < m && k < early.length; k++) {
      res[at(3 + k).id] = { key: early[k].key, label: early[k].label };
    }
    return res;
  }

  clearTurnTimer() {
    if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }
  }

  clearTimers() {
    this.clearTurnTimer();
    if (this.nextTimer) { clearTimeout(this.nextTimer); this.nextTimer = null; }
  }

  destroy() {
    this.clearTimers();
    this.notify = () => {};
  }

  // ---------- 玩家进出 ----------
  addPlayer(name, isHost = false) {
    if (this.players.length >= 9) return { error: '房间已满（最多 9 人）' };
    const p = {
      id: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      name,
      chips: this.config.startingChips,
      connected: true,
      leaving: false,
      inHand: false,
      status: 'out',          // out | active | folded | allin
      hole: [],
      bet: 0,
      totalBet: 0,
      hasActed: false,
      lastAction: null,
      blind: null,
      revealHole: null,
      handScore: 0,
      handName: null,
      won: 0,
      timeCards: TIME_CARDS_PER_HAND,
      ready: false,
    };
    this.players.push(p);
    if (isHost || !this.hostId) this.hostId = p.id;
    this.addLog(`${name} 加入了房间`);
    return { player: p };
  }

  removePlayer(p, silent = false) {
    const i = this.players.indexOf(p);
    if (i === -1) return;
    this.players.splice(i, 1);
    if (!silent) this.addLog(`${p.name} 离开了房间`);
    if (this.hostId === p.id) {
      const next = this.players.find((x) => x.connected) || this.players[0];
      this.hostId = next ? next.id : null;
      if (next) this.addLog(`${next.name} 成为新房主`);
    }
  }

  /** 记录当前手牌的行动事件（供牌局历史使用） */
  recordEvent(p, action, text, amount = null) {
    if (!this._hand) return;
    this._hand.events.push({
      street: this.phase,
      id: p.id,
      name: p.name,
      action,
      amount,
      text,
    });
  }

  leave(playerId) {
    const p = this.getPlayer(playerId);
    if (!p) return;
    if (this.isStreet()) {
      // 手牌进行中：一律先标记 leaving，等本手结算后再从名单移除。
      // （若在牌局中途直接移除已弃牌玩家，结算构建边池时其投入会漏算导致筹码丢失）
      p.leaving = true;
      p.connected = false;
      if (p.status === 'active') {
        if (this.actorId === p.id) {
          this.act(p.id, 'fold'); // 正好轮到其行动：走正常流程推进回合
        } else {
          p.status = 'folded';
          p.hasActed = true;
          p.lastAction = { type: 'fold' };
          this.addLog(`${p.name} 离开房间，视为弃牌`);
          this.recordEvent(p, 'fold', `${p.name} 离开房间，视为弃牌`);
          const nonFolded = this.players.filter((x) => x.status === 'active' || x.status === 'allin');
          if (nonFolded.length === 1) this.endUncontested(nonFolded[0]);
          else this.notify();
        }
      } else if (p.status === 'allin') {
        // 已全下：筹码已进池，等本手结算后移除
        this.addLog(`${p.name} 离开房间（已全下，等待本手结算）`);
        this.notify();
      } else {
        this.addLog(`${p.name} 离开房间（本手结束后移出）`);
        this.notify();
      }
    } else {
      this.removePlayer(p);
      if (this.phase === 'waiting' && this.connectedCount() < 2) this.results = null;
      if (this._checkAllReady()) return;
      this.notify();
    }
  }

  /** 房主移出玩家（离线玩家也可移出）；牌局进行中先视为弃牌，本手结算后移除 */
  kick(byId, targetId) {
    if (!this.isHost(byId)) return { error: '只有房主可以移出玩家' };
    if (byId === targetId) return { error: '不能移出自己' };
    const p = this.getPlayer(targetId);
    if (!p) return { error: '玩家不存在' };
    if (this.isStreet()) {
      p.leaving = true;
      p.connected = false;
      if (p.status === 'active') {
        if (this.actorId === p.id) {
          this.addLog(`${p.name} 被房主移出房间`);
          this.recordEvent(p, 'kicked', `${p.name} 被房主移出房间`);
          this.act(p.id, 'fold'); // 走正常弃牌流程推进回合
        } else {
          p.status = 'folded';
          p.hasActed = true;
          p.lastAction = { type: 'fold' };
          this.addLog(`${p.name} 被房主移出房间，视为弃牌`);
          this.recordEvent(p, 'fold', `${p.name} 被房主移出房间，视为弃牌`);
          const nonFolded = this.players.filter((x) => x.status === 'active' || x.status === 'allin');
          if (nonFolded.length === 1) this.endUncontested(nonFolded[0]);
          else this.notify();
        }
      } else {
        this.addLog(`${p.name} 被房主移出房间${p.status === 'allin' ? '（已全下，本手结算后移出）' : '（本手结算后移出）'}`);
        this.notify();
      }
    } else {
      this.addLog(`${p.name} 被房主移出房间`);
      this.removePlayer(p, true);
      if (this._checkAllReady()) return;
      this.notify();
    }
    return { ok: true };
  }

  connectedCount() {
    return this.players.filter((p) => p.connected && !p.leaving).length;
  }

  hasChipsCount() {
    return this.players.filter((p) => p.chips > 0 && p.connected && !p.leaving).length;
  }

  cleanupLeaving() {
    for (const p of [...this.players]) {
      if (p.leaving) this.removePlayer(p);
    }
  }

  setConnected(playerId, connected) {
    const p = this.getPlayer(playerId);
    if (!p) return;
    p.connected = connected;
    if (connected) p.leaving = false;
    if (connected) p.ready = false; // 重新连回后需重新确认准备
    if (this._checkAllReady()) return;
    this.notify();
  }

  rebuy(playerId) {
    const p = this.getPlayer(playerId);
    if (!p) return { error: '玩家不存在' };
    if (p.chips > 0) return { error: '你还有筹码，无需重新买入' };
    if (this.isStreet() && p.status !== 'out' && p.status !== 'folded') {
      return { error: '本手结束后才能重新买入' };
    }
    p.chips += this.config.startingChips;
    this.addLog(`${p.name} 重新买入 ${this.config.startingChips} 筹码`);
    if (this._checkAllReady()) return { ok: true };
    this.notify();
    return { ok: true };
  }

  updateConfig(playerId, cfg) {
    if (this.hostId !== playerId) return { error: '只有房主可以修改设置' };
    if (this.phase !== 'waiting') return { error: '游戏进行中不能修改盲注' };
    const sb = Math.max(1, Math.min(100000, Math.round(Number(cfg.sb) || this.config.sb)));
    const bb = Math.max(sb, Math.min(200000, Math.round(Number(cfg.bb) || this.config.bb)));
    this.config.sb = sb;
    this.config.bb = bb;
    this.minRaise = bb;
    this.notify();
    return { ok: true };
  }

  // ---------- 找到下一个行动者 ----------
  firstActiveFrom(startIdx) {
    const n = this.players.length;
    for (let k = 0; k < n; k++) {
      const p = this.players[(startIdx + k + n * 100) % n];
      if (p.status === 'active') return p;
    }
    return null;
  }

  // ---------- 开始一手 ----------
  startHand() {
    if (this.phase !== 'waiting' && this.phase !== 'handEnd') return;
    if (this.nextTimer) { clearTimeout(this.nextTimer); this.nextTimer = null; }
    this.nextDeadline = 0;
    this.clearTurnTimer();

    const participants = this.players.filter((p) => p.chips > 0 && p.connected && !p.leaving);
    if (participants.length < 2) {
      this.phase = 'waiting';
      this.results = null;
      this.actorId = null;
      this.turnDeadline = 0;
      this.board = [];
      this.pot = 0;
      this._hand = null;
      this.turnTotal = 0;
      this.players.forEach((p) => { p.status = 'out'; p.inHand = false; p.hole = []; p.revealHole = null; p.bet = 0; p.lastAction = null; p.ready = false; });
      this.notify();
      return;
    }

    this.handNo++;
    this.deck = shuffle(makeDeck());
    this.board = [];
    this.pot = 0;
    this.results = null;
    this.currentBet = 0;
    this.minRaise = this.config.bb;
    this.turnTotal = 0;

    for (const p of this.players) {
      p.hole = [];
      p.bet = 0;
      p.totalBet = 0;
      p.hasActed = false;
      p.lastAction = null;
      p.blind = null;
      p.revealHole = null;
      p.handScore = 0;
      p.handName = null;
      p.won = 0;
      p.timeCards = TIME_CARDS_PER_HAND;
      p.ready = false;
      p.status = participants.includes(p) ? 'active' : 'out';
      p.inHand = participants.includes(p);
    }

    // 庄家按钮移到下一个参与者
    const n = this.players.length;
    const prevIdx = this.buttonId ? this.players.findIndex((p) => p.id === this.buttonId) : -1;
    let buttonIdx = -1;
    for (let k = 1; k <= n; k++) {
      const idx = (((prevIdx + k) % n) + n) % n;
      if (this.players[idx].status === 'active') { buttonIdx = idx; break; }
    }
    if (buttonIdx === -1) { this.phase = 'waiting'; this._hand = null; this.notify(); return; }
    const button = this.players[buttonIdx];
    this.buttonId = button.id;

    // 开局快照（在扣盲注之前记录起始筹码，便于结算盈亏）
    const startChips = {};
    for (const p of participants) startChips[p.id] = p.chips;
    this._hand = {
      startedAt: Date.now(),
      button: { id: button.id, name: button.name },
      startChips,
      participants: participants.map((p) => p.id),
      events: [],
    };

    const count = participants.length;
    let sbIdx, bbIdx;
    if (count === 2) {
      sbIdx = buttonIdx;
      bbIdx = this.nextActiveIdx(buttonIdx);
    } else {
      sbIdx = this.nextActiveIdx(buttonIdx);
      bbIdx = this.nextActiveIdx(sbIdx);
    }
    this.postBlind(this.players[sbIdx], this.config.sb, 'SB');
    this.postBlind(this.players[bbIdx], this.config.bb, 'BB');
    this.currentBet = this.config.bb;
    this.minRaise = this.config.bb;

    // 发底牌
    for (const p of participants) {
      p.hole = [this.draw(), this.draw()];
    }

    this.addLog(`—— 第 ${this.handNo} 手 · 庄家 ${button.name} · 盲注 ${this.config.sb}/${this.config.bb} ——`);
    this.phase = 'preflop';

    // 翻牌前：两桌头时庄家(小盲)先行动，否则大盲下家先行动
    const fromIdx = count === 2 ? buttonIdx - 1 : bbIdx;
    this.afterAction(fromIdx);
  }

  draw() {
    return this.deck.pop();
  }

  nextActiveIdx(fromIdx) {
    const n = this.players.length;
    for (let k = 1; k <= n; k++) {
      const idx = ((fromIdx + k) % n + n) % n;
      if (this.players[idx].status === 'active') return idx;
    }
    return -1;
  }

  postBlind(p, amount, label) {
    const pay = Math.min(amount, p.chips);
    p.chips -= pay;
    p.bet += pay;
    p.totalBet += pay;
    this.pot += pay;
    p.blind = label;
    if (p.chips === 0) p.status = 'allin';
    this._hand && this._hand.events.push({
      street: 'preflop', id: p.id, name: p.name, action: 'blind', amount: pay,
      text: `${p.name} 下注${label === 'SB' ? '小盲' : '大盲'} ${pay}`,
    });
  }

  // ---------- 行动核心 ----------
  pay(p, amt) {
    p.chips -= amt;
    p.bet += amt;
    p.totalBet += amt;
    this.pot += amt;
    if (p.chips === 0 && p.status === 'active') p.status = 'allin';
  }

  roundComplete() {
    const active = this.players.filter((p) => p.status === 'active');
    if (active.length === 0) return true;
    return active.every((p) => p.hasActed && p.bet === this.currentBet);
  }

  afterAction(fromIdx) {
    const nonFolded = this.players.filter((p) => p.status === 'active' || p.status === 'allin');
    if (nonFolded.length === 0) return; // 理论上不会出现
    if (nonFolded.length === 1) return this.endUncontested(nonFolded[0]);
    if (this.roundComplete()) return this.nextStreet();
    const p = this.firstActiveFrom(fromIdx + 1);
    if (!p) return this.nextStreet();
    this.setTurn(p);
  }

  setTurn(p) {
    if (p.leaving || !p.connected) {
      p.status = 'folded';
      p.hasActed = true;
      p.lastAction = { type: 'fold' };
      this.addLog(`${p.name} 已离开或掉线，自动弃牌`);
      this.recordEvent(p, 'fold', `${p.name} 已离开或掉线，自动弃牌`);
      this.afterAction(this.players.indexOf(p));
      return;
    }
    this.actorId = p.id;
    this.turnTotal = this.turnTime;
    this.turnDeadline = Date.now() + this.turnTime;
    this.clearTurnTimer();
    if (this.auto) {
      this.turnTimer = setTimeout(() => this.onTimeout(p.id), this.turnTime + 120);
    }
    this.notify();
  }

  /** 使用一张加时卡：仅当前行动者可用，本回合截止时间 +60 秒（每手最多 5 张） */
  useTimeCard(playerId) {
    if (!this.isStreet()) return { error: '当前不能使用加时卡' };
    if (this.actorId !== playerId) return { error: '只有轮到你行动时才能使用加时卡' };
    const p = this.getPlayer(playerId);
    if (!p || p.status !== 'active') return { error: '当前无法使用加时卡' };
    if (p.timeCards <= 0) return { error: '本手加时卡已用完（每手 ' + TIME_CARDS_PER_HAND + ' 张）' };
    p.timeCards -= 1;
    this.turnDeadline += TIME_CARD_EXTEND;
    this.turnTotal += TIME_CARD_EXTEND;
    const text = `${p.name} 使用加时卡，本回合延长 1 分钟（剩余 ${p.timeCards} 张）`;
    this.addLog(text);
    this.recordEvent(p, 'timecard', text);
    if (this.auto) {
      this.clearTurnTimer();
      const remain = Math.max(0, this.turnDeadline - Date.now());
      this.turnTimer = setTimeout(() => this.onTimeout(p.id), remain + 120);
    }
    this.notify();
    return { ok: true };
  }

  /** 本手结束后：任意玩家可选择秀出自己的底牌（摊牌时已亮牌者无需再操作） */
  showCards(playerId) {
    if (this.phase !== 'handEnd') return { error: '只有本手结束后才能选择秀出手牌' };
    const p = this.getPlayer(playerId);
    if (!p) return { error: '玩家不存在' };
    if (!p.hole || !p.hole.length) return { error: '没有可秀出的手牌' };
    if (p.revealHole && p.revealHole.length) return { ok: true };
    p.revealHole = p.hole.slice();
    if (this.board.length === 5) {
      const ev = evaluateBest([...p.hole, ...this.board]);
      p.handScore = ev.score;
      p.handName = ev.name;
    }
    const txt = `${p.name} 秀出手牌：${p.hole.map(cardToStr).join(' ')}${p.handName ? `（${p.handName}）` : ''}`;
    this.addLog(txt);
    this.notify();
    return { ok: true };
  }

  /** 本手结束后点击「准备」：所有在线且有筹码的玩家都准备后立即开始下一手 */
  ready(playerId) {
    if (this.phase !== 'handEnd') return { error: '当前不能准备' };
    const p = this.getPlayer(playerId);
    if (!p) return { error: '玩家不存在' };
    if (!p.connected || p.leaving) return { error: '你已离开房间' };
    if (p.chips <= 0) return { error: '筹码为 0，请先重新买入再准备' };
    if (!p.ready) {
      p.ready = true;
      this.addLog(`${p.name} 已准备`);
    }
    if (this._checkAllReady()) return { ok: true, started: true };
    this.notify();
    return { ok: true };
  }

  /** 所有在线且有筹码的玩家都点了准备 → 立即开下一手（至少 2 人） */
  _checkAllReady() {
    if (this.phase !== 'handEnd') return false;
    const eligible = this.players.filter((p) => p.connected && !p.leaving && p.chips > 0);
    if (eligible.length < 2) return false;
    if (!eligible.every((p) => p.ready)) return false;
    if (this.nextTimer) { clearTimeout(this.nextTimer); this.nextTimer = null; }
    this.startHand();
    return true;
  }

  onTimeout(playerId) {
    if (this.actorId !== playerId || !this.isStreet()) return;
    const p = this.getPlayer(playerId);
    if (!p || p.status !== 'active') return;
    const toCall = this.currentBet - p.bet;
    this.addLog(`${p.name} 操作超时`);
    this.recordEvent(p, 'timeout', `${p.name} 操作超时`);
    if (toCall <= 0) this.act(playerId, 'check');
    else this.act(playerId, 'fold');
  }

  act(playerId, action, amount) {
    if (!this.isStreet()) return { error: '当前不能操作' };
    if (this.actorId !== playerId) return { error: '还没轮到你行动' };
    const p = this.getPlayer(playerId);
    if (!p || p.status !== 'active') return { error: '当前无法行动' };

    const toCall = this.currentBet - p.bet;
    let logText = '';

    if (action === 'fold') {
      p.status = 'folded';
      p.lastAction = { type: 'fold' };
      logText = `${p.name} 弃牌`;
    } else if (action === 'check') {
      if (toCall > 0) return { error: '当前需要跟注，不能过牌' };
      p.lastAction = { type: 'check' };
      logText = `${p.name} 过牌`;
    } else if (action === 'call') {
      if (toCall <= 0) {
        p.lastAction = { type: 'check' };
        logText = `${p.name} 过牌`;
      } else {
        const pay = Math.min(toCall, p.chips);
        this.pay(p, pay);
        if (pay < toCall) {
          p.lastAction = { type: 'allin', amount: pay };
          logText = `${p.name} 全下 ${pay}`;
        } else {
          p.lastAction = { type: 'call', amount: pay };
          logText = `${p.name} 跟注 ${pay}`;
        }
      }
    } else if (action === 'raise') {
      let target = Math.round(Number(amount));
      if (!Number.isFinite(target)) return { error: '加注金额无效' };
      const maxTo = p.bet + p.chips;
      if (maxTo <= this.currentBet) return { error: '筹码不足以加注' };
      const minTo = Math.min(this.currentBet + this.minRaise, maxTo);
      if (target < minTo) return { error: `加注至少需要到 ${minTo}` };
      if (target > maxTo) target = maxTo;
      const wasBet = this.currentBet;
      const pay = target - p.bet;
      const raiseSize = target - wasBet;
      this.pay(p, pay); // 可能将状态置为 allin
      this.currentBet = target;
      const isAllIn = p.chips === 0;
      const fullRaise = raiseSize >= this.minRaise;
      if (fullRaise) this.minRaise = raiseSize;
      let type;
      if (isAllIn && !fullRaise) type = 'allin';
      else if (isAllIn) type = 'allin';
      else type = wasBet === 0 ? 'bet' : 'raise';
      // 全下但达到完整加注额，仍展示为“全下”
      p.lastAction = { type, amount: target };
      if (type === 'allin') logText = `${p.name} 全下 ${target}`;
      else if (type === 'bet') logText = `${p.name} 下注 ${target}`;
      else logText = `${p.name} 加注到 ${target}`;
    } else {
      return { error: '未知操作' };
    }

    p.hasActed = true;
    this.addLog(logText);
    this.recordEvent(p, p.lastAction ? p.lastAction.type : action, logText, p.lastAction && p.lastAction.amount != null ? p.lastAction.amount : null);
    this.afterAction(this.players.indexOf(p));
    return { ok: true };
  }

  // ---------- 进入下一阶段 ----------
  nextStreet() {
    this.clearTurnTimer();
    this.actorId = null;
    this.turnDeadline = 0;
    this.turnTotal = 0;

    // 已离开房间但仍在名单中的玩家，不再参与后续
    for (const p of this.players) {
      if (p.leaving && p.status === 'active') {
        p.status = 'folded';
        p.hasActed = true;
        p.lastAction = { type: 'fold' };
        this.addLog(`${p.name} 已离开房间，视为弃牌`);
        this.recordEvent(p, 'fold', `${p.name} 已离开房间，视为弃牌`);
      }
    }
    const aliveCheck = this.players.filter((p) => p.status === 'active' || p.status === 'allin');
    if (aliveCheck.length === 1) return this.endUncontested(aliveCheck[0]);

    for (const p of this.players) {
      p.bet = 0;
      p.hasActed = false;
      p.lastAction = null;
    }
    this.currentBet = 0;
    this.minRaise = this.config.bb;

    if (this.phase === 'preflop') {
      this.dealBoard(3);
      this.phase = 'flop';
      const txt = `翻牌：${this.board.map(cardToStr).join(' ')}`;
      this.addLog(txt);
      if (this._hand) this._hand.events.push({ street: 'flop', action: 'board', text: txt });
    } else if (this.phase === 'flop') {
      this.dealBoard(1);
      this.phase = 'turn';
      const txt = `转牌：${cardToStr(this.board[3])}`;
      this.addLog(txt);
      if (this._hand) this._hand.events.push({ street: 'turn', action: 'board', text: txt });
    } else if (this.phase === 'turn') {
      this.dealBoard(1);
      this.phase = 'river';
      const txt = `河牌：${cardToStr(this.board[4])}`;
      this.addLog(txt);
      if (this._hand) this._hand.events.push({ street: 'river', action: 'board', text: txt });
    } else if (this.phase === 'river') {
      return this.showdown();
    }

    const active = this.players.filter((p) => p.status === 'active');
    if (active.length <= 1) return this.runOut();

    const btnIdx = this.players.findIndex((p) => p.id === this.buttonId);
    const p = this.firstActiveFrom(btnIdx + 1);
    if (!p) return this.runOut();
    this.setTurn(p);
  }

  dealBoard(n) {
    for (let i = 0; i < n; i++) this.board.push(this.draw());
  }

  runOut() {
    // 已无人可继续下注：一次性发完公共牌并摊牌
    while (this.board.length < 5) this.board.push(this.draw());
    if (this._hand) {
      this._hand.events.push({
        street: 'showdown', action: 'board',
        text: `公共牌：${this.board.map(cardToStr).join(' ')}`,
      });
    }
    this.showdown();
  }

  // ---------- 结算 ----------
  endUncontested(winner) {
    this.clearTurnTimer();
    const amount = this.pot;
    winner.chips += amount;
    winner.won = amount;
    this.pot = 0;
    this.actorId = null;
    this.turnDeadline = 0;
    this.phase = 'handEnd';
    this.results = {
      showdown: false,
      winners: [{ id: winner.id, name: winner.name, amount, handName: null }],
      pots: [],
    };
    this.addLog(`${winner.name} 赢得底池 ${amount}（其他玩家弃牌）`);
    this.finishHand();
  }

  showdown() {
    this.clearTurnTimer();
    this.actorId = null;
    this.turnDeadline = 0;

    const alive = this.players.filter((p) => p.status === 'active' || p.status === 'allin');
    for (const p of alive) {
      const ev = evaluateBest([...p.hole, ...this.board]);
      p.handScore = ev.score;
      p.handName = ev.name;
      p.revealHole = p.hole.slice();
    }

    // 构建边池
    const contribs = this.players.filter((p) => p.totalBet > 0).map((p) => ({ p, amt: p.totalBet }));
    const levels = [...new Set(contribs.map((c) => c.amt))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0;
    for (const lvl of levels) {
      let amount = 0;
      const eligible = [];
      for (const c of contribs) {
        if (c.amt > prev) {
          amount += Math.min(c.amt, lvl) - prev;
          if (c.p.status !== 'folded') eligible.push(c.p);
        }
      }
      if (amount > 0) {
        if (eligible.length === 0) {
          if (pots.length) pots[pots.length - 1].amount += amount;
        } else {
          pots.push({ amount, eligible });
        }
      }
      prev = lvl;
    }

    const btnIdx = this.players.findIndex((p) => p.id === this.buttonId);
    const seatRank = (p) => ((this.players.indexOf(p) - btnIdx - 1) % this.players.length + this.players.length) % this.players.length;

    const potResults = [];
    for (const pot of pots) {
      let best = -1;
      let winners = [];
      for (const p of pot.eligible) {
        if (p.handScore > best) { best = p.handScore; winners = [p]; }
        else if (p.handScore === best) winners.push(p);
      }
      if (winners.length === 0) continue;
      const share = Math.floor(pot.amount / winners.length);
      let rem = pot.amount - share * winners.length;
      winners.sort((a, b) => seatRank(a) - seatRank(b));
      for (const w of winners) {
        let amt = share;
        if (rem > 0) { amt += 1; rem--; }
        w.chips += amt;
        w.won = (w.won || 0) + amt;
      }
      potResults.push({
        amount: pot.amount,
        winners: winners.map((w) => w.id),
        winnerNames: winners.map((w) => w.name),
        handName: winners[0].handName,
      });
    }

    this.pot = 0;
    this.phase = 'handEnd';
    const winners = this.players
      .filter((p) => p.won > 0)
      .map((p) => ({ id: p.id, name: p.name, amount: p.won, handName: p.handName || null }));
    this.results = { showdown: true, winners, pots: potResults };

    const summary = winners.map((w) => `${w.name} +${w.amount}${w.handName ? `（${w.handName}）` : ''}`).join('，');
    this.addLog(`摊牌：${summary}`);
    this.finishHand();
  }

  /** 把当前手临时记录组装为完整牌局记录（在本手结算、移除离开者之前调用） */
  _finalizeHandRecord() {
    const h = this._hand;
    if (!h) return null;
    this._hand = null;
    const results = this.results || { showdown: false, winners: [], pots: [] };

    const players = [];
    for (const id of h.participants) {
      const p = this.getPlayer(id);
      if (!p) continue;
      const revealed = !!(p.revealHole && p.revealHole.length);
      const start = h.startChips[id] || 0;
      players.push({
        id: p.id,
        name: p.name,
        startChips: start,
        endChips: p.chips,
        net: p.chips - start,
        totalBet: p.totalBet,
        hole: revealed ? p.revealHole.map(cardToStr) : null,
        showed: revealed,
        folded: p.status === 'folded',
        handName: revealed ? (p.handName || null) : null,
        won: p.won || 0,
      });
    }

    const rec = {
      v: 1,
      roomId: this.id,
      sessionId: this.sessionId,
      handNo: this.handNo,
      startedAt: h.startedAt,
      endedAt: Date.now(),
      sb: this.config.sb,
      bb: this.config.bb,
      startingChips: this.config.startingChips, // 1 个买入积分（大底池判定用）
      button: h.button,
      board: this.board.map(cardToStr),
      showdown: !!results.showdown,
      potTotal: players.reduce((a, x) => a + x.totalBet, 0),
      pots: (results.pots || []).map((pt) => ({
        amount: pt.amount,
        winners: (pt.winnerNames || []).slice(),
        handName: pt.handName || null,
      })),
      winners: (results.winners || []).map((w) => ({
        id: w.id, name: w.name, amount: w.amount, handName: w.handName || null,
      })),
      players,
      events: h.events.slice(),
    };

    this.history.push(rec);
    if (this.history.length > 500) this.history.splice(0, this.history.length - 500);
    try { if (typeof this.onHandEnd === 'function') this.onHandEnd(rec); } catch (_) { /* 落盘失败不影响牌局 */ }
    return rec;
  }

  finishHand() {
    this._finalizeHandRecord();
    this.cleanupLeaving();
    for (const p of this.players) p.ready = false;
    this.turnTotal = 0;
    if (this.auto) {
      // 结算后等待 30 秒：期间所有在线且有筹码的玩家点「准备」可立即开始下一手；
      // 倒计时结束仍未全员准备则自动开始（若筹码足够的人不足 2 个，到点后回到等待状态）
      this.nextDeadline = Date.now() + NEXT_HAND_DELAY;
      this.nextTimer = setTimeout(() => {
        this.nextTimer = null;
        if (this.phase === 'handEnd') this.startHand();
      }, NEXT_HAND_DELAY);
    } else {
      this.nextDeadline = 0;
    }
    this.notify();
  }

  startNext() {
    if (this.phase !== 'handEnd') return { error: '当前无法开始下一手' };
    this.startHand();
    return { ok: true };
  }

  // ---------- 生成客户端视图 ----------
  getState(viewerId) {
    const street = this.isStreet();
    const viewer = this.getPlayer(viewerId);
    const showingPositions = street || (this.phase === 'handEnd' && this.handNo > 0);
    const positions = showingPositions ? this.getPositions() : {};

    const players = this.players.map((p) => {
      const isSelf = p.id === viewerId;
      const revealed = isSelf || (this.phase === 'handEnd' && p.revealHole && p.revealHole.length > 0);
      const hole = revealed ? (isSelf && p.hole.length ? p.hole : p.revealHole || p.hole).map(cardToStr) : null;
      return {
        id: p.id,
        name: p.name,
        chips: p.chips,
        connected: p.connected,
        leaving: p.leaving,
        status: p.status,
        inHand: p.inHand,
        bet: p.bet,
        totalBet: p.totalBet,
        lastAction: p.lastAction,
        blind: p.blind,
        hole,
        holeCount: p.hole.length,
        won: p.won || 0,
        shown: !!(p.revealHole && p.revealHole.length),
        handName: this.phase === 'handEnd' && p.revealHole ? p.handName : null,
        isHost: p.id === this.hostId,
        timeCards: p.timeCards,
        ready: !!p.ready,
        position: positions[p.id] || null,
        badge: this.badges[p.id] || null,
        canRebuy: p.chips === 0 && p.id === viewerId && (this.phase === 'waiting' || this.phase === 'handEnd' || p.status === 'out'),
      };
    });

    let you = null;
    if (viewer) {
      const toCall = Math.max(0, this.currentBet - viewer.bet);
      const maxRaiseTo = viewer.bet + viewer.chips;
      const minRaiseTo = Math.min(this.currentBet + this.minRaise, maxRaiseTo);
      const myTurn = street && this.actorId === viewerId && viewer.status === 'active';
      const shown = !!(viewer.revealHole && viewer.revealHole.length);
      you = {
        id: viewer.id,
        isHost: viewer.id === this.hostId,
        hole: viewer.hole.map(cardToStr),
        myTurn,
        toCall: myTurn ? Math.min(toCall, viewer.chips) : 0,
        canCheck: myTurn && toCall <= 0,
        canRaise: myTurn && maxRaiseTo > this.currentBet,
        minRaiseTo,
        maxRaiseTo,
        hasChips: viewer.chips > 0,
        status: viewer.status,
        timeCards: viewer.timeCards,
        canTimeCard: myTurn && viewer.timeCards > 0,
        ready: !!viewer.ready,
        canReady: this.phase === 'handEnd' && viewer.connected && !viewer.leaving && viewer.chips > 0 && !viewer.ready,
        shown,
        canShow: this.phase === 'handEnd' && viewer.hole.length > 0 && !shown,
        canRebuy: viewer.chips === 0 && (this.phase === 'waiting' || this.phase === 'handEnd' || viewer.status === 'out'),
      };
    }

    return {
      roomId: this.id,
      phase: this.phase,
      config: this.config,
      handNo: this.handNo,
      board: this.board.map(cardToStr),
      pot: this.pot,
      currentBet: this.currentBet,
      minRaise: this.minRaise,
      actorId: this.actorId,
      turnDeadline: this.turnDeadline,
      turnTotal: this.turnTotal,
      turnTime: this.turnTime,
      nextDeadline: this.nextDeadline,
      nextHandDelay: NEXT_HAND_DELAY,
      timeCardsPerHand: TIME_CARDS_PER_HAND,
      timeCardExtend: TIME_CARD_EXTEND,
      serverNow: Date.now(),
      buttonId: this.buttonId,
      hostId: this.hostId,
      players,
      you,
      results: this.results,
      log: this.log,
    };
  }
}

module.exports = {
  Room, TURN_TIME, NEXT_HAND_DELAY, TIME_CARDS_PER_HAND, TIME_CARD_EXTEND,
};
