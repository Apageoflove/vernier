'use strict';
// Apply the main process palette as the document root arrives, ahead of deferred boot.
if (typeof process !== 'undefined' && process.argv?.some(a => a.startsWith('--vernier-color='))) {
  const paint = () => {
    if (!document.documentElement) return;
    document.documentElement.dataset.theme = process.argv.includes('--vernier-color=dark') ? 'dark' : 'light';
    observer.disconnect();
  };
  const observer = new MutationObserver(paint);
  observer.observe(document, { childList: true });
  paint();
}
const { contextBridge, ipcRenderer, webUtils } = require('electron');

if (location.protocol === 'file:') {
  // Only the shell's loading page receives this private channel. Never expose it to a web page.
  if (location.pathname.endsWith('/pages/loading.html')) {
    ipcRenderer.on('shell:entry', async (_event, challenge, bytes) => {
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      ipcRenderer.send('shell:entry-digest', challenge, Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join(''));
    });
  }
  contextBridge.exposeInMainWorld('harnessShell', {
    failure: () => ipcRenderer.invoke('shell:failure'),
    status: () => ipcRenderer.invoke('shell:status'),
    retry: () => ipcRenderer.send('shell:retry'),
    openLog: () => ipcRenderer.send('shell:open-log'),
  });
} else {
  const subscribe = (channel, cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, ...args) => cb(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
  contextBridge.exposeInMainWorld('harnessDesktop', {
    isDesktop: true,
    voice: {
      command: (action, arg) => ipcRenderer.invoke('voice:command', action, arg),
      pcm: (id, chunk) => ipcRenderer.send('voice:pcm', id, chunk),
      listen: cb => subscribe('voice:event', cb),
    },
    buildInfo: () => ipcRenderer.invoke('desktop:build-info'),
    ...(process.platform === 'win32' ? { applyUpdate: () => ipcRenderer.invoke('desktop:apply-update') } : {}),
    confirmResearch: input => ipcRenderer.invoke('desktop:confirm-research', input),
    site: (action,arg) => ipcRenderer.invoke('desktop:site',action,arg),
    onSiteState: cb => subscribe('desktop:site-state',cb),
    saveArtifact: (name, bytes) => ipcRenderer.invoke('desktop:save-artifact', name, bytes),
    saveTranscript: (id, text) => ipcRenderer.invoke('desktop:save-transcript', id, text),
    sessionKey: () => ipcRenderer.sendSync('desktop:session-key'),
    connectHost: input => ipcRenderer.invoke('desktop:connect-host', input),
    notify({ title, body, conversationId } = {}) {
      ipcRenderer.send('desktop:notify', {
        title: String(title || ''),
        body: String(body || ''),
        conversationId: typeof conversationId === 'string' ? conversationId : '',
      });
    },
    pickFolder: (initial) => ipcRenderer.invoke('desktop:pick-folder', typeof initial === 'string' ? initial : ''),
    openFolder: (dir) => ipcRenderer.invoke('desktop:open-folder', typeof dir === 'string' ? dir : ''),
    // File.path was removed in Electron 32; dropped and pasted files only expose their local path through webUtils.
    getPathForFile: (file) => { try { return webUtils.getPathForFile(file) || null; } catch { return null; } },
    onOpenConversation: (cb) => subscribe('desktop:open-conversation', (id) => cb(String(id))),
    onNewConversation: (cb) => subscribe('desktop:new-conversation', () => cb()),
  });
}
