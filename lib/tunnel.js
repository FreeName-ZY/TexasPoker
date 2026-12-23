'use strict';

/**
 * 公网隧道管理器：把本机牌局服务器映射到一个公网 HTTPS 地址，
 * 让不在同一 Wi-Fi 的朋友也能用浏览器加入。
 *
 * 通道优先级：
 *   1. tailscale    —— Tailscale Funnel（https://<机器名>.<tailnet>.ts.net）：本机已安装并登录 Tailscale
 *                     时优先使用，地址固定、无提示页、不限时长；需在 tailnet 启用 HTTPS 与 funnel 属性；
 *   2. cloudflare   —— cloudflared 临时隧道（*.trycloudflare.com），无需账号、无警告页、不限时长；
 *   3. serveo       —— SSH 反向隧道（*.serveousercontent.com），速度快、延迟低，
 *                     Cloudflare 被限流 / 连不上时的首选回退；
 *   4. localhostrun —— SSH 反向隧道（*.lhr.life），无提示页，但免费档在国内网络下常被限速
 *                     （单个静态资源可能 20–40 秒），作为最后的兜底。
 *
 * 任何已开启的通道进程意外退出时，会自动按顺序重连（原通道优先），新链接会通过状态 change 通知前端。
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');

const CF_ASSETS = {
  'win32-x64': 'cloudflared-windows-amd64.exe',
  'win32-arm64': 'cloudflared-windows-arm64.exe',
  'linux-x64': 'cloudflared-linux-amd64',
  'linux-arm64': 'cloudflared-linux-arm64',
};

const CF_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const SERVEO_URL_RE = /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.serveousercontent\.com/;
const LHR_URL_RE = /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.lhr\.life/;
const RECONNECT_ATTEMPTS = 4;
const TAILSCALE_HTTPS_PORTS = [443, 8443, 10000]; // Tailscale Funnel 只允许监听这三个 HTTPS 端口
const TAILSCALE_WATCH_GRACE = 180000; // 首次启用 Funnel 时公网 DNS 记录最多需几分钟生效，宽限期内健康探测失败不计数
const HEALTH_INTERVAL = 25000;        // 公网地址健康探测间隔 (ms)
const HEALTH_FAIL_THRESHOLD = 3;      // 连续失败多少次后判定通道失效并重连（约 75 秒；避免免费通道偶发变慢时误判）
const HEALTH_TIMEOUT = 12000;         // 单次探测超时 (ms)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let sshCache = null;

/**
 * 选择可用的 ssh 客户端。
 * Windows 系统自带的 OpenSSH 9.x 连接 localhost.run 时不会输出公网地址，
 * 所以优先找 PATH / Git for Windows / WorkBuddy 内置 PortableGit 里的新版 ssh，
 * 系统自带版本放到最后，并标记 modern=false 供 localhost.run 跳过。
 */
