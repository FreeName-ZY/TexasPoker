'use strict';

/**
 * 账号存储：申请（注册）→ 房主审核 → 登录。
 * 账号文件为 <dataDir>/accounts.json；密码使用 scrypt + 随机盐哈希保存，不存明文。
 * 登录会话令牌只保存在内存中（服务端重启后需要重新登录）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{2,16}$/;
const PASSWORD_MIN = 4;
const PASSWORD_MAX = 32;
const NAME_MAX = 12;

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

function cleanName(name, fallback) {
  let s = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f<>]/g, '').trim();
  s = Array.from(s).slice(0, NAME_MAX).join('');
  return s || fallback;
}

function publicAccount(acc) {
  if (!acc) return null;
  return {
    id: acc.id,
    username: acc.username,
    name: acc.name,
    status: acc.status,
    createdAt: acc.createdAt,
    reviewedAt: acc.reviewedAt || null,
  };
}

function createAccountStore(file) {
  const filePath = path.resolve(file);
  let data = { v: 1, accounts: [] };
  const sessions = new Map(); // token -> accountId

  function load() {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.accounts)) {
        data = { v: 1, accounts: parsed.accounts.filter((a) => a && a.username) };
      }
    } catch (_) { /* 文件不存在或损坏：从空账号库开始 */ }
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
      return true;
    } catch (err) {
      console.error('[accounts] 写入失败:', err && err.message ? err.message : err);
      return false;
    }
  }

  load();

  function list() {
    return data.accounts
      .slice()
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map(publicAccount);
  }

  function findRawById(id) {
    return data.accounts.find((a) => a.id === id) || null;
  }

  function findRawByUsername(username) {
    return data.accounts.find((a) => a.username === username) || null;
  }

  function validateUsername(raw) {
    const username = String(raw == null ? '' : raw).trim();
    if (!USERNAME_RE.test(username)) return { error: '账号需为 2–16 位字母、数字、下划线或中文' };
    return { username };
  }

  function validatePassword(raw) {
    const password = String(raw == null ? '' : raw);
    if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
      return { error: '密码长度需为 ' + PASSWORD_MIN + '–' + PASSWORD_MAX + ' 位' };
    }
    if (/[\u0000-\u001f]/.test(password)) return { error: '密码包含不可用字符' };
    return { password };
  }

  /**
   * 提交账号申请。
   * @param {{username:string,password:string,name?:string}} input
   * @param {{autoApprove?:boolean}} [opts] 房主本机申请时自动通过
   * @returns {{ok:true, account:object, autoApproved:boolean}|{error:string}}
   */
  function register(input, opts = {}) {
    const u = validateUsername(input && input.username);
    if (u.error) return { error: u.error };
    const p = validatePassword(input && input.password);
    if (p.error) return { error: p.error };

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(p.password, salt);
    const now = Date.now();
    const name = cleanName(input && input.name, u.username);
    const autoApprove = !!opts.autoApprove;
    const status = autoApprove ? 'approved' : 'pending';

    const existing = findRawByUsername(u.username);
    if (existing) {
      if (existing.status === 'approved') return { error: '账号已存在，请直接登录' };
      if (existing.status === 'pending') return { error: '该账号已提交申请，请等待房主审核通过' };
      // 被拒绝过的申请允许修改资料后重新提交
      existing.name = name;
      existing.salt = salt;
      existing.hash = hash;
      existing.status = status;
      existing.createdAt = now;
      existing.reviewedAt = autoApprove ? now : null;
      save();
      return { ok: true, account: publicAccount(existing), autoApproved: autoApprove };
    }

    const acc = {
      id: crypto.randomUUID(),
      username: u.username,
      name,
      salt,
      hash,
      status,
      createdAt: now,
      reviewedAt: autoApprove ? now : null,
    };
    data.accounts.push(acc);
    save();
    return { ok: true, account: publicAccount(acc), autoApproved: autoApprove };
  }

  /**
   * 校验账号密码并签发登录令牌。
   * @returns {{ok:true, token:string, account:object}|{error:string}}
   */
  function login(input) {
    const username = String((input && input.username) || '').trim();
    const password = String((input && input.password) || '');
    if (!username || !password) return { error: '请输入账号和密码' };
    const acc = findRawByUsername(username);
    const fail = { error: '账号或密码错误' };
    if (!acc) return fail;
    let ok = false;
    try {
      const got = Buffer.from(hashPassword(password, acc.salt), 'hex');
      const want = Buffer.from(acc.hash, 'hex');
      ok = got.length === want.length && crypto.timingSafeEqual(got, want);
    } catch (_) { ok = false; }
    if (!ok) return fail;
    if (acc.status === 'pending') return { error: '账号申请尚未通过房主审核，请等待房主通过' };
    if (acc.status === 'rejected') return { error: '账号申请未通过，可修改资料后重新申请' };
    if (acc.status !== 'approved') return { error: '账号不可用，请联系房主' };
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, acc.id);
    return { ok: true, token, account: publicAccount(acc) };
  }

  /** 房主审核：approve / reject */
  function review(id, action) {
    const acc = findRawById(id);
    if (!acc) return { error: '账号申请不存在' };
    if (action !== 'approve' && action !== 'reject') return { error: '审核操作无效' };
    if (action === 'approve') {
      acc.status = 'approved';
      acc.reviewedAt = Date.now();
    } else {
      acc.status = 'rejected';
      acc.reviewedAt = Date.now();
      // 被拒绝后原有登录令牌立即失效
      for (const [tok, aid] of sessions) if (aid === acc.id) sessions.delete(tok);
    }
    save();
    return { ok: true, account: publicAccount(acc) };
  }

  function resolveToken(token) {
    const accId = sessions.get(String(token || ''));
    if (!accId) return null;
    const acc = findRawById(accId);
    if (!acc || acc.status !== 'approved') {
      sessions.delete(String(token || ''));
      return null;
    }
    return publicAccount(acc);
  }

  function revokeToken(token) {
    sessions.delete(String(token || ''));
  }

  function resolveAccountById(id) {
    const acc = findRawById(String(id || ''));
    if (!acc || acc.status !== 'approved') return null;
    return publicAccount(acc);
  }

  function count() { return data.accounts.length; }

  return {
    filePath,
    list,
    register,
    login,
    review,
    resolveToken,
    resolveAccountById,
    revokeToken,
    count,
  };
}

module.exports = { createAccountStore, USERNAME_RE, PASSWORD_MIN, PASSWORD_MAX, publicAccount };
