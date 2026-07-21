param(
  [string]$ProjectRoot = 'C:\Users\tee\Documents\Project\finfast',
  [string]$BackupRoot = 'C:\Users\tee\Documents\SPP-Quotation-Backups',
  [int]$RetentionDays = 30
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ProjectRoot = [System.IO.Path]::GetFullPath($ProjectRoot)
$BackupRoot = [System.IO.Path]::GetFullPath($BackupRoot)
$ComposeFile = Join-Path $ProjectRoot 'docker-compose.yml'
$Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$StageRoot = Join-Path $BackupRoot '.staging'
$Stage = Join-Path $StageRoot $Timestamp
$FinalArchive = Join-Path $BackupRoot "finfast-full-$Timestamp.zip"
$ChecksumFile = "$FinalArchive.sha256"
$LogFile = Join-Path $BackupRoot 'backup.log'
$ContainerDump = "/tmp/finfast_backup_$Timestamp.dump"
$DockerExe = if (Test-Path 'C:\Program Files\Docker\Docker\resources\bin\docker.exe') { 'C:\Program Files\Docker\Docker\resources\bin\docker.exe' } else { 'docker' }

function Write-BackupLog([string]$Message) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message"
  Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
  Write-Host $line
}

function Assert-SafeStagePath([string]$Path) {
  $resolvedPath = [System.IO.Path]::GetFullPath($Path)
  $resolvedRoot = [System.IO.Path]::GetFullPath($StageRoot).TrimEnd('\') + '\'
  if (-not $resolvedPath.StartsWith($resolvedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to remove unsafe staging path: $resolvedPath"
  }
}

if (-not (Test-Path -LiteralPath $ComposeFile)) { throw "docker-compose.yml was not found at $ComposeFile" }
New-Item -ItemType Directory -Path $BackupRoot -Force | Out-Null
New-Item -ItemType Directory -Path $Stage -Force | Out-Null

$ContainerId = $null
try {
  Write-BackupLog "START archive=$FinalArchive"

  $ContainerId = (& $DockerExe compose -f $ComposeFile ps -q db 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $ContainerId) { throw 'PostgreSQL container is not running' }

  & $DockerExe compose -f $ComposeFile exec -T db pg_dump -U finfast -d finfast -Fc -f $ContainerDump
  if ($LASTEXITCODE -ne 0) { throw 'pg_dump failed' }
  & $DockerExe compose -f $ComposeFile exec -T db pg_restore --list $ContainerDump | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Database dump validation failed' }

  $DatabaseDump = Join-Path $Stage 'finfast.dump'
  & $DockerExe cp "${ContainerId}:$ContainerDump" $DatabaseDump
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $DatabaseDump)) { throw 'docker cp database dump failed' }

  $SourceArchive = Join-Path $Stage 'source-config.tar.gz'
  Push-Location $ProjectRoot
  try {
    & tar.exe -czf $SourceArchive --exclude='./node_modules' --exclude='./dist' --exclude='./.git' .
    if ($LASTEXITCODE -ne 0) { throw 'Source archive failed' }
  } finally { Pop-Location }

  $ComposeStatus = (& $DockerExe compose -f $ComposeFile ps 2>&1 | Out-String).Trim()
  $ImageInfo = (& $DockerExe image inspect finfast-app:latest --format 'Image={{.Id}} Created={{.Created}}' 2>&1 | Out-String).Trim()
  @(
    'Finfast Quotation Studio full backup'
    "CreatedAt=$(Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK')"
    "Computer=$env:COMPUTERNAME"
    "ProjectRoot=$ProjectRoot"
    'Database=finfast (PostgreSQL custom format)'
    'Source excludes reproducible node_modules, dist, and .git directories.'
    ''
    'Docker image:'
    $ImageInfo
    ''
    'Docker compose status:'
    $ComposeStatus
  ) | Set-Content -LiteralPath (Join-Path $Stage 'manifest.txt') -Encoding UTF8

  Compress-Archive -Path (Join-Path $Stage '*') -DestinationPath $FinalArchive -CompressionLevel Optimal -Force
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::OpenRead($FinalArchive)
  try {
    $entries = @($zip.Entries | ForEach-Object FullName)
    foreach ($required in @('finfast.dump', 'source-config.tar.gz', 'manifest.txt')) {
      if ($entries -notcontains $required) { throw "Backup archive is missing $required" }
    }
  } finally { $zip.Dispose() }

  $hash = Get-FileHash -LiteralPath $FinalArchive -Algorithm SHA256
  "$($hash.Hash.ToLowerInvariant())  $([System.IO.Path]::GetFileName($FinalArchive))" | Set-Content -LiteralPath $ChecksumFile -Encoding ASCII

  $Cutoff = (Get-Date).AddDays(-1 * [Math]::Max(1, $RetentionDays))
  Get-ChildItem -LiteralPath $BackupRoot -File -Filter 'finfast-full-*.zip*' |
    Where-Object LastWriteTime -lt $Cutoff |
    Remove-Item -Force

  $sizeMB = [Math]::Round((Get-Item -LiteralPath $FinalArchive).Length / 1MB, 2)
  Write-BackupLog "SUCCESS archive=$FinalArchive sizeMB=$sizeMB sha256=$($hash.Hash.ToLowerInvariant())"
} catch {
  Write-BackupLog "FAILED error=$($_.Exception.Message)"
  throw
} finally {
  if ($ContainerId) {
    & $DockerExe compose -f $ComposeFile exec -T db rm -f $ContainerDump 2>$null
  }
  if (Test-Path -LiteralPath $Stage) {
    Assert-SafeStagePath $Stage
    Remove-Item -LiteralPath $Stage -Recurse -Force
  }
}
