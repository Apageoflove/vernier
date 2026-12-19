/* Replace every native <select> in the chat workbench with H.select (select.js), including ones settings and
 * dialogs create later. The strict-mode page (/classic/) does not load this file and keeps native selects. */
(function () {
  'use strict';
  if (!window.H || !H.upgradeAllSelects) return;
  const upgrade = root => {
    try { H.upgradeAllSelects(root); } catch (error) { console.error('select upgrade failed', error); }
  };
  const start = () => {
    upgrade(document);
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === 'SELECT' ? node.parentNode : node.querySelector?.('select')) upgrade(node.tagName === 'SELECT' ? node.parentNode : node);
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
