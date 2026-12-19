!include "${__FILEDIR__}\windows-path.nsh"

!define LEGACY_INSTALL_GUID "c7865fee-5ec5-5677-8cd1-a33555e825b8"

!ifndef BUILD_UNINSTALLER
!macro customHeader
  Function VerifySeparateInstallDirectory
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    GetFullPathName $R0 "$INSTDIR"

    ; Portable legacy installs may have no registry entry. Reject paths inside them too.
    StrCpy $R2 "$R0"
    legacy_parent_check:
    IfFileExists "$R2\zhiheng-harness.exe" legacy_install_conflict
    ${GetParent} "$R2" $R3
    StrCmp "$R3" "" legacy_registry_check
    StrCmp "$R3" "$R2" legacy_registry_check
    StrCpy $R2 "$R3"
    Goto legacy_parent_check

    legacy_registry_check:
    ReadRegStr $R1 HKCU "Software\${LEGACY_INSTALL_GUID}" "InstallLocation"
    StrCmp $R1 "" 0 legacy_compare
    ReadRegStr $R1 HKLM "Software\${LEGACY_INSTALL_GUID}" "InstallLocation"
    StrCmp $R1 "" legacy_install_done

    legacy_compare:
    ; Compare complete path components in both directions. Old and new uninstallers remove child directories.
    GetFullPathName $R1 "$R1"
    StrCpy $R2 "$R0" 1 -1
    StrCmp "$R2" "\" +2
    StrCpy $R0 "$R0\"
    StrCpy $R2 "$R1" 1 -1
    StrCmp "$R2" "\" +2
    StrCpy $R1 "$R1\"
    StrLen $R2 "$R1"
    StrCpy $R3 "$R0" $R2
    StrCmp "$R3" "$R1" legacy_install_conflict
    StrLen $R2 "$R0"
    StrCpy $R3 "$R1" $R2
    StrCmp "$R3" "$R0" legacy_install_conflict legacy_install_done

    legacy_install_conflict:
    MessageBox MB_OK|MB_ICONSTOP "Choose a separate directory for Trutina. The selected path overlaps a legacy desktop installation." /SD IDOK
    SetErrorLevel 1
    Quit

    legacy_install_done:
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  FunctionEnd

  Function CheckSelectedInstallDirectory
    Push $INSTDIR
    ${StrContains} $0 "${APP_FILENAME}" $INSTDIR
    ${If} $0 == ""
      StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
    ${EndIf}
    Call VerifySeparateInstallDirectory
    Pop $INSTDIR
    Abort ; Validation only. Skip this custom page and continue to the install page.
  FunctionEnd
!macroend

!macro customInit
  ; Check explicit targets on either installer path. Silent installs skip directory pages.
  !insertmacro GetDParameter $R2
  ${If} ${Silent}
  ${OrIf} $R2 != ""
    Call VerifySeparateInstallDirectory
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  ; Validate the directory entered by the user before electron-builder appends the product folder.
  Page custom CheckSelectedInstallDirectory
!macroend
!endif

; Preserve current and legacy adjacent data through uninstall and same-identity upgrades.
!macro customRemoveFiles
  ; The uninstaller starts with $INSTDIR as its working directory.
  SetOutPath "$TEMP"
  ClearErrors
  FindFirst $R0 $R1 "$INSTDIR\*.*"
  zh_remove_loop:
    StrCmp $R1 "" zh_remove_done
    StrCmp $R1 "." zh_remove_next
    StrCmp $R1 ".." zh_remove_next
    StrCmp $R1 "data" zh_remove_next
    StrCmp $R1 "trutina-data" zh_remove_next
    IfFileExists "$INSTDIR\$R1\*.*" 0 zh_remove_file
      !insertmacro TrutinaRemoveTree "$INSTDIR\$R1"
      Goto zh_remove_result
    zh_remove_file:
      Delete "$INSTDIR\$R1"
  zh_remove_result:
    IfErrors zh_remove_failed
  zh_remove_next:
    ClearErrors
    FindNext $R0 $R1
    IfErrors zh_remove_done zh_remove_loop
  zh_remove_failed:
    FindClose $R0
    MessageBox MB_OK|MB_ICONSTOP "Trutina could not remove $R1. Close programs using this installation and try again." /SD IDOK
    SetErrorLevel 1
    Quit
  zh_remove_done:
    FindClose $R0
  ; Removes the install dir only when both data directories are absent.
  RMDir "$INSTDIR"
!macroend
