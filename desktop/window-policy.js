'use strict';
/* What closing the main window does. Pure so it can be unit-tested without Electron. */

/**
 * 'hide' keeps only the tray icon; 'minimize' keeps a taskbar entry. Many Linux desktops (stock GNOME among them)
 * show no tray icon, and a hidden window there could not be brought back, so Linux minimizes unless
 * HARNESS_TRAY_HIDE=1 says a tray is available.
 */
function closeAction({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'linux' && env.HARNESS_TRAY_HIDE !== '1') return 'minimize';
  return 'hide';
}

module.exports = { closeAction };
