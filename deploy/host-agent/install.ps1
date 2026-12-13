<#
.SYNOPSIS
  Install or uninstall the Maple Host Agent (OpenTelemetry Collector Contrib) on Windows.

.DESCRIPTION
  Downloads otelcol-contrib, verifies its SHA-256 checksum, writes a hardened
  config (host metrics, OTLP on loopback for local apps) to
  C:\ProgramData\MapleAgent\config.yaml, validates it, and registers the
  `maple-agent` Windows Service. Host logs (Windows event log) and process
  metrics are off: uncomment their pipeline in the config. Set MAPLE_OTLP=off
  to install without the OTLP receiver.

.EXAMPLE
  $env:MAPLE_INGEST_KEY = "YOUR_MAPLE_INGEST_KEY"
  irm https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.ps1 | iex

.EXAMPLE
  $env:MAPLE_UNINSTALL = "1"
  irm https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.ps1 | iex
#>

[CmdletBinding()]
param(
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$OtelColVersion   = if ($env:OTELCOL_VERSION)   { $env:OTELCOL_VERSION }   else { "0.141.0" }
$MapleEndpoint    = if ($env:MAPLE_ENDPOINT)    { $env:MAPLE_ENDPOINT }    else { "https://ingest.maple.dev" }
$MapleEnvironment = if ($env:MAPLE_ENVIRONMENT) { $env:MAPLE_ENVIRONMENT } else { "production" }
$MapleOtlpBind    = if ($env:MAPLE_OTLP_BIND)   { $env:MAPLE_OTLP_BIND }   else { "127.0.0.1" }
$MapleOtlp        = if ($env:MAPLE_OTLP)        { $env:MAPLE_OTLP }        else { "auto" }
$MapleIngestKey   = $env:MAPLE_INGEST_KEY

$InstallDir  = Join-Path $env:ProgramFiles "MapleAgent"
$DataDir     = Join-Path $env:ProgramData "MapleAgent"
$BinaryPath  = Join-Path $InstallDir "otelcol-contrib.exe"
$ConfigPath  = Join-Path $DataDir "config.yaml"
$ServiceName = "maple-agent"

# True when the port cannot be bound on the address, so something else holds it.
# A name (localhost) is resolved first, IPv4 preferred as the collector does; an address
# that cannot be read is not checked, and the collector reports it at start.
function Test-PortInUse {
  param([string]$Address, [int]$Port)
  $ip = $null
  if (-not [System.Net.IPAddress]::TryParse($Address, [ref]$ip)) {
    try {
      $resolved = [System.Net.Dns]::GetHostAddresses($Address)
    } catch {
      return $false
    }
    $ip = $resolved | Where-Object { $_.AddressFamily -eq "InterNetwork" } | Select-Object -First 1
    if ($null -eq $ip) { $ip = $resolved | Select-Object -First 1 }
  }
  if ($null -eq $ip) { return $false }
  $listener = [System.Net.Sockets.TcpListener]::new($ip, $Port)
  try {
    $listener.Start()
    $listener.Stop()
    return $false
  } catch {
    return $true
  }
}

function Assert-Admin {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Please run PowerShell as Administrator to install or uninstall Maple Host Agent."
  }
}

Assert-Admin

if ($Uninstall -or $env:MAPLE_UNINSTALL -eq "1") {
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($svc) {
    if ($svc.Status -ne "Stopped") {
      Stop-Service -Name $ServiceName -Force
    }
    sc.exe delete $ServiceName | Out-Null
  }
  if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir }
  if (Test-Path $DataDir)    { Remove-Item -Recurse -Force $DataDir }
  Write-Host "Maple Host Agent uninstalled."
  return
}

if ([string]::IsNullOrWhiteSpace($MapleIngestKey)) {
  throw "MAPLE_INGEST_KEY environment variable is required."
}

$arch = switch ($env:PROCESSOR_ARCHITECTURE) {
  "AMD64" { "amd64" }
  "ARM64" { throw "otelcol-contrib publishes no Windows ARM64 build. Install on an x64 host." }
  default { throw "Unsupported Windows architecture: $env:PROCESSOR_ARCHITECTURE" }
}

$archiveName = "otelcol-contrib_${OtelColVersion}_windows_${arch}.tar.gz"
$baseUrl     = "https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${OtelColVersion}"
$tmpDir      = Join-Path ([System.IO.Path]::GetTempPath()) ("maple-agent-" + [guid]::NewGuid().ToString("N"))

