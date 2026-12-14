#Requires -Version 5.1
<#
.SYNOPSIS
    Arma deploy\fapex-deploy.zip con el proyecto limpio, listo para subir a la VM
    de Oracle Cloud (Ubuntu 24.04) por scp.

.DESCRIPTION
    Estructura del ZIP:
        fapex-deploy/
            dist/     proyecto limpio (server.mjs, src/, public/, data/, tests/, tools/, README.md, CLAUDE.md)
            deploy/   scripts y guia de deploy (install.sh, update.sh, backup.sh, fapex.service, Caddyfile, ...)

    Excluye: casino.db, casino.db-wal, casino.db-shm, casino.db-journal, *.secret,
             *.log, _descartado/, node_modules/, .git/, *.zip, iniciar.bat, Thumbs.db, .DS_Store

    En la VM:
        sudo apt-get update && sudo apt-get install -y unzip
        unzip -q ~/fapex-deploy.zip -d ~
        sudo bash ~/fapex-deploy/deploy/install.sh

.PARAMETER OutFile
    Ruta del ZIP de salida. Default: deploy\fapex-deploy.zip

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\deploy\package-deploy.ps1
#>
[CmdletBinding()]
param(
    [string]$OutFile = ''
)

$ErrorActionPreference = 'Stop'

$deployDir  = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$projectDir = Split-Path -Parent $deployDir
if ([string]::IsNullOrWhiteSpace($OutFile)) {
    $OutFile = Join-Path $deployDir 'fapex-deploy.zip'
}

if (-not (Test-Path -LiteralPath (Join-Path $projectDir 'server.mjs'))) {
    throw "No encuentro server.mjs en '$projectDir'. Corre este script desde <proyecto>\deploy\."
}

$requiredDeploy = @('install.sh', 'update.sh', 'backup.sh', 'fapex.service', 'Caddyfile', 'DEPLOY-ORACLE.md', 'README-DEPLOY.md')
$missing = @($requiredDeploy | Where-Object { -not (Test-Path -LiteralPath (Join-Path $deployDir $_)) })
if ($missing.Count -gt 0) {
    throw "Faltan archivos en deploy\: $($missing -join ', ')"
}

# --- Filtros -----------------------------------------------------------------
$excludedDirNames = @('deploy', '_descartado', 'node_modules', '.git', '.vscode', '.idea', 'backups')
$excludedFiles = @(
    'casino.db', 'casino.db-wal', 'casino.db-shm', 'casino.db-journal',
    'session.secret', 'wallet.secret',
    'iniciar.bat', 'Thumbs.db', '.DS_Store'
)

function Test-ExcludedFile([string]$name) {
    if ($excludedFiles -contains $name) { return $true }
    if ($name -like '*.log')    { return $true }
    if ($name -like '*.zip')    { return $true }
    if ($name -like '*.secret') { return $true }
    if ($name -like '*.tmp')    { return $true }
    return $false
}

function Get-RelativeForwardPath([string]$root, [string]$full) {
    $rel = $full.Substring($root.Length).TrimStart([char]'\', [char]'/')
    return ($rel -replace '\\', '/')
}

# --- juntar archivos: proyecto (dist/) ----------------------------------------
$entries = New-Object System.Collections.Generic.List[object]

$projectFiles = Get-ChildItem -LiteralPath $projectDir -Recurse -File -Force | Sort-Object FullName
foreach ($f in $projectFiles) {
    $rel = Get-RelativeForwardPath $projectDir $f.FullName
    $segments = $rel -split '/'
    # El primer segmento es carpeta dentro del proyecto: si esta excluida, afuera.
    if ($segments.Count -gt 1 -and ($excludedDirNames -contains $segments[0])) { continue }
    # Cualquier carpeta excluida en cualquier nivel (ej. src\_descartado)
    $inExcluded = $false
    for ($i = 0; $i -lt $segments.Count - 1; $i++) {
        if ($excludedDirNames -contains $segments[$i]) { $inExcluded = $true; break }
    }
    if ($inExcluded) { continue }
    if (Test-ExcludedFile $f.Name) { continue }
    $entries.Add([pscustomobject]@{ Rel = "dist/$rel"; Full = $f.FullName; Size = $f.Length })
}

# --- archivos de deploy/ (van en deploy/ del ZIP) -------------------------------
$deployFiles = Get-ChildItem -LiteralPath $deployDir -File -Force | Sort-Object Name
foreach ($f in $deployFiles) {
    if ($f.Name -like '*.zip' -or $f.Name -like '*.log' -or $f.Name -like '*.tmp') { continue }
    $entries.Add([pscustomobject]@{ Rel = "deploy/$($f.Name)"; Full = $f.FullName; Size = $f.Length })
}

if ($entries.Count -eq 0) { throw 'No hay archivos para empaquetar.' }

# --- crear el ZIP (nombres con '/' siempre, compatible con unzip de Linux) ----
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$outFull = [System.IO.Path]::GetFullPath($OutFile)
$outDir  = Split-Path -Parent $outFull
if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
if (Test-Path -LiteralPath $outFull) { Remove-Item -LiteralPath $outFull -Force }

$zipTop = 'fapex-deploy'
$zip = [System.IO.Compression.ZipFile]::Open($outFull, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($e in $entries) {
        $entryName = "$zipTop/$($e.Rel)"
        $entry = $zip.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::Optimal)
        $in = [System.IO.File]::OpenRead($e.Full)
        try {
            $out = $entry.Open()
            try { $in.CopyTo($out) } finally { $out.Dispose() }
        } finally { $in.Dispose() }
    }
} finally {
    $zip.Dispose()
}

