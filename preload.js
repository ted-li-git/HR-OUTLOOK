'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hrOutlook', {
  getState: () => ipcRenderer.invoke('app:state'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  sync: (hours) => ipcRenderer.invoke('sync:run', hours),
  loginSession: (key) => ipcRenderer.invoke('session:login', key),
  logoutSession: (key) => ipcRenderer.invoke('session:logout', key),
  sessionStatus: () => ipcRenderer.invoke('session:status'),
  openRunLog: () => ipcRenderer.invoke('debug:open-log'),
  deleteItem: (id) => ipcRenderer.invoke('items:delete', id),
  setFavorite: (id, favorite) => ipcRenderer.invoke('items:favorite', { id, favorite }),
  batchFavorite: (ids, favorite) => ipcRenderer.invoke('items:batch-favorite', { ids, favorite }),
  batchDelete: (ids) => ipcRenderer.invoke('items:batch-delete', ids),
  setTags: (id, tags) => ipcRenderer.invoke('items:tags', { id, tags }),
  addTags: (ids, tags) => ipcRenderer.invoke('items:add-tags', { ids, tags }),
  setExcluded: (ids, excluded) => ipcRenderer.invoke('items:exclude', { ids, excluded }),
  createTag: (name) => ipcRenderer.invoke('tags:create', name),
  renameTag: (oldName, newName) => ipcRenderer.invoke('tags:rename', { oldName, newName }),
  removeTag: (name) => ipcRenderer.invoke('tags:remove', name),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  savePlatform: (platform) => ipcRenderer.invoke('platforms:save', platform),
  removePlatform: (id) => ipcRenderer.invoke('platforms:remove', id),
  saveKeywords: (config) => ipcRenderer.invoke('keywords:save', config),
  reloadKeywords: () => ipcRenderer.invoke('keywords:reload'),
  openKeywordFile: () => ipcRenderer.invoke('keywords:open'),
  clearLogs: () => ipcRenderer.invoke('logs:clear'),
  clearAll: () => ipcRenderer.invoke('data:clear'),
  openLink: (url) => ipcRenderer.invoke('shell:open', url),
  onState: (callback) => {
    ipcRenderer.on('state:changed', (_event, state) => callback(state));
  }
});
