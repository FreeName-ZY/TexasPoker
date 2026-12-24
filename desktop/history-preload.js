'use strict';

/**
 * 牌局历史查看器的预加载脚本：只向页面暴露读取记录/导出所需的最小接口。
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('pokerHistory', {
  list: () => ipcRenderer.invoke('hist:list'),
  session: (sessionId) => ipcRenderer.invoke('hist:session', sessionId),
  stats: (opts) => ipcRenderer.invoke('hist:stats', opts),
  chooseDir: () => ipcRenderer.invoke('hist:chooseDir'),
  addDir: (dirPath) => ipcRenderer.invoke('hist:addDir', dirPath),
  removeDir: (dirPath) => ipcRenderer.invoke('hist:removeDir', dirPath),
  openDir: (dirPath) => ipcRenderer.invoke('hist:openDir', dirPath),
  saveFile: (defaultName, content, kind) => ipcRenderer.invoke('hist:save', defaultName, content, kind),
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ''; } catch (_) { return ''; }
  },
});
