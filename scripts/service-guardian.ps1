# Keeps MySQL, Redis and QuestDB running for start-all.ps1, which dot-sources this after local-services.ps1.
# A dead service is relaunched with the command that was serving its port. Rerunning start-local-services.ps1
# instead could initialize an empty MySQL or open a different QuestDB data directory.

$script:ServicePrograms = @{ mysql = 'mysqld.exe'; redis = 'redis-server.exe'; questdb = 'questdb.exe' }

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

function New-GuardedService {
    param([string]$Name, [int]$Port)

    $instance = Get-ServiceInstance $Name $Port
    if (-not $instance) {
        Write-Warning "[supervisor] $Name is not listening on port $Port, so it is not guarded"
        return
    }

    if ($instance.WindowsService) {
        Write-Host "[supervisor] guarding $Name on port ${Port}: Windows service $($instance.WindowsService)"
        $identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
        if (-not $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            Write-Warning "[supervisor] restarting Windows service $($instance.WindowsService) needs Administrator rights; run start.bat as Administrator to guard $Name"
        }
    }
    elseif ($instance.Executable) {
        Write-Host "[supervisor] guarding $Name on port ${Port}: $($instance.Executable) (pid $($instance.ProcessId))"
    }
    else {
        Write-Warning "[supervisor] $Name on port $Port is served by $($instance.ProcessName) (pid $($instance.ProcessId)), whose start command cannot be repeated safely; the supervisor will only wait for it to return"
    }

    return @{
        Name = $Name; Port = $Port; Instance = $instance; Process = $null; Attempts = 0
        UpSince = [DateTime]::UtcNow; DownSince = $null; NextStart = $null; WaitLoggedAt = $null
    }
}

function Start-GuardedService {
    param([hashtable]$Service)

    $instance = $Service.Instance
    if ($instance.WindowsService) {
        & sc.exe start $instance.WindowsService | Out-Null
        if ($LASTEXITCODE -eq 5) { throw "starting Windows service $($instance.WindowsService) needs Administrator rights" }
        # 1056: the service is already starting.
        if ($LASTEXITCODE -notin @(0, 1056)) { throw "sc.exe could not start Windows service $($instance.WindowsService) (code $LASTEXITCODE)" }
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
        return
    }

    if (-not $Service.DownSince) {
        $delay = Get-ServiceRestartDelay $Service.Attempts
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
