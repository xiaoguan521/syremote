'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('syremote', {
  getConfig: () => ipcRenderer.invoke('syremote:getConfig'),
  saveConfig: (newCfg) => ipcRenderer.invoke('syremote:saveConfig', newCfg),
  getStatus: () => ipcRenderer.invoke('syremote:getStatus'),
  listDevices: () => ipcRenderer.invoke('syremote:listDevices'),
  enroll: (opts) => ipcRenderer.invoke('syremote:enroll', opts),
  disconnect: () => ipcRenderer.invoke('syremote:disconnect'),
  logout: () => ipcRenderer.invoke('syremote:logout'),
  setExitNode: (target, allowLan) => ipcRenderer.invoke('syremote:setExitNode', target, allowLan),
  toggleAdvertiseExitNode: (enabled) => ipcRenderer.invoke('syremote:toggleAdvertiseExitNode', enabled),
  toggleHost: (enabled) => ipcRenderer.invoke('syremote:toggleHost', enabled),
  openDevice: (url, title) => ipcRenderer.invoke('syremote:openDevice', url, title),
  hostHealth: () => ipcRenderer.invoke('syremote:hostHealth'),
  getServiceStatus: () => ipcRenderer.invoke('syremote:getServiceStatus'),
  startService: () => ipcRenderer.invoke('syremote:startService'),
  parseEnrollString: (str) => ipcRenderer.invoke('syremote:parseEnrollString', str),
  copyToClipboard: (text) => ipcRenderer.invoke('syremote:copyToClipboard', text),
  onTriggerRefresh: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('syremote:triggerRefresh', handler);
    return () => ipcRenderer.removeListener('syremote:triggerRefresh', handler);
  },
});
