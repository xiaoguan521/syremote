; SyRemote NSIS hooks: register the bundled tailscaled as the SyRemoteNet
; Windows service. Guarded so shell-only builds (no vendor binaries yet)
; still install cleanly. Service parameters must stay in sync with
; src/core/service.js.

!macro customInstall
  ${If} ${FileExists} "$INSTDIR\resources\vendor\tailscale\tailscaled.exe"
    CreateDirectory "$%ProgramData%\SyRemote\state"
    CreateDirectory "$%ProgramData%\SyRemote\logs"
    nsExec::ExecToLog 'sc.exe create SyRemoteNet binPath= "\"$INSTDIR\resources\vendor\tailscale\tailscaled.exe\" --state=$%ProgramData%\SyRemote\state\tailscaled.state --socket=\\.\pipe\SyRemote\tailscaled --tun=SyRemote" start= auto DisplayName= "SyRemote Network"'
    nsExec::ExecToLog 'sc.exe start SyRemoteNet'
  ${EndIf}
!macroend

!macro customUnInstall
  nsExec::ExecToLog 'sc.exe stop SyRemoteNet'
  nsExec::ExecToLog 'sc.exe delete SyRemoteNet'
!macroend
