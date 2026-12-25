<#
.SYNOPSIS
Prepares the computer that records market data. Run it once as Administrator.

.DESCRIPTION
- Allows this account to start and stop the databases that run as Windows services, but not to change them. Then
  start.bat can restart them without Administrator rights.
- Keeps the clock synchronized over the internet.
- Starts the recorder together with Windows, before anyone logs in. It then has no window: the files in logs show
  what it does, and stop.bat stops it.

Add -WhatIf to see the changes without making them.

.PARAMETER ServiceRightsOnly
Only allows this account to start and stop the databases. The clock and the startup task stay as they are.

.PARAMETER Remove
Deletes the startup task again. The clock stays synchronized, and the account may still restart the databases.
#>
[CmdletBinding(SupportsShouldProcess)]
param([switch]$ServiceRightsOnly, [switch]$Remove)

$ErrorActionPreference = 'Stop'
$taskName = 'DataSynchronizer'
$projectDirectory = Split-Path $PSScriptRoot -Parent
$timeServers = @('ntp.aliyun.com', 'ntp.tencent.com', 'time.windows.com')

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$isAdministrator = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdministrator -and -not $WhatIfPreference) {
    throw 'Administrator rights are required. Open PowerShell with "Run as administrator" and start this script again.'
}

if ($Remove) {
    if ($PSCmdlet.ShouldProcess($taskName, 'Delete the startup task')) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
        Write-Host "[setup] the recorder no longer starts with Windows"
    }
    return
}

. (Join-Path $PSScriptRoot 'local-services.ps1')
. (Join-Path $PSScriptRoot 'service-guardian.ps1')
$ports = Get-LocalServicePorts
# Finding the services changes nothing, but -WhatIf would list the aliases of every module that this loads
$whatIf = $WhatIfPreference
$WhatIfPreference = $false
$services = foreach ($name in $ports.Keys) {
    $instance = Get-ServiceInstance $name $ports[$name]
    # A database that runs without a Windows service belongs to the account that started it, which may restart it anyway
    if ($instance) { $instance.WindowsService }
    # start-local-services.ps1 chose this name, so it is known even while the service is stopped
    elseif ($name -eq 'questdb' -and (Get-Service QuestDB -ErrorAction SilentlyContinue)) { 'QuestDB' }
    else { Write-Warning "[setup] $name is not running, so its Windows service is unknown. Start it and run this script again" }
}
$WhatIfPreference = $whatIf
foreach ($service in $services | Where-Object { $_ }) {
    if (Test-ServiceRestartRight $service $identity.User) {
        Write-Host "[setup] $($identity.Name) may start and stop Windows service $service already"
    }
    elseif ($PSCmdlet.ShouldProcess("Windows service $service", "Allow $($identity.Name) to start and stop it")) {
        Add-ServiceRestartRight $service $identity.User
        if (-not (Test-ServiceRestartRight $service $identity.User)) { throw "Windows did not keep the new right for service $service" }
        Write-Host "[setup] $($identity.Name) may start and stop Windows service $service from now on"
    }
}
if ($ServiceRightsOnly) { return }

if ($PSCmdlet.ShouldProcess("Windows time service ($($timeServers -join ', '))", 'Synchronize the clock')) {
    Set-Service -Name w32time -StartupType Automatic
    Start-Service -Name w32time
    # 0x8: act as a client that chooses the polling interval itself
    $peers = ($timeServers | ForEach-Object { "$_,0x8" }) -join ' '
    & w32tm.exe /config "/manualpeerlist:$peers" /syncfromflags:manual /update | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "w32tm could not configure the time servers (code $LASTEXITCODE)" }
    & w32tm.exe /resync /rediscover | Out-Null
    if ($LASTEXITCODE -eq 0) { Write-Host '[setup] the clock is synchronized and stays so' }
    else { Write-Warning '[setup] the time servers did not answer yet; Windows keeps trying. Check later with: w32tm /query /status' }
}

if ($PSCmdlet.ShouldProcess("$taskName ($projectDirectory\start.bat auto, as $($identity.Name))", 'Start with Windows')) {
    # The databases that run as Windows services need a moment after startup
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $trigger.Delay = 'PT1M'
    $task = @{
        TaskName = $taskName
        Description = 'Records market data. stop.bat in the project directory stops it.'
        Action = New-ScheduledTaskAction -Execute (Join-Path $projectDirectory 'start.bat') -Argument 'auto' -WorkingDirectory $projectDirectory
        Trigger = $trigger
        # S4U runs without a login and without storing the password; the rights are needed to restart Windows services
        Principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType S4U -RunLevel Highest
        # Without these, Windows ends the task after three days and when a laptop runs on battery
        Settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
    }
    # These commands ignore $ErrorActionPreference
    Register-ScheduledTask @task -Force -ErrorAction Stop | Out-Null
    Write-Host '[setup] the recorder starts with Windows from now on'

    $running = $true
    try { [Threading.Mutex]::OpenExisting('Global\DataSynchronizer.start-all').Dispose() }
    catch [Threading.WaitHandleCannotBeOpenedException] { $running = $false }
    catch [UnauthorizedAccessException] { }
    if ($running) {
        Write-Host "[setup] it is running already. To check the unattended start now, run stop.bat and then this script again"
        return
    }

    # A startup task that fails has no window to show it, so its first start is checked here
    Write-Host '[setup] starting it without a window to check that this works; this takes up to three minutes...'
    $log = Join-Path $projectDirectory "logs\guardian-$(Get-Date -Format 'yyyy-MM-dd').log"
    $known = if (Test-Path $log) { @(Get-Content $log).Count } else { 0 }
    Start-ScheduledTask -TaskName $taskName -ErrorAction Stop
    foreach ($second in 1..180) {
        Start-Sleep -Seconds 1
        $lines = if (Test-Path $log) { @(Get-Content $log -Encoding UTF8 | Select-Object -Skip $known) } else { @() }
        $failure = $lines | Where-Object { $_ -match '\[FAIL\] supervisor' } | Select-Object -First 1
        if ($failure) { throw "The unattended start failed: $failure" }
        if ($lines -match '\[START\] role=monitor') {
            Write-Host '[setup] the recorder is running. stop.bat stops it'
            return
        }
    }
    throw "The unattended start did not finish within three minutes. Look for the task $taskName in the Task Scheduler and for messages in $log"
}
