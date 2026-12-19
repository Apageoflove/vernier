'use strict';
/* Show the shell's current startup step and how long it has taken so a slow start never looks like a hang. */
const started = Date.now();
const status = document.getElementById('status');
const elapsed = document.getElementById('elapsed');
const seconds = (ms) => Math.max(0, Math.round(ms / 1000));
async function tick() {
  let info = null;
  try { info = window.harnessShell && await window.harnessShell.status(); } catch { /* the shell is restarting the page */ }
  if (info && typeof info === 'object') {
    status.textContent = `第 ${info.step}/${info.total} 步 ${info.stage}：${info.text}`;
    elapsed.textContent = `已用 ${seconds(info.elapsedMs)} 秒，本步 ${seconds(info.stageMs)} 秒`;
    return;
  }
  if (typeof info === 'string' && info) status.textContent = info;
  elapsed.textContent = `已用 ${seconds(Date.now() - started)} 秒`;
}
void tick();
setInterval(tick, 1000);
