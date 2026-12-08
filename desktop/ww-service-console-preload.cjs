const { contextBridge, ipcRenderer } = require("electron");

const CHANNELS = Object.freeze({
  getState: "ww-service-console:get-state",
  update: "ww-service-console:update",
});

contextBridge.exposeInMainWorld("wwServiceConsole", Object.freeze({
  getState: () => ipcRenderer.invoke(CHANNELS.getState),
  onUpdate(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(CHANNELS.update, listener);
    return () => ipcRenderer.removeListener(CHANNELS.update, listener);
  },
}));
