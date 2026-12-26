; SyRemote Single-File Portable Launcher (NSIS)
; Packages SyRemote.exe (Rust + Tauri v2) + bundled vendor binaries (tailscaled, tailscale, wintun, TailRemote)
; into one standalone portable executable with LZMA solid compression.
;
; Behavior:
;  1. Requests elevation once (UAC) so bundled tailscaled can create the SyRemote Wintun adapter.
;  2. Extracts runtime files to %LOCALAPPDATA%\SyRemote\runtime\<version>\ (cached via .ready marker -> instant startup after first run).
;  3. Sets SYREMOTE_PORTABLE_DIR=$EXEDIR and SYREMOTE_PORTABLE_EXE=$EXEPATH so SyRemoteData lives next to the portable exe,
;     and one-click portable self-updates can atomically swap the portable exe in place.
;  4. Launches SyRemote.exe and exits immediately (zero wrapper RAM overhead).

Unicode true
SetCompressor /SOLID lzma
SilentInstall silent
RequestExecutionLevel admin
Icon "..\src-tauri\icons\icon.ico"

!ifndef APP_VERSION
  !define APP_VERSION "0.2.0"
!endif
!ifndef STAGE_DIR
  !define STAGE_DIR "..\dist\portable-stage"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "..\dist\SyRemote-${APP_VERSION}-portable.exe"
!endif

Name "SyRemote ${APP_VERSION}"
OutFile "${OUT_FILE}"

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey "ProductName" "SyRemote"
VIAddVersionKey "FileDescription" "SyRemote Portable — Bundled Tailscale/Headscale + Remote Desktop"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "LegalCopyright" "AGPL-3.0-only"

Section "Launch"
  StrCpy $0 "$LOCALAPPDATA\SyRemote\runtime\${APP_VERSION}"
  IfFileExists "$0\.ready-${APP_VERSION}" launch extract

extract:
  RMDir /r "$0"
  CreateDirectory "$0"
  SetOutPath "$0"
  File /r "${STAGE_DIR}\*.*"
  FileOpen $1 "$0\.ready-${APP_VERSION}" w
  FileWrite $1 "${APP_VERSION}"
  FileClose $1

launch:
  System::Call 'Kernel32::SetEnvironmentVariableW(w "SYREMOTE_PORTABLE_DIR", w "$EXEDIR")'
  System::Call 'Kernel32::SetEnvironmentVariableW(w "SYREMOTE_PORTABLE_EXE", w "$EXEPATH")'
  SetOutPath "$EXEDIR"
  ClearErrors
  Exec '"$0\SyRemote.exe"'
  IfErrors 0 done
  MessageBox MB_ICONSTOP "SyRemote 启动失败：无法运行 $0\SyRemote.exe$\r$\n请检查杀毒软件是否拦截或尝试解压 portable.zip 运行。"
done:
SectionEnd
