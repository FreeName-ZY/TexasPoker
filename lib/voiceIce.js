'use strict';

/**
 * 语音聊天用的 ICE 服务器配置（STUN / TURN）
 * ------------------------------------------------------------------
 * 语音走浏览器之间的 WebRTC 点对点直连，STUN 只负责告诉双方各自的公网出口地址；
 * 少数网络（对称 NAT、公司网禁 UDP 等）打洞失败时，才需要 TURN 中继转发音频。
 *
 * 默认：只带公共 STUN（Google / Cloudflare），无需任何部署。
 * 兜底 TURN 通过 poker.config.json 的 voice 字段或环境变量配置后自动生效：
 *
 *   {
 *     "voice": {
 *       "stun": ["stun:stun.l.google.com:19302"],              // 可选：覆盖默认 STUN 列表
 *       "turn": [                                               // 可选：静态 TURN 凭据
 *         {
 *           "urls": ["turn:your.turn.host:3478?transport=udp",
 *                    "turn:your.turn.host:3478?transport=tcp",
 *                    "turns:your.turn.host:5349?transport=tcp"],
 *           "username": "user",
 *           "credential": "pass"
 *         }
 *       ],
 *       "cloudflare": { "keyId": "...", "apiToken": "..." }     // 可选：Cloudflare Realtime TURN（免费额度）
 *     }
 *   }
 *
 * 环境变量（优先级高于配置文件，便于临时验证 / 部署）：
 *   POKER_STUN_URLS            逗号分隔，覆盖 STUN
 *   POKER_TURN_URLS            逗号分隔 + POKER_TURN_USERNAME / POKER_TURN_CREDENTIAL
 *   POKER_CF_TURN_KEY_ID       配合 POKER_CF_TURN_TOKEN
 *   POKER_CF_TURN_TOKEN
 *   POKER_VOICE_NO_STUN=1      不返回任何 ICE 服务器（仅测试 / 离线调试）
 */

const DEFAULT_STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
];

const CF_TTL_SEC = 86400;         // Cloudflare 临时凭据有效期（秒）
const CF_REFRESH_MARGIN = 600;    // 提前 10 分钟刷新
const CF_FAIL_COOLDOWN = 60 * 1000;

function listOf(v) {
  const arr = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(',') : []);
  const out = [];
  for (const item of arr) {
    const s = String(item == null ? '' : item).trim();
    if (s && out.indexOf(s) === -1) out.push(s);
  }
  return out;
}

function normalizeTurn(list) {
  const arr = Array.isArray(list) ? list : (list && typeof list === 'object' ? [list] : []);
  const out = [];
  for (const t of arr) {
    if (!t || typeof t !== 'object') continue;
    const urls = listOf(t.urls || t.url).slice(0, 8);
    if (!urls.length) continue;
    const entry = { urls: urls.length === 1 ? urls[0] : urls };
    if (t.username != null && String(t.username) !== '') entry.username = String(t.username);
    if (t.credential != null && String(t.credential) !== '') entry.credential = String(t.credential);
    out.push(entry);
  }
  return out;
}

/** 规整 voice 配置（来自 poker.config.json 的 voice 字段） */
function normalizeVoiceConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const stun = src.stun == null ? DEFAULT_STUN.slice() : listOf(src.stun).slice(0, 8);
  const turn = normalizeTurn(src.turn);
  let cloudflare = null;
  if (src.cloudflare && typeof src.cloudflare === 'object') {
    const keyId = String(src.cloudflare.keyId || '').trim();
    const apiToken = String(src.cloudflare.apiToken || '').trim();
    if (keyId && apiToken) cloudflare = { keyId, apiToken };
  }
  return { stun, turn, cloudflare };
}

