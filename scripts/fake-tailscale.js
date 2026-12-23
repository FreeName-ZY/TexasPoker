'use strict';

/**
 * 测试用的假 tailscale 命令行（仅供 scripts/test-tunnel-tailscale.js 使用，不参与运行时）。
 * 通过环境变量 FAKE_TS_STATE 指向的 JSON 文件模拟 tailscaled 的状态与 Funnel 配置：
 *   - `tailscale status --json`                        → 返回 BackendState / Self.DNSName
 *   - `tailscale funnel status --json`                 → 返回当前 Web / AllowFunnel 配置
 *   - `tailscale funnel --bg --yes --https=443 3001`   → 写入映射并打印 “Available on the internet”
 *   - `tailscale funnel --https=443 off`               → 移除该端口映射
 * 环境变量 FAKE_TS_FAIL=not-enabled 时，funnel 命令返回「未启用」错误。
 */

const fs = require('fs');

const stateFile = process.env.FAKE_TS_STATE;
const failMode = process.env.FAKE_TS_FAIL || '';
const args = process.argv.slice(2);
const DEFAULT_DNS = 'poker-host.tail1234.ts.net.';

function load() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch (_) {
    return { backend: 'Running', dns: DEFAULT_DNS, web: {} };
  }
}
function save(s) { fs.writeFileSync(stateFile, JSON.stringify(s, null, 2)); }
const out = (s) => process.stdout.write(s + '\n');
const fail = (s) => { process.stderr.write(s + '\n'); process.exit(1); };
const portOfKey = (key) => {
  const m = /:(\d+)$/.exec(String(key));
  return m ? Number(m[1]) : 443;
};

if (args[0] === 'status' && args[1] === '--json') {
  const s = load();
  out(JSON.stringify({
    BackendState: s.backend || 'Running',
    Self: { DNSName: s.dns || DEFAULT_DNS },
  }));
  process.exit(0);
}

if (args[0] === 'funnel' && args[1] === 'status') {
  const s = load();
  const web = s.web || {};
  const allow = {};
  const tcp = {};
  for (const key of Object.keys(web)) {
    allow[key] = true;
    tcp[portOfKey(key)] = { HTTPS: true };
  }
  out(JSON.stringify({ TCP: tcp, Web: web, AllowFunnel: allow }));
  process.exit(0);
}

if (args[0] === 'funnel') {
  if (failMode === 'not-enabled') {
    fail('error: funnel is not enabled on your tailnet; visit the admin console to enable it');
  }
  const s = load();
  s.web = s.web || {};
  const httpsArg = args.find((a) => a.startsWith('--https='));
  const port = httpsArg ? Number(httpsArg.slice('--https='.length)) : 443;
  if (args.includes('off')) {
    for (const key of Object.keys(s.web)) {
      if (portOfKey(key) === port) delete s.web[key];
    }
    save(s);
    out('Success.');
    process.exit(0);
  }
  const target = args.filter((a) => !a.startsWith('-')).slice(1)[0];
  if (!target) fail('error: no target specified');
  const host = String(s.dns || DEFAULT_DNS).replace(/\.$/, '');
  const proxy = /^https?:\/\//.test(target) ? target : 'http://127.0.0.1:' + target;
  s.web[host + ':' + port] = { Handlers: { '/': { Proxy: proxy } } };
  save(s);
  out('Available on the internet:\n\nhttps://' + host + (port === 443 ? '' : ':' + port) + '\n\n|-- / proxy ' + proxy + '\n');
  process.exit(0);
}

fail('fake tailscale: unsupported args ' + JSON.stringify(args));
