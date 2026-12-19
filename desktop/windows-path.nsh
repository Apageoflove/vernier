!macro TrutinaRemoveTree DIRECTORY
  Push $R3
  StrCpy $R3 "${DIRECTORY}" 2
  ${If} $R3 == "\\"
    StrCpy $R3 "${DIRECTORY}" "" 2
    RMDir /r "\\?\UNC\$R3"
  ${Else}
    RMDir /r "\\?\${DIRECTORY}"
  ${EndIf}
  Pop $R3
!macroend

