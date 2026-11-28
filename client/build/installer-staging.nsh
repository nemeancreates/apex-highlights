; ================================
; Peakabu STAGING NSIS customization (electron-builder.staging.js).
; Mirrors installer.nsh but only ever touches staging's own protocol,
; buffer folder, log and app data — never the real Peak-Abu install.
; ================================

!macro customInstall
  WriteRegStr HKCU "Software\Classes\peakabu-staging" "" "URL:Peakabu Staging Session"
  WriteRegStr HKCU "Software\Classes\peakabu-staging" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\peakabu-staging\shell" "" ""
  WriteRegStr HKCU "Software\Classes\peakabu-staging\shell\open" "" ""
  WriteRegStr HKCU "Software\Classes\peakabu-staging\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    RMDir /r "$TEMP\peakabu-staging-buffer"
    Delete "$TEMP\peakabu-staging-ffmpeg.log"
    RMDir /r "$APPDATA\Peakabu Staging"
    RMDir /r "$LOCALAPPDATA\Peakabu Staging"
    DeleteRegKey HKCU "Software\Classes\peakabu-staging"
    DeleteRegKey /ifempty HKCR "peakabu-staging"
  ${endIf}
!macroend
