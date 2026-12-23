'use strict';

/**
 * 公网「假在线」自愈测试（需要外网）：
 *   免费通道（localhost.run 等）有时边缘会话已过期、公网返回 502，但本机 ssh 进程仍然存活，
 *   不会触发进程退出重连。本测试验证：通道定时探测公网地址，连续失败后会自动重启通道并生成新地址。
 *
 * 用法: npm run test:health
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const os = require('os');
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
    dataDir: path.join(os.tmpdir(), 'poker_health_test'),
    cloudflaredPath: path.resolve(__dirname, '..', 'bin', 'cloudflared.exe'),
    healthInterval: 1000,
    healthFailThreshold: 2,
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
    const pid1 = t.child && t.child.pid;
    assert.ok(pid1, '应有 ssh 子进程');

    const r1 = await fetch(url1 + '/api/info', { signal: AbortSignal.timeout(30000) });
    assert.strictEqual(r1.status, 200);
    console.log('[ok] 首次公网地址可访问:', url1);

    // 模拟「ssh 进程还活着，但公网边缘会话已失效」：让接下来的 2 次健康探测失败（真实探测恢复后正常）
    const realProbe = t._probe.bind(t);
    let fakeFails = 2;
    t._probe = async (u) => {
      if (fakeFails > 0) { fakeFails -= 1; return false; }
      return realProbe(u);
    };
    console.log('[ok] 已模拟公网地址失效（本机隧道进程保持存活）');

    const deadline = Date.now() + 90000;
    let cur;
    while (Date.now() < deadline) {
      cur = t.getInfo();
      // 重连成功后若旧子域名被复用，URL 可能与之前相同；以子进程已更换作为恢复完成的标志
      if (cur.status === 'on' && t.child && t.child.pid && t.child.pid !== pid1) break;
      if (cur.status === 'error') throw new Error('假在线自愈失败: ' + cur.error);
      await sleep(250);
    }
    cur = t.getInfo();
    // 状态变化通过 onChange 记录在 seen 里（重连可能很快完成，轮询可能错过中间态）
    const sawReconnectStage = seen.some((i) => i.status === 'starting' && /自动重连/.test(i.stage || ''));
    assert.strictEqual(cur.status, 'on', '应自动恢复为 on: ' + (cur.error || ''));
    assert.ok(cur.url && cur.url !== '', '自愈后应有可用地址: ' + cur.url);
    assert.ok(sawReconnectStage, '应出现「正在自动重连」状态');
    if (cur.url === url1) {
      assert.ok(/已自动恢复/.test(cur.notice || ''), '地址未变时应提示原链接仍可使用: ' + cur.notice);
    } else {
      assert.ok(/已自动重连/.test(cur.notice || ''), '应提示链接已更新');
    }
    assert.ok(t.child && t.child.pid && t.child.pid !== pid1, '应启动新的隧道进程');
    console.log('[ok] 假在线自愈成功，当前地址:', cur.url, cur.url === url1 ? '（复用了原链接）' : '（新链接）');

    // 新地址可访问（免费通道刚建立时偶有延迟，重试若干次）
    let ok = false;
    for (let i = 0; i < 8 && !ok; i++) {
      try {
        const r2 = await fetch(cur.url + '/api/info', { signal: AbortSignal.timeout(15000) });
        ok = r2.status === 200;
      } catch (_) { /* retry */ }
      if (!ok) await sleep(1200);
    }
    assert.ok(ok, '自愈后的新地址应可访问: ' + cur.url);
    console.log('[ok] 自愈后的新地址可访问');

    const stopped = t.stop();
    assert.strictEqual(stopped.status, 'off');
    await sleep(500);
    assert.strictEqual(t.getInfo().status, 'off');
    assert.ok(!t.child, '关闭后不应有残留子进程');
    assert.ok(!t._watchdog, '关闭后不应残留健康探测定时器');
    console.log('[ok] 关闭后状态复位、探测定时器已清理、无残留进程');
  } finally {
    t.stop();
    server.close();
  }
  console.log('\n公网假在线自愈测试通过 ✓');
  process.exit(0);
})().catch((err) => {
  console.error('\n公网假在线自愈测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
