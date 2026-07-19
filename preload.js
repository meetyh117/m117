const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  unlockWorkspace(password) {
    return ipcRenderer.invoke('unlock-workspace', password);
  },
  isWorkspaceUnlocked() {
    return ipcRenderer.invoke('is-workspace-unlocked');
  },
  getEmbedDefaults() {
    return ipcRenderer.invoke('get-embed-defaults');
  },
  startEmbeddedApp(exePath, cliArgs) {
    return ipcRenderer.invoke('start-embedded-app', { exePath, cliArgs });
  },
  setEmbedSlotBounds(bounds) {
    ipcRenderer.send('embed-slot-bounds', bounds);
  },
  onEmbedState(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('embed-state', listener);
    return () => ipcRenderer.removeListener('embed-state', listener);
  },
  onEmbedPairVisibility(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('embed-pair-visibility', listener);
    return () => ipcRenderer.removeListener('embed-pair-visibility', listener);
  },
  setContentProtection(enabled) {
    return ipcRenderer.invoke('set-content-protection', enabled);
  },
  getContentProtection() {
    return ipcRenderer.invoke('get-content-protection');
  }
});
