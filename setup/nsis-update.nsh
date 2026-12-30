!macro customInit
  # Older EterX clients already pass --updated and --force-run, but omit /S.
  # Make their next update silent too. Ordinary first-time installs keep the
  # assisted setup UI, and NSIS still handles installation scope and elevation.
  ${if} ${isUpdated}
    SetSilent silent
    # The installer must not keep its own working directory open in EterX.
    SetOutPath "$TEMP"
  ${endIf}
!macroend

# Avoid starting several PowerShell and CIM queries for an app which has
# already exited. Keep the stock scope-aware check on a match, a plugin
# error, and every interactive install or uninstall.
!macro customCheckAppRunning
  ${If} ${isUpdated}
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${nsProcess::Unload}
    StrCmp $R0 603 eterxAppClosed # nsProcess process not found
  ${EndIf}
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  eterxAppClosed:
!macroend

# Older uninstallers move every file to the system temp directory. A busy
# file or a different volume can abort that operation on every retry. Keep
# the recovery here so already-shipped clients benefit on their next update.
!macro customHeader
  # electron-builder omits these when customCheckAppRunning is defined.
  !include "getProcessInfo.nsh"
  Var pid
  !ifndef BUILD_UNINSTALLER
    Var eterxPrevious
    Var eterxPreviousName
    Var eterxPreviousVersion

    Function RestoreEterxInstall
      ${If} $eterxPrevious != ""
        SetOutPath "$TEMP"
        # Never merge two versions or delete the only working installation.
        ${If} ${FileExists} "$INSTDIR\*.*"
          ClearErrors
          Rename "$INSTDIR" "$eterxPrevious.partial"
          IfErrors restoreDone
        ${EndIf}
        ClearErrors
        Rename "$eterxPrevious" "$INSTDIR"
        IfErrors restoreDone
        WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayName "$eterxPreviousName"
        WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayVersion "$eterxPreviousVersion"
        StrCpy $eterxPrevious ""
      ${EndIf}
      restoreDone:
    FunctionEnd

    Function .onInstFailed
      Call RestoreEterxInstall
    FunctionEnd
  !endif
!macroend

!macro customUnInstallCheck
  # $R0 is the old uninstaller exit code in electron-builder's
  # handleUninstallResult. Preserve normal setup and first-install behavior.
  ${If} ${Errors}
    # ExecWait could not launch either copy. Its exit-code register can
    # still contain zero. Never install an update over that live directory.
    ${If} ${isUpdated}
      Goto updateBlocked
    ${EndIf}
    ClearErrors
    Return
  ${EndIf}
  ${If} $R0 != 0
    ${If} ${isUpdated}
      # Do not bypass cancellation, an elevation failure or another scope.
      StrCmp $R0 2 0 updateBlocked
      ${If} $installMode == "all"
      ${AndIf} $hasPerUserInstallation == "1"
        Goto updateBlocked
      ${EndIf}
      ReadRegStr $R1 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $R1 == "$INSTDIR"
      ${AndIf} $INSTDIR != "$LOCALAPPDATA\EterX"
      ${AndIfNot} ${FileExists} "$INSTDIR\data\settings\*.*"
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${AndIf} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
      ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
      ${AndIf} ${FileExists} "$INSTDIR\resources\runtime\dependencies.asar"
        ReadRegStr $eterxPreviousName SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayName
        ReadRegStr $eterxPreviousVersion SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayVersion
        StrCmp $eterxPreviousVersion "" updateBlocked
        SetOutPath "$TEMP"
        ${GetParent} "$INSTDIR" $R2
        ClearErrors
        GetTempFileName $R3 "$R2"
        IfErrors updateBlocked
        Delete "$R3"
        IfErrors updateBlocked
        # A same-volume rename either moves the whole application or leaves
        # it intact. Never extract over files from the failed uninstall.
        StrCpy $R4 0
        retryMove:
        ClearErrors
        Rename "$INSTDIR" "$R3"
        ${If} ${Errors}
          IntOp $R4 $R4 + 1
          ${If} $R4 >= 4
            Goto updateBlocked
          ${EndIf}
          Sleep 250
          Goto retryMove
        ${EndIf}
        StrCpy $eterxPrevious "$R3"
        Return
      ${EndIf}
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed) $R0" /SD IDOK
    ${EndIf}
    updateBlocked:
    SetErrorLevel 2
    Quit
  ${EndIf}
  ClearErrors
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
  ${If} $eterxPrevious != ""
    # The executable and NSIS package carry the same major/minor/patch.
    # Ignore the optional fourth (CI build) field.
    ClearErrors
    GetDLLVersion "$appExe" $R0 $R1
    IfErrors incompleteUpdate
    GetDLLVersion "$EXEPATH" $R2 $R3
    IfErrors incompleteUpdate
    IntOp $R1 $R1 >> 16
    IntOp $R3 $R3 >> 16
    ${If} $R0 != $R2
    ${OrIf} $R1 != $R3
    ${OrIfNot} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    ${OrIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
    ${OrIfNot} ${FileExists} "$INSTDIR\resources\runtime\dependencies.asar"
      incompleteUpdate:
      Call RestoreEterxInstall
      SetErrorLevel 2
      Quit
    ${EndIf}
    RMDir /r "$eterxPrevious"
    StrCpy $eterxPrevious ""
    ClearErrors
  ${EndIf}
!macroend
