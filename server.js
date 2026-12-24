'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Room } = require('./lib/room');
const { TunnelManager } = require('./lib/tunnel');
const { createHistoryStore } = require('./lib/historyStore');
const { createAccountStore } = require('./lib/accountStore');
const { loadAppConfig, publicAppConfig } = require('./lib/appConfig');
const { createVoiceIce } = require('./lib/voiceIce');
const { assignBadges } = require('./lib/badges');
const { QUICK_VOICE_COOLDOWN_MS, getQuickVoice, publicQuickVoices } = require('./lib/quickVoices');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
};

const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function makeRoomId(rooms) {
  for (let attempt = 0; attempt < 50; attempt++) {
    let id = '';
    for (let i = 0; i < 4; i++) id += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
    if (!rooms.has(id)) return id;
  }
  return 'R' + Date.now().toString(36).slice(-4).toUpperCase();
}

function sanitizeName(name) {
  let s = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f<>]/g, '').trim();
  s = Array.from(s).slice(0, 12).join('');
  return s || '玩家';
}

function sanitizeConfig(cfg) {
  cfg = cfg || {};
  const sb = Math.max(1, Math.min(50000, Math.round(Number(cfg.sb) || 10)));
  const bb = Math.max(sb, Math.min(100000, Math.round(Number(cfg.bb) || sb * 2)));
  const startingChips = Math.max(100, Math.min(1000000, Math.round(Number(cfg.startingChips) || 1000)));
  return { sb, bb, startingChips };
}

function lanAddresses() {
  const found = [];
  const ifaces = os.networkInterfaces();
  const virtualName = /(vmware|virtualbox|vbox|vethernet|hyper-v|wsl|docker|loopback|tailscale|zerotier|^tap|^tun|bluetooth|vmnet|virtual)/i;
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (/^169\.254\./.test(info.address)) continue; // 链路本地地址，别的设备连不上
      let score = 0;
      if (/^192\.168\./.test(info.address)) score += 30;
      else if (/^10\./.test(info.address)) score += 20;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(info.address)) score += 15;
      else score += 5;
      if (virtualName.test(name)) score -= 25;
      if (/(wi-?fi|wlan|wireless|无线)/i.test(name)) score += 8;
      else if (/(ethernet|以太网|^en\d|^eth\d)/i.test(name)) score += 4;
      found.push({ ip: info.address, score });
    }
  }
  found.sort((a, b) => b.score - a.score);
  return found.map((x) => x.ip);
}

/** 判断请求是否来自本机/局域网（用于限制「开启/关闭公网通道」只能由房主操作） */
function isLocalRequest(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['cf-connecting-ipv6'] || req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['tailscale-funnel-request']) {
    return false;
  }
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host === '::1' || host === '127.0.0.1') return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

/** 本机自身的网卡地址（含回环），用于判断请求是否从房主这台电脑发出 */
function ownAddresses() {
  const set = new Set(['127.0.0.1', '::1']);
  try {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const info of ifaces[name] || []) set.add(String(info.address || '').toLowerCase());
    }
  } catch (_) { /* ignore */ }
  return set;
}
const OWN_ADDRESSES = ownAddresses();

/**
 * 是否来自房主本机（直连回环/本机网卡地址，且没有经过公网隧道代理）。
 * 牌局历史含各家底牌与行动记录，只允许房主在自己的电脑上查看。
 */
function isHostRequest(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['cf-connecting-ipv6'] || req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['tailscale-funnel-request']) {
    return false;
  }
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  const hostOk = host === 'localhost' || host === '::1' || /^127\./.test(host) || OWN_ADDRESSES.has(host);
  if (!hostOk) return false;
  const remote = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '').toLowerCase();
  return remote === '127.0.0.1' || remote === '::1' || OWN_ADDRESSES.has(remote);
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/** 读取小型 JSON 请求体（超过 limit 直接截断并返回 null） */
function readJsonBody(req, cb, limit = 4096) {
  let body = '';
  let done = false;
  const finish = (obj) => { if (done) return; done = true; cb(obj); };
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > limit) { finish(null); try { req.destroy(); } catch (_) { /* ignore */ } }
  });
  req.on('end', () => {
    let obj = null;
    try { obj = JSON.parse(body || '{}'); } catch (_) { obj = null; }
    finish(obj && typeof obj === 'object' ? obj : null);
  });
  req.on('error', () => finish(null));
}