# --- verificar el ZIP generado ---------------------------------------------------
$check = [System.IO.Compression.ZipFile]::OpenRead($outFull)
try {
    $names = @($check.Entries | ForEach-Object { $_.FullName })
} finally {
    $check.Dispose()
}

$mustHave = @(
    "$zipTop/dist/server.mjs",
    "$zipTop/dist/src/db.mjs",
    "$zipTop/dist/data/games.json",
    "$zipTop/dist/public/styles.css",
    "$zipTop/deploy/install.sh",
    "$zipTop/deploy/update.sh",
    "$zipTop/deploy/backup.sh",
    "$zipTop/deploy/fapex.service",
    "$zipTop/deploy/Caddyfile",
    "$zipTop/deploy/DEPLOY-ORACLE.md"
)
$faltantes = @($mustHave | Where-Object { $names -notcontains $_ })
if ($faltantes.Count -gt 0) { throw "El ZIP quedo incompleto, faltan: $($faltantes -join ', ')" }

$prohibidos = @($names | Where-Object {
    $_ -match '(^|/)casino\.db' -or $_ -match '\.log$' -or $_ -match '_descartado' -or $_ -match '\.secret$' -or $_ -match '\.zip$'
})
if ($prohibidos.Count -gt 0) { throw "El ZIP contiene archivos que no deberian estar: $($prohibidos -join ', ')" }

# --- resumen -------------------------------------------------------------------------
$zipInfo = Get-Item -LiteralPath $outFull
$distEntries  = @($names | Where-Object { $_ -like "$zipTop/dist/*" })
$deployEntries = @($names | Where-Object { $_ -like "$zipTop/deploy/*" })

Write-Host ''
Write-Host 'ZIP listo para subir por scp:' -ForegroundColor Green
Write-Host ("  Archivo : {0}" -f $zipInfo.FullName)
Write-Host ("  Tamano  : {0:N0} bytes ({1:N2} MB)" -f $zipInfo.Length, ($zipInfo.Length / 1MB))
Write-Host ("  Archivos: {0}  (dist/: {1}, deploy/: {2})" -f $names.Count, $distEntries.Count, $deployEntries.Count)
Write-Host ''
Write-Host '  fapex-deploy/'
Write-Host ("    dist/    {0,4} archivos" -f $distEntries.Count)
Write-Host ("    deploy/  {0,4} archivos: {1}" -f $deployEntries.Count, (($deployEntries | ForEach-Object { ($_ -split '/')[-1] }) -join ', '))
Write-Host ''
Write-Host 'Subilo a la VM (desde PowerShell, en la carpeta del proyecto):' -ForegroundColor Cyan
Write-Host '  scp -i llave.key .\deploy\fapex-deploy.zip ubuntu@IP_PUBLICA:~/'
Write-Host 'Y en la VM:'
Write-Host '  sudo apt-get update && sudo apt-get install -y unzip'
Write-Host '  unzip -q ~/fapex-deploy.zip -d ~'
Write-Host '  sudo bash ~/fapex-deploy/deploy/install.sh'
Write-Host ''
