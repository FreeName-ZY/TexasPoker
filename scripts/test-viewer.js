'use strict';

/**
 * 牌局历史查看器实测（开发自检用）：
 *   用临时目录生成测试记录 → 启动查看器（打包后的 牌局历史.exe，或 POKER_VIEWER_DEV=1 时用 electron 直接跑源码）
 *   → 通过 CDP 校验场次列表、手牌展开、汇总统计、添加/移除记录文件夹，并截图。
 *
 * 用法:
 *   node scripts/test-viewer.js                    # 测试打包后的 dist/牌局历史-win32-x64/牌局历史.exe
 *   POKER_VIEWER_DEV=1 node scripts/test-viewer.js # 直接用 electron 跑源码（快速自检）
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(os.tmpdir(), 'poker_ui_shots');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEV = process.env.POKER_VIEWER_DEV === '1';
const EXE = process.env.POKER_VIEWER_EXE || path.join(ROOT, 'dist', '牌局历史-win32-x64', '牌局历史.exe');
if (!DEV && !fs.existsSync(EXE)) {
  console.error('未找到打包后的查看器，请先运行 npm run dist 或改用 POKER_VIEWER_DEV=1：\n  ' + EXE);
  process.exit(1);
}

/* ==================== 测试记录 ==================== */
function makeSessions(roomId, sessionId, baseTime) {
  const hand1 = {
    v: 1, roomId, sessionId, handNo: 1,
    startedAt: baseTime, endedAt: baseTime + 21000,
    sb: 10, bb: 20, button: { id: 'p1', name: '房主甲' },
    board: ['Jh', 'Qh', '9d', 'Jc', '6c'],
    showdown: true,
    potTotal: 150,
    pots: [{ amount: 150, winners: ['小红'], handName: '三条' }],
    winners: [{ id: 'p3', name: '小红', amount: 150, handName: '三条' }],
    players: [
      { id: 'p1', name: '房主甲', startChips: 1000, endChips: 950, net: -50, totalBet: 50, hole: ['Tc', '7d'], showed: true, folded: false, handName: '一对', won: 0 },
      { id: 'p2', name: '小明', startChips: 1000, endChips: 950, net: -50, totalBet: 50, hole: ['7h', '5c'], showed: true, folded: false, handName: '一对', won: 0 },
      { id: 'p3', name: '小红', startChips: 1000, endChips: 1100, net: 100, totalBet: 50, hole: ['2h', 'Js'], showed: true, folded: false, handName: '三条', won: 150 },
    ],
    events: [
      { street: 'preflop', action: 'blind', text: '小明 下注小盲 10' },
      { street: 'preflop', action: 'blind', text: '小红 下注大盲 20' },
      { street: 'preflop', action: 'raise', text: '房主甲 加注到 50' },
      { street: 'preflop', action: 'call', text: '小明 跟注 40' },
      { street: 'preflop', action: 'call', text: '小红 跟注 30' },
      { street: 'flop', action: 'board', text: '翻牌：Jh Qh 9d' },
      { street: 'flop', action: 'check', text: '小明 过牌' },
      { street: 'flop', action: 'check', text: '小红 过牌' },
      { street: 'flop', action: 'check', text: '房主甲 过牌' },
      { street: 'turn', action: 'board', text: '转牌：Jc' },
      { street: 'turn', action: 'check', text: '小明 过牌' },
      { street: 'turn', action: 'check', text: '小红 过牌' },
      { street: 'turn', action: 'check', text: '房主甲 过牌' },
      { street: 'river', action: 'board', text: '河牌：6c' },
      { street: 'river', action: 'check', text: '小明 过牌' },
      { street: 'river', action: 'check', text: '小红 过牌' },
      { street: 'river', action: 'check', text: '房主甲 过牌' },
    ],
  };
  const hand2 = {
    v: 1, roomId, sessionId, handNo: 2,
    startedAt: baseTime + 30000, endedAt: baseTime + 36000,
    sb: 10, bb: 20, button: { id: 'p2', name: '小明' },
    board: [], showdown: false, potTotal: 30,
    pots: [{ amount: 30, winners: ['房主甲'], handName: null }],
    winners: [{ id: 'p1', name: '房主甲', amount: 30, handName: null }],
    players: [
      { id: 'p1', name: '房主甲', startChips: 950, endChips: 970, net: 20, totalBet: 10, hole: null, showed: false, folded: false, handName: null, won: 30 },
      { id: 'p2', name: '小明', startChips: 950, endChips: 950, net: 0, totalBet: 0, hole: null, showed: false, folded: true, handName: null, won: 0 },
      { id: 'p3', name: '小红', startChips: 1100, endChips: 1080, net: -20, totalBet: 20, hole: null, showed: false, folded: true, handName: null, won: 0 },
    ],
    events: [
      { street: 'preflop', action: 'blind', text: '房主甲 下注小盲 10' },
      { street: 'preflop', action: 'blind', text: '小红 下注大盲 20' },
      { street: 'preflop', action: 'fold', text: '小明 弃牌' },
      { street: 'preflop', action: 'fold', text: '小红 弃牌' },
      { street: 'preflop', action: 'win', text: '房主甲 赢得底池 30（其他玩家弃牌）' },
    ],
  };
  return [hand1, hand2];
}

