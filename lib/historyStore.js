'use strict';

/**
 * 牌局历史文件存储：每个场次一个 JSONL 文件，每行是一手完整记录。
 * 服务端写盘/查询与「牌局历史」查看器共用这一套读取逻辑。
 */

const fs = require('fs');
const path = require('path');

const SESSION_RE = /^[A-Za-z0-9_-]{3,80}$/;

/**
 * @param {string} historyDir 历史记录目录
 */
function createHistoryStore(historyDir) {
  const dir = path.resolve(historyDir);

  function ensureDir() {
    try { fs.mkdirSync(dir, { recursive: true }); return true; } catch (_) { return false; }
  }

  function recordPath(sessionId) {
    const sid = String(sessionId || '');
    if (!SESSION_RE.test(sid)) return null;
    const file = path.join(dir, sid + '.jsonl');
    if (!file.startsWith(dir + path.sep)) return null;
    return file;
  }

  function parseLines(text) {
    const records = [];
    for (const line of String(text || '').split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec && typeof rec === 'object') records.push(rec);
      } catch (_) { /* 跳过损坏行 */ }
    }
    return records;
  }

  function readRecords(sessionId) {
    const file = recordPath(sessionId);
    if (!file) return [];
    try {
      return parseLines(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      return [];
    }
  }

  /** 读取目录下所有场次的全部手牌记录（徽章统计/汇总用；损坏文件与损坏行自动跳过） */
  function readAllRecords() {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch (_) { return []; }
    const out = [];
    for (const f of files) {
      try {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        out.push(...parseLines(fs.readFileSync(full, 'utf8')));
      } catch (_) { /* 跳过损坏或不可读文件 */ }
    }
    return out;
  }

  /**
   * 列出记录目录下的场次（按开始时间倒序）。
   * @param {number} [limit] 最多返回多少场，默认 100；传 0 或负数表示不限制
   */
  function listSessions(limit = 100) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch (_) { return []; }
    const sessions = [];
    for (const f of files) {
      try {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        const records = parseLines(fs.readFileSync(full, 'utf8'));
        if (!records.length) continue;
        const first = records[0];
        sessions.push({
          sessionId: first.sessionId || f.replace(/\.jsonl$/, ''),
          roomId: first.roomId || '????',
          startedAt: first.startedAt || st.mtimeMs,
          hands: records.length,
          mtime: st.mtimeMs,
        });
      } catch (_) { /* 跳过损坏或不可读文件 */ }
    }
    sessions.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    return limit > 0 ? sessions.slice(0, limit) : sessions;
  }

  /**
   * 追加一手记录（异步写盘，不阻塞牌局）。
   * @param {object} rec 手牌记录
   * @param {(err: Error|null) => void} [cb]
   */
  function appendRecord(rec, cb) {
    try {
      const file = recordPath(rec && rec.sessionId);
      if (!file) {
        if (cb) cb(new Error('invalid sessionId'));
        return;
      }
      fs.appendFile(file, JSON.stringify(rec) + '\n', (err) => { if (cb) cb(err || null); });
    } catch (err) {
      if (cb) cb(err);
    }
  }

  return {
    dir,
    ensureDir,
    recordPath,
    readRecords,
    readAllRecords,
    listSessions,
    appendRecord,
  };
}

module.exports = { createHistoryStore, SESSION_RE };