function findSsh() {
  if (sshCache) return sshCache;
  if (process.platform !== 'win32') {
    sshCache = { path: 'ssh', modern: true };
    return sshCache;
  }
  const env = process.env;
  const candidates = [];
  const isSystemSsh = (p) => /\\system32\\openssh\\ssh\.exe$/i.test(p || '');
  if (env.TEXAS_POKER_SSH) candidates.push(env.TEXAS_POKER_SSH);
  // PATH 里的 ssh，以及 Git for Windows（<GitRoot>\cmd\git.exe → <GitRoot>\usr\bin\ssh.exe）；
  // 系统自带的 OpenSSH 留到最后再考虑。
  for (const dir of String(env.PATH || env.Path || '').split(';')) {
    const d = dir.trim().replace(/^"|"$/g, '');
    if (!d) continue;
    const direct = path.join(d, 'ssh.exe');
    if (!isSystemSsh(direct)) candidates.push(direct);
    try {
      if (fs.existsSync(path.join(d, 'git.exe'))) {
        const root = path.dirname(d);
        candidates.push(path.join(root, 'usr', 'bin', 'ssh.exe'));
        candidates.push(path.join(root, 'bin', 'ssh.exe'));
      }
    } catch (_) { /* ignore */ }
  }
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || '';
  candidates.push(
    path.join(pf, 'Git', 'usr', 'bin', 'ssh.exe'),
    path.join(pf86, 'Git', 'usr', 'bin', 'ssh.exe'),
    local ? path.join(local, 'Programs', 'Git', 'usr', 'bin', 'ssh.exe') : '',
  );
  try {
    const base = path.join(env.USERPROFILE || os.homedir(), '.workbuddy', 'binaries', 'PortableGit', 'versions');
    if (fs.existsSync(base)) {
      for (const v of fs.readdirSync(base).sort().reverse()) {
        candidates.push(path.join(base, v, 'usr', 'bin', 'ssh.exe'));
      }
    }
  } catch (_) { /* ignore */ }
  const sysRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const systemSsh = path.join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe');
  candidates.push(systemSsh);

  const chosen = candidates.find((p) => { try { return p && fs.existsSync(p); } catch (_) { return false; } }) || 'ssh';
  sshCache = { path: chosen, modern: !isSystemSsh(chosen) };
  return sshCache;
}

let tailscaleCache;

/**
 * 查找本机安装的 Tailscale CLI。找不到（或未安装）返回 null，由上层自动回退到下一条通道。
 * 环境变量 TEXAS_POKER_TAILSCALE 可显式指定 tailscale 可执行文件路径。
 */
function findTailscale() {
  if (tailscaleCache !== undefined) return tailscaleCache;
  const exeName = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
  const env = process.env;
  const candidates = [];
  if (env.TEXAS_POKER_TAILSCALE) candidates.push(env.TEXAS_POKER_TAILSCALE);
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
    const d = dir.trim().replace(/^"|"$/g, '');
    if (d) candidates.push(path.join(d, exeName));
  }
  if (process.platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      path.join(pf, 'Tailscale', exeName),
      path.join(pf86, 'Tailscale', exeName),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/usr/local/bin/tailscale',
      '/opt/homebrew/bin/tailscale',
    );
  } else {
    candidates.push('/usr/bin/tailscale', '/usr/local/bin/tailscale', '/usr/sbin/tailscale');
  }
  const chosen = candidates.find((p) => { try { return p && fs.existsSync(p); } catch (_) { return false; } }) || null;
  tailscaleCache = chosen ? { bin: chosen, prefixArgs: [] } : null;
  return tailscaleCache;
}

/** 从输出里截取 JSON（忽略前后可能出现的提示/警告文字） */
function parseJsonLoose(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a === -1 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (_) { return null; }
}

/** 把 tailscale funnel 的报错翻译成用户能看懂的中文提示 */
function tailscaleFunnelError(res) {
  const text = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
  if (res.timedOut) return 'Tailscale Funnel 配置超时';
  if (/funnel.*(not enabled|disabled|not allowed|forbidden|denied)|not enabled.*funnel|node attr|funnel attribute|does not allow.*funnel/i.test(text)) {
    return 'Tailscale Funnel 尚未启用：请在 Tailscale 管理后台开启 HTTPS 证书，并在 Access controls 中为节点添加 funnel 属性';
  }
  if (/https.*(not enabled|disabled|certificate)|enable https|https certificates/i.test(text)) {
    return 'Tailscale 尚未启用 HTTPS 证书：请在管理后台 DNS 页面开启 HTTPS Certificates';
  }
  if (/access denied|permission denied|must be run|elevated|administrator/i.test(text)) {
    return '无法配置 Tailscale Funnel：当前用户没有权限';
  }
  const first = text.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
  return 'Tailscale Funnel 配置失败' + (first ? '：' + first.slice(0, 160) : '');
}

