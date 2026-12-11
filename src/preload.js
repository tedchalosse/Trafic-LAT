'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  state: () => ipcRenderer.invoke('state'),
  models: () => ipcRenderer.invoke('models'),
  rescan: () => ipcRenderer.invoke('rescan'),
  browse: () => ipcRenderer.invoke('browse'),
  save: (s) => ipcRenderer.invoke('save', s),
  run: (on) => ipcRenderer.invoke('run', on),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  onUpdate: (cb) => ipcRenderer.on('update', (_e, s) => cb(s))
});
