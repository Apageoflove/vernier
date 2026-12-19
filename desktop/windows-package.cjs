'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// electron-builder's portable target has no NSIS include hook. Give both
// targets their own copy of the pinned templates without editing node_modules.
module.exports = function useWindowsExtraction() {
  const nsis = require('app-builder-lib/out/targets/nsis/nsisUtil');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'trutina-nsis-'));
  process.once('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.cpSync(nsis.nsisTemplatesDir, scratch, { recursive: true });

  const replace = (file, marker, text) => {
    const target = path.join(scratch, file);
    const template = fs.readFileSync(target, 'utf8');
    if (template.split(marker).length !== 2) throw new Error(`Unexpected NSIS template: ${file}`);
    fs.writeFileSync(target, template.replace(marker, () => text));
  };
  replace('include/extractAppPackage.nsh', '!macro extractUsing7za FILE',
    '!macro TrutinaStockExtractUsing7za FILE');
  fs.appendFileSync(path.join(scratch, 'include/extractAppPackage.nsh'),
    `\n${fs.readFileSync(path.join(__dirname, 'windows-extract.nsh'), 'utf8')}`);
  fs.copyFileSync(path.join(__dirname, 'windows-path.nsh'), path.join(scratch, 'include/windows-path.nsh'));
  replace('portable.nsi', '!include "extractAppPackage.nsh"',
    '!define TRUTINA_PORTABLE\n!include "windows-path.nsh"\n!include "extractAppPackage.nsh"');
  replace('portable.nsi', 'RMDir /r $INSTDIR\nSectionEnd',
    '!insertmacro TrutinaRemoveTree "$INSTDIR"\nSectionEnd');
  // Check the whole archive before the stock installer removes any previous version.
  replace('include/extractAppPackage.nsh', '  !insertmacro custom_files_post_decompression',
    '  !ifdef TRUTINA_PORTABLE\n    !insertmacro custom_files_post_decompression\n  !endif');
  replace('installSection.nsh', '!insertmacro uninstallOldVersion SHELL_CONTEXT',
    '!insertmacro extractEmbeddedAppPackage\n\n!insertmacro uninstallOldVersion SHELL_CONTEXT');
  replace('include/installer.nsh', '!insertmacro extractEmbeddedAppPackage',
    '!insertmacro TrutinaCopyStagedApplication\n      !insertmacro custom_files_post_decompression');
  nsis.nsisTemplatesDir = scratch;
};