/** 下载文件（跟随重定向，写入 .part 后原子替换），返回 Promise<void> */
function downloadFile(url, dest, onProgress, registerReq) {
  return new Promise((resolve, reject) => {
    const tmp = dest + '.part';
    const attempt = (u, redirects) => {
      const req = https.get(u, {
        headers: { 'User-Agent': 'TexasPoker/1.0 (+cloudflared-setup)' },
        timeout: 60000,
      }, (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          if (redirects <= 0) { reject(new Error('下载重定向次数过多')); return; }
          attempt(new URL(res.headers.location, u).toString(), redirects - 1);
          return;
        }
        if (code !== 200) {
          res.resume();
          reject(new Error('下载失败（HTTP ' + code + '）'));
          return;
        }
        const total = Number(res.headers['content-length']) || 0;
        let got = 0, lastPct = -1;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const out = fs.createWriteStream(tmp);
        res.on('data', (chunk) => {
          got += chunk.length;
          if (total) {
            const pct = Math.min(99, Math.floor((got / total) * 100));
            if (pct !== lastPct) { lastPct = pct; onProgress && onProgress(pct); }
          }
        });
        res.pipe(out);
        out.on('finish', () => {
          out.close(() => {
            try {
              fs.renameSync(tmp, dest);
              resolve();
            } catch (e) { reject(e); }
          });
        });
        out.on('error', reject);
        res.on('error', reject);
      });
      if (registerReq) registerReq(req);
      req.on('timeout', () => { req.destroy(new Error('下载超时')); });
      req.on('error', reject);
    };
    attempt(url, 5);
  });
}

class TunnelManager {
  /**
   * @param {object} opts
   * @param {() => number} opts.getPort   返回当前监听端口
   * @param {string} [opts.dataDir]       可写目录（打包后应用的用户数据目录）
   * @param {string} [opts.cloudflaredPath] 随应用附带的 cloudflared 路径
   * @param {string|false} [opts.tailscalePath] 指定 tailscale 可执行文件；false 表示禁用 Tailscale 通道（测试用）
   * @param {string[]} [opts.tailscaleArgs] 调用 tailscale 时附加的前置参数（仅测试注入假 CLI 用）
   * @param {(info: object) => void} [opts.onChange]
   */
  constructor(opts = {}) {
    this.getPort = opts.getPort || (() => opts.port || 3000);
    this.dataDir = opts.dataDir || path.join(os.homedir(), '.texas-poker');
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    this.cloudflaredPaths = [
      opts.cloudflaredPath,
      path.join(this.dataDir, 'bin', exeName),
      path.join(__dirname, '..', 'bin', exeName),
    ].filter(Boolean);
    // undefined = 自动探测本机安装；null = 禁用；对象 = 显式指定命令
    this._tailscaleExplicit = opts.tailscalePath === false
      ? null
      : (opts.tailscalePath
        ? { bin: opts.tailscalePath, prefixArgs: Array.isArray(opts.tailscaleArgs) ? opts.tailscaleArgs : [] }
        : undefined);
    this._tailscaleActive = null; // 当前由本管理器写入的 Funnel 映射 { cmd, httpsPort, url }
    this.onChange = opts.onChange || (() => {});
    this.healthInterval = opts.healthInterval || HEALTH_INTERVAL;
    this.healthFailThreshold = opts.healthFailThreshold || HEALTH_FAIL_THRESHOLD;
    this.child = null;
    this._req = null;
    this._runId = 0;
    this._pending = null;
    this._reconnecting = 0;
    this._watchdog = null;
    this._state = this._blank();
  }

  /**
   * 健康探测：免费通道（尤其 localhost.run）有时边缘会话已过期、公网返回 502，
   * 但本机 ssh 进程仍然存活，不会触发退出重连；定时探测公网地址即可发现这类假在线。
   */
  _clearWatchdog() {
    const wd = this._watchdog;
    this._watchdog = null;
    if (wd) {
      wd.stopped = true;
      if (wd.timer) { try { clearTimeout(wd.timer); } catch (_) { /* ignore */ } }
    }
  }

