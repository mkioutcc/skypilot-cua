import electron = require('electron');

electron.contextBridge.exposeInMainWorld('sky', {
  send: (message: unknown) => electron.ipcRenderer.send('sky', message),
  audio: (samples: Float32Array, id: number) => electron.ipcRenderer.send('audio', samples, id),
  ask: (message: unknown) => electron.ipcRenderer.invoke('ask', message),
  on: (handle: (message: unknown) => void) => { electron.ipcRenderer.on('sky', (_event, message: unknown) => handle(message)); },
});
