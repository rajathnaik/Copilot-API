!include "LogicLib.nsh"
!include "${__FILEDIR__}\cli-path.nsh"

; An installer with a different app ID must not take over a prior app's files.
; $R0 holds the current installer's recorded folder, or empty; $R2 is the result.
!macro MBCheckInstallDirectory
  StrCpy $R2 0
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${OrIf} ${FileExists} "$INSTDIR\Uninstall ${PRODUCT_FILENAME}.exe"
    ${If} $R0 != ""
      GetFullPathName $R0 "$R0\${APP_EXECUTABLE_FILENAME}"
    ${EndIf}
    GetFullPathName $R1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${If} $R0 == ""
    ${OrIf} $R0 != $R1
      StrCpy $R2 1
    ${EndIf}
  ${EndIf}
!macroend

; Replaces electron-builder's default running-app check, which shells out to
; PowerShell/WMI without a timeout and can hang the installer at "Install".
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    !insertmacro MBCheckInstallDirectory
    ${If} $R2 == 1
      MessageBox MB_OK|MB_ICONSTOP "This folder contains a different ModelBridge installation. Use its own uninstaller before reusing this folder, or choose a separate installation folder. Keep your data folder." /SD IDOK
      SetErrorLevel 3
      Quit
    ${EndIf}
  !endif
  nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
  Pop $R0
  ${If} $R0 == 0
    ${IfNot} ${isUpdated}
      ${If} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDCANCEL`
        Quit
      ${EndIf}
    ${EndIf}
    DetailPrint "$(appClosing)"
    StrCpy $R1 0
    ${Do}
      nsProcess::_KillProcess "${APP_EXECUTABLE_FILENAME}"
      Pop $R0
      Sleep 500
      nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
      Pop $R0
      ${If} $R0 != 0
        ${ExitDo}
      ${EndIf}
      IntOp $R1 $R1 + 1
      ${If} $R1 >= 6
        ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDCANCEL`
          Quit
        ${EndIf}
        StrCpy $R1 0
      ${EndIf}
    ${Loop}
  ${EndIf}
  nsProcess::_Unload
!macroend

; ModelBridge installs per user only, so skip the "Only for me / Anyone" page.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!ifndef BUILD_UNINSTALLER
!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "WordFunc.nsh"
!include "${__FILEDIR__}\data-folder.nsh"

Var MBHost
Var MBDialog
Var MBHostRadio
Var MBClientRadio
Var MBStatus
Var MBNext
Var MBReady
Var MBCli
Var MBDescription
Var MBPaths
Var MBOriginalPath
Var MBCandidate
Var MBRoot
Var MBFind
Var MBEntry
Var MBUserCliRoot
Var MBMachineCliRoot

!ifmacrondef ModelBridgeReadDevTunnelEnvironment
  !macro ModelBridgeReadDevTunnelEnvironment
    ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Control\Session Manager\Environment" "Path"
    ReadRegStr $1 HKCU "Environment" "Path"
    ExpandEnvStrings $0 $0
    ExpandEnvStrings $1 $1
    StrCpy $MBPaths "$MBOriginalPath;$0;$1"
    ReadEnvStr $MBUserCliRoot "LOCALAPPDATA"
    ReadEnvStr $MBMachineCliRoot "ProgramW6432"
    ${If} $MBMachineCliRoot == ""
      ReadEnvStr $MBMachineCliRoot "ProgramFiles"
    ${EndIf}
  !macroend
!endif

