'use strict';

/**
 * 公网联调测试（需要外网）：
 *   启动服务器 → 开启公网通道（Cloudflare 优先，失败自动回退 localhost.run / SSH 备用通道）
 *   → 从公网地址访问 /api/info、首页与 WebSocket（建房/加入/开局）
 *   → 验证公网请求不能控制通道，关闭后状态复位。
 * 用法: npm run test:public
 */

const assert = require('assert');
const path = require('path');
const os = require('os');
const WebSocket = require('ws');
const { createPokerServer } = require('../server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.queue = [];
    this.waiters = [];
    this.state = null;
    this.ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (_) { return; }
      if (m.type === 'state') this.state = m.state;
      this.queue.push(m);
      const keep = [];
      for (const w of this.waiters) {
        const hit = this.queue.find(w.pred);
        if (hit) { clearTimeout(w.timer); w.resolve(hit); }
        else keep.push(w);
      }
      this.waiters = keep;
    });
    this.ws.on('error', () => {});
  }
  open() {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === 1) return resolve(this);
      this.ws.once('open', () => resolve(this));
      this.ws.once('error', (e) => reject(new Error('WebSocket 连接失败: ' + e.message)));
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  waitFor(pred, label, timeout = 15000) {
    const hit = this.queue.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = {
        pred, resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(new Error('等待超时: ' + label));
        }, timeout),
      };
      this.waiters.push(w);
    });
  }
  waitType(type) { return this.waitFor((m) => m.type === type, '消息 ' + type); }
  async waitState(pred, label) {
    const m = await this.waitFor((msg) => msg.type === 'state' && pred(msg.state), label || '状态');
    return m.state;
  }

  close() { try { this.ws.close(); } catch (_) { /* ignore */ } }
}

(async () => {
  const app = createPokerServer({
    dataDir: path.join(os.tmpdir(), 'poker_tunnel_test'),
    cloudflaredPath: path.resolve(__dirname, '..', 'bin', 'cloudflared.exe'),
  });
  const basePort = 4100 + Math.floor(Math.random() * 400);
  const { port } = await app.listen(basePort);
  console.log('本地服务器端口:', port);

  app.tunnel.onChange = (i) => {
    const detail = i.error || i.stage || i.url || '';
    if (i.status === 'starting' && i.stage && /正在建立公网通道/.test(i.stage) === false) {
      console.log('  [通道]', i.stage);
    } else if (i.status === 'on' || i.status === 'error') {
      console.log('  [通道]', i.status, i.provider || '', i.providerLabel || '', detail);
    }
  };

  let pub = '';
  try {
    const t0 = Date.now();
    const info = await app.tunnel.start();
    console.log(`公网通道: ${info.status} / ${info.providerLabel || '-'} / ${info.url || '-'}（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
    assert.strictEqual(info.status, 'on', '公网通道应开启成功: ' + (info.error || ''));
    pub = info.url;
    assert.ok(/^https:\/\//.test(pub), '应拿到 https 公网地址');

    // 1. 公网访问 /api/info：应标记 remote、不泄露房主局域网地址
    const pubInfo = await (await fetch(pub + '/api/info')).json();
    assert.strictEqual(pubInfo.remote, true, '公网访问应标记为 remote');
    assert.deepStrictEqual(pubInfo.urls, [], '公网访问不应返回房主局域网地址');
    assert.strictEqual(pubInfo.tunnel.status, 'on');
    console.log('[ok] 公网 /api/info：remote=true，且不暴露局域网地址');

    const locInfo = await (await fetch(`http://127.0.0.1:${port}/api/info`)).json();
    assert.strictEqual(locInfo.remote, false, '本机访问应标记为 local');
    console.log('[ok] 本机 /api/info：remote=false');

    // 2. 公网请求不能控制通道
    for (const act of ['stop', 'start']) {
      const r = await fetch(pub + '/api/tunnel/' + act, { method: 'POST' });
      assert.strictEqual(r.status, 403, '公网调用 /api/tunnel/' + act + ' 应被拒绝');
    }
    assert.strictEqual(app.tunnel.getInfo().status, 'on', '被拒绝的请求不应影响通道');
    console.log('[ok] 公网请求无法开启/关闭房主通道（403）');

    // 3. 公网首页可达
    const page = await fetch(pub + '/', { headers: { Accept: 'text/html' } });
    assert.strictEqual(page.status, 200, '公网首页应返回 200');
    const html = await page.text();
    assert.ok(/德州扑克|Serveo/.test(html), '应返回牌局页面（或备用通道提示页）');
    console.log('[ok] 公网首页可达，' + html.length + ' 字节' + (/Serveo/.test(html) ? '（SSH 备用通道的一次性提示页）' : ''));

    // 4. 公网 WebSocket：建房 → 加入 → 开局
    const wsUrl = pub.replace(/^https:/, 'wss:');
    const c1 = await new Client(wsUrl).open();
    const c2 = await new Client(wsUrl).open();
    c1.send({ type: 'create', name: '远端甲', config: { sb: 5, bb: 10, startingChips: 500 } });
    const j1 = await c1.waitType('joined');
    c2.send({ type: 'join', roomId: j1.roomId, name: '远端乙' });
    const j2 = await c2.waitType('joined');
    assert.strictEqual(j2.roomId, j1.roomId);
    await c1.waitState((s) => s.players.length === 2, '两人入座');
    c1.send({ type: 'start' });
    const s1 = await c1.waitState((s) => s.phase === 'preflop', '进入翻牌前');
    assert.strictEqual(s1.players.length, 2);
    assert.ok(s1.players.some((p) => p.status === 'active' && p.hole && p.hole.length === 2), '应正常发起手牌');
    console.log('[ok] 公网 WebSocket：建房、加入、开局均成功（房间 ' + j1.roomId + '）');
    c1.close(); c2.close();

    // 5. 关闭后状态复位
    const stopped = app.tunnel.stop();
    assert.strictEqual(stopped.status, 'off');
    await sleep(300);
    assert.strictEqual(app.tunnel.getInfo().status, 'off');
    console.log('[ok] 关闭通道后状态复位为 off');
  } finally {
    await app.close();
  }
  console.log('\n公网联调测试通过 ✓');
  process.exit(0);
})().catch((err) => {
  console.error('\n公网联调测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
