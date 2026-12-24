; Installer hooks (Tauri `bundle.windows.nsis.installerHooks`).
;
; Ships the terminal host (ADR 0001, SWA-82) and runner beside the app. The app never
; runs it from here: it copies it to a version directory under the local
; app data dir first, so a running host never locks this file and an
; update can always replace it. `tauri build` builds all workspace
; binaries into the same folder, so the host sits next to the main binary.

; The Standard edition also ships the worker for Remote before sign-in
; (docs/remote-before-login.md). `npm run remote:boot:build` makes it.
!define SWARMTERM_BOOT_SRC "${__FILEDIR__}\..\..\remote\boot\dist\swarmterm-boot.mjs"
!define SWARMTERM_BOOT_ID "com.apooooh.swarmterm.gn"
; Another folder and a shorter wait only for scripts/remote-boot/Test-Installer.ps1.
!ifndef SWARMTERM_BOOT_DATA
  !define SWARMTERM_BOOT_DATA "$LOCALAPPDATA\${SWARMTERM_BOOT_ID}"
!endif
!ifndef SWARMTERM_BOOT_POLLS
  !define SWARMTERM_BOOT_POLLS 180
!endif

; The worker's supervisor runs from $INSTDIR in session 0, where the user sees
; no window to close. Ask it to stop, so its sessions are handed over cleanly
; before files change. It holds `remote-boot.running` open until it has ended.
!macro SWARMTERM_STOP_BOOT
  !if "${BUNDLEID}" == "${SWARMTERM_BOOT_ID}"
    Push $0
    Push $1
    StrCpy $1 "${SWARMTERM_BOOT_DATA}"
    StrCpy $0 0
    ${DoWhile} ${FileExists} "$1\remote-boot.running"
      ClearErrors
      Delete "$1\remote-boot.running"
      ${IfNot} ${Errors}
        ${ExitDo}
      ${EndIf}
      ; Repeated: a supervisor that has just started removes older requests.
      Push $0
      FileOpen $0 "$1\remote-boot.stop" w
      FileClose $0
      Pop $0
      IntOp $0 $0 + 1
      ${If} $0 > ${SWARMTERM_BOOT_POLLS}
        ${ExitDo}
      ${EndIf}
      Sleep 500
    ${Loop}
    Delete "$1\remote-boot.stop"
    ClearErrors
    Pop $1
    Pop $0
  !endif
!macroend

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
    File "${SWARMTERM_BOOT_SRC}"
  !endif
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro SWARMTERM_STOP_BOOT
  Delete "$INSTDIR\swarmterm-boot.mjs"
  ; Hosts started from the app data copies keep running until their panes
  ; exit; only the shipped file goes with the app.
  Delete "$INSTDIR\swarmterm-task.exe"
  Delete "$INSTDIR\swarmterm-host.exe"
!macroend
