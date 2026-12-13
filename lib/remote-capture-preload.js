const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('capture', {
  getSourceId: () => ipcRenderer.invoke('remote:get-capture-source-id'),
  onSignaling: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('remote:signaling-to-capture', listener);
    return () => ipcRenderer.removeListener('remote:signaling-to-capture', listener);
  },
  sendSignaling: (data) => ipcRenderer.send('remote:signaling-from-capture', data),
  sendInput: (data) => ipcRenderer.send('remote:input-event', data),
  notifyClientCount: (count) => ipcRenderer.send('remote:client-count', count),
  log: (...args) => ipcRenderer.send('remote:capture-log', args.join(' '))
});
