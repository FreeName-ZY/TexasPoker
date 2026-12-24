'use strict';

/**
 * 桌面应用 preload：向页面暴露最小化的桌面桥接接口。
 * - localUrl：本机内嵌服务器地址（用于判断当前页面是本机大厅还是朋友的远程页面）
 * - openRemote(url)：在大厅里粘贴朋友的邀请链接后连接到对方的服务器
 * - goLocal()：从远程页面返回本机大厅
 */

const { contextBridge, ipcRenderer } = require('electron');

let info = { localUrl: '' };
try {
  info = ipcRenderer.sendSync('desktop:info') || info;
} catch (_) { /* ignore */ }

contextBridge.exposeInMainWorld('pokerDesktop', {
  isDesktop: true,
  localUrl: info.localUrl || '',
  openRemote: (url) => ipcRenderer.invoke('desktop:open-remote', url),
  goLocal: () => ipcRenderer.send('desktop:go-local'),
  // 桌面应用：在大厅把牌桌开在独立弹窗（主界面继续留在大厅审核账号申请）
  openRoom: (route) => ipcRenderer.invoke('desktop:open-room', route),
  closeRoom: () => ipcRenderer.send('desktop:close-room'),
});