  _probe(url) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      let req;
      try {
        req = https.get(url + '/api/info', {
          timeout: HEALTH_TIMEOUT,
          headers: { 'User-Agent': 'TexasPoker-health/1.0', 'Cache-Control': 'no-store' },
        }, (res) => {
          const code = res.statusCode || 0;
          res.resume();
          finish(code >= 200 && code < 400);
        });
      } catch (_) {
        finish(false);
        return;
      }
      req.on('timeout', () => { try { req.destroy(); } catch (_) { /* ignore */ } finish(false); });
      req.on('error', () => finish(false));
    });
  }

  _armWatchdog(runId, provider, url, opts) {
    this._clearWatchdog();
    const graceMs = (opts && opts.graceMs) || 0;
    const wd = { runId, provider, url, timer: null, failures: 0, stopped: false, startedAt: Date.now() };
    this._watchdog = wd;
    const stillCurrent = () => (
      !wd.stopped && runId === this._runId && this._state.status === 'on' &&
      this._state.provider === provider && this._state.url === url
    );
    const tick = async () => {
      if (!stillCurrent()) { wd.stopped = true; return; }
      const ok = await this._probe(url);
      if (!stillCurrent()) { wd.stopped = true; return; }
      if (ok) {
        wd.failures = 0;
      } else if (graceMs > 0 && Date.now() - wd.startedAt < graceMs) {
        // 宽限期（Tailscale Funnel 首次启用时公网 DNS 记录生效可能有延迟）：失败暂不计数
        wd.failures = 0;
      } else {
        wd.failures += 1;
        if (wd.failures >= this.healthFailThreshold) {
          // 公网地址连续不可用：主动重启通道并生成新地址（前端会提示链接已更新）
          wd.stopped = true;
          this._watchdog = null;
          this._killChild();
          this._autoReconnect(runId, provider);
          return;
        }
      }
      wd.timer = setTimeout(tick, this.healthInterval);
    };
    wd.timer = setTimeout(tick, this.healthInterval);
  }

  _blank() {
    return {
      status: 'off',        // off | starting | on | error
      provider: null,       // tailscale | cloudflare | serveo | localhostrun
      providerLabel: null,
      url: null,
      error: null,
      notice: null,
      stage: null,
    };
  }

  getInfo() { return { ...this._state }; }

  _set(patch) {
    this._state = { ...this._state, ...patch };
    try { this.onChange(this.getInfo()); } catch (_) { /* ignore */ }
  }

  /** 开启公网隧道；已开启/开启中则直接返回当前状态或进行中的任务 */
  start(preferred) {
    if (this._state.status === 'on') return Promise.resolve(this.getInfo());
    if (this._pending) return this._pending;

    const runId = ++this._runId;
    this._clearWatchdog();
    this._set({ ...this._blank(), status: 'starting', stage: '正在建立公网通道…' });

    const job = (async () => {
      const errors = [];
      const order = preferred ? [preferred] : ['tailscale', 'cloudflare', 'serveo', 'localhostrun'];
      for (const provider of order) {
        if (runId !== this._runId) return this.getInfo();
        try {
          await this._connectOne(runId, provider);
        } catch (err) {
          if (runId !== this._runId) return this.getInfo();
          if (this.child) this._killChild();
          errors.push({ provider, message: err.message });
          continue;
        }
        if (runId !== this._runId) return this.getInfo();
        if (this._state.status === 'on') return this.getInfo();
      }
      if (runId === this._runId) {
        this._set({
          status: 'error',
          error: errors.map((e) => e.message).join('；') || '公网通道建立失败',
          stage: null,
        });
      }
      return this.getInfo();
    })();

    this._pending = job;
    job.finally(() => { if (this._pending === job) this._pending = null; });
    return job;
  }

  stop() {
    this._runId++;
    this._pending = null;
    this._reconnecting = 0;
    this._clearWatchdog();
    try { if (this._req) this._req.destroy(); } catch (_) { /* ignore */ }
    this._req = null;
    this._killChild();
    this._cleanupTailscale();
    this._set(this._blank());
    return this.getInfo();
  }

  _killChild() {
    const c = this.child;
    this.child = null;
    if (!c) return;
    try {
      if (process.platform === 'win32' && c.pid) {
        spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        c.kill('SIGTERM');
      }
    } catch (_) { /* ignore */ }
  }

  /** 进程意外退出时自动重连，避免用户手动重点 */
  _handleUnexpectedExit(runId, provider) {
    if (runId !== this._runId) return;
    if (this._state.status !== 'on' || this._state.provider !== provider) return;
    this._autoReconnect(runId, provider);
  }

  _connectOne(runId, provider, opts) {
    if (provider === 'tailscale') return this._startTailscale(runId, opts);
    if (provider === 'cloudflare') return this._startCloudflare(runId, opts);
    if (provider === 'localhostrun') return this._startLocalhostRun(runId, opts);
    if (provider === 'serveo') return this._startServeo(runId, opts);
    return Promise.reject(new Error('未知的通道类型'));
  }

  async _autoReconnect(runId, failedProvider) {
    if (this._reconnecting === runId) return;
    this._reconnecting = runId;
    this._clearWatchdog();
    const prevUrl = this._state.url;
    const order = [...new Set([failedProvider, 'tailscale', 'cloudflare', 'serveo', 'localhostrun'])];
    try {
      for (let attempt = 1; attempt <= RECONNECT_ATTEMPTS; attempt++) {
        if (runId !== this._runId) return;
        this._set({
          ...this._blank(),
          status: 'starting',
          stage: '公网通道已断开，正在自动重连（第 ' + attempt + ' 次）…',
        });
        for (const provider of order) {
          if (runId !== this._runId) return;
          try {
            await this._connectOne(runId, provider, { timeoutMs: 28000 });
          } catch (_) {
            if (runId !== this._runId) return;
            if (this.child) this._killChild();
            continue;
          }
          if (runId !== this._runId) return;
          if (this._state.status === 'on') {
            // localhost.run 有时会复用同一个子域名：链接没变时不要提示用户重新分享
            const same = !!prevUrl && this._state.url === prevUrl;
            this._set({
              notice: same
                ? '公网通道已自动恢复，原链接仍可使用。'
                : '通道断线后已自动重连，公网链接已更换，请把新链接重新发给朋友。',
            });
            return;
          }
        }
        await sleep(1000 * attempt);
      }
      if (runId === this._runId) {
        this._set({
          status: 'error',
          error: '公网通道断开后自动重连失败，请点击「重试」重新开启',
          stage: null,
          url: null,
        });
      }
    } finally {
      if (this._reconnecting === runId) this._reconnecting = 0;
    }
  }

  async _downloadCloudflared(runId) {
    const asset = CF_ASSETS[process.platform + '-' + process.arch];
    if (!asset) throw new Error('当前系统不支持自动下载 Cloudflare 隧道组件');
    const dir = path.join(this.dataDir, 'bin');
    const dest = path.join(dir, asset);
    const url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/' + asset;
    await downloadFile(url, dest, (pct) => {
      if (runId === this._runId) this._set({ stage: '正在下载 Cloudflare 隧道组件 ' + pct + '%…' });
    }, (req) => {
      if (runId !== this._runId) req.destroy();
      this._req = req;
    });
    if (runId !== this._runId) throw new Error('已取消');
    try { fs.chmodSync(dest, 0o755); } catch (_) { /* windows 不需要 */ }
    return dest;
  }

  _tsCommand() {
    if (this._tailscaleExplicit !== undefined) return this._tailscaleExplicit;
    return findTailscale();
  }

  /** 执行一次 tailscale 子命令并收集输出（不阻塞事件循环） */
  _runTs(cmd, args, timeoutMs) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd.bin, [...(cmd.prefixArgs || []), ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (e) {
        resolve({ code: -1, stdout: '', stderr: '', error: e, timedOut: false });
        return;
      }
      let stdout = '', stderr = '', done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        try {
          if (process.platform === 'win32' && child.pid) {
            spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          } else {
            child.kill('SIGKILL');
          }
        } catch (_) { /* ignore */ }
        finish({ code: -1, stdout, stderr, timedOut: true });
      }, Math.max(1000, timeoutMs || 10000));
      child.stdout.on('data', (d) => {
        stdout += d.toString();
        if (stdout.length > 200000) stdout = stdout.slice(-100000);
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
        if (stderr.length > 20000) stderr = stderr.slice(-10000);
      });
      child.on('error', (e) => finish({ code: -1, stdout, stderr, error: e, timedOut: false }));
      child.on('close', (code) => finish({ code: typeof code === 'number' ? code : -1, stdout, stderr, timedOut: false }));
    });
  }

  /** 关闭本管理器写入的 Tailscale Funnel 映射（Funnel 配置持久保存在 tailscaled 里，必须显式 off） */
  _stopTailscale(cmd, httpsPort) {
    if (!cmd || !httpsPort) return;
    try {
      spawnSync(cmd.bin, [...(cmd.prefixArgs || []), 'funnel', '--https=' + httpsPort, 'off'], {
        stdio: 'ignore', windowsHide: true, timeout: 8000,
      });
    } catch (_) { /* ignore */ }
  }

  _cleanupTailscale() {
    const active = this._tailscaleActive;
    this._tailscaleActive = null;
    if (active) this._stopTailscale(active.cmd, active.httpsPort);
  }

  /**
   * Tailscale Funnel 通道（优先）：
   *   1. `tailscale status --json` 确认已登录且在线，取设备域名；
   *   2. `tailscale funnel status --json` 选一个可用 HTTPS 端口（443 → 8443 → 10000，不覆盖其它本地服务）；
   *   3. `tailscale funnel --bg --yes --https=<端口> <本机端口>` 写入映射，tailscaled 常驻提供 HTTPS。
   * 地址固定为 https://<设备名>.<tailnet>.ts.net（非 443 时带端口），关闭时显式 off。
   */
  async _startTailscale(runId, opts) {
    const cmd = this._tsCommand();
    if (!cmd) throw new Error('本机未安装 Tailscale，无法使用 Tailscale Funnel');
    const limit = (opts && opts.timeoutMs) || 25000;
    const localPort = this.getPort();
    const target = 'http://127.0.0.1:' + localPort;

    this._set({ stage: '正在检查 Tailscale 登录状态…' });
    const stRes = await this._runTs(cmd, ['status', '--json'], Math.min(limit, 10000));
    if (runId !== this._runId) return;
    if (stRes.error) {
      throw new Error('无法调用 Tailscale：' + (stRes.error.code === 'ENOENT' ? '找不到 tailscale 命令' : stRes.error.message));
    }
    if (stRes.timedOut) throw new Error('读取 Tailscale 状态超时');
    const status = parseJsonLoose(stRes.stdout);
    if (!status) throw new Error('读取 Tailscale 状态失败');
    if (status.BackendState !== 'Running') throw new Error('Tailscale 未登录或未连接');
    const dns = String((status.Self && status.Self.DNSName) || '').replace(/\.$/, '').toLowerCase();
    if (!dns) throw new Error('Tailscale 尚未分配设备域名');

    // 选一个可用的 Funnel HTTPS 端口：优先 443；若被其它本地服务占用则用 8443 / 10000
    const cfgRes = await this._runTs(cmd, ['funnel', 'status', '--json'], Math.min(limit, 8000));
    if (runId !== this._runId) return;
    const cfg = parseJsonLoose(cfgRes.stdout) || {};
    const sameTarget = (t) => String(t || '').replace(/\/+$/, '').toLowerCase() === target;
    const webPorts = new Map(); // https 端口 -> 该端口上的 Web 处理器是否全部指向本服务
    if (cfg.Web && typeof cfg.Web === 'object') {
      for (const key of Object.keys(cfg.Web)) {
        const m = /:(\d+)$/.exec(String(key));
        const p = m ? Number(m[1]) : 443;
        const handlers = (cfg.Web[key] && cfg.Web[key].Handlers) || {};
        const proxies = Object.values(handlers).map((h) => h && h.Proxy).filter(Boolean);
        const mine = proxies.length > 0 && proxies.every(sameTarget);
        const prev = webPorts.get(p);
        webPorts.set(p, prev === undefined ? mine : (prev && mine));
      }
    }
    const tcpPorts = new Set();
    if (cfg.TCP && typeof cfg.TCP === 'object') {
      for (const key of Object.keys(cfg.TCP)) tcpPorts.add(Number(key) || 443);
    }
    const httpsPort = TAILSCALE_HTTPS_PORTS.find((p) => (webPorts.has(p) ? webPorts.get(p) : !tcpPorts.has(p)));
    if (!httpsPort) throw new Error('Tailscale Funnel 的 443/8443/10000 端口都被本机其它服务占用');

    // 清掉上一次的残留映射（例如重连时换了端口），再写入新映射
    this._cleanupTailscale();
    this._set({ stage: '正在通过 Tailscale Funnel 暴露端口 ' + localPort + '…' });
    const run = await this._runTs(cmd, ['funnel', '--bg', '--yes', '--https=' + httpsPort, String(localPort)], Math.min(limit, 20000));
    if (run.error) {
      throw new Error('无法调用 Tailscale：' + (run.error.code === 'ENOENT' ? '找不到 tailscale 命令' : run.error.message));
    }
    if (run.timedOut || run.code !== 0) throw new Error(tailscaleFunnelError(run));

    const url = 'https://' + dns + (httpsPort === 443 ? '' : ':' + httpsPort);
    if (runId !== this._runId) {
      // 启动过程中被取消/重启：若当前没有更新的激活映射指向同一地址，清理刚写入的 Funnel
      const cur = this._tailscaleActive;
      if (!cur || cur.url !== url) this._stopTailscale(cmd, httpsPort);
      return;
    }
    this._tailscaleActive = { cmd, httpsPort, url };
    this._set({
      status: 'on', provider: 'tailscale', providerLabel: 'Tailscale Funnel',
      url, error: null, notice: null, stage: null,
    });
    this._armWatchdog(runId, 'tailscale', url, { graceMs: TAILSCALE_WATCH_GRACE });
  }

  async _startCloudflare(runId, opts) {
    let bin = this.cloudflaredPaths.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
    if (!bin) {
      this._set({ stage: '首次使用，正在下载 Cloudflare 隧道组件…' });
      try {
        bin = await this._downloadCloudflared(runId);
      } catch (e) {
        if (runId !== this._runId) return;
        throw new Error('下载 Cloudflare 隧道组件失败（' + e.message + '）');
      }
    }
    if (runId !== this._runId) return;

    await new Promise((resolve, reject) => {
      this._set({ stage: '正在连接 Cloudflare 隧道…' });
      const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + this.getPort()], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;
      let settled = false, out = '';
      const finish = (err, url) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          if (this.child === child) this._killChild();
          reject(err);
        } else {
          this._set({
            status: 'on', provider: 'cloudflare', providerLabel: 'Cloudflare 隧道',
            url, error: null, notice: null, stage: null,
          });
          this._armWatchdog(runId, 'cloudflare', url);
          resolve();
        }
      };
      const timer = setTimeout(() => finish(new Error('Cloudflare 隧道连接超时')), (opts && opts.timeoutMs) || 35000);
      const onData = (d) => {
        out += d.toString();
        if (out.length > 20000) out = out.slice(-10000);
        const m = out.match(CF_URL_RE);
        if (m) { finish(null, m[0]); return; }
        if (/status 429|error code: 1015|429 Too Many/i.test(out)) {
          finish(new Error('Cloudflare 免费隧道暂时限流（429）'));
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (e) => finish(new Error('无法启动 Cloudflare 隧道组件：' + e.message)));
      child.on('exit', (code) => {
        if (this.child === child) this.child = null;
        if (!settled) finish(new Error('Cloudflare 隧道连接失败（退出码 ' + code + '）'));
        else this._handleUnexpectedExit(runId, 'cloudflare');
      });
    });
  }

  _startLocalhostRun(runId, opts) {
    return this._startSsh(runId, {
      provider: 'localhostrun',
      label: 'localhost.run 备用通道',
      host: 'nokey@localhost.run',
      urlRe: LHR_URL_RE,
      stage: '正在通过 localhost.run 临时通道建立公网连接…',
      timeout: 40000,
      pty: false,
      requireModernSsh: true,
      notice: '免费临时通道会定期更换地址；若连接中断会自动重连并生成新地址，届时需要把新链接重新发给朋友。',
    }, opts);
  }

  _startServeo(runId, opts) {
    return this._startSsh(runId, {
      provider: 'serveo',
      label: 'Serveo 临时通道',
      host: 'serveo.net',
      urlRe: SERVEO_URL_RE,
      stage: '正在通过 Serveo 临时通道建立公网连接…',
      timeout: 30000,
      pty: true,
      notice: '免费临时通道会定期断开；断线后会自动重连，若地址变化需要把新链接重新发给朋友。',
    }, opts);
  }

  _startSsh(runId, cfg, opts) {
    const sshInfo = findSsh();
    const ssh = sshInfo.path;
    const limit = (opts && opts.timeoutMs) || cfg.timeout || 30000;
    return new Promise((resolve, reject) => {
      if (cfg.requireModernSsh && !sshInfo.modern) {
        reject(new Error('本机没有可用的新版 OpenSSH，无法使用 ' + cfg.label));
        return;
      }
      this._set({ stage: cfg.stage });
      const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
      const args = [
        ...(cfg.pty ? ['-tt'] : []),
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=' + nullDev,
        '-o', 'LogLevel=ERROR',
        '-o', 'ConnectTimeout=15',
        '-o', 'ServerAliveInterval=20',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'ExitOnForwardFailure=yes',
        '-R', '80:127.0.0.1:' + this.getPort(),
        cfg.host,
      ];
      let child;
      try {
        child = spawn(ssh, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch (e) {
        reject(new Error('无法调用 ssh：' + e.message));
        return;
      }
      this.child = child;
      let settled = false, out = '';
      const finish = (err, url) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          if (this.child === child) this._killChild();
          reject(err);
        } else {
          this._set({
            status: 'on', provider: cfg.provider, providerLabel: cfg.label,
            url, error: null, stage: null,
            notice: cfg.notice || null,
          });
          this._armWatchdog(runId, cfg.provider, url);
          resolve();
        }
      };
      const timer = setTimeout(() => finish(new Error(cfg.label + '连接超时')), limit);
      const onData = (d) => {
        out += d.toString();
        if (out.length > 20000) out = out.slice(-10000);
        const m = out.match(cfg.urlRe);
        if (m) finish(null, m[0]);
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (e) => {
        finish(new Error(e.code === 'ENOENT' ? '系统未安装 OpenSSH，无法使用 SSH 通道' : 'SSH 通道启动失败：' + e.message));
      });
      child.on('exit', (code) => {
        if (this.child === child) this.child = null;
        if (!settled) finish(new Error(cfg.label + '连接失败（退出码 ' + code + '）'));
        else this._handleUnexpectedExit(runId, cfg.provider);
      });
    });
  }
}

module.exports = { TunnelManager };
