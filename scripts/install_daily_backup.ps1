param(
  [string]$BackupTime = '02:00',
  [string]$TaskName = 'Finfast Quotation Daily Backup'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$BackupScript = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'backup_all.ps1'))
if (-not (Test-Path -LiteralPath $BackupScript)) { throw "Backup script was not found at $BackupScript" }

$At = [datetime]::Today.Add([timespan]::Parse($BackupTime))
$PowerShellExe = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$Action = New-ScheduledTaskAction -Execute $PowerShellExe -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$BackupScript`""
$Trigger = New-ScheduledTaskTrigger -Daily -At $At
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 10)
$CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$Principal = New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType S4U -RunLevel Limited

try {
  Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -Description 'Compressed daily backup of Finfast Quotation source/config and PostgreSQL database. Retention: 30 days.' -Force | Out-Null
} catch {
  # A non-elevated installation can still create a reliable interactive task.
  # This matches Docker Desktop, which also runs in the signed-in user session.
  $TaskRun = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$BackupScript`""
  & schtasks.exe /Create /TN $TaskName /TR $TaskRun /SC DAILY /ST $BackupTime /F | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Unable to register the daily backup task' }
}
Get-ScheduledTask -TaskName $TaskName