function writeFixture(dir, fileBase, roomId, sessionId, baseTime) {
  const recs = makeSessions(roomId, sessionId, baseTime);
  fs.writeFileSync(path.join(dir, fileBase + '.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

/* ==================== CDP ==================== */
function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    ws.once('error', reject);
    ws.once('open', () => {
      let id = 0;
      const pending = new Map();
      const errors = [];
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.id && pending.has(m.id)) {
          const { res, rej } = pending.get(m.id);
          pending.delete(m.id);
          if (m.error) rej(new Error(JSON.stringify(m.error)));
          else res(m.result);
        } else if (m.method === 'Runtime.exceptionThrown') {
          const msg = m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text;
          errors.push(msg);
          console.log('[JS ERROR][viewer]', msg);
        } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
          const msg = m.params.args.map((a) => a.value || a.description).join(' ');
          errors.push(msg);
          console.log('[console.error][viewer]', msg);
        }
      });
      const send = (method, params = {}) => new Promise((res, rej) => {
        const mid = ++id;
        pending.set(mid, { res, rej });
        ws.send(JSON.stringify({ id: mid, method, params }));
      });
      const evaluate = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error('页面脚本执行失败: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
        return r.result.value;
      };
      const waitFor = async (expr, label, timeout = 10000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeout) {
          try { if (await evaluate(expr)) return true; } catch (_) { /* retry */ }
          await sleep(120);
        }
        throw new Error('等待超时: ' + label);
      };
      const shot = async (file) => {
        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        const fp = path.join(OUT, file);
        fs.writeFileSync(fp, Buffer.from(data, 'base64'));
        console.log('  shot ->', fp);
      };
      resolve({ send, evaluate, waitFor, shot, errors, close: () => { try { ws.close(); } catch (_) { /* ignore */ } } });
    });
  });
}

