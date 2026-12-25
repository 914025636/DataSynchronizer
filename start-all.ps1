[CmdletBinding()]
param(
    [string]$QuestDBInstallDir = 'D:\Program Files\questdb-9.4.3-rt-windows-x86-64',
    [string]$QuestDBDataDir = '',
    [switch]$FromBatch
)

$ErrorActionPreference = 'Stop'
$projectDirectory = if ($PSScriptRoot) { $PSScriptRoot } else { 'D:\Git\DataSynchronizer' }
Write-Host "[DEBUG] projectDirectory = $projectDirectory"
if (-not $QuestDBDataDir) { $QuestDBDataDir = Join-Path $projectDirectory 'qdbroot' }
$mutex = $null
$hasMutex = $false
$roles = @()
$services = @()
$guardLog = $null
$precheckOnly = $FromBatch -and $env:PRECHECK_ONLY -eq '1'
$stopRequest = Join-Path $projectDirectory 'logs\stop-request'

. (Join-Path $projectDirectory 'scripts\local-services.ps1')
. (Join-Path $projectDirectory 'scripts\service-guardian.ps1')

function Write-GuardianLog {
    param([string]$Message)

    if ($script:guardLog) {
        # A locked file or a full disk must never stop the collectors.
        try { Add-Content -LiteralPath $script:guardLog -Encoding UTF8 -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message" }
        catch { Write-Warning "[supervisor] could not write $($script:guardLog): $($_.Exception.Message)" }
    }
}

function Send-StartAlert {
    param([string]$Option, [string]$Reason)

    $env:START_FAILURE = $Reason
    Push-Location $script:projectDirectory
    try { & node.exe 'build\monitor.js' $Option | Out-Null }
    catch { Write-GuardianLog "[FAIL] alert: $($_.Exception.Message)" }
    finally {
        Pop-Location
        Remove-Item Env:\START_FAILURE -ErrorAction SilentlyContinue
    }
}

function Disable-WindowsUpdate {
    Write-Host '[supervisor] disabling Windows Update...'
    try {
        # 禁用 Windows Update 服务
        $wuService = Get-Service -Name wuauserv -ErrorAction SilentlyContinue
        if ($wuService) {
            Stop-Service -Name wuauservc -Force -ErrorAction SilentlyContinue
            Set-Service -Name wuauservc -StartupType Disabled -ErrorAction SilentlyContinue
            Write-Host '[supervisor] Windows Update service disabled'
        }

        # 禁用 Update Orchestrator Service
        $uoService = Get-Service -Name UsoSvc -ErrorAction SilentlyContinue
        if ($uoService) {
            Stop-Service -Name UsoSvc -Force -ErrorAction SilentlyContinue
            Set-Service -Name UsoSvc -StartupType Disabled -ErrorAction SilentlyContinue
            Write-Host '[supervisor] Update Orchestrator Service disabled'
        }

        # 禁用 BITS (Background Intelligent Transfer Service)
        $bitsService = Get-Service -Name BITS -ErrorAction SilentlyContinue
        if ($bitsService) {
            Stop-Service -Name BITS -Force -ErrorAction SilentlyContinue
            Set-Service -Name BITS -StartupType Disabled -ErrorAction SilentlyContinue
            Write-Host '[supervisor] BITS service disabled'
        }

        # 禁用组策略 - 禁止自动下载和安装更新
        $regPath = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
        if (-not (Test-Path $regPath)) {
            New-Item -Path $regPath -Force | Out-Null
        }
        Set-ItemProperty -Path $regPath -Name 'NoAutoUpdate' -Value 1 -Force
        Set-ItemProperty -Path $regPath -Name 'AUOptions' -Value 2 -Force
        Write-Host '[supervisor] Windows Update group policy configured'
    }
    catch {
        Write-Warning "[supervisor] failed to disable Windows Update: $($_.Exception.Message)"
    }
}

function Start-Role {
    param([hashtable]$Role)

    if ($Role.Process) {
        $Role.Process.Dispose()
    }

    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $script:nodePath
    $startInfo.Arguments = '"{0}"' -f (Join-Path $script:projectDirectory $Role.Script)
    $startInfo.WorkingDirectory = $script:projectDirectory
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $false

    if ($Role.Mode) {
        $startInfo.EnvironmentVariables['MARKET_STREAM_WORKER_MODE'] = $Role.Mode
        $startInfo.EnvironmentVariables['REDIS_MARKET_STREAM_CONSUMER'] = $Role.Consumer
    }

    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    if (-not $process.Start()) {
        throw "Failed to start required role: $($Role.Name)"
    }

    $Role.Process = $process
    $Role.StartedAt = [DateTime]::UtcNow
    $Role.NextStart = $null
    $Role.StableReset = $false
    Write-GuardianLog "[START] role=$($Role.Name) pid=$($process.Id) attempt=$($Role.Restarts)"
    Write-Host "[supervisor] role started: $($Role.Name) pid=$($process.Id)"
}

Write-Host '[supervisor] starting'

if ($FromBatch -and -not $precheckOnly) {
    $logDir = New-Item -ItemType Directory -Force -Path (Join-Path $projectDirectory 'logs')
    $guardLog = Join-Path $logDir.FullName "guardian-$(Get-Date -Format 'yyyy-MM-dd').log"
}

try {
    try {
        # Visible in every Windows session, because the startup task runs in a session of its own.
        $mutex = [System.Threading.Mutex]::new($false, 'Global\DataSynchronizer.start-all')
        $hasMutex = $mutex.WaitOne(0, $false)
    }
    catch [System.Threading.AbandonedMutexException] {
        $hasMutex = $true
    }
    catch [UnauthorizedAccessException] {
        # Another account, or the same one with Administrator rights, holds it.
        $hasMutex = $false
    }

    if (-not $hasMutex) {
        throw 'DataSynchronizer supervisor is already running.'
    }
    # Left behind when stop.bat found nothing to stop.
    Remove-Item -LiteralPath $stopRequest -ErrorAction SilentlyContinue

    $managedScripts = @('build/index.js', 'build/stream_worker.js', 'build/monitor.js')
    $conflicts = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
        $commandLine = ([string]$_.CommandLine -replace '\\', '/').ToLowerInvariant()
        $managedScripts | Where-Object { $commandLine.Contains($_) }
    }
    if ($conflicts) {
        $processIds = ($conflicts | Select-Object -ExpandProperty ProcessId) -join ', '
        throw "Existing DataSynchronizer Node process detected (PID: $processIds). Stop the old task before starting the full supervisor."
    }

    if (-not $FromBatch) {
        Disable-WindowsUpdate
    }

    Push-Location $projectDirectory
    try {
        $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
        if ($FromBatch -and $env:USE_DOCKER_QUESTDB -eq '1') {
            & "$projectDirectory\start-questdb-docker.ps1"
        } else {
            & "$projectDirectory\start-local-services.ps1" -ScriptRoot $projectDirectory -Guarded:(-not $precheckOnly)
        }

        if (-not $precheckOnly) {
            $servicePorts = Get-LocalServicePorts
            $services = @(foreach ($name in $servicePorts.Keys) { New-GuardedService $name $servicePorts[$name] })
        }

        if (-not (Test-Path "$projectDirectory\node_modules")) {
            & npm.cmd install
            if ($LASTEXITCODE -ne 0) {
                throw "npm install failed with exit code $LASTEXITCODE."
            }
        }

        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build failed with exit code $LASTEXITCODE."
        }
    }
    finally {
        Pop-Location
    }

    if ($precheckOnly) {
        Write-Host '[supervisor] precheck passed'
        return
    }

    # Needs: services a role cannot start without. The producer can keep collecting while Redis or QuestDB is down.
    $roles = @(
        @{ Name = 'producer'; Needs = @('mysql'); Script = 'build\index.js'; Mode = $null; Consumer = $null; Process = $null; Restarts = 0; StartedAt = $null; NextStart = $null; StableReset = $false },
        @{ Name = 'trades'; Needs = @('redis'); Script = 'build\stream_worker.js'; Mode = 'trades'; Consumer = 'trades-supervised'; Process = $null; Restarts = 0; StartedAt = $null; NextStart = $null; StableReset = $false },
        @{ Name = 'orderbook'; Needs = @('redis'); Script = 'build\stream_worker.js'; Mode = 'orderbook'; Consumer = 'orderbook-supervised'; Process = $null; Restarts = 0; StartedAt = $null; NextStart = $null; StableReset = $false },
        @{ Name = 'monitor'; Needs = @(); Script = 'build\monitor.js'; Mode = $null; Consumer = $null; Process = $null; Restarts = 0; StartedAt = $null; NextStart = $null; StableReset = $false }
    )

    foreach ($role in $roles) {
        Start-Role $role
    }

    Write-Host '[supervisor] ready'
    if ([int]$env:FAILED_STARTS -ge 3) { Send-StartAlert '--started' }

    while ($true) {
        # Written by stop.bat, which cannot reach a supervisor that the startup task runs in another session.
        if (Test-Path -LiteralPath $stopRequest) {
            Write-GuardianLog '[STOP] requested by stop.bat'
            Write-Host '[supervisor] stop requested'
            return
        }
        Update-GuardedServices $services
        $downServices = @($services | Where-Object { $_.DownSince } | ForEach-Object { $_.Name })
        $now = [DateTime]::UtcNow

        foreach ($role in $roles) {
            if ($role.Process -and -not $role.Process.HasExited) {
                if (-not $role.StableReset -and ($now - $role.StartedAt).TotalSeconds -ge 60) {
                    $role.Restarts = 0
                    $role.StableReset = $true
                }
                continue
            }

            if ($role.Process) {
                $exitCode = $role.Process.ExitCode
                $role.Process.Dispose()
                $role.Process = $null
                Write-GuardianLog "[EXIT] role=$($role.Name) code=$exitCode duration=$([int]($now - $role.StartedAt).TotalSeconds)s"
                if ($FromBatch -and $role.Name -eq 'producer' -and $exitCode -eq 0) {
                    return
                }
                # Roles may exit because a service died; that must not count as their own failure.
                if (-not $downServices) { $role.Restarts += 1 }
                $delay = Get-RoleRestartDelay $role.Restarts
                $role.NextStart = $now.AddSeconds($delay)
                Write-Warning "[supervisor] role exited: $($role.Name) code=$exitCode; failures=$($role.Restarts), next start in ${delay}s"
            }

            $missingServices = @($role.Needs | Where-Object { $_ -in $downServices })
            if ($role.NextStart -and $now -ge $role.NextStart -and -not $missingServices) {
                try { Start-Role $role }
                catch {
                    $role.NextStart = $now.AddSeconds(60)
                    Write-GuardianLog "[FAIL] role=$($role.Name) $($_.Exception.Message)"
                    Write-Warning "[supervisor] could not start role $($role.Name): $($_.Exception.Message); next attempt in 60s"
                }
            }
        }

        [System.Threading.Thread]::Sleep(500)
    }
}
catch {
    # The startup task has no window that shows this.
    Write-GuardianLog "[FAIL] supervisor: $($_.Exception.Message)"
    # start.bat auto counts the attempts that failed before this one. A service that is still starting explains two.
    if ($hasMutex -and [int]$env:FAILED_STARTS % 60 -eq 2) { Send-StartAlert '--start-failed' $_.Exception.Message }
    throw
}
finally {
    foreach ($role in $roles) {
        if ($role.Process) {
            try {
                if (-not $role.Process.HasExited) {
                    $role.Process.Kill()
                    $role.Process.WaitForExit(5000) | Out-Null
                }
            }
            catch {
                Write-Warning "[supervisor] failed to stop role $($role.Name): $($_.Exception.Message)"
            }
            finally {
                $role.Process.Dispose()
            }
        }
    }

    if ($hasMutex) {
        # Tells stop.bat that every role has ended.
        Remove-Item -LiteralPath $stopRequest -ErrorAction SilentlyContinue
        $mutex.ReleaseMutex()
    }
    if ($mutex) { $mutex.Dispose() }
    Write-GuardianLog '[STOP] supervisor stopped'
    Write-Host '[supervisor] stopped'
}