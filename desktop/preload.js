'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// Keep the bridge narrow. Each handler in main also checks the calling window.
const invoke = name => (...args) => ipcRenderer.invoke('grid:' + name, ...args);
contextBridge.exposeInMainWorld('grid', {
  open: invoke('open'),
  directory: invoke('directory'),
  output: invoke('output'),
  write: invoke('write'),
  cancel: invoke('cancel'),
  collect: invoke('collect'),
  apply: invoke('apply'),
  locks: invoke('locks'),
  closeLocks: invoke('closeLocks'),
  select: invoke('select'),
  onSources: handler => {
    ipcRenderer.on('grid:sources', (_event, sources) => handler(sources));
  }
});
