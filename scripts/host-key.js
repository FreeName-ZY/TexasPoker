'use strict';

/**
 * 在「房主本人的电脑」上启用房主模式：
 * 在桌面应用的用户数据目录（%APPDATA%\TexasPoker）写入 host.key。
 * 打包后的 德州扑克.exe 只有检测到本机存在 host.key 才允许创建房间、开启公网通道、审核账号；
 * 把 exe 拷贝到别人的电脑上时不会带有这个文件，对方的应用只能作为加入端使用。
 *
 * 用法：npm run host-key
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function userDataDir() {
  if (process.env.POKER_USERDATA_DIR) return process.env.POKER_USERDATA_DIR;
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'TexasPoker');
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'TexasPoker');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'TexasPoker');
}

const dir = userDataDir();
const file = path.join(dir, 'host.key');
try {
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, crypto.randomBytes(24).toString('hex') + '\n', { mode: 0o600 });
  }
  console.log('房主模式已启用：', file);
  console.log('本机的桌面应用可以创建房间、开启公网联机、审核账号；其他人电脑上的应用没有该文件，只能加入。');
  console.log('数据目录（牌局历史/账号）：', dir);
} catch (err) {
  console.error('写入 host.key 失败：', err.message);
  process.exit(1);
}
