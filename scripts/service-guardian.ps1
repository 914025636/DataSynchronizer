# Keeps MySQL, Redis and QuestDB running for start-all.ps1, which dot-sources this after local-services.ps1.
# A dead service is relaunched with the command that was serving its port. Rerunning start-local-services.ps1
# instead could initialize an empty MySQL or open a different QuestDB data directory.

$script:ServicePrograms = @{ mysql = 'mysqld.exe'; redis = 'redis-server.exe'; questdb = 'questdb.exe' }

# QuestDB can stop answering while its ports stay open, so it is also sent a request every 15 seconds. The writers
# give up after 10 seconds too. After 12 requests in a row without an answer, three minutes, it counts as hung.
# Requests are counted instead of time, because a computer that slept or a clock that was set proves nothing.
$script:RequestInterval = 15
$script:RequestTimeout = 10
$script:HungAfter = 12

# To query, start and stop a Windows service, but not to change which program it runs.
$script:RestartRights = 0x4 -bor 0x10 -bor 0x20
$script:RestartRightsHint = 'Allow it once by running scripts\setup-recorder-host.ps1 -ServiceRightsOnly as Administrator'

function Get-ListeningPorts {
    # Reads the listener table instead of connecting, so polling leaves no aborted connections in MySQL.
    foreach ($endpoint in [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()) {
        $address = $endpoint.Address
        if ([Net.IPAddress]::IsLoopback($address) -or $address.Equals([Net.IPAddress]::Any) -or $address.Equals([Net.IPAddress]::IPv6Any)) {
            $endpoint.Port
        }
    }
}

function Get-ServiceInstance {
    param([string]$Name, [int]$Port)

    # Connections to 127.0.0.1 reach the most specific binding first.
    $addresses = @('127.0.0.1', '0.0.0.0', '::1', '::')
    $listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -in $addresses } |
        Sort-Object { $addresses.IndexOf($_.LocalAddress) } | Select-Object -First 1
    if (-not $listener) { return }
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)"
    if (-not $process) { return }

    $program = $script:ServicePrograms[$Name]
    $instance = @{
        ProcessId = $process.ProcessId; ProcessName = $process.Name; CreatedAt = $process.CreationDate
        WindowsService = $null; Executable = $null; Arguments = $null
    }

    # mysqld listens from a child of itself, and QuestDB from a java.exe child of questdb.exe.
    while ($true) {
        if ($process.Name -eq $program) {
            $windowsService = Get-CimInstance Win32_Service -Filter "ProcessId = $($process.ProcessId)" | Select-Object -First 1
            if ($windowsService) {
                $instance.WindowsService = $windowsService.Name
                return $instance
            }
        }
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($process.ParentProcessId)"
        if (-not $parent -or $parent.Name -ne $program) { break }
        $process = $parent
    }

    if ($process.Name -eq $program -and $process.ExecutablePath -and $process.CommandLine -match '^\s*(?:"[^"]*"|\S+)\s*(.*?)\s*$') {
        $arguments = $Matches[1]
        # A relative QuestDB data directory depends on a working directory that Windows does not expose,
        # and guessing wrong would silently create a second, empty database.
        if ($Name -ne 'questdb' -or $arguments -match '-d\s+"?(?:[A-Za-z]:[\\/]|\\\\)') {
            $instance.Executable = $process.ExecutablePath
            $instance.Arguments = $arguments
        }
    }
    return $instance
}

function Test-InstanceRunning {
    param([hashtable]$Instance)

    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($Instance.ProcessId)" -ErrorAction SilentlyContinue
    return [bool]($process -and $process.CreationDate -eq $Instance.CreatedAt)
}

function Get-ServiceSecurity {
    param([string]$WindowsService)

    $sddl = -join (& sc.exe sdshow $WindowsService)
    if ($LASTEXITCODE -ne 0) { throw "sc.exe could not read who may control Windows service $WindowsService (code $LASTEXITCODE)" }
    return [Security.AccessControl.RawSecurityDescriptor]::new($sddl.Trim())
}

