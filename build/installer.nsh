; SyRemote NSIS hooks: register the bundled tailscaled as the SyRemoteNet
; Windows service. Handles fresh installs, upgrades, and clean uninstalls.
; Service parameters must stay in sync with src/core/service.js.

!macro customInstall
  ${If} ${FileExists} "$INSTDIR\resources\vendor\tailscale\tailscaled.exe"
    CreateDirectory "$%ProgramData%\SyRemote\state"
    CreateDirectory "$%ProgramData%\SyRemote\logs"

    ; If upgrading, stop existing service first to release binary locks
    nsExec::ExecToLog 'sc.exe stop SyRemoteNet'
    Sleep 1500

    ; Try updating existing service configuration (works on upgrade)
    nsExec::ExecToLog 'sc.exe config SyRemoteNet binPath= "\"$INSTDIR\resources\vendor\tailscale\tailscaled.exe\" --state=$%ProgramData%\SyRemote\state\tailscaled.state --statedir=$%ProgramData%\SyRemote\state --socket=\\.\pipe\ProtectedPrefix\Administrators\SyRemote\tailscaled --tun=Tailscale --no-logs-no-support" start= auto DisplayName= "SyRemote Network"'

    ; If service does not exist yet (fresh install), create it
    nsExec::ExecToLog 'sc.exe create SyRemoteNet binPath= "\"$INSTDIR\resources\vendor\tailscale\tailscaled.exe\" --state=$%ProgramData%\SyRemote\state\tailscaled.state --statedir=$%ProgramData%\SyRemote\state --socket=\\.\pipe\ProtectedPrefix\Administrators\SyRemote\tailscaled --tun=Tailscale --no-logs-no-support" start= auto DisplayName= "SyRemote Network"'

    ; Start the service
    nsExec::ExecToLog 'sc.exe start SyRemoteNet'
  ${EndIf}
!macroend

!macro customUnInstall
  ; Stop and delete the system service
  nsExec::ExecToLog 'sc.exe stop SyRemoteNet'
  Sleep 1000
  nsExec::ExecToLog 'sc.exe delete SyRemoteNet'

  ; Terminate any leftover host process in user session
  nsExec::ExecToLog 'taskkill.exe /F /IM TailRemote.exe /T'
!macroend
