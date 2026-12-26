# Copies the importer into Ableton's User Library. Run again to update, then restart Live.
param([string]$UserLibrary = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Ableton\User Library'))

$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $UserLibrary)) {
    throw "No User Library at '$UserLibrary'. Pass its location with -UserLibrary."
}
$target = Join-Path $UserLibrary 'Remote Scripts\SeqtrakImporter'
New-Item -ItemType Directory -Force $target | Out-Null
Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'SeqtrakImporter') -File |
    Copy-Item -Destination $target -Force
Write-Host "Installed to $target"
Write-Host 'Restart Live, then choose SeqtrakImporter as a control surface (see README.md).'