function Test-ServiceRestartRight {
    param([string]$WindowsService, [Security.Principal.SecurityIdentifier[]]$Accounts)

    $granted = 0
    foreach ($entry in (Get-ServiceSecurity $WindowsService).DiscretionaryAcl) {
        if ($entry.AceType -eq 'AccessAllowed' -and $entry.SecurityIdentifier -in $Accounts) { $granted = $granted -bor $entry.AccessMask }
    }
    return ($granted -band $script:RestartRights) -eq $script:RestartRights
}

function Add-ServiceRestartRight {
    param([string]$WindowsService, [Security.Principal.SecurityIdentifier]$Account)

    $security = Get-ServiceSecurity $WindowsService
    $entry = [Security.AccessControl.CommonAce]::new('None', 'AccessAllowed', $script:RestartRights, $Account, $false, $null)
    $security.DiscretionaryAcl.InsertAce($security.DiscretionaryAcl.Count, $entry)
    & sc.exe sdset $WindowsService $security.GetSddlForm('All') | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "sc.exe could not change who may control Windows service $WindowsService (code $LASTEXITCODE)" }
}

function Invoke-ServiceControl {
    param([string]$Command, [string]$WindowsService, [int[]]$Accepted)

    & sc.exe $Command $WindowsService | Out-Null
    if ($LASTEXITCODE -eq 5) { throw "this account may not $Command Windows service $WindowsService. $script:RestartRightsHint" }
    if ($LASTEXITCODE -notin (@(0) + $Accepted)) { throw "sc.exe could not $Command Windows service $WindowsService (code $LASTEXITCODE)" }
}

function New-GuardedService {
    param([string]$Name, [int]$Port)

    $instance = Get-ServiceInstance $Name $Port
    if (-not $instance) {
        Write-Warning "[supervisor] $Name is not listening on port $Port, so it is not guarded"
        return
    }

    if ($instance.WindowsService) {
        Write-Host "[supervisor] guarding $Name on port ${Port}: Windows service $($instance.WindowsService)"
        # Groups leaves out Administrators unless this window has their rights.
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $mayRestart = try { Test-ServiceRestartRight $instance.WindowsService (@($identity.User) + @($identity.Groups)) } catch { $false }
        if (-not $mayRestart) {
            Write-Warning "[supervisor] this account may not restart Windows service $($instance.WindowsService), so the supervisor can only wait for $Name to return. $script:RestartRightsHint"
        }
    }
    elseif ($instance.Executable) {
        Write-Host "[supervisor] guarding $Name on port ${Port}: $($instance.Executable) (pid $($instance.ProcessId))"
    }
    else {
        Write-Warning "[supervisor] $Name on port $Port is served by $($instance.ProcessName) (pid $($instance.ProcessId)), whose start command cannot be repeated safely; the supervisor will only wait for it to return"
    }

    $healthUrl = if ($Name -eq 'questdb') { "http://127.0.0.1:$Port/exec?query=select%201" }
    return @{
        Name = $Name; Port = $Port; Instance = $instance; Process = $null; Attempts = 0
        UpSince = [DateTime]::UtcNow; DownSince = $null; NextStart = $null; WaitLoggedAt = $null
        HealthUrl = $healthUrl; Request = $null; NextRequest = [DateTime]::UtcNow; Unanswered = 0; HungRestarts = 0
    }
}

