'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('syremote', {
  getConfig: () => ipcRenderer.invoke('syremote:getConfig'),
  getStatus: () => ipcRenderer.invoke('syremote:getStatus'),
  listDevices: () => ipcRenderer.invoke('syremote:listDevices'),
  enroll: (opts) => ipcRenderer.invoke('syremote:enroll', opts),
  openDevice: (url) => ipcRenderer.invoke('syremote:openDevice', url),
  hostHealth: () => ipcRenderer.invoke('syremote:hostHealth'),
});