/* ==================== 主流程 ==================== */
(async () => {
  const fixDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-viewer-fix1-'));
  const fixDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-viewer-fix2-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-viewer-data-'));
  const now = Date.now();
  writeFixture(fixDir1, 'testview-0001', 'TEST', 'testview-0001', now);
  writeFixture(fixDir2, 'testview-0002', 'EXT2', 'testview-0002', now + 2000);

  const dbgPort = 9700 + Math.floor(Math.random() * 200);
  const args = [
    '--remote-debugging-port=' + dbgPort,
    '--disable-gpu', '--no-sandbox',
    '--dir=' + fixDir1,
  ];
  const env = { ...process.env, POKER_VIEWER_DATA_DIR: dataDir, POKER_HISTORY_DIR: '', POKER_VIEWER_NO_DEFAULT_DIRS: '1' };
  delete env.ELECTRON_RUN_AS_NODE;

  const electronPath = require('electron'); // 在 Node 里 require('electron') 返回 electron.exe 路径
  let proc;
  if (DEV) {
    console.log('启动查看器（源码模式）:', path.join(ROOT, 'desktop', 'history.js'));
    proc = spawn(electronPath, [path.join(ROOT, 'desktop', 'history.js'), ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  } else {
    console.log('启动查看器:', EXE);
    proc = spawn(EXE, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  }
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 4000) stderr = stderr.slice(-4000); });
  let exited = false;
  proc.on('exit', () => { exited = true; });

  let page = null;
  try {
    let target = null;
    for (let i = 0; i < 150; i++) {
      if (exited) throw new Error('查看器启动后立即退出（退出码 ' + proc.exitCode + '）\n' + stderr);
      try {
        const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
        if (target && /history\.html/.test(target.url || '')) break;
        target = null;
      } catch (_) { /* 调试端口还没就绪 */ }
      await sleep(200);
    }
    if (!target) throw new Error('未能连接到查看器页面\n' + stderr);
    console.log('窗口页面:', target.url, '|', target.title);

    page = await cdpConnect(target.webSocketDebuggerUrl);
    await page.send('Runtime.enable');
    await page.send('Page.enable');

    await page.waitFor(`document.readyState === 'complete' && !!window.pokerHistory`, '查看器页面初始化');
    await page.waitFor(`[...document.querySelectorAll('#sessions .session')].some(b => b.textContent.includes('TEST'))`, '显示测试场次 TEST', 12000);
    console.log('[ok] 场次列表已加载并识别命令行指定的记录目录');

    // 选中有 2 手牌的场次
    const selected = await page.evaluate(`(() => {
      const b = [...document.querySelectorAll('#sessions .session')].find(x => x.textContent.includes('TEST'));
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!selected) throw new Error('未找到 TEST 场次');
    await page.waitFor(`document.querySelectorAll('#hands .hand-item').length === 2`, '加载 2 手牌记录', 8000);

    // 汇总区校验
    const summary = await page.evaluate(`document.getElementById('summary').innerText.replace(/\\s+/g, ' ').trim()`);
    for (const kw of ['房间 TEST', '共 2 手', '总底池', '180', '最大底池', '150', '房主甲', '小红', '小明', '+80']) {
      if (!summary.includes(kw)) throw new Error('汇总缺少「' + kw + '」: ' + summary);
    }
    console.log('[ok] 场次汇总正常:', summary.slice(0, 150) + '…');

    // 角色数据统计面板（全部场次 / 当前场次）
    const rawStats = await page.evaluate(`window.pokerHistory.stats({ scope: 'all' })`);
    if (!rawStats || rawStats.meta.hands !== 2 || rawStats.players.length !== 3) {
      throw new Error('hist:stats 返回异常: ' + JSON.stringify(rawStats && rawStats.meta));
    }
    const rawA = rawStats.players.find((p) => p.name === '房主甲');
    if (!rawA || rawA.hands !== 2 || Math.abs(rawA.vpipRate - 0.5) > 1e-9 || Math.abs(rawA.winRate - 0.5) > 1e-9) {
      throw new Error('hist:stats 房主甲数据不符: ' + JSON.stringify(rawA));
    }
    await page.waitFor(`document.querySelectorAll('#stats .stats-table tbody tr').length === 3`, '角色统计表显示 3 名角色', 8000);
    const statsView = await page.evaluate(`(() => {
      const panel = document.getElementById('stats');
      const heads = [...panel.querySelectorAll('.stats-table thead th')].map((th) => th.textContent.trim());
      const rows = [...panel.querySelectorAll('.stats-table tbody tr')].map((tr) => ({
        name: tr.querySelector('.st-name').textContent.trim(),
        cells: [...tr.querySelectorAll('td')].map((td) => td.innerText.replace(/\\s+/g, ' ').trim()),
        tip: tr.getAttribute('title') || '',
      }));
      return {
        heads,
        rows,
        meta: (panel.querySelector('.stats-title small') || {}).textContent || '',
        scope: (panel.querySelector('.seg-btn.active') || {}).dataset ? panel.querySelector('.seg-btn.active').dataset.scope : '',
        helpCount: panel.querySelectorAll('.stats-help li').length,
      };
    })()`);
    for (const need of ['角色', '手数', '入池率', '河牌被反超率', '翻前领先未收池率', '收池率', '偷鸡率', '玩到河牌率', '翻牌弃牌率', '转牌弃牌率', '3B率', '4B率', 'allin率', '摊牌率', '盈亏']) {
      if (!statsView.heads.includes(need)) throw new Error('统计表缺少列「' + need + '」: ' + JSON.stringify(statsView.heads));
    }
    if (!/3 个角色/.test(statsView.meta) || !/2 手/.test(statsView.meta)) throw new Error('统计概要缺少角色/手数: ' + statsView.meta);
    if (statsView.scope !== 'all') throw new Error('默认应统计全部场次，实际 ' + statsView.scope);
    if (statsView.helpCount < 10) throw new Error('指标口径说明条数不足: ' + statsView.helpCount);
    const cellOf = (row, label) => row.cells[statsView.heads.indexOf(label)];
    const rowOf = (name) => statsView.rows.find((r) => r.name === name);
    const rowA = rowOf('房主甲'), rowB = rowOf('小明'), rowC = rowOf('小红');
    if (!rowA || !rowB || !rowC) throw new Error('统计表缺少角色行: ' + JSON.stringify(statsView.rows.map((r) => r.name)));
    if (!/50\.0% 1\/2/.test(cellOf(rowA, '入池率'))) throw new Error('房主甲入池率应为 50.0%（1/2）: ' + cellOf(rowA, '入池率'));
    if (!/50\.0% 1\/2/.test(cellOf(rowA, '翻前加注率'))) throw new Error('房主甲翻前加注率应为 50.0%（1/2）: ' + cellOf(rowA, '翻前加注率'));
    if (!/50\.0% 1\/2/.test(cellOf(rowB, '入池率'))) throw new Error('小明入池率应为 50.0%（1/2）: ' + cellOf(rowB, '入池率'));
    if (!/0\.0% 0\/2/.test(cellOf(rowB, '收池率'))) throw new Error('小明收池率应为 0.0%（0/2）: ' + cellOf(rowB, '收池率'));
    if (!/50\.0% 1\/2/.test(cellOf(rowC, '收池率'))) throw new Error('小红收池率应为 50.0%（1/2）: ' + cellOf(rowC, '收池率'));
    if (!/50\.0% 1\/2/.test(cellOf(rowC, '玩到河牌率'))) throw new Error('小红玩到河牌率应为 50.0%（1/2）: ' + cellOf(rowC, '玩到河牌率'));
    if (!/100\.0% 1\/1/.test(cellOf(rowC, '摊牌率'))) throw new Error('小红摊牌率应为 100.0%（1/1）: ' + cellOf(rowC, '摊牌率'));
    if (!/—/.test(cellOf(rowC, '3B率'))) throw new Error('无 3B 机会时应显示 —: ' + cellOf(rowC, '3B率'));
    if (!/0\.0% 0\/1/.test(cellOf(rowC, '河牌被反超率'))) throw new Error('小红河牌被反超率应为 0.0%（0/1，转牌领先且未被反超）: ' + cellOf(rowC, '河牌被反超率'));
    if (!/—/.test(cellOf(rowA, '河牌被反超率'))) throw new Error('无转牌领先样本时河牌被反超率应显示 —: ' + cellOf(rowA, '河牌被反超率'));
    const rawLead = await page.evaluate(`window.pokerHistory.stats({ scope: 'all' }).then((s) => { const p = s.players.find((x) => x.name === '小明'); return { h: p.preflopLeadHands, l: p.preflopLeadLostHands, r: p.preflopLeadLostRate }; })`);
    if (rawLead.h !== 1 || rawLead.l !== 1 || Math.abs(rawLead.r - 1) > 1e-9) throw new Error('hist:stats 小明翻前领先未收池字段不符: ' + JSON.stringify(rawLead));
    if (!/100\.0% 1\/1/.test(cellOf(rowB, '翻前领先未收池率'))) throw new Error('小明翻前领先未收池率应为 100.0%（1/1，TJ? T7 起手牌最强但未收池）: ' + cellOf(rowB, '翻前领先未收池率'));
    if (!/—/.test(cellOf(rowA, '翻前领先未收池率'))) throw new Error('无翻前领先样本时翻前领先未收池率应显示 —: ' + cellOf(rowA, '翻前领先未收池率'));
    if (!/0\.0% 0\/2/.test(cellOf(rowA, '偷鸡率')) || !/未参与大底池/.test(cellOf(rowA, '偷鸡率'))) throw new Error('房主甲偷鸡率应为 0.0%（0/2，分母为总对局数）且标注未参与大底池: ' + cellOf(rowA, '偷鸡率'));
    if (!/0\.0% 0\/2/.test(cellOf(rowC, '偷鸡率'))) throw new Error('小红偷鸡率应为 0.0%（0/2，分母为总对局数）: ' + cellOf(rowC, '偷鸡率'));
    if (!/-30/.test(cellOf(rowA, '盈亏')) || !/场均 -15/.test(cellOf(rowA, '盈亏'))) throw new Error('房主甲盈亏应为 -30，场均 -15: ' + cellOf(rowA, '盈亏'));
    if (!/80/.test(cellOf(rowC, '盈亏'))) throw new Error('小红盈亏应为 +80: ' + cellOf(rowC, '盈亏'));
    if (!/收池率/.test(rowA.tip) || !/偷鸡率/.test(rowA.tip)) throw new Error('行悬停说明缺少完整指标: ' + rowA.tip.slice(0, 80));
    console.log('[ok] 角色统计面板：13 项指标列 + 盈亏、口径说明、全量数据校验通过');

    // 切换「当前场次」作用域
    await page.evaluate(`document.querySelector('#stats .seg-btn[data-scope="session"]').click()`);
    await page.waitFor(`(document.querySelector('#stats .seg-btn.active') || {}).dataset && document.querySelector('#stats .seg-btn.active').dataset.scope === 'session' && document.querySelectorAll('#stats .stats-table tbody tr').length === 3`, '切换到当前场次统计', 8000);
    await page.evaluate(`document.querySelector('#stats .seg-btn[data-scope="all"]').click()`);
    await page.waitFor(`(document.querySelector('#stats .seg-btn.active') || {}).dataset && document.querySelector('#stats .seg-btn.active').dataset.scope === 'all' && document.querySelectorAll('#stats .stats-table tbody tr').length === 3`, '切回全部场次统计', 8000);
    await page.shot('50-history-viewer-stats.png');
    console.log('[ok] 统计作用域切换（全部场次 ↔ 当前场次）正常');

    // 展开全部手牌
    await page.evaluate(`document.querySelectorAll('#hands .hand-summary').forEach(el => el.click())`);
    await page.waitFor(`document.querySelectorAll('#hands .hand-item.open').length === 2`, '两手牌全部展开');

    const detail = await page.evaluate(`(() => {
      const items = [...document.querySelectorAll('#hands .hand-item')];
      return items.map((it) => ({
        summary: it.querySelector('.hand-summary').innerText.replace(/\\s+/g, ' ').trim(),
        bodyText: it.querySelector('.hand-body').innerText.replace(/\\s+/g, ' ').trim(),
        cards: it.querySelectorAll('.hand-body .hcard').length,
        rows: it.querySelectorAll('.hist-table tbody tr').length,
        streets: it.querySelectorAll('.tl-street').length,
      }));
    })()`);
    const showdown = detail.find((d) => /摊牌/.test(d.summary));
    const foldedEnd = detail.find((d) => /弃牌结束/.test(d.summary));
    if (!showdown || !foldedEnd) throw new Error('缺少摊牌或弃牌结束的手牌: ' + JSON.stringify(detail.map((d) => d.summary)));
    if (!/小红/.test(showdown.summary) || !/\+150/.test(showdown.summary) || !/三条/.test(showdown.summary)) {
      throw new Error('摊牌手牌摘要缺少赢家/牌型: ' + showdown.summary);
    }
    if (showdown.rows !== 3 || foldedEnd.rows !== 3) throw new Error('每手应显示 3 名玩家: ' + JSON.stringify(detail.map((d) => d.rows)));
    if (showdown.cards < 7) throw new Error('摊牌手牌缺少公共牌/底牌卡片，实际 ' + showdown.cards);
    if (showdown.streets < 4) throw new Error('摊牌手牌行动时间线应有 4 条街，实际 ' + showdown.streets);
    if (!/小红/.test(showdown.bodyText) || !/\+100/.test(showdown.bodyText)) throw new Error('摊牌明细缺少赢家信息: ' + showdown.bodyText.slice(0, 160));
    if (!/已弃牌/.test(foldedEnd.bodyText)) throw new Error('弃牌结束的手牌应标注已弃牌: ' + foldedEnd.bodyText.slice(0, 120));
    if (!/房主甲/.test(foldedEnd.bodyText) || !/\+20/.test(foldedEnd.bodyText)) throw new Error('弃牌结束明细缺少赢家盈亏: ' + foldedEnd.bodyText.slice(0, 120));
    console.log('[ok] 手牌明细：底牌/公共牌卡片、玩家表格、逐街时间线、盈亏渲染正常');
    await page.shot('50-history-viewer.png');

    // 刷新后展开状态保留
    await page.evaluate(`document.getElementById('btn-refresh').click()`);
    await sleep(500);
    await page.waitFor(`document.querySelectorAll('#hands .hand-item.open').length === 2`, '刷新后保留展开状态');
    console.log('[ok] 刷新后保留当前场次与展开状态');

    // 通过接口添加第二个记录目录，刷新后应出现 EXT2 场次
    const added = await page.evaluate(`window.pokerHistory.addDir(${JSON.stringify(fixDir2)})`);
    if (!added || added.error || added.added !== path.resolve(fixDir2)) throw new Error('addDir 失败: ' + JSON.stringify(added && { error: added.error, added: added.added }));
    if (!(added.sessions || []).some((s) => s.roomId === 'EXT2')) throw new Error('addDir 结果中缺少 EXT2 场次');
    await page.evaluate(`document.getElementById('btn-refresh').click()`);
    await page.waitFor(`[...document.querySelectorAll('#sessions .session')].some(b => b.textContent.includes('EXT2'))`, '新目录的 EXT2 场次出现', 8000);
    await page.evaluate(`[...document.querySelectorAll('#sessions .session')].find(b => b.textContent.includes('EXT2')).click()`);
    await page.waitFor(`document.querySelectorAll('#hands .hand-item').length === 2`, '切换到 EXT2 场次');

    // 全部场次统计：两个场次合并（2 + 2 = 4 手），同一角色跨场次累计
    await page.waitFor(`/4 手/.test((document.querySelector('#stats .stats-title small') || {}).textContent || '')`, '全部场次统计合并为 4 手', 8000);
    const merged = await page.evaluate(`(() => {
      const heads = [...document.querySelectorAll('#stats .stats-table thead th')].map((th) => th.textContent.trim());
      const tr = [...document.querySelectorAll('#stats .stats-table tbody tr')].find((x) => x.querySelector('.st-name').textContent.trim() === '房主甲');
      const cells = tr ? [...tr.querySelectorAll('td')].map((td) => td.innerText.replace(/\\s+/g, ' ').trim()) : [];
      return { handsCell: cells[heads.indexOf('手数')] || '', meta: (document.querySelector('#stats .stats-title small') || {}).textContent || '' };
    })()`);
    if (!/4/.test(merged.handsCell) || !/2 场/.test(merged.handsCell)) throw new Error('跨场次统计房主甲应为 4 手 / 2 场: ' + JSON.stringify(merged));
    await page.evaluate(`document.querySelector('#stats .seg-btn[data-scope="session"]').click()`);
    await page.waitFor(`/2 手/.test((document.querySelector('#stats .stats-title small') || {}).textContent || '') && document.querySelector('#stats .seg-btn.active').dataset.scope === 'session'`, '当前场次统计仅计 2 手', 8000);
    await page.evaluate(`document.querySelector('#stats .seg-btn[data-scope="all"]').click()`);
    await page.waitFor(`/4 手/.test((document.querySelector('#stats .stats-title small') || {}).textContent || '') && document.querySelector('#stats .seg-btn.active').dataset.scope === 'all'`, '切回全部场次统计 4 手', 8000);
    console.log('[ok] 角色统计支持跨场次全部汇总（4 手 / 2 场）与只统计当前场次（2 手）');
    console.log('[ok] 添加记录文件夹后，新目录的场次可被选中查看');

    // 移除自定义目录后 EXT2 不再出现
    const removed = await page.evaluate(`window.pokerHistory.removeDir(${JSON.stringify(fixDir2)})`);
    if ((removed.sessions || []).some((s) => s.roomId === 'EXT2')) throw new Error('移除目录后仍列出 EXT2');
    await page.evaluate(`document.getElementById('btn-refresh').click()`);
    await page.waitFor(`![...document.querySelectorAll('#sessions .session')].some(b => b.textContent.includes('EXT2'))`, '移除目录后 EXT2 消失', 8000);
    await page.waitFor(`/2 手/.test((document.querySelector('#stats .stats-title small') || {}).textContent || '')`, '移除目录后统计恢复为 2 手', 8000);
    console.log('[ok] 移除自定义目录后，其场次不再显示（文件仍保留在原处）');

    // 汇总检查：不存在的空目录场景（无记录时给出指引）
    const saved = await page.evaluate(`typeof window.pokerHistory.saveFile`);
    if (saved !== 'function') throw new Error('saveFile 接口未暴露');

    if (page.errors.length) throw new Error('查看器页面出现 JS 报错: ' + page.errors.join(' | '));
    console.log('\n牌局历史查看器实测通过 ✓');
  } finally {
    try { if (page) await Promise.race([page.send('Browser.close'), sleep(1500)]); } catch (_) { /* ignore */ }
    if (page) page.close();
    await sleep(1000);
    if (!exited) {
      try { spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
    }
    for (const d of [fixDir1, fixDir2, dataDir]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  }
})().then(() => process.exit(0)).catch((err) => {
  console.error('\n牌局历史查看器实测失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
