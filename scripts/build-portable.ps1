param(
  [string]$Version = ""
)

$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
$TauriConf = Get-Content (Join-Path $Root "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($Version)) {
  $Version = $TauriConf.version
}

$ReleaseExe = Join-Path $Root "src-tauri\target\release\syremote.exe"
if (!(Test-Path $ReleaseExe)) {
  throw "Release binary not found at $ReleaseExe. Run 'cargo build --release --manifest-path src-tauri/Cargo.toml' first."
}

$VendorDir = Join-Path $Root "vendor"
$RequiredVendor = @(
  "tailscale\tailscaled.exe",
  "tailscale\tailscale.exe",
  "tailscale\wintun.dll",
  "tailremote\TailRemote.exe"
)
foreach ($rel in $RequiredVendor) {
  $p = Join-Path $VendorDir $rel
  if (!(Test-Path $p)) {
    throw "Missing vendor binary: $p. Run 'node scripts/fetch-vendor.js' first."
  }
}

$DistDir = Join-Path $Root "dist"
$StageDir = Join-Path $DistDir "portable-stage"
if (Test-Path $StageDir) { Remove-Item $StageDir -Recurse -Force }
New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

# Stage SyRemote.exe + vendor/ + portable marker
Copy-Item $ReleaseExe (Join-Path $StageDir "SyRemote.exe") -Force
Copy-Item $VendorDir (Join-Path $StageDir "vendor") -Recurse -Force
Set-Content -Path (Join-Path $StageDir "SyRemote.portable") -Value $Version -NoNewline

# 1. Portable ZIP archive
$ZipOut = Join-Path $DistDir "SyRemote-$Version-windows-x64-portable.zip"
if (Test-Path $ZipOut) { Remove-Item $ZipOut -Force }
Compress-Archive -Path (Join-Path $StageDir "*") -DestinationPath $ZipOut -CompressionLevel Optimal

# 2. Single-file Portable EXE via NSIS (makensis)
$Makensis = (Get-Command makensis.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
if (-not $Makensis) {
  $SearchRoots = @(
    (Join-Path $env:LOCALAPPDATA "tauri"),
    (Join-Path $env:USERPROFILE ".cache\tauri"),
    "C:\Program Files (x86)\NSIS",
    "C:\Program Files\NSIS"
  ) | Where-Object { $_ -and (Test-Path $_) }
  foreach ($searchRoot in $SearchRoots) {
    $found = Get-ChildItem -Path $searchRoot -Filter "makensis.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { $Makensis = $found.FullName; break }
  }
}
if (-not $Makensis) {
  throw "makensis.exe not found; install NSIS to build the single-file portable executable."
}
Write-Host "Using makensis: $Makensis"

$PortableExeOut = Join-Path $DistDir "SyRemote-$Version-portable.exe"
if (Test-Path $PortableExeOut) { Remove-Item $PortableExeOut -Force }

& $Makensis `
  "/DAPP_VERSION=$Version" `
  "/DSTAGE_DIR=$StageDir" `
  "/DOUT_FILE=$PortableExeOut" `
  (Join-Path $Root "build\portable.nsi")

if ($LASTEXITCODE -ne 0 -or !(Test-Path $PortableExeOut)) {
  throw "NSIS portable build failed with exit code $LASTEXITCODE"
}

# Copy Tauri NSIS installer if present
$NsisBundleDir = Join-Path $Root "src-tauri\target\release\bundle\nsis"
if (Test-Path $NsisBundleDir) {
  Get-ChildItem $NsisBundleDir -Filter "*.exe" | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $DistDir $_.Name) -Force
  }
}

# 3. Generate SHA256SUMS.txt (required by portable auto-updater)
$SumLines = @()
Get-ChildItem $DistDir -File | Where-Object {
  $_.Extension -in @(".exe", ".zip")
} | Sort-Object Name | ForEach-Object {
  $hash = (Get-FileHash -Path $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  $SumLines += "$hash  $($_.Name)"
}
Set-Content -Path (Join-Path $DistDir "SHA256SUMS.txt") -Value ($SumLines -join "`n") -NoNewline

Write-Host "Built portable artifacts in ${DistDir}:"
Get-ChildItem $DistDir -File | Format-Table Name, Length -AutoSize