/** 合并环境变量覆盖 */
function applyEnv(cfg, env) {
  env = env || {};
  const out = { stun: cfg.stun.slice(), turn: cfg.turn.slice(), cloudflare: cfg.cloudflare ? { ...cfg.cloudflare } : null };
  if (env.POKER_STUN_URLS != null && String(env.POKER_STUN_URLS).trim() !== '') {
    out.stun = listOf(env.POKER_STUN_URLS).slice(0, 8);
  }
  const envTurn = listOf(env.POKER_TURN_URLS);
  if (envTurn.length) {
    const entry = { urls: envTurn.length === 1 ? envTurn[0] : envTurn };
    if (env.POKER_TURN_USERNAME) entry.username = String(env.POKER_TURN_USERNAME);
    if (env.POKER_TURN_CREDENTIAL) entry.credential = String(env.POKER_TURN_CREDENTIAL);
    out.turn.push(entry);
  }
  if (env.POKER_CF_TURN_KEY_ID && env.POKER_CF_TURN_TOKEN) {
    out.cloudflare = { keyId: String(env.POKER_CF_TURN_KEY_ID).trim(), apiToken: String(env.POKER_CF_TURN_TOKEN).trim() };
  }
  return out;
}

/**
 * 创建 ICE 配置提供者。
 * getIceServers() 返回 { iceServers: [...], turn: boolean }，永不抛错（失败时退回 STUN）。
 */
function createVoiceIce(opts) {
  opts = opts || {};
  const env = opts.env || {};
  const cfg = applyEnv(normalizeVoiceConfig(opts.voice), env);
  const disabled = String(env.POKER_VOICE_NO_STUN || '') === '1';
  let cfCache = null;        // { value, expiresAt }
  let cfInflight = null;
  let cfFailAt = 0;
  let warned = '';

  function logOnce(msg) {
    if (warned === msg) return;
    warned = msg;
    console.error('[voice] ' + msg);
  }

  async function fetchCloudflare() {
    const cf = cfg.cloudflare;
    const url = 'https://rtc.live.cloudflare.com/v1/turn/keys/' +
      encodeURIComponent(cf.keyId) + '/credentials/generate-ice-servers';
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cf.apiToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: CF_TTL_SEC }),
    });
    if (!res.ok) throw new Error('Cloudflare TURN HTTP ' + res.status);
    const data = await res.json().catch(() => null);
    let ice = data && data.iceServers;
    if (Array.isArray(ice)) ice = ice[0];
    if (!ice || !ice.urls || !ice.username || !ice.credential) {
      throw new Error('Cloudflare TURN 返回格式异常');
    }
    const value = { urls: ice.urls, username: ice.username, credential: ice.credential };
    cfCache = { value, expiresAt: Date.now() + (CF_TTL_SEC - CF_REFRESH_MARGIN) * 1000 };
    return value;
  }

  async function getCloudflareCred() {
    if (!cfg.cloudflare) return null;
    if (cfCache && Date.now() < cfCache.expiresAt) return cfCache.value;
    if (cfFailAt && Date.now() - cfFailAt < CF_FAIL_COOLDOWN) return null;
    if (!cfInflight) {
      cfInflight = fetchCloudflare()
        .catch((err) => {
          cfFailAt = Date.now();
          logOnce('Cloudflare TURN 凭据获取失败，暂时只用 STUN/静态 TURN：' + (err && err.message ? err.message : err));
          return null;
        })
        .finally(() => { cfInflight = null; });
    }
    return cfInflight;
  }

  async function build() {
    const iceServers = [];
    let turn = false;
    if (!disabled) {
      if (cfg.cloudflare) {
        const cred = await getCloudflareCred();
        if (cred) { iceServers.push(cred); turn = true; }
      }
      for (const t of cfg.turn) { iceServers.push(t); turn = true; }
      for (const u of cfg.stun) iceServers.push({ urls: u });
    }
    return { iceServers, turn };
  }

  return {
    getIceServers: build,
    get config() {
      return { stun: cfg.stun.slice(), turn: cfg.turn.map((t) => ({ ...t })), cloudflare: !!cfg.cloudflare };
    },
  };
}

module.exports = { DEFAULT_STUN, normalizeVoiceConfig, applyEnv, createVoiceIce };