!ifmacrondef ModelBridgeDetectDevTunnel
  !macro ModelBridgeDetectDevTunnel
    Call MBDetectDevTunnel
  !macroend

  Function MBConsiderCandidate
    ${If} $MBCli != ""
      Return
    ${EndIf}
    System::Call 'shlwapi::PathIsRelative(t "$MBCandidate") i .r0'
    ${If} $0 != 0
      Return
    ${EndIf}
    ${If} ${FileExists} "$MBCandidate"
      StrCpy $MBCli $MBCandidate
    ${EndIf}
  FunctionEnd

  Function MBSearchPackages
    FindFirst $MBFind $MBEntry "$MBRoot\Packages\Microsoft.devtunnel_*"
    ${DoWhile} $MBEntry != ""
      StrCpy $MBCandidate "$MBRoot\Packages\$MBEntry\devtunnel.exe"
      Call MBConsiderCandidate
      FindNext $MBFind $MBEntry
    ${Loop}
    FindClose $MBFind
  FunctionEnd

  ; Consumes $MBPaths one entry at a time. WordFind returns the whole input when
  ; no delimiter remains, so the last entry is handled explicitly; otherwise a
  ; PATH without a trailing ";" loops forever and freezes the wizard.
  Function MBSearchPathList
    ${DoWhile} $MBPaths != ""
      ClearErrors
      ${WordFind} "$MBPaths" ";" "E+1}" $1
      ${If} ${Errors}
      ${OrIf} $1 == $MBPaths
        StrCpy $0 $MBPaths
        StrCpy $MBPaths ""
      ${Else}
        ${WordFind} "$MBPaths" ";" "+1" $0
        StrCpy $MBPaths $1
      ${EndIf}
      ExpandEnvStrings $0 $0
      StrCpy $1 $0 1
      ${If} $1 == '$\"'
        StrCpy $0 $0 -1 1
      ${EndIf}
      ${If} $0 != ""
        StrCpy $MBCandidate "$0\devtunnel.exe"
        Call MBConsiderCandidate
      ${EndIf}
    ${Loop}
  FunctionEnd

  Function MBDetectDevTunnel
    StrCpy $MBReady "0"
    StrCpy $MBCli ""
    StrCpy $MBDescription "Not found. Install Microsoft's CLI separately, then click Recheck."
    !insertmacro ModelBridgeReadDevTunnelEnvironment
    System::Call 'kernel32::SetEnvironmentVariable(t "PATH", t "$MBPaths") i .r0'
    ${If} $0 == 0
      StrCpy $MBDescription "Could not refresh this installer's PATH. Restart the installer after installing the CLI."
      Return
    ${EndIf}
    Call MBSearchPathList
    StrCpy $MBRoot $MBUserCliRoot
    ${If} $MBRoot != ""
      StrCpy $MBCandidate "$MBRoot\Microsoft\WinGet\Links\devtunnel.exe"
      Call MBConsiderCandidate
    ${EndIf}
    StrCpy $MBRoot $MBMachineCliRoot
    ${If} $MBRoot != ""
      StrCpy $MBRoot "$MBRoot\WinGet"
      StrCpy $MBCandidate "$MBRoot\Links\devtunnel.exe"
      Call MBConsiderCandidate
    ${EndIf}
    ${If} $MBCli == ""
      StrCpy $MBRoot $MBUserCliRoot
      ${If} $MBRoot != ""
        StrCpy $MBRoot "$MBRoot\Microsoft\WinGet"
        Call MBSearchPackages
      ${EndIf}
      StrCpy $MBRoot $MBMachineCliRoot
      ${If} $MBRoot != ""
        StrCpy $MBRoot "$MBRoot\WinGet"
        Call MBSearchPackages
      ${EndIf}
    ${EndIf}
    ${If} $MBCli == ""
      Return
    ${EndIf}
    nsExec::ExecToStack /TIMEOUT=10000 '"$MBCli" --help'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      StrCpy $MBDescription "Found but could not run: $MBCli. Repair the CLI using Microsoft's instructions, then Recheck."
      Return
    ${EndIf}
    ${WordFind} "$1" "Dev Tunnels CLI" "E+1}" $0
    ${If} ${Errors}
      StrCpy $MBDescription "Not a valid Dev Tunnels CLI: $MBCli. Check your PATH and Microsoft's instructions."
      Return
    ${EndIf}
    StrCpy $MBReady "1"
    StrCpy $MBDescription "Ready: $MBCli"
  FunctionEnd
!endif

!ifndef MB_DEFAULT_INSTALL_DIR
  !define MB_DEFAULT_INSTALL_DIR "C:\MB\ModelBridge"
!endif

