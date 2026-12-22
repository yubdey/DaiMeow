const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petMenuAPI', {
  onOpen: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('pet-menu:open', listener);
    return () => ipcRenderer.removeListener('pet-menu:open', listener);
  },
  notifyReady: (requestId) => {
    ipcRenderer.send('pet-menu:ready', { requestId });
  },
  invokeCommand: (command, payload) => {
    return ipcRenderer.invoke('pet-menu:command', { command, payload });
  },
  closeMenu: () => {
    ipcRenderer.send('pet-menu:close');
  },
});
