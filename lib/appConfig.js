'use strict';

/**
 * 可配置的应用名称（poker.config.json）
 * ------------------------------------------------------------------
 * 页面标题（浏览器标签 / 桌面窗口标题栏）、大厅大标题、大厅副标题、顶栏品牌名、
 * 规则弹窗标题以及桌面应用的对话框标题，都从配置文件读取。
 *
 * 配置文件：poker.config.json（与 server.js / package.json 同级）
 *   - 网页版 / 源码版桌面：项目根目录 poker.config.json
 *   - 打包后的桌面应用：exe 同目录的 poker.config.json 优先（方便直接修改），
 *     其次是打包进 resources/app 里的默认配置
 *   - 也可以用环境变量 POKER_CONFIG 指定任意配置文件路径
 *
 * 字段（都可以省略，省略时使用默认值）：
 *   appName        短名称：牌桌顶栏品牌、规则弹窗标题、桌面应用名/对话框标题
 *   windowTitle    浏览器标签 / 桌面窗口标题栏（默认 "appName · 多人联机"）
 *   lobbyTitle     大厅大标题（默认 appName）
 *   lobbySubtitle  大厅副标题
 *   voice          语音聊天的 ICE 配置（stun / turn / cloudflare，见 lib/voiceIce.js）
 */

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'poker.config.json';

const DEFAULTS = {
  appName: '德州扑克',
  windowTitle: '德州扑克 · 多人联机',
  lobbyTitle: '德州扑克',
  lobbySubtitle: '多人联网对战 · 你的电脑就是服务器',
};

const FIELDS = ['appName', 'windowTitle', 'lobbyTitle', 'lobbySubtitle'];

const PROJECT_ROOT = path.resolve(__dirname, '..');

/** 把任意对象整理为完整配置对象（缺失/空白字段用默认值补齐） */
function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const cfg = {};
  for (const key of FIELDS) {
    const val = typeof src[key] === 'string' ? src[key].trim() : '';
    cfg[key] = val || DEFAULTS[key];
  }
  // 语音 ICE 配置原样保留，由 lib/voiceIce.js 负责规整与校验
  cfg.voice = src.voice && typeof src.voice === 'object' ? src.voice : null;
  return cfg;
}

/** 按优先级列出候选配置文件路径 */
function candidatePaths(opts = {}) {
  const list = [];
  if (opts.configPath) list.push(path.resolve(opts.configPath));
  if (process.env.POKER_CONFIG) list.push(path.resolve(process.env.POKER_CONFIG));
  if (opts.baseDir) list.push(path.join(opts.baseDir, FILE_NAME));
  list.push(path.join(PROJECT_ROOT, FILE_NAME));
  // 去重
  return list.filter((p, i) => list.indexOf(p) === i);
}

/**
 * 读取配置文件（第一个存在且格式合法的候选文件生效）。
 * 文件不存在或解析失败时回退到默认配置，并通过 source / error 告知调用方。
 * @returns {{appName:string, windowTitle:string, lobbyTitle:string, lobbySubtitle:string, source:string|null, error?:string}}
 */
function loadAppConfig(opts = {}) {
  let firstError = '';
  for (const p of candidatePaths(opts)) {
    let text;
    try {
      if (!fs.existsSync(p)) continue;
      text = fs.readFileSync(p, 'utf8');
    } catch (err) {
      if (!firstError) firstError = p + ': ' + err.message;
      continue;
    }
    try {
      // 兼容记事本保存时带上的 UTF-8 BOM
      const raw = JSON.parse(text.replace(/^\uFEFF/, ''));
      const cfg = normalizeConfig(raw);
      cfg.source = p;
      if (firstError) cfg.error = firstError;
      return cfg;
    } catch (err) {
      if (!firstError) firstError = p + ': JSON 解析失败（' + err.message + '）';
      // 格式错误时继续尝试下一个候选文件
    }
  }
  const cfg = normalizeConfig(null);
  cfg.source = null;
  if (firstError) cfg.error = firstError;
  return cfg;
}

/** 传给前端的精简结构（/api/info 的 app 字段） */
function publicAppConfig(cfg) {
  const c = normalizeConfig(cfg);
  return {
    name: c.appName,
    windowTitle: c.windowTitle,
    lobbyTitle: c.lobbyTitle,
    lobbySubtitle: c.lobbySubtitle,
  };
}

module.exports = { FILE_NAME, DEFAULTS, FIELDS, normalizeConfig, loadAppConfig, publicAppConfig };
