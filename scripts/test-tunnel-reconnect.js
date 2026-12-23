'use strict';

/**
 * 公网通道断线自动重连测试（需要外网）：
 *   启动本机 HTTP 服务 → 用 localhost.run 通道开启 → 杀掉 ssh 进程模拟掉线
 *   → 断言出现「正在自动重连」并最终恢复 on、生成新的公网地址且可访问 → 关闭后无残留。
 * 用法: npm run test:reconnect
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { TunnelManager } = require('../lib/tunnel');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const seen = [];
  const t = new TunnelManager({
    getPort: () => port,
    dataDir: path.join(os.tmpdir(), 'poker_reconnect_test'),
    cloudflaredPath: path.resolve(__dirname, '..', 'bin', 'cloudflared.exe'),
    onChange: (i) => {
      seen.push(i);
      if (i.status === 'on' || i.status === 'error') console.log('  [状态]', i.status, i.provider || '-', i.url || i.error || '');
      else if (i.stage) console.log('  [状态]', i.status, i.stage);
    },
  });

  try {
    const info = await t.start('localhostrun');
    assert.strictEqual(info.status, 'on', '首次开启应成功: ' + (info.error || ''));
    const url1 = info.url;
    assert.ok(/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.lhr\.life$/.test(url1), '应拿到 lhr.life 地址: ' + url1);

    const r1 = await fetch(url1 + '/api/info', { signal: AbortSignal.timeout(30000) });
    assert.strictEqual(r1.status, 200);
    console.log('[ok] 首次公网地址可访问:', url1);

    // 模拟隧道进程意外退出（非 stop() 的正常关闭）
    const child = t.child;
    assert.ok(child && child.pid, '应有 ssh 子进程');
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    seen.length = 0;
    console.log('[ok] 已模拟隧道进程意外退出 pid=' + child.pid);

    const deadline = Date.now() + 100000;
    let reconnectedEvent = null;
    while (Date.now() < deadline) {
      const cur = t.getInfo();
      // localhost.run 有时会复用同一个子域名，重连后 URL 可能与原来相同：
      // 以「先出现自动重连状态，随后出现 status=on」作为重连完成的标志
      const sawReconnect = seen.some((i) => i.status === 'starting' && /自动重连/.test(i.stage || ''));
      if (sawReconnect) {
        const idx = seen.map((i) => i.status === 'starting' && /自动重连/.test(i.stage || '')).lastIndexOf(true);
        reconnectedEvent = seen.slice(idx + 1).find((i) => i.status === 'on' && i.url) || null;
      }
      if (reconnectedEvent && cur.status === 'on' && cur.url) break;
      if (cur.status === 'error') throw new Error('自动重连失败: ' + cur.error);
      await sleep(300);
    }
    const cur = t.getInfo();
    const sawStarting = seen.some((i) => i.status === 'starting' && /自动重连/.test(i.stage || ''));
    assert.ok(sawStarting, '应出现「正在自动重连」状态');
    assert.strictEqual(cur.status, 'on', '应自动重连成功: ' + (cur.error || ''));
    assert.ok(cur.url, '重连后应有可用地址');
    if (cur.url === url1) {
      assert.ok(/已自动恢复/.test(cur.notice || ''), '地址未变时应提示原链接仍可使用: ' + cur.notice);
      console.log('[ok] 自动重连成功，复用了原地址:', cur.url);
    } else {
      assert.ok(/已自动重连/.test(cur.notice || ''), '应提示链接已更新: ' + cur.notice);
      console.log('[ok] 自动重连成功，新地址:', cur.url);
    }

    const r2 = await fetch(cur.url + '/api/info', { signal: AbortSignal.timeout(30000) });
    assert.strictEqual(r2.status, 200, '重连后的地址应可访问');
    console.log('[ok] 重连后的地址可访问');

    const stopped = t.stop();
    assert.strictEqual(stopped.status, 'off');
    await sleep(500);
    assert.strictEqual(t.getInfo().status, 'off');
    assert.ok(!t.child, '关闭后不应有残留子进程');
    console.log('[ok] 关闭后状态复位、无残留');
  } finally {
    t.stop();
    server.close();
  }
  console.log('\n自动重连测试通过 ✓');
  process.exit(0);
})().catch((err) => {
  console.error('\n自动重连测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
