; Installer hooks (Tauri `bundle.windows.nsis.installerHooks`).
;
; Ships the terminal host (ADR 0001, SWA-82) and runner beside the app. The app never
; runs it from here: it copies it to a version directory under the local
; app data dir first, so a running host never locks this file and an
; update can always replace it. `tauri build` builds all workspace
; binaries into the same folder, so the host sits next to the main binary.

; The Standard edition also ships Remote before sign-in
; (docs/remote-before-login.md): the worker, made by `npm run remote:boot:build`,
; and the Windows service. Only the user's own set-up installs that service,
; from this file into Program Files.
!define SWARMTERM_BOOT_SRC "${__FILEDIR__}\..\..\remote\boot\dist\swarmterm-boot.mjs"
!define SWARMTERM_RUNTIME_SRC "${__FILEDIR__}\..\..\remote\boot\dist\boot-runtime"
!define SWARMTERM_BOOT_ID "com.apooooh.swarmterm.gn"
; Others only for scripts/remote-boot/Test-Installer.ps1.
!ifndef SWARMTERM_BOOT_DATA
  !define SWARMTERM_BOOT_DATA "$LOCALAPPDATA\${SWARMTERM_BOOT_ID}"
!endif
!ifndef SWARMTERM_BOOT_POLLS
  !define SWARMTERM_BOOT_POLLS 180
!endif
!ifndef SWARMTERM_BOOT_SC
  !define SWARMTERM_BOOT_SC "$SYSDIR\sc.exe"
!endif

; "1" while this installer has stopped the service and owes it a start.
Var SwarmtermBootStopped

; The service runs the app's files in session 0, where the user sees no window
; to close. Stop it, so its sessions are handed over cleanly before files
; change. Its worker holds `remote-boot.running` open until it has ended.
; `remote-boot.hold` keeps a running app from starting the service again (the
; app ignores one older than 15 minutes, so a write renews it). Who starts the
; service afterwards is decided by what happened, never by the file: this
; installer does if its own stop request was accepted, so the service was
; running. An upgrade script has stopped it before and starts it itself, and a
; hold left by an aborted run cannot keep the service stopped.
!macro SWARMTERM_STOP_BOOT
  !if "${BUNDLEID}" == "${SWARMTERM_BOOT_ID}"
    Push $0
    Push $1
    Push $2
    Push $3
    StrCpy $1 "${SWARMTERM_BOOT_DATA}"
    StrCpy $2 0
    StrCpy $3 0
    ; 1060 = there is no such service.
    nsExec::Exec '"${SWARMTERM_BOOT_SC}" query SwarmtermGNBoot'
    Pop $0
    ${If} $0 == 0
      ${IfNot} ${FileExists} "$1\remote-boot.hold"
        StrCpy $3 1
      ${EndIf}
      ; A byte renews the date. Opening alone would not.
      FileOpen $0 "$1\remote-boot.hold" a
      FileWrite $0 "x"
      FileClose $0
    ${EndIf}
    ${Do}
      nsExec::Exec '"${SWARMTERM_BOOT_SC}" stop SwarmtermGNBoot'
      Pop $0
      ; 0 = asked, 1052 and 1061 = still starting or stopping. Anything else:
      ; stopped, not there, or another user's.
      ${If} $0 == 0
        StrCpy $SwarmtermBootStopped 1
      ${ElseIf} $0 != 1052
      ${AndIf} $0 != 1061
        ClearErrors
        Delete "$1\remote-boot.running"
        ${IfNot} ${Errors}
          ${ExitDo}
        ${EndIf}
      ${EndIf}
      IntOp $2 $2 + 1
      ${If} $2 > ${SWARMTERM_BOOT_POLLS}
        ${ExitDo}
      ${EndIf}
      Sleep 500
    ${Loop}
    ${If} $3 == 1
    ${AndIf} $SwarmtermBootStopped != 1
      Delete "$1\remote-boot.hold"
    ${EndIf}
    ClearErrors
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  !endif
!macroend

; On every way out, also after a cancelled or failed installation.
!macro SWARMTERM_START_BOOT
  ${If} $SwarmtermBootStopped == 1
    StrCpy $SwarmtermBootStopped 0
    Delete "${SWARMTERM_BOOT_DATA}\remote-boot.hold"
    nsExec::Exec '"${SWARMTERM_BOOT_SC}" start SwarmtermGNBoot'
    Exch $0
    Pop $0
    ClearErrors
  ${EndIf}
!macroend

Function .onInstFailed
  !insertmacro SWARMTERM_START_BOOT
FunctionEnd

Function un.onUninstFailed
  !insertmacro SWARMTERM_START_BOOT
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  !insertmacro SWARMTERM_STOP_BOOT
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !ifndef SWARMTERM_HOST_SRC
    !searchreplace SWARMTERM_HOST_SRC "${MAINBINARYSRCPATH}" "${MAINBINARYNAME}.exe" "swarmterm-host.exe"
  !endif
  !ifndef SWARMTERM_TASK_SRC
    !searchreplace SWARMTERM_TASK_SRC "${MAINBINARYSRCPATH}" "${MAINBINARYNAME}.exe" "swarmterm-task.exe"
  !endif
  SetOutPath $INSTDIR
  File "${SWARMTERM_HOST_SRC}"
  File "${SWARMTERM_TASK_SRC}"
  !if "${BUNDLEID}" == "${SWARMTERM_BOOT_ID}"
    !ifndef SWARMTERM_SERVICE_SRC
      !searchreplace SWARMTERM_SERVICE_SRC "${MAINBINARYSRCPATH}" "${MAINBINARYNAME}.exe" "swarmterm-boot-service.exe"
    !endif
    File "${SWARMTERM_BOOT_SRC}"
    File "${SWARMTERM_SERVICE_SRC}"
    SetOutPath "$INSTDIR\boot-runtime"
    File "${SWARMTERM_RUNTIME_SRC}\node.exe"
    File "${SWARMTERM_RUNTIME_SRC}\LICENSE.txt"
    SetOutPath "$INSTDIR"
  !endif
  !insertmacro SWARMTERM_START_BOOT
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro SWARMTERM_STOP_BOOT
  Delete "$INSTDIR\swarmterm-boot.mjs"
  Delete "$INSTDIR\swarmterm-boot-service.exe"
  !if "${BUNDLEID}" == "${SWARMTERM_BOOT_ID}"
    Delete "$INSTDIR\boot-runtime\node.exe"
    Delete "$INSTDIR\boot-runtime\LICENSE.txt"
    RMDir "$INSTDIR\boot-runtime"
  !endif
  ; Hosts started from the app data copies keep running until their panes
  ; exit; only the shipped file goes with the app.
  Delete "$INSTDIR\swarmterm-task.exe"
  Delete "$INSTDIR\swarmterm-host.exe"
!macroend