/**
 * 创建一个德州扑克服务器实例（不自动开始监听）。
 * @param {object} [opts]
 * @param {number} [opts.port]            默认端口（仅用于隧道目标，实际以 listen() 为准）
 * @param {string} [opts.publicDir]       静态页面目录
 * @param {string} [opts.dataDir]         可写数据目录（打包后的应用传用户数据目录）
 * @param {string} [opts.cloudflaredPath] 随应用附带的 cloudflared 路径
 * @param {boolean} [opts.appMode]        是否运行在桌面应用里
 * @param {boolean} [opts.hostMode]       是否为本机房主服务器（默认 true；好友电脑上的加入端应用传 false，不能建房/审核）
 * @param {object} [opts.appConfig]       已加载的应用名称配置（poker.config.json）；不传则按默认路径读取
 * @param {string} [opts.configPath]      自定义配置文件路径
 * @param {string} [opts.configBaseDir]   额外优先查找 poker.config.json 的目录（如打包后 exe 所在目录）
 */
function createPokerServer(opts = {}) {
  const publicDir = opts.publicDir || path.join(__dirname, 'public');
  const hostMode = opts.hostMode !== false; // 只有房主本机运行的服务器才允许建房与管理账号
  const appConfig = opts.appConfig || loadAppConfig({ configPath: opts.configPath, baseDir: opts.configBaseDir });
  const rooms = new Map();   // roomId -> Room
  const sockets = new Map(); // playerId -> ws
  const voiceRooms = new Map(); // roomId -> Map(playerId -> { muted })，语音只做信令转发，不进牌局引擎与历史
  const quickVoiceAt = new Map(); // playerId -> 上次发送快捷语音的时间戳（冷却用，不进牌局引擎与历史）
  const voiceIce = createVoiceIce({ voice: appConfig.voice, env: process.env });
  let server = null;
  let wss = null;
  let actualPort = 0;
  let heartbeat = null;
  let sweeper = null;

  // 牌局历史落盘目录：默认 <项目>/data/history，桌面应用由 main.js 传入用户数据目录
  const dataDir = opts.dataDir || path.join(__dirname, 'data');
  const historyStore = createHistoryStore(path.join(dataDir, 'history'));
  historyStore.ensureDir();
  const accountStore = createAccountStore(path.join(dataDir, 'accounts.json'));

  const tunnel = new TunnelManager({
    getPort: () => actualPort,
    dataDir: opts.dataDir,
    cloudflaredPath: opts.cloudflaredPath,
    onChange: opts.onTunnelChange,
  });

  // ---------- 广播 ----------
  function send(ws, obj) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(obj)); } catch (_) { /* ignore */ }
    }
  }

  function broadcastState(room) {
    if (!rooms.has(room.id)) return;
    for (const p of room.players) {
      const ws = sockets.get(p.id);
      if (ws) send(ws, { type: 'state', state: room.getState(p.id) });
    }
  }

  function destroyRoomIfEmpty(room) {
    if (room.players.length === 0) {
      room.destroy();
      rooms.delete(room.id);
      voiceRooms.delete(room.id);
    }
  }

  // ---------- 语音聊天：只广播「谁在语音 / 是否静音」并单播转发 WebRTC 信令 ----------
  /** 当前房间内仍在语音里的玩家（按房间座位顺序） */
  function voiceList(roomId) {
    const m = voiceRooms.get(roomId);
    const room = rooms.get(roomId);
    if (!m || !room) return [];
    const out = [];
    for (const p of room.players) {
      const v = m.get(p.id);
      if (v) out.push({ id: p.id, muted: !!v.muted });
    }
    return out;
  }

  function sendVoiceState(roomId, onlyPlayerId) {
    const room = rooms.get(roomId);
    if (!room) return;
    const voice = voiceList(roomId);
    const msg = { type: 'voice_state', voice };
    for (const p of room.players) {
      if (onlyPlayerId && p.id !== onlyPlayerId) continue;
      const ws = sockets.get(p.id);
      if (ws) send(ws, msg);
    }
  }

  function removeVoice(roomId, playerId) {
    const m = voiceRooms.get(roomId);
    if (!m) return;
    if (!m.delete(playerId)) return;
    if (!m.size) voiceRooms.delete(roomId);
    sendVoiceState(roomId);
  }

  const readSessionRecords = (sessionId) => historyStore.readRecords(sessionId);
  const listHistorySessions = (limit) => historyStore.listSessions(limit);

  /**
   * 根据持久化的牌局历史数据库重新计算房间内每位玩家的徽章。
   * 触发时机：有人进入房间（入座/重连）、每手结束落盘后、有人离开/被移出（顺延给其他人）。
   * @param {Room} room
   * @param {boolean} [notify] 是否广播新状态（入座流程中由 bindPlayer 统一广播时传 false）
   */
  function refreshRoomBadges(room, notify = true) {
    if (!room || !rooms.has(room.id)) return;
    let map = {};
    try {
      const records = historyStore.readAllRecords();
      map = assignBadges(records, room.players.map((p) => ({ id: p.id, name: p.name })));
    } catch (err) {
      console.error('[badges] 统计失败:', err && err.message ? err.message : err);
      map = {};
    }
    room.setBadges(map);
    if (notify) room.notify();
  }

  function createRoom(config) {
    const id = makeRoomId(rooms);
    const room = new Room(id, config);
    room.onHandEnd = (rec) => {
      historyStore.appendRecord(rec, (err) => {
        if (err) {
          console.error('[history] 写入失败:', err.message);
          return;
        }
        // 本手已落盘到数据库：重新统计徽章并广播给房内所有人
        refreshRoomBadges(room, true);
      });
    };
    room.notify = () => {
      broadcastState(room);
      destroyRoomIfEmpty(room);
    };
    rooms.set(id, room);
    return room;
  }

  // ---------- HTTP ----------
  // 公网免费隧道按请求限速且延迟很高：首页把 style.css / app.js 内联成单文件并 gzip 压缩，
  // 浏览器只需 1 个请求、约 1/4 体积就能显示完整界面；其余静态资源也带 ETag + gzip。
  let bundleCache = null;
  const staticCache = new Map(); // filePath -> { mtimeMs, size, raw, gzip, etag, type }

  function buildBundle() {
    const read = (name) => fs.readFileSync(path.join(publicDir, name));
    const st = (name) => fs.statSync(path.join(publicDir, name));
    const sig = ['index.html', 'style.css', 'app.js']
      .map((f) => { const s = st(f); return s.mtimeMs + ':' + s.size; }).join('|');
    if (bundleCache && bundleCache.sig === sig) return bundleCache;
    const html = read('index.html').toString('utf8');
    const css = read('style.css').toString('utf8');
    const js = read('app.js').toString('utf8').replace(/<\/script/gi, '<\\/script');
    const inlined = html
      .replace('<link rel="stylesheet" href="style.css">', '<!-- 内联 style.css -->\n<style>\n' + css + '\n</style>')
      .replace('<script src="app.js"></script>', '<!-- 内联 app.js -->\n<script>\n' + js + '\n</script>');
    const raw = Buffer.from(inlined, 'utf8');
    bundleCache = {
      sig,
      type: MIME['.html'],
      raw,
      gzip: zlib.gzipSync(raw, { level: 9 }),
      etag: '"' + crypto.createHash('sha1').update(raw).digest('base64') + '"',
    };
    return bundleCache;
  }

  function loadStaticFile(filePath, type) {
    const s = fs.statSync(filePath);
    const hit = staticCache.get(filePath);
    if (hit && hit.mtimeMs === s.mtimeMs && hit.size === s.size) return hit;
    const raw = fs.readFileSync(filePath);
    const entry = {
      mtimeMs: s.mtimeMs,
      size: s.size,
      type,
      raw,
      gzip: zlib.gzipSync(raw, { level: 9 }),
      etag: '"' + crypto.createHash('sha1').update(raw).digest('base64') + '"',
    };
    staticCache.set(filePath, entry);
    return entry;
  }

  function sendAsset(req, res, asset, cacheControl) {
    const useGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    const etag = asset.etag + (useGzip ? '-gz' : '');
    const headers = {
      'Content-Type': asset.type,
      'Cache-Control': cacheControl || 'no-cache',
      'Vary': 'Accept-Encoding',
      'ETag': etag,
    };
    if (String(req.headers['if-none-match'] || '') === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const body = useGzip ? asset.gzip : asset.raw;
    if (useGzip) headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function serveStatic(req, res) {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);

    const fromHostMachine = () => hostMode && isHostRequest(req);

    if (urlPath === '/api/info' && req.method === 'GET') {
      const local = isLocalRequest(req);
      const isHost = fromHostMachine();
      voiceIce.getIceServers().then((ice) => {
        sendJson(res, 200, {
          port: actualPort,
          remote: !local,
          urls: local ? lanAddresses().map((ip) => `http://${ip}:${actualPort}`) : [],
          tunnel: tunnel.getInfo(),
          appMode: !!opts.appMode,
          hostMode,
          isHost,
          // 同一 Wi-Fi / 局域网内（直连本机或局域网 IP、未经公网隧道）登录后的账号都可以创建房间
          canCreate: hostMode && local,
          clientOnly: !!opts.appMode && !hostMode,
          app: publicAppConfig(appConfig),
          voice: ice, // { iceServers: [...], turn: boolean } 语音聊天 ICE 配置
          quickVoices: publicQuickVoices(), // 固定快捷语音（语音包）清单，客户端据此渲染按钮与播放音频
        });
      }).catch(() => {
        sendJson(res, 200, {
          port: actualPort, remote: !local, urls: local ? lanAddresses().map((ip) => `http://${ip}:${actualPort}`) : [],
          tunnel: tunnel.getInfo(), appMode: !!opts.appMode, hostMode, isHost,
          canCreate: hostMode && local, clientOnly: !!opts.appMode && !hostMode,
          app: publicAppConfig(appConfig), voice: { iceServers: [], turn: false },
          quickVoices: publicQuickVoices(),
        });
      });
      return;
    }

    if ((urlPath === '/api/tunnel/start' || urlPath === '/api/tunnel/stop') && req.method === 'POST') {
      if (!fromHostMachine()) {
        sendJson(res, 403, { error: '只有房主本机可以控制公网通道' });
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 2048) req.destroy();
      });
      req.on('end', async () => {
        let provider;
        try { provider = JSON.parse(body || '{}').provider; } catch (_) { /* ignore */ }
        try {
          const info = urlPath.endsWith('/start') ? await tunnel.start(provider) : tunnel.stop();
          sendJson(res, 200, { tunnel: info });
        } catch (err) {
          sendJson(res, 500, { error: err.message || '公网通道操作失败', tunnel: tunnel.getInfo() });
        }
      });
      return;
    }

    if (urlPath === '/api/tunnel' && req.method === 'GET') {
      sendJson(res, 200, { tunnel: tunnel.getInfo() });
      return;
    }

    // ---------- 账号：申请 / 登录 / 退出（所有玩家都通过房主服务器上的账号库） ----------
    if (urlPath === '/api/accounts/register' && req.method === 'POST') {
      if (!hostMode) { sendJson(res, 403, { error: '当前为加入端，请在房主的牌局服务器上申请账号' }); return; }
      readJsonBody(req, (body) => {
        if (!body) { sendJson(res, 400, { error: '请求格式不正确' }); return; }
        // 房主在本机上提交的申请自动通过（其他人必须等房主在本机应用里审核）
        const r = accountStore.register(body, { autoApprove: fromHostMachine() });
        if (r.error) { sendJson(res, 400, { error: r.error }); return; }
        sendJson(res, 200, { ok: true, account: r.account, autoApproved: !!r.autoApproved });
      });
      return;
    }
    if (urlPath === '/api/accounts/login' && req.method === 'POST') {
      if (!hostMode) { sendJson(res, 403, { error: '当前为加入端，请连接房主的牌局服务器后再登录' }); return; }
      readJsonBody(req, (body) => {
        if (!body) { sendJson(res, 400, { error: '请求格式不正确' }); return; }
        const r = accountStore.login(body);
        if (r.error) { sendJson(res, 401, { error: r.error }); return; }
        sendJson(res, 200, { ok: true, token: r.token, account: r.account });
      });
      return;
    }
    if (urlPath === '/api/accounts/logout' && req.method === 'POST') {
      readJsonBody(req, (body) => {
        if (body && body.token) accountStore.revokeToken(body.token);
        sendJson(res, 200, { ok: true });
      });
      return;
    }

    // ---------- 账号审核：只有房主本机可以查看申请列表与通过/拒绝 ----------
    if (urlPath === '/api/accounts' && req.method === 'GET') {
      if (!fromHostMachine()) {
        sendJson(res, 403, { error: '只有房主本机可以查看账号申请' });
        return;
      }
      sendJson(res, 200, { accounts: accountStore.list() });
      return;
    }
    if (urlPath === '/api/accounts/review' && req.method === 'POST') {
      if (!fromHostMachine()) {
        sendJson(res, 403, { error: '只有房主本机可以审核账号申请' });
        return;
      }
      readJsonBody(req, (body) => {
        if (!body) { sendJson(res, 400, { error: '请求格式不正确' }); return; }
        const r = accountStore.review(String(body.id || ''), String(body.action || ''));
        if (r.error) { sendJson(res, 400, { error: r.error }); return; }
        sendJson(res, 200, { ok: true, account: r.account });
      });
      return;
    }

    // ---------- 牌局历史（仅房主本机可查看，公网/局域网其他设备返回 403） ----------
    if (urlPath.startsWith('/api/history/') && req.method === 'GET') {
      if (!isHostRequest(req)) {
        sendJson(res, 403, { error: '牌局历史仅可在房主本机查看，请在本机运行「牌局历史.exe」' });
        return;
      }
    }
    if (urlPath === '/api/history/sessions' && req.method === 'GET') {
      sendJson(res, 200, { sessions: listHistorySessions(100) });
      return;
    }
    const mHistRoom = urlPath.match(/^\/api\/history\/room\/([A-Za-z0-9]{1,8})$/);
    if (mHistRoom && req.method === 'GET') {
      const code = mHistRoom[1].toUpperCase();
      const room = rooms.get(code);
      if (room) {
        // 内存中的当前房间数据最新（含刚结束但尚未落盘的一手）
        sendJson(res, 200, {
          sessionId: room.sessionId, roomId: code, startedAt: room.startedAt,
          live: true, records: room.history,
        });
        return;
      }
      const sessions = listHistorySessions().filter((s) => s.roomId === code);
      if (!sessions.length) {
        sendJson(res, 200, { sessionId: null, roomId: code, exists: false, records: [] });
        return;
      }
      const latest = sessions[0];
      sendJson(res, 200, {
        sessionId: latest.sessionId, roomId: code, startedAt: latest.startedAt,
        live: false, records: readSessionRecords(latest.sessionId),
      });
      return;
    }
    const mHistSession = urlPath.match(/^\/api\/history\/session\/([A-Za-z0-9_-]{3,80})$/);
    if (mHistSession && req.method === 'GET') {
      const sid = mHistSession[1];
      sendJson(res, 200, { sessionId: sid, records: readSessionRecords(sid) });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD, POST' });
      res.end('Method Not Allowed');
      return;
    }

    // 路径式邀请链接 /r/ABCD → 跳转到 /?room=ABCD
    // （页面内静态资源用相对路径，不能直接把 /r/ABCD 当作页面地址返回）
    const pathInvite = urlPath.match(/^\/r\/([A-Za-z0-9]{1,8})\/?$/);
    if (req.method === 'GET' && pathInvite) {
      res.writeHead(302, { Location: '/?room=' + pathInvite[1].toUpperCase(), 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    // 首页：内联 CSS/JS 的单文件（支持 gzip + ETag/304）
    if (urlPath === '/' || urlPath === '/index.html') {
      try {
        sendAsset(req, res, buildBundle(), 'no-cache');
      } catch (_) {
        res.writeHead(404); res.end('Not Found');
      }
      return;
    }

    const rel = urlPath;
    const filePath = path.join(publicDir, path.normalize(rel));
    if (!filePath.startsWith(publicDir)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    if (ext === '.css' || ext === '.js' || ext === '.svg' || ext === '.json') {
      try {
        sendAsset(req, res, loadStaticFile(filePath, type), 'public, max-age=300');
      } catch (_) {
        res.writeHead(404); res.end('Not Found');
      }
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not Found'); return; }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  }

  // ---------- WebSocket ----------
  function bindPlayer(ws, room, player) {
    sockets.set(player.id, ws);
    ws.session.roomId = room.id;
    ws.session.playerId = player.id;
    // 有人进入房间：先从数据库刷新一次徽章统计（静默计算，随后 joined / broadcast 统一下发）
    refreshRoomBadges(room, false);
    send(ws, {
      type: 'joined',
      roomId: room.id,
      playerId: player.id,
      token: player.token,
      state: room.getState(player.id),
    });
    broadcastState(room);
    sendVoiceState(room.id, player.id); // 入座/重连后先同步一份当前语音成员
  }

  function handleMessage(ws, msg) {
    const session = ws.session;
    const room = session.roomId ? rooms.get(session.roomId) : null;
    // 已登录且审核通过的账号（未登录 / 被拒绝 / 被撤销时返回 null）
    const account = () => accountStore.resolveAccountById(session.accountId);

    switch (msg.type) {
      case 'auth': {
        const token = String(msg.token || '');
        const acc = accountStore.resolveToken(token);
        if (!acc) {
          session.accountId = null;
          send(ws, { type: 'auth_failed', message: '登录已失效，请重新登录' });
          return;
        }
        session.accountId = acc.id;
        send(ws, { type: 'auth_ok', account: acc });
        return;
      }
      case 'logout': {
        session.accountId = null;
        send(ws, { type: 'logged_out' });
        return;
      }
      case 'create': {
        if (session.playerId) return;
        if (!hostMode) {
          return send(ws, { type: 'error', message: '当前为加入端，不能创建房间' });
        }
        // 同一 Wi-Fi / 局域网内的所有已登录账号都可以创建房间；经公网隧道访问的访客只能加入
        if (!isLocalRequest(ws.req)) {
          return send(ws, { type: 'error', message: '只有同一 Wi-Fi（局域网）内可以创建房间，公网访客请加入已有房间' });
        }
        const acc = account();
        if (!acc) return send(ws, { type: 'error', message: '请先登录已通过审核的账号' });
        const room = createRoom(sanitizeConfig(msg.config));
        const { player, error } = room.addPlayer(sanitizeName(acc.name), true);
        if (error) return send(ws, { type: 'error', message: error });
        bindPlayer(ws, room, player);
        return;
      }
      case 'join': {
        if (session.playerId) return;
        const acc = account();
        if (!acc) return send(ws, { type: 'error', message: '请先登录已通过审核的账号' });
        const code = String(msg.roomId || '').trim().toUpperCase();
        const target = rooms.get(code);
        if (!target) return send(ws, { type: 'error', message: '房间不存在，请检查房间码' });
        const { player, error } = target.addPlayer(sanitizeName(acc.name));
        if (error) return send(ws, { type: 'error', message: error });
        bindPlayer(ws, target, player);
        return;
      }
      case 'resume': {
        const code = String(msg.roomId || '').trim().toUpperCase();
        const target = rooms.get(code);
        if (!target) return send(ws, { type: 'resume_failed', message: '房间已关闭' });
        const player = target.getPlayer(msg.playerId);
        if (!player || player.token !== msg.token) {
          return send(ws, { type: 'resume_failed', message: '重连凭证无效' });
        }
        if (session.playerId && session.playerId !== player.id) {
          session.roomId = null;
          session.playerId = null;
        }
        player.connected = true;
        player.leaving = false;
        player.ready = false; // 重连回来需要重新准备
        bindPlayer(ws, target, player);
        return;
      }
      case 'ping':
        send(ws, { type: 'pong', t: msg.t });
        return;
    }

    // 以下消息需要已入座
    if (!room || !session.playerId) return;
    const playerId = session.playerId;
    const player = room.getPlayer(playerId);
    if (!player) return;

    switch (msg.type) {
      case 'action': {
        const r = room.act(playerId, msg.action, msg.amount);
        if (r && r.error) send(ws, { type: 'error', message: r.error, reqId: msg.reqId });
        return;
      }
      case 'start': {
        if (!room.isHost(playerId)) return send(ws, { type: 'error', message: '只有房主可以开始游戏' });
        if (room.phase !== 'waiting') return;
        if (room.hasChipsCount() < 2) return send(ws, { type: 'error', message: '至少需要 2 名玩家才能开始' });
        room.startHand();
        return;
      }
      case 'nextHand':
      case 'ready': {
        const r = room.ready(playerId);
        if (r && r.error) send(ws, { type: 'error', message: r.error });
        return;
      }
      case 'timeCard': {
        const r = room.useTimeCard(playerId);
        if (r && r.error) send(ws, { type: 'error', message: r.error });
        return;
      }
      case 'showCards':
      case 'show': {
        const r = room.showCards(playerId);
        if (r && r.error) send(ws, { type: 'error', message: r.error });
        return;
      }
      case 'rebuy': {
        const r = room.rebuy(playerId);
        if (r && r.error) send(ws, { type: 'error', message: r.error });
        return;
      }
      case 'config': {
        const r = room.updateConfig(playerId, msg.config || {});
        if (r && r.error) send(ws, { type: 'error', message: r.error });
        return;
      }
      case 'chat': {
        room.addChat(player, msg.text);
        return;
      }
      // ---------- 快捷语音（固定语音包）：白名单校验 + 冷却，然后广播给房间内所有人（含发送者，前端统一播放/冒泡） ----------
      case 'quick_voice': {
        const line = getQuickVoice(msg.id);
        if (!line) return; // 不在白名单里的 id 一律忽略（不转发任意文本/文件）
        const now = Date.now();
        if (now - (quickVoiceAt.get(playerId) || 0) < QUICK_VOICE_COOLDOWN_MS) return; // 冷却中：静默忽略
        quickVoiceAt.set(playerId, now);
        const out = { type: 'quick_voice', from: playerId, name: player.name, voiceId: line.id, at: now };
        for (const p of room.players) {
          const cws = sockets.get(p.id);
          if (cws) send(cws, out);
        }
        return;
      }
      // ---------- 语音聊天（仅信令与状态转发，音频由玩家设备之间 WebRTC 直连/中继） ----------
      case 'voice_join': {
        let vm = voiceRooms.get(room.id);
        if (!vm) { vm = new Map(); voiceRooms.set(room.id, vm); }
        const muted = !!msg.muted;
        const cur = vm.get(playerId);
        if (cur) {
          if (cur.muted !== muted) { cur.muted = muted; sendVoiceState(room.id); }
          else sendVoiceState(room.id, playerId); // 重复加入：只回一份最新成员表
        } else {
          vm.set(playerId, { muted });
          sendVoiceState(room.id);
        }
        return;
      }
      case 'voice_mute': {
        const vm = voiceRooms.get(room.id);
        const cur = vm && vm.get(playerId);
        if (!cur) return;
        const muted = !!msg.muted;
        if (cur.muted !== muted) { cur.muted = muted; sendVoiceState(room.id); }
        return;
      }
      case 'voice_leave': {
        removeVoice(room.id, playerId);
        return;
      }
      case 'rtc_signal': {
        // 只允许语音成员把 SDP / ICE 候选转发给同房间的另一位语音成员
        const vm = voiceRooms.get(room.id);
        if (!vm || !vm.has(playerId)) return;
        const to = String(msg.to || '');
        if (!to || to === playerId) return;
        let target = null;
        for (const p of room.players) { if (p.id === to) { target = p; break; } }
        if (!target || !vm.has(to)) return;
        if (!msg.data || typeof msg.data !== 'object') return;
        let raw;
        try { raw = JSON.stringify(msg.data); } catch (_) { return; }
        if (raw == null || raw.length > 20000) return; // SDP/ICE 远小于该上限，防止滥用
        const tws = sockets.get(to);
        if (tws) send(tws, { type: 'rtc_signal', from: playerId, data: msg.data });
        return;
      }
      case 'kick': {
        if (!room.isHost(playerId)) return send(ws, { type: 'error', message: '只有房主可以移出玩家' });
        const targetId = String(msg.playerId || '');
        if (targetId === playerId) return send(ws, { type: 'error', message: '不能移出自己' });
        const target = room.getPlayer(targetId);
        if (!target) return send(ws, { type: 'error', message: '玩家不存在' });
        const tws = sockets.get(targetId);
        sockets.delete(targetId);
        if (tws && tws !== ws) {
          tws.session.roomId = null;
          tws.session.playerId = null;
          send(tws, { type: 'kicked', message: '你已被房主移出房间' });
        }
        removeVoice(room.id, targetId);
        quickVoiceAt.delete(targetId);
        const r = room.kick(playerId, targetId);
        if (r && r.error) return send(ws, { type: 'error', message: r.error });
        destroyRoomIfEmpty(room);
        if (rooms.has(room.id)) refreshRoomBadges(room, true);
        return;
      }
      case 'leave': {
        const rid = room.id;
        sockets.delete(playerId);
        ws.session.roomId = null;
        ws.session.playerId = null;
        removeVoice(rid, playerId);
        quickVoiceAt.delete(playerId);
        room.leave(playerId);
        destroyRoomIfEmpty(room);
        if (rooms.has(room.id)) refreshRoomBadges(room, true);
        send(ws, { type: 'left', roomId: rid });
        return;
      }
    }
  }

  function listen(port, attempt = 0) {
    if (server) throw new Error('服务器已启动');
    server = http.createServer(serveStatic);
    wss = new WebSocketServer({ server });
    // ws 会把底层 HTTP 服务器的 error 转发到 wss 上；不监听会变成未捕获异常
    // （端口被占用时的 EADDRINUSE 由下方 listen() 里的 onError 负责重试，这里不重复处理）
    wss.on('error', (err) => {
      if (!err || err.code !== 'EADDRINUSE') console.error('[ws] error:', err && err.message ? err.message : err);
    });

    wss.on('connection', (ws, req) => {
      ws.isAlive = true;
      ws.req = req; // 用于判断是否来自房主本机（create / 权限校验）
      ws.session = { roomId: null, playerId: null, accountId: null };
      ws.on('pong', () => { ws.isAlive = true; });

      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
        if (!msg || typeof msg.type !== 'string') return;
        try {
          handleMessage(ws, msg);
        } catch (err) {
          console.error('[ws] message error:', err);
          send(ws, { type: 'error', message: '服务器处理请求时出错' });
        }
      });

      ws.on('close', () => {
        const { roomId, playerId } = ws.session;
        if (roomId && playerId && sockets.get(playerId) === ws) {
          sockets.delete(playerId);
          const room = rooms.get(roomId);
          if (room) {
            room.setConnected(playerId, false);
            removeVoice(roomId, playerId);
            destroyRoomIfEmpty(room);
          }
        }
      });

      ws.on('error', () => { /* close 回调会处理 */ });
    });

    // 心跳，清理僵尸连接
    heartbeat = setInterval(() => {
      for (const ws of wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch (_) { /* ignore */ }
      }
    }, 30000);
    heartbeat.unref?.();

    // 定期清理已无人在线的房间
    sweeper = setInterval(() => {
      for (const [id, room] of rooms) {
        if (room.players.length === 0 || room.players.every((p) => !p.connected)) {
          // 全员掉线超过 30 分钟的等待中房间回收
          room._emptySince = room._emptySince || Date.now();
          if (Date.now() - room._emptySince > 30 * 60 * 1000) {
            room.destroy();
            rooms.delete(id);
            voiceRooms.delete(id);
          }
        } else {
          room._emptySince = 0;
        }
      }
    }, 60000);
    sweeper.unref?.();

    return new Promise((resolve, reject) => {
      const onError = (err) => {
        if (err.code === 'EADDRINUSE' && attempt < 10) {
          console.log(`端口 ${port} 已被占用，尝试 ${port + 1} ...`);
          wss.close();
          server = null; wss = null;
          clearInterval(heartbeat);
          clearInterval(sweeper);
          listen(port + 1, attempt + 1).then(resolve, reject);
        } else {
          reject(err);
        }
      };
      server.once('error', onError);
      server.listen(port, '0.0.0.0', () => {
        server.removeListener('error', onError);
        actualPort = server.address().port;
        const urls = lanAddresses().map((ip) => `http://${ip}:${actualPort}`);
        resolve({ port: actualPort, urls });
      });
    });
  }

  function close() {
    tunnel.stop();
    clearInterval(heartbeat);
    clearInterval(sweeper);
    for (const room of rooms.values()) {
      try { room.destroy(); } catch (_) { /* ignore */ }
    }
    rooms.clear();
    sockets.clear();
    return new Promise((resolve) => {
      if (!server) return resolve();
      const srv = server;
      server = null;
      try {
        for (const ws of wss ? wss.clients : []) {
          try { ws.terminate(); } catch (_) { /* ignore */ }
        }
      } catch (_) { /* ignore */ }
      try { if (wss) wss.close(); } catch (_) { /* ignore */ }
      srv.close(() => resolve());
      // 兜底：不给关闭流程无限等待
      setTimeout(resolve, 1500).unref?.();
    });
  }

  return {
    listen,
    close,
    tunnel,
    rooms,
    accounts: accountStore,
    get hostMode() { return hostMode; },
    get appConfig() { return appConfig; },
    get port() { return actualPort; },
    get running() { return !!server; },
  };
}

// ---------- 命令行直接运行 ----------
async function main() {
  const app = createPokerServer({ dataDir: process.env.POKER_DATA_DIR || undefined });
  const PORT = Number(process.env.PORT) || 3000;
  let info;
  try {
    info = await app.listen(PORT);
  } catch (err) {
    console.error('服务器启动失败：', err.message);
    process.exit(1);
  }
  const { port, urls } = info;
  console.log('');
  console.log('  ♠ 德州扑克服务器已启动');
  console.log('  ─────────────────────────────────────');
  console.log(`  本机访问:   http://localhost:${port}`);
  for (const ip of urls.map((u) => new URL(u).hostname)) {
    console.log(`  局域网访问: http://${ip}:${port}`);
  }
  console.log('  ─────────────────────────────────────');
  console.log('  同一 Wi-Fi 下的朋友打开上面的局域网地址即可加入');
  console.log('  不在同一 Wi-Fi？在大厅点「开启公网联机」，把生成的公网链接发给朋友');
  console.log('  按 Ctrl+C 停止服务器');
  console.log('');

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) main();

module.exports = { createPokerServer, lanAddresses, isLocalRequest };
