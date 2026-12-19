; NSIS's 7z plug-in and CopyFiles can silently omit files beyond MAX_PATH.
!macro extractUsing7za FILE
  Push $R0
  Push $R1
  Push $R2
  StrCpy $R0 "$SYSDIR\tar.exe"
  IfFileExists "$WINDIR\Sysnative\tar.exe" 0 +2
    StrCpy $R0 "$WINDIR\Sysnative\tar.exe"

  !ifdef TRUTINA_PORTABLE
    StrCpy $R1 "$OUTDIR"
  !else
    StrCpy $R1 "$PLUGINSDIR\7z-out"
    CreateDirectory "$R1"
  !endif
  nsExec::Exec '"$R0" -xf "${FILE}" -C "$R1"'
  Pop $R2
  ${If} $R2 != "0"
    !ifdef TRUTINA_PORTABLE
      SetOutPath "$EXEDIR"
      !insertmacro TrutinaRemoveTree "$INSTDIR"
    !else
      !insertmacro TrutinaRemoveTree "$R1"
    !endif
    MessageBox MB_OK|MB_ICONSTOP "Trutina could not extract its application files (Windows tool result: $R2)." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro TrutinaCopyStagedApplication
  Push $R0
  Push $R2
  StrCpy $R0 "$SYSDIR\robocopy.exe"
  IfFileExists "$WINDIR\Sysnative\robocopy.exe" 0 +2
    StrCpy $R0 "$WINDIR\Sysnative\robocopy.exe"
  nsExec::Exec '"$R0" "$PLUGINSDIR\7z-out" "$OUTDIR" /E /R:4 /W:1 /NFL /NDL /NJH /NJS /NP'
  Pop $R2
  !insertmacro TrutinaRemoveTree "$PLUGINSDIR\7z-out"
  ; Robocopy codes 0 through 7 represent successful copies.
  ${If} $R2 == "error"
  ${OrIf} $R2 == "timeout"
  ${OrIf} $R2 >= 8
    MessageBox MB_OK|MB_ICONSTOP "Trutina could not copy its application files (Windows copy result: $R2)." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  Pop $R2
  Pop $R0
!macroend
