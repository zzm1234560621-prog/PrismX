import { ipcRenderer, webFrame } from 'electron';

try {
  const script = ipcRenderer.sendSync('stealth:getTabScript') as string | null;
  if (typeof script === 'string' && script.length > 0) {
    void webFrame.executeJavaScript(script, false);
  }
} catch {
  // Never break page startup if main process is tearing down.
}
