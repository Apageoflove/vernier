'use strict';
/* Which tray artwork to use. Monochrome glyphs: a light glyph on dark taskbars/panels, a dark glyph on light
 * ones; macOS gets a template image that the menu bar recolors itself. Pure so it can be tested off Electron. */
const path = require('node:path');

const TRAY_DIR = path.join(__dirname, 'assets', 'tray');

/**
 * @param {string} platform process.platform
 * @param {boolean} darkSurface whether the taskbar / panel behind the icon is dark
 * @returns {{ base: string, hidpi: string | null, size: number, template: boolean }}
 */
function trayIconFiles(platform, darkSurface) {
  if (platform === 'darwin') {
    return { base: path.join(TRAY_DIR, 'trayTemplate.png'), hidpi: path.join(TRAY_DIR, 'trayTemplate@2x.png'), size: 16, template: true };
  }
  const tone = darkSurface ? 'dark' : 'light';
  if (platform === 'win32') {
    return { base: path.join(TRAY_DIR, `tray-${tone}-16.png`), hidpi: path.join(TRAY_DIR, `tray-${tone}-32.png`), size: 16, template: false };
  }
  // Most Linux panels (GNOME top bar, KDE default) are dark, and AppIndicator does not report the panel color.
  return { base: path.join(TRAY_DIR, 'tray-dark-22.png'), hidpi: null, size: 22, template: false };
}

/**
 * Windows reports the taskbar theme separately from the app theme: shouldUseDarkColorsForSystemIntegratedUI
 * covers the default "light apps, dark taskbar" setup. Falls back to the app theme where it does not exist.
 */
function taskbarIsDark(nativeTheme) {
  if (!nativeTheme) return true;
  if (typeof nativeTheme.shouldUseDarkColorsForSystemIntegratedUI === 'boolean') return nativeTheme.shouldUseDarkColorsForSystemIntegratedUI;
  return !!nativeTheme.shouldUseDarkColors;
}

/** Build the Electron image; falls back to the app icon when the tray files are missing (e.g. an old build dir). */
function trayImage(nativeImage, nativeTheme, platform, fallbackIcon, fs = require('node:fs')) {
  const files = trayIconFiles(platform, taskbarIsDark(nativeTheme));
  if (!fs.existsSync(files.base)) {
    return nativeImage.createFromPath(fallbackIcon).resize({ width: files.size, height: files.size, quality: 'best' });
  }
  const image = nativeImage.createFromPath(files.base);
  if (files.hidpi && fs.existsSync(files.hidpi)) image.addRepresentation({ scaleFactor: 2, buffer: fs.readFileSync(files.hidpi) });
  if (files.template) image.setTemplateImage(true);
  return image;
}

module.exports = { trayIconFiles, taskbarIsDark, trayImage, TRAY_DIR };
