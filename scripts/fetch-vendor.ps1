# Fetch pinned vendor binaries into vendor\ before packaging.
#
# Pinned versions, URLs and SHA-256 hashes:
# - Tailscale: 1.106.6 (x64) from official pkgs.tailscale.com
# - TailRemote: v2.5.0-syremote.2 (x64) from our fork release channel
#
# Vendor binaries are ignored by git and bundled into the installer.

$ErrorActionPreference = 'Stop'

$TailscaleVersion = '1.106.6'
$TailscaleUrl     = "https://pkgs.tailscale.com/stable/tailscale-setup-$TailscaleVersion-amd64.msi"
$TailscaleSha256  = '9b7bef47bc3b6eb717118fc591413321eb0737c59b801c5347ec71dd25cab38b'

$TailRemoteVersion = '2.5.0-syremote.2'
$TailRemoteUrl     = "https://github.com/xiaoguan521/tailremote/releases/download/v$TailRemoteVersion/TailRemote-windows-x64.zip"
$TailRemoteSha256  = '85e9a39319c3ec29dd6b09dc38c6bb0901d5528daa17f29d335fe5f85cab7d02'

$root = Split-Path -Parent $PSScriptRoot
$vendorDir = Join-Path $root 'vendor'
$tsDest = Join-Path $vendorDir 'tailscale'
$trDest = Join-Path $vendorDir 'tailremote'

New-Item -ItemType Directory -Force -Path $tsDest | Out-Null
New-Item -ItemType Directory -Force -Path $trDest | Out-Null

function Verify-FileHash($filePath, $expectedHash) {
    Write-Host "Verifying SHA-256 for $filePath ..."
    $actual = (Get-FileHash -Algorithm SHA256 $filePath).Hash.ToLower()
    if ($actual -ne $expectedHash.ToLower()) {
        throw "SHA-256 mismatch for $filePath: expected $expectedHash, got $actual"
    }
    Write-Host "Hash verified: $actual"
}

function Download-Verified($url, $destPath, $expectedHash) {
    if (Test-Path $destPath) {
        $actual = (Get-FileHash -Algorithm SHA256 $destPath).Hash.ToLower()
        if ($actual -eq $expectedHash.ToLower()) {
            Write-Host "Using verified cache: $destPath ($actual)"
            return
        }
        Write-Host "Cached file $destPath failed hash check, re-downloading..."
        Remove-Item -Force $destPath
    }
    Write-Host "Downloading $url ..."
    Invoke-WebRequest -Uri $url -OutFile $destPath
    Verify-FileHash $destPath $expectedHash
}

# --- 1. Fetch Tailscale ---
$tsMsi = Join-Path $env:TEMP "tailscale-$TailscaleVersion-amd64.msi"
Download-Verified $TailscaleUrl $tsMsi $TailscaleSha256

$tsExtract = Join-Path $env:TEMP "tailscale-extract-$TailscaleVersion"
if (Test-Path $tsExtract) { Remove-Item -Recurse -Force $tsExtract }
New-Item -ItemType Directory -Force -Path $tsExtract | Out-Null

Write-Host "Extracting Tailscale MSI (msiexec /a first)..."
$proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList "/a `"$tsMsi`" /qn TARGETDIR=`"$tsExtract`"" -Wait -PassThru

$foundTailscaled = Get-ChildItem -Path $tsExtract -Filter 'tailscaled.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
$foundTailscale  = Get-ChildItem -Path $tsExtract -Filter 'tailscale.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
$foundWintun     = Get-ChildItem -Path $tsExtract -Filter 'wintun.dll' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1

if (($proc.ExitCode -ne 0 -or -not $foundTailscaled -or -not $foundTailscale -or -not $foundWintun) -and (Get-Command '7z' -ErrorAction SilentlyContinue)) {
    Write-Host "msiexec extraction incomplete (exit $($proc.ExitCode)), falling back to 7z..."
    Remove-Item -Recurse -Force $tsExtract
    New-Item -ItemType Directory -Force -Path $tsExtract | Out-Null
    & 7z x -y "-o$tsExtract" $tsMsi | Out-Null

    $foundTailscaled = Get-ChildItem -Path $tsExtract -Filter 'tailscaled.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $foundTailscaled) { $foundTailscaled = Get-ChildItem -Path $tsExtract -Filter 'Service' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 }
    $foundTailscale  = Get-ChildItem -Path $tsExtract -Filter 'tailscale.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $foundTailscale) { $foundTailscale = Get-ChildItem -Path $tsExtract -Filter 'ClientCmd' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 }
    $foundWintun     = Get-ChildItem -Path $tsExtract -Filter 'wintun.dll' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $foundWintun) { $foundWintun = Get-ChildItem -Path $tsExtract -Filter 'WinTunApiLib' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 }
}

if (-not $foundTailscaled -or -not $foundTailscale -or -not $foundWintun) {
    throw "Failed to locate tailscaled.exe, tailscale.exe, or wintun.dll in extracted MSI."
}

Copy-Item -Path $foundTailscaled.FullName -Destination (Join-Path $tsDest 'tailscaled.exe') -Force
Copy-Item -Path $foundTailscale.FullName  -Destination (Join-Path $tsDest 'tailscale.exe') -Force
Copy-Item -Path $foundWintun.FullName     -Destination (Join-Path $tsDest 'wintun.dll') -Force

Write-Host "Tailscale binaries deployed to $tsDest"

# --- 2. Fetch TailRemote ---
$trZip = Join-Path $env:TEMP "TailRemote-$TailRemoteVersion-windows-x64.zip"
Download-Verified $TailRemoteUrl $trZip $TailRemoteSha256

$trExtract = Join-Path $env:TEMP "TailRemote-extract-$TailRemoteVersion"
if (Test-Path $trExtract) { Remove-Item -Recurse -Force $trExtract }
New-Item -ItemType Directory -Force -Path $trExtract | Out-Null

Write-Host "Extracting TailRemote zip..."
Expand-Archive -Path $trZip -DestinationPath $trExtract -Force

$trSubDir = Join-Path $trExtract 'TailRemote'
$sourceDir = if (Test-Path $trSubDir) { $trSubDir } else { $trExtract }

Copy-Item -Path "$sourceDir\*" -Destination $trDest -Recurse -Force
Write-Host "TailRemote binaries deployed to $trDest"

# --- 3. Final Verification ---
$requiredFiles = @(
    (Join-Path $tsDest 'tailscaled.exe'),
    (Join-Path $tsDest 'tailscale.exe'),
    (Join-Path $tsDest 'wintun.dll'),
    (Join-Path $trDest 'TailRemote.exe')
)

foreach ($f in $requiredFiles) {
    if (-not (Test-Path $f)) {
        throw "Missing required vendor file: $f"
    }
    $size = (Get-Item $f).Length
    Write-Host "  OK: $(Split-Path -Leaf $f) ($size bytes)"
}

Write-Host "`nAll vendor binaries successfully fetched and verified."