!macro customInit
  !ifmacrodef GetDParameter
    ${If} $perUserInstallationFolder == ""
      !insertmacro GetDParameter $0
      ${If} $0 == ""
        StrCpy $INSTDIR "${MB_DEFAULT_INSTALL_DIR}"
      ${EndIf}
    ${EndIf}
  !endif
  ReadEnvStr $MBOriginalPath "PATH"
  StrCpy $MBHost "1"
  StrCpy $MBReady "0"
  ${If} ${Silent}
    StrCpy $MBHost "0"
  ${EndIf}
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} "$0" "/HOST" $1
  ${IfNot} ${Errors}
    StrCpy $MBHost "1"
    ${If} ${Silent}
      !insertmacro ModelBridgeDetectDevTunnel
      ${If} $MBReady != "1"
        DetailPrint "ModelBridge hosting prerequisite failed: $MBDescription"
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  Page custom MBDataPage MBDataLeave
  Page custom MBPrerequisitePage MBPrerequisiteLeave
!macroend

!macro customInstall
  Call MBApplyDataFolder
  Call MBInstallCliPath
!macroend

Function MBUpdatePrerequisiteStatus
  ${NSD_SetText} $MBStatus "$MBDescription"
  GetDlgItem $MBNext $HWNDPARENT 1
  ${If} $MBHost == "1"
  ${AndIf} $MBReady != "1"
    EnableWindow $MBNext 0
  ${Else}
    EnableWindow $MBNext 1
  ${EndIf}
FunctionEnd

Function MBRoleChanged
  Pop $0
  ${NSD_GetState} $MBHostRadio $MBHost
  Call MBUpdatePrerequisiteStatus
FunctionEnd

Function MBRecheck
  Pop $0
  !insertmacro ModelBridgeDetectDevTunnel
  Call MBUpdatePrerequisiteStatus
FunctionEnd

Function MBOpenInstructions
  Pop $0
  ClearErrors
  ExecShell "open" "https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "Could not open your browser. Visit https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started"
  ${EndIf}
FunctionEnd

Function MBPrerequisitePage
  !insertmacro MUI_HEADER_TEXT "Host or client prerequisites" "The same ModelBridge application supports both roles."
  nsDialogs::Create 1018
  Pop $MBDialog
  ${If} $MBDialog == error
    MessageBox MB_OK|MB_ICONSTOP "Could not create the prerequisite page. Installation cannot continue."
    Quit
  ${EndIf}
  ; The page is about 300 x 140 dialog units; keep every control inside it.
  ${NSD_CreateRadioButton} 0 0 100% 12u "Use as a host (requires Microsoft Dev Tunnels CLI)"
  Pop $MBHostRadio
  ${NSD_OnClick} $MBHostRadio MBRoleChanged
  ${NSD_CreateRadioButton} 0 14u 100% 12u "Client-only for now (URL and key; no CLI required)"
  Pop $MBClientRadio
  ${NSD_OnClick} $MBClientRadio MBRoleChanged
  ${If} $MBHost == "1"
    ${NSD_Check} $MBHostRadio
  ${Else}
    ${NSD_Check} $MBClientRadio
  ${EndIf}
  ${NSD_CreateLabel} 0 32u 100% 20u "Hosting requires a separately installed Microsoft CLI. ModelBridge does not download it, install it, or accept Microsoft's terms for you."
  Pop $0
  ${NSD_CreateLink} 0 54u 100% 10u "Open Microsoft's installation instructions"
  Pop $0
  ${NSD_OnClick} $0 MBOpenInstructions
  ${NSD_CreateGroupBox} 0 68u 100% 40u "Dev Tunnels CLI"
  Pop $0
  ${NSD_CreateLabel} 8u 80u 210u 24u ""
  Pop $MBStatus
  ${NSD_CreateButton} 226u 82u 66u 16u "Recheck"
  Pop $0
  ${NSD_OnClick} $0 MBRecheck
  ${NSD_CreateLabel} 0 113u 100% 20u "Keep this wizard open while you install the CLI, then click Recheck. You can change roles later in the app."
  Pop $0
  !insertmacro ModelBridgeDetectDevTunnel
  Call MBUpdatePrerequisiteStatus
  nsDialogs::Show
FunctionEnd

Function MBPrerequisiteLeave
  ${If} $MBHost == "1"
    !insertmacro ModelBridgeDetectDevTunnel
    ${If} $MBReady != "1"
      Call MBUpdatePrerequisiteStatus
      MessageBox MB_OK|MB_ICONEXCLAMATION "$MBDescription"
      Abort
    ${EndIf}
  ${EndIf}
  EnableWindow $MBNext 1
FunctionEnd
!endif
