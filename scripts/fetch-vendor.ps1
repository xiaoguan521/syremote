# Fetch pinned vendor binaries into vendor\ before packaging.
#
# Fail-closed by design: version, download URL and SHA-256 must be filled in
# from the official release channel and verified on a real Windows machine
# (milestone M1 in docs/windows-mvp.md) before this script downloads anything.
# Vendor binaries are never committed to git.

$ErrorActionPreference = 'Stop'

$TailscaleVersion = ''   # e.g. '1.92.3' - pin after M1 verification
$TailscaleUrl     = ''   # official Windows package URL for the pinned version
$TailscaleSha256  = ''   # expected SHA-256 of the downloaded package

if (-not $TailscaleVersion -or -not $TailscaleUrl -or -not $TailscaleSha256) {
    throw 'Vendor pin not set. Fill TailscaleVersion/Url/Sha256 from the official release channel first (docs/windows-mvp.md M1).'
}

$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $root 'vendor\tailscale'
New-Item -ItemType Directory -Force -Path $dest | Out-Null

$tmp = Join-Path $env:TEMP "tailscale-$TailscaleVersion.zip"
Invoke-WebRequest -Uri $TailscaleUrl -OutFile $tmp
$hash = (Get-FileHash -Algorithm SHA256 $tmp).Hash.ToLower()
if ($hash -ne $TailscaleSha256.ToLower()) {
    throw "SHA-256 mismatch: got $hash"
}
Expand-Archive -Path $tmp -DestinationPath $dest -Force
Write-Host "tailscale $TailscaleVersion -> $dest"
