'use strict';
(async () => {
  const shellApi = window.harnessShell;
  const $ = (id) => document.getElementById(id);
  $('retry').addEventListener('click', () => shellApi && shellApi.retry());
  $('open-log').addEventListener('click', () => shellApi && shellApi.openLog());
  const info = shellApi ? await shellApi.failure() : null;
  if (!info) return;
  $('reason').textContent = info.reason;
  $('data-root').textContent = info.dataRoot || '（未确定）';
  $('log-file').textContent = info.logFile || '（无）';
  if (info.log) { $('log').textContent = info.log; $('log').hidden = false; }
})();
