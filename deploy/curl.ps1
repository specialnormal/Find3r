# Puts a static curl that uses the TLS and the certificates of Windows into edge/service/native/vendor/windows, because
# Windows has no library of curl. vcpkg comes with GitHub's runners, and its version decides that of curl.
$ErrorActionPreference = 'Stop'
$place = Join-Path $PSScriptRoot '..\edge\service\native\vendor\windows'
if (Test-Path (Join-Path $place 'lib\libcurl.lib')) { Write-Host "$place is there."; exit 0 }
if (-not $env:VCPKG_INSTALLATION_ROOT) { throw 'VCPKG_INSTALLATION_ROOT must name the folder of vcpkg.' }
& (Join-Path $env:VCPKG_INSTALLATION_ROOT 'vcpkg.exe') install 'curl[core,ssl]:x64-windows-static'
if ($LASTEXITCODE -ne 0) { throw "vcpkg ended with $LASTEXITCODE." }
New-Item -ItemType Directory -Force $place | Out-Null
Copy-Item -Recurse -Force (Join-Path $env:VCPKG_INSTALLATION_ROOT 'installed\x64-windows-static\*') $place