function Start-GuardedService {
    param([hashtable]$Service)

    $instance = $Service.Instance
    if ($instance.WindowsService) {
        # 1056: the service is already starting.
        Invoke-ServiceControl start $instance.WindowsService 1056
        return "windowsService=$($instance.WindowsService)"
    }
    if (-not $instance.Executable) { throw 'its start command is unknown; start it manually' }

    New-Item -ItemType Directory -Force -Path $script:LocalLogs | Out-Null
    $logs = foreach ($stream in 'stdout', 'stderr') {
        $log = Join-Path $script:LocalLogs "$($Service.Name).$stream.log"
        # Keep what the dead instance printed; Start-Process truncates the file.
        if (Test-Path $log) { Move-Item $log "$log.previous" -Force }
        $log
    }
    $options = @{
        FilePath = $instance.Executable; WorkingDirectory = Split-Path $instance.Executable
        WindowStyle = 'Hidden'; PassThru = $true; RedirectStandardOutput = $logs[0]; RedirectStandardError = $logs[1]
    }
    if ($instance.Arguments) { $options.ArgumentList = $instance.Arguments }
    $Service.Process = Start-Process @options

    # start-local-services.ps1 refuses to start while this record names a dead process.
    if (Test-Path (Join-Path $script:LocalRun "$($Service.Name).json")) {
        Save-LocalProcessManifest $Service.Name $Service.Process.Id $instance.Executable $Service.Port
    }
    return "pid=$($Service.Process.Id)"
}

function Send-HealthRequest {
    param([string]$Url)

    if (-not $script:HealthClient) {
        Add-Type -AssemblyName System.Net.Http
        # A proxy would answer in place of a hung service.
        $script:HealthClient = [Net.Http.HttpClient]::new([Net.Http.HttpClientHandler]@{ UseProxy = $false })
        $script:HealthClient.Timeout = [TimeSpan]::FromSeconds($script:RequestTimeout)
        # Every request connects anew, because an open connection does not show that others still can.
        $script:HealthClient.DefaultRequestHeaders.ConnectionClose = $true
    }
    return $script:HealthClient.GetAsync($Url)
}

function Test-ServiceHung {
    param([hashtable]$Service)

    if (-not $Service.HealthUrl) { return $false }

    # The supervisor never waits for an answer. It looks for it again in every later round.
    if ($Service.Request) {
        if (-not $Service.Request.IsCompleted) { return $false }
        if ($Service.Request.Status -eq 'RanToCompletion') {
            # Even an error message shows that it is alive.
            $Service.Request.Result.Dispose()
            $Service.Unanswered = 0
            $Service.HungRestarts = 0
        }
        else { $Service.Unanswered += 1 }
        $Service.Request = $null
    }
    elseif ([DateTime]::UtcNow -ge $Service.NextRequest) {
        $Service.NextRequest = [DateTime]::UtcNow.AddSeconds($script:RequestInterval)
        $Service.Request = Send-HealthRequest $Service.HealthUrl
    }

    # Some starts take long, and stopping them again and again would never let one finish. So every restart that
    # brought no answer doubles the patience, from three minutes up to an hour.
    return $Service.Unanswered -ge $script:HungAfter * [Math]::Min(20, [Math]::Pow(2, $Service.HungRestarts))
}

function Stop-HungService {
    param([hashtable]$Service)

    # Someone may have replaced the instance unnoticed, so find out again what serves the port.
    $instance = Get-ServiceInstance $Service.Name $Service.Port
    if (-not $instance) { return }
    $Service.Instance = $instance

    if ($instance.WindowsService) {
        # 1061 and 1062: the service is already stopping or has stopped.
        Invoke-ServiceControl stop $instance.WindowsService 1061, 1062
    }
    elseif ($instance.Executable) { Stop-Process -Id $instance.ProcessId -Force }
    else { throw 'its start command is unknown; restart it manually' }
}

function Get-RoleRestartDelay {
    param([int]$Failures)

    # What keeps a role from running can be temporary, so it is retried forever, but slowly after ten quick failures.
    if ($Failures -ge 10) { return 300 }
    return 5
}

function Get-ServiceRestartDelay {
    param([int]$Attempts)

    return [Math]::Min(60, 5 * [Math]::Pow(2, $Attempts))
}

