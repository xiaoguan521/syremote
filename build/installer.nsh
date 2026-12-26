; SyRemote NSIS hooks: clean up any legacy SyRemoteNet SCM service and stale
; host processes on install/upgrade/uninstall.
;
; Note: Upstream tailscaled.exe detects Windows SCM service mode and spawns
; `/subproc`, discarding custom --state / --statedir / --socket flags and
; colliding with C:\ProgramData\Tailscale. Therefore SyRemote always runs its
; bundled tailscaled directly under a Windows Job Object with isolated flags.

!macro customInstall
  CreateDirectory "$%ProgramData%\SyRemote\state"
  CreateDirectory "$%ProgramData%\SyRemote\logs"

  ; Remove legacy SyRemoteNet SCM service from older installations so it cannot
  ; hijack the official Tailscale pipe/state via tailscaled /subproc mode.
  nsExec::ExecToLog 'sc.exe stop SyRemoteNet'
  Sleep 1000
  nsExec::ExecToLog 'sc.exe delete SyRemoteNet'
!macroend

!macro customUnInstall
  nsExec::ExecToLog 'sc.exe stop SyRemoteNet'
  Sleep 1000
  nsExec::ExecToLog 'sc.exe delete SyRemoteNet'

  ; Terminate any leftover host process in user session
  nsExec::ExecToLog 'taskkill.exe /F /IM TailRemote.exe /T'
!macroend