New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
  $archivePath   = Join-Path $tmpDir $archiveName
  $checksumsPath = Join-Path $tmpDir "checksums.txt"

  Write-Host "Downloading otelcol-contrib v${OtelColVersion} (windows/${arch})..."
  Invoke-WebRequest -Uri "${baseUrl}/${archiveName}" -OutFile $archivePath -UseBasicParsing
  $checksumsName = "opentelemetry-collector-releases_otelcol-contrib_windows_checksums.txt"
  Invoke-WebRequest -Uri "${baseUrl}/${checksumsName}" -OutFile $checksumsPath -UseBasicParsing

  $expectedLine = Select-String -Path $checksumsPath -Pattern "  $([regex]::Escape($archiveName))$" | Select-Object -First 1
  if ($expectedLine) {
    $expectedHash = ($expectedLine.Line -split "\s+")[0].ToLowerInvariant()
    $actualHash   = (Get-FileHash -Path $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
      throw "Checksum mismatch for ${archiveName}: expected ${expectedHash}, got ${actualHash}"
    }
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

  # Stop existing service before replacing the binary.
  $existingSvc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($existingSvc -and $existingSvc.Status -ne "Stopped") {
    Stop-Service -Name $ServiceName -Force
  }

  # A busy OTLP port would stop the whole agent, host metrics included.
  if ($MapleOtlp -notin @("on", "off", "auto")) {
    throw "MAPLE_OTLP must be on, off or auto."
  }
  if ($MapleOtlp -eq "auto") {
    $MapleOtlp = "on"
    foreach ($port in 4317, 4318) {
      if (Test-PortInUse -Address $MapleOtlpBind -Port $port) {
        Write-Warning "Port ${port} on ${MapleOtlpBind} is in use: installing without the OTLP receiver. Free the port and rerun to turn it on, or set MAPLE_OTLP=on to skip this check."
        $MapleOtlp = "off"
        break
      }
    }
  }

  tar.exe -xzf $archivePath -C $tmpDir otelcol-contrib.exe
  Copy-Item -Path (Join-Path $tmpDir "otelcol-contrib.exe") -Destination $BinaryPath -Force

  $configContent = @"
extensions:
  health_check:
    endpoint: 127.0.0.1:13133

receivers:
  # Apps on this host send OTLP here. OTLP has no auth, so it listens on
  # loopback only. Set MAPLE_OTLP_BIND to another address only behind a firewall.
  otlp:
    protocols:
      grpc:
        endpoint: `${env:MAPLE_OTLP_BIND:-127.0.0.1}:4317
      http:
        endpoint: `${env:MAPLE_OTLP_BIND:-127.0.0.1}:4318

  # Windows event log, one receiver per channel.
  # Not started until the logs/host pipeline is on.
  windowseventlog/application:
    channel: application
  windowseventlog/system:
    channel: system

  # One set of series per running process, so it scrapes less often.
  # Not started until the metrics/process pipeline is on.
  hostmetrics/process:
    collection_interval: 60s
    scrapers:
      process:
        mute_process_all_errors: true

  hostmetrics:
    collection_interval: 30s
    scrapers:
      cpu:
        metrics:
          system.cpu.utilization:
            enabled: true
      memory:
        metrics:
          system.memory.utilization:
            enabled: true
      paging: {}
      disk: {}
      filesystem:
        metrics:
          system.filesystem.utilization:
            enabled: true
      network:
        exclude:
          interfaces:
            - "^Loopback.*"
          match_type: regexp
      processes: {}

processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 256
    spike_limit_mib: 64

  resourcedetection:
    detectors: [env, ec2, gcp, azure, system]
    timeout: 5s
    override: false

  resource/env:
    attributes:
      - key: deployment.environment.name
        value: `${env:MAPLE_ENVIRONMENT:-production}
        action: insert
      - key: deployment.environment
        value: `${env:MAPLE_ENVIRONMENT:-production}
        action: insert

  batch:
    timeout: 10s
    send_batch_size: 2048

exporters:
  otlphttp/maple:
    endpoint: `${env:MAPLE_ENDPOINT:-https://ingest.maple.dev}
    compression: gzip
    headers:
      x-maple-ingest-key: `${env:MAPLE_INGEST_KEY}
    retry_on_failure:
      enabled: true
      initial_interval: 1s
      max_interval: 30s
      max_elapsed_time: 300s
    sending_queue:
      enabled: true
      num_consumers: 4
      queue_size: 5000

service:
  extensions: [health_check]
  pipelines:
    metrics:
      receivers: [hostmetrics]
      processors: [memory_limiter, resourcedetection, resource/env, batch]
      exporters: [otlphttp/maple]

    # Local apps. Remove these three pipelines to close 4317 and 4318.
    # No resource/env here: an app names its own environment.
    traces/apps:
      receivers: [otlp]
      processors: [memory_limiter, resourcedetection, batch]
      exporters: [otlphttp/maple]
    metrics/apps:
      receivers: [otlp]
      processors: [memory_limiter, resourcedetection, batch]
      exporters: [otlphttp/maple]
    logs/apps:
      receivers: [otlp]
      processors: [memory_limiter, resourcedetection, batch]
      exporters: [otlphttp/maple]

    # Host logs. Off because it adds ingest volume. Uncomment the four lines,
    # then restart the maple-agent service.
    # logs/host:
    #   receivers: [windowseventlog/application, windowseventlog/system]
    #   processors: [memory_limiter, resourcedetection, resource/env, batch]
    #   exporters: [otlphttp/maple]

    # Process metrics. Off because it adds ingest volume. Uncomment the four
    # lines, then restart the maple-agent service.
    # metrics/process:
    #   receivers: [hostmetrics/process]
    #   processors: [memory_limiter, resourcedetection, resource/env, batch]
    #   exporters: [otlphttp/maple]
"@

  if ($MapleOtlp -eq "off") {
    # Drop the app pipelines. A receiver in no pipeline is not started.
    $configContent = $configContent -replace '(?s)    # Local apps\..*?(?=    # Host logs\.)', ''
  }

  Set-Content -Path $ConfigPath -Value $configContent -Encoding UTF8

  # Restrict DataDir ACL to Administrators and SYSTEM before persisting credentials.
  icacls $DataDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" | Out-Null

  # Validate config before registering/starting the service.
  $env:MAPLE_ENDPOINT    = $MapleEndpoint
  $env:MAPLE_ENVIRONMENT = $MapleEnvironment
  $env:MAPLE_OTLP_BIND   = $MapleOtlpBind
  & $BinaryPath validate --config="$ConfigPath" | Out-Null

  if (-not $existingSvc) {
    $binCmd = "`"$BinaryPath`" --config=`"$ConfigPath`""
    sc.exe create $ServiceName binPath= $binCmd start= auto DisplayName= "Maple Host Agent" | Out-Null
    sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null
  }

  # Scope env vars to this Windows Service only via registry MultiString Environment key
  # so MAPLE_INGEST_KEY is not exposed globally to non-admin users.
  $svcRegPath = "HKLM:\SYSTEM\CurrentControlSet\Services\${ServiceName}"
  $svcEnv = @(
    "MAPLE_INGEST_KEY=${MapleIngestKey}",
    "MAPLE_ENDPOINT=${MapleEndpoint}",
    "MAPLE_ENVIRONMENT=${MapleEnvironment}",
    "MAPLE_OTLP_BIND=${MapleOtlpBind}"
  )
  Set-ItemProperty -Path $svcRegPath -Name "Environment" -Value $svcEnv -Type MultiString

  Start-Service -Name $ServiceName

  $healthy = $false
  for ($i = 0; $i -lt 10; $i++) {
    try {
      $resp = Invoke-WebRequest -Uri "http://127.0.0.1:13133/" -UseBasicParsing -TimeoutSec 2
      if ($resp.StatusCode -eq 200) {
        $healthy = $true
        break
      }
    } catch {
      Start-Sleep -Seconds 1
    }
  }

  if ($healthy) {
    Write-Host "Maple Host Agent is healthy (http://127.0.0.1:13133/)."
  } else {
    Write-Warning "Service started, but http://127.0.0.1:13133/ did not respond within 10s."
  }

  Write-Host ""
  Write-Host "Installed Maple Host Agent (Windows Service):"
  Write-Host "  Config:  ${ConfigPath}"
  if ($MapleOtlp -eq "off") {
    Write-Host "  OTLP:    off"
  } else {
    Write-Host "  OTLP:    ${MapleOtlpBind}:4317 (gRPC), ${MapleOtlpBind}:4318 (HTTP)"
  }
  Write-Host "  Service: Get-Service ${ServiceName}"
}
finally {
  if (Test-Path $tmpDir) {
    Remove-Item -Recurse -Force $tmpDir
  }
}