function Update-GuardedService {
    param([hashtable]$Service, [int[]]$ListeningPorts)

    $now = [DateTime]::UtcNow
    $label = "service=$($Service.Name) port=$($Service.Port)"

    if ($ListeningPorts -contains $Service.Port) {
        if ($Service.DownSince) {
            # Someone else may have brought back a different instance, so learn again what serves the port.
            $instance = try { Get-ServiceInstance $Service.Name $Service.Port } catch { $null }
            if ($instance) { $Service.Instance = $instance }
            $downtime = [int]($now - $Service.DownSince).TotalSeconds
            $Service.DownSince = $null
            $Service.WaitLoggedAt = $null
            $Service.Process = $null
            $Service.UpSince = $now
            Write-GuardianLog "[UP] $label downtime=${downtime}s"
            Write-Host "[supervisor] service recovered: $label downtime=${downtime}s"
        }
        elseif ($Service.Attempts -and ($now - $Service.UpSince).TotalSeconds -ge 60) {
            $Service.Attempts = 0
        }

        if (Test-ServiceHung $Service) {
            Write-GuardianLog "[HUNG] $label unanswered=$($Service.Unanswered)"
            Write-Warning "[supervisor] service hung: $label left $($Service.Unanswered) requests in a row without an answer; restarting it"
            $Service.Unanswered = 0
            $Service.HungRestarts += 1
            # Stopping it closes the port, and the rounds after that start it again.
            try { Stop-HungService $Service }
            catch {
                Write-GuardianLog "[FAIL] $label $($_.Exception.Message)"
                Write-Warning "[supervisor] could not stop ${label}: $($_.Exception.Message)"
            }
        }
        return
    }

    if (-not $Service.DownSince) {
        $delay = Get-ServiceRestartDelay $Service.Attempts
        $Service.Request = $null
        $Service.Unanswered = 0
        $Service.DownSince = $now
        $Service.NextStart = $now.AddSeconds($delay)
        Write-GuardianLog "[DOWN] $label"
        Write-Warning "[supervisor] service down: $label; restarting in ${delay}s"
        return
    }
    if ($now -lt $Service.NextStart) { return }

    # A copy that is still recovering or shutting down holds the data directory, so a second one could only fail.
    $busyId = $null
    if ($Service.Process -and -not $Service.Process.HasExited) { $busyId = $Service.Process.Id }
    elseif (Test-InstanceRunning $Service.Instance) { $busyId = $Service.Instance.ProcessId }
    if ($busyId) {
        $Service.NextStart = $now.AddSeconds(5)
        if (-not $Service.WaitLoggedAt -or ($now - $Service.WaitLoggedAt).TotalSeconds -ge 60) {
            $Service.WaitLoggedAt = $now
            Write-GuardianLog "[WAIT] $label pid=$busyId is running but not listening"
            Write-Warning "[supervisor] waiting for ${label}: pid $busyId is running but not listening"
        }
        return
    }

    $Service.Attempts += 1
    $delay = Get-ServiceRestartDelay $Service.Attempts
    $Service.NextStart = $now.AddSeconds($delay)
    try {
        $started = Start-GuardedService $Service
        Write-GuardianLog "[START] $label attempt=$($Service.Attempts) $started"
        Write-Host "[supervisor] service restarting: $label attempt=$($Service.Attempts) $started"
    }
    catch {
        Write-GuardianLog "[FAIL] $label attempt=$($Service.Attempts) $($_.Exception.Message)"
        Write-Warning "[supervisor] could not restart ${label}: $($_.Exception.Message); next attempt in ${delay}s"
    }
}

function Update-GuardedServices {
    param([hashtable[]]$Services)

    if (-not $Services) { return }
    try {
        $ports = @(Get-ListeningPorts)
        foreach ($service in $Services) { Update-GuardedService $service $ports }
    }
    catch {
        # A failed check must never stop the collectors.
        Write-Warning "[supervisor] service check failed: $($_.Exception.Message)"
    }
}
