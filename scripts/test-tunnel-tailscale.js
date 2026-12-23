'use strict';

/**
 * Tailscale Funnel 优先通道离线测试（不联网、不需要真实 Tailscale）：
 *   用 scripts/fake-tailscale.js 模拟 tailscale 命令行，验证 TunnelManager：
 *   1. 默认通道顺序为 tailscale → cloudflare → serveo → localhostrun；
 *   2. 本机未安装 Tailscale 时给出明确错误；
 *   3. 已登录：start() 走 tailscale，地址 https://<设备>.<tailnet>.ts.net，stop() 显式 off 关闭映射；
 *   4. 443 被其它本地服务占用时自动改用 8443（地址带端口），且关闭时不影响原占用；
 *   5. 443 有残留的本服务映射时直接复用；
 *   6. Tailscale 未连接 / Funnel 未启用时给出可读的中文错误，且不残留映射。
 * 用法: npm run test:tailscale
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TunnelManager } = require('../lib/tunnel');

const FAKE = path.join(__dirname, 'fake-tailscale.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker_ts_test_'));
const stateFile = path.join(dir, 'state.json');
process.env.FAKE_TS_STATE = stateFile;

const HOST = 'poker-host.tail1234.ts.net';
const LOCAL_PORT = 3111;
const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const baseState = () => ({ backend: 'Running', dns: HOST + '.', web: {} });

function makeManager(extra = {}) {
  return new TunnelManager({
    port: LOCAL_PORT,
    tailscalePath: process.execPath,
    tailscaleArgs: [FAKE],
    healthInterval: 600000, // 仅测开关逻辑，不让健康探测真的去访问 ts.net
    ...extra,
  });
}

(async () => {
  try {
    // 1. 默认优先级：tailscale 排在最前
    {
      writeState(baseState());
      const t = new TunnelManager({ port: LOCAL_PORT, tailscalePath: false });
      const calls = [];
      t._connectOne = async (_runId, provider) => { calls.push(provider); throw new Error('skip'); };
      const info = await t.start();
      assert.deepStrictEqual(calls, ['tailscale', 'cloudflare', 'serveo', 'localhostrun'], '默认通道顺序应把 tailscale 放在首位');
      assert.strictEqual(info.status, 'error');
      console.log('[ok] 默认通道顺序：tailscale → cloudflare → serveo → localhostrun');
    }

    // 2. 未安装 Tailscale：明确报错
    {
      const t = new TunnelManager({ port: LOCAL_PORT, tailscalePath: false });
      const info = await t.start('tailscale');
      assert.strictEqual(info.status, 'error');
      assert.ok(/未安装 Tailscale/.test(info.error || ''), '未安装时应提示: ' + info.error);
      console.log('[ok] 未安装 Tailscale：' + info.error);
    }

    // 3. 正常开启 / 关闭
    {
      writeState(baseState());
      const t = makeManager();
      const info = await t.start();
      assert.strictEqual(info.status, 'on', info.error || '');
      assert.strictEqual(info.provider, 'tailscale');
      assert.strictEqual(info.providerLabel, 'Tailscale Funnel');
      assert.strictEqual(info.url, 'https://' + HOST);
      const s = readState();
      assert.strictEqual(s.web[HOST + ':443'].Handlers['/'].Proxy, 'http://127.0.0.1:' + LOCAL_PORT);
      const stopped = t.stop();
      assert.strictEqual(stopped.status, 'off');
      assert.deepStrictEqual(readState().web, {}, 'stop() 后应显式关闭 Funnel 映射');
      console.log('[ok] 已登录 Tailscale：start() 走 Funnel ' + info.url + '，stop() 已关闭映射');
    }

    // 4. 443 被其它本地服务占用 → 改用 8443，且不破坏原服务
    {
      const web = {};
      web[HOST + ':443'] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:8096' } } };
      writeState({ backend: 'Running', dns: HOST + '.', web });
      const t = makeManager();
      const info = await t.start();
      assert.strictEqual(info.status, 'on', info.error || '');
      assert.strictEqual(info.url, 'https://' + HOST + ':8443');
      const s = readState();
      assert.strictEqual(s.web[HOST + ':443'].Handlers['/'].Proxy, 'http://127.0.0.1:8096', '不应覆盖 443 上原有服务');
      assert.strictEqual(s.web[HOST + ':8443'].Handlers['/'].Proxy, 'http://127.0.0.1:' + LOCAL_PORT);
      t.stop();
      assert.ok(readState().web[HOST + ':443'], '关闭时不应删掉别人的 443 映射');
      assert.ok(!readState().web[HOST + ':8443'], '关闭时应移除自己的 8443 映射');
      console.log('[ok] 443 被占用时自动改用 8443，关闭只清理自己的映射');
    }

    // 5. 443 已有指向本服务的残留映射 → 直接复用
    {
      const web = {};
      web[HOST + ':443'] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:' + LOCAL_PORT } } };
      writeState({ backend: 'Running', dns: HOST + '.', web });
      const t = makeManager();
      const info = await t.start();
      assert.strictEqual(info.status, 'on', info.error || '');
      assert.strictEqual(info.url, 'https://' + HOST);
      t.stop();
      assert.deepStrictEqual(readState().web, {});
      console.log('[ok] 443 残留映射指向本服务时直接复用');
    }

    // 6. Tailscale 未登录 / 未连接
    {
      writeState({ backend: 'Stopped', dns: HOST + '.', web: {} });
      const t = makeManager();
      const info = await t.start('tailscale');
      assert.strictEqual(info.status, 'error');
      assert.ok(/未登录或未连接/.test(info.error || ''), '应提示未登录: ' + info.error);
      console.log('[ok] Tailscale 未连接：' + info.error);
    }

    // 7. Funnel 未在 tailnet 启用
    {
      writeState(baseState());
      process.env.FAKE_TS_FAIL = 'not-enabled';
      const t = makeManager();
      const info = await t.start('tailscale');
      delete process.env.FAKE_TS_FAIL;
      assert.strictEqual(info.status, 'error');
      assert.ok(/Funnel 尚未启用/.test(info.error || ''), '应提示 Funnel 未启用: ' + info.error);
      assert.ok(!t._tailscaleActive, '失败后不应记录激活状态');
      assert.deepStrictEqual(readState().web, {}, '失败后不应残留映射');
      console.log('[ok] Funnel 未启用：' + info.error);
    }

    // 8. 断线自动重连：Tailscale 优先恢复，地址不变时提示「原链接仍可使用」
    {
      writeState(baseState());
      const t = makeManager();
      const info = await t.start();
      assert.strictEqual(info.status, 'on', info.error || '');
      const url1 = info.url;
      await t._autoReconnect(t._runId, 'tailscale');
      const cur = t.getInfo();
      assert.strictEqual(cur.status, 'on', cur.error || '');
      assert.strictEqual(cur.provider, 'tailscale');
      assert.strictEqual(cur.url, url1, 'Funnel 重连后地址应保持不变');
      assert.ok(/原链接仍可使用/.test(cur.notice || ''), '同地址重连应提示原链接仍可使用: ' + cur.notice);
      assert.deepStrictEqual(Object.keys(readState().web), [HOST + ':443'], '重连后应只保留一条映射');
      t.stop();
      assert.deepStrictEqual(readState().web, {});
      console.log('[ok] 自动重连复用 Tailscale Funnel 原地址，并提示「原链接仍可使用」');
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  console.log('\nTailscale Funnel 通道测试通过 ✓');
  process.exit(0);
})().catch((err) => {
  delete process.env.FAKE_TS_FAIL;
  console.error('\nTailscale Funnel 通道测试失败:', err && err.stack ? err.stack : err);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(1);
});
