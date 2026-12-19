<#
.SYNOPSIS
  Prepares and tests a Windows ABB Virtual Controller VM for RWS Studio students.

.DESCRIPTION
  Run inside the Windows VM (PowerShell 5.1+). Checks CPU architecture, VMware Tools,
  domain/VPN reachability to your ABB license server, local ABB RWS HTTP response,
  and optionally configures Windows portproxy + Defender Firewall so the macOS/Linux/Windows
  host can reach ABB Virtual Controller's RWS port over VMware NAT or Host-Only networking.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\windows_abb_guest_setup.ps1 -LicenseServer lic.uni.edu

.EXAMPLE
  # Run as Administrator when preparing the student Windows VM template:
  powershell -ExecutionPolicy Bypass -File .\windows_abb_guest_setup.ps1 -LicenseServer 27000@lic.uni.edu -ApplyPortProxy
#>
param(
  [string]$LicenseServer = "",
  [int]$VcLocalPort = 80,
  [int]$ExternalPort = 80,
  [switch]$ApplyPortProxy
)

$ErrorActionPreference = "Stop"
$script:Failed = $false

function Write-Check([string]$Status, [string]$Label, [string]$Detail) {
  $color = switch ($Status) {
    "PASS" { "Green" }
    "WARN" { "Yellow" }
    "FAIL" { "Red" }
    default { "Cyan" }
  }
  if ($Status -eq "FAIL") { $script:Failed = $true }
  Write-Host ("[{0}] {1}: {2}" -f $Status, $Label, $Detail) -ForegroundColor $color
}

function Test-IsAdmin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $p = New-Object Security.Principal.WindowsPrincipal($id)
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

Write-Host "=== RWS Studio - Windows ABB Guest Diagnostic & Setup ===" -ForegroundColor Cyan

# 1. Guest architecture & VMware Tools
$arch = $env:PROCESSOR_ARCHITECTURE
Write-Check "INFO" "Windows Architecture" "$arch (OS build $([Environment]::OSVersion.Version))"
$vmtools = Get-Service -Name "VMTools" -ErrorAction SilentlyContinue
if ($vmtools -and $vmtools.Status -eq "Running") {
  Write-Check "PASS" "VMware Tools" "VMTools service is running (enables guest IP discovery & clean soft stop)."
} else {
  Write-Check "WARN" "VMware Tools" "VMTools service not running; install VMware Tools so RWS Studio can auto-detect guest IP."
}

# 2. Guest IPv4 addresses
$ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
  Select-Object -ExpandProperty IPAddress)
if ($ips.Count -gt 0) {
  Write-Check "PASS" "Guest IPv4" ($ips -join ", ")
} else {
  Write-Check "FAIL" "Guest IPv4" "No non-loopback IPv4 lease found. Check VMware NAT / Host-Only network adapter."
}

# 3. Domain / ABB license server check
$envHints = @()
foreach ($v in @("LSHOST", "LSFORCEHOST", "LM_LICENSE_FILE", "ABB_LICENSE_SERVER")) {
  $val = [Environment]::GetEnvironmentVariable($v, "Machine")
  if (-not $val) { $val = [Environment]::GetEnvironmentVariable($v, "User") }
  if ($val) { $envHints += "$v=$val" }
}
if ($envHints.Count -gt 0) {
  Write-Check "INFO" "License Env Vars" ($envHints -join "; ")
}

if ($LicenseServer) {
  $licHost = $LicenseServer.Trim()
  $licPort = 0
  if ($licHost -match "^(\d+)@(.+)$") {
    $licPort = [int]$Matches[1]; $licHost = $Matches[2]
  } elseif ($licHost -match "^([^:]+):(\d+)$") {
    $licHost = $Matches[1]; $licPort = [int]$Matches[2]
  }
  try {
    $dns = Resolve-DnsName -Name $licHost -ErrorAction Stop | Where-Object { $_.IPAddress } | Select-Object -First 1
    Write-Check "PASS" "License DNS" ("Resolved {0} -> {1}" -f $licHost, $dns.IPAddress)
    $portsToTry = if ($licPort -gt 0) { @($licPort) } else { @(27000, 5093, 443) }
    $opened = $null
    foreach ($pt in $portsToTry) {
      if (Test-NetConnection -ComputerName $licHost -Port $pt -InformationLevel Quiet -WarningAction SilentlyContinue) {
        $opened = $pt; break
      }
    }
    if ($opened) {
      Write-Check "PASS" "License TCP Port" ("Reached {0}:{1}" -f $licHost, $opened)
    } else {
      Write-Check "WARN" "License TCP Port" ("No TCP handshake on {0} (ports {1}). Note: Sentinel RMS commonly uses UDP 5093; verify status in ABB License Manager." -f $licHost, ($portsToTry -join ","))
    }
  } catch {
    Write-Check "FAIL" "License DNS" ("Could not resolve '{0}'. Connect host/guest to campus network or VPN." -f $licHost)
  }
}

# 4. Local ABB RWS HTTP check
$iis = Get-Service -Name "W3SVC" -ErrorAction SilentlyContinue
if ($iis -and $iis.Status -eq "Running" -and ($VcLocalPort -eq 80 -or $ExternalPort -eq 80)) {
  Write-Check "WARN" "Windows IIS (W3SVC)" "IIS is running and may conflict with port 80."
}

$rwsUrl = "http://127.0.0.1:$VcLocalPort/rw/system?json=1"
$rwsUp = $false
try {
  $req = [System.Net.HttpWebRequest]::Create($rwsUrl)
  $req.Timeout = 2500
  $req.AllowAutoRedirect = $false
  $resp = $req.GetResponse()
  $code = [int]$resp.StatusCode
  $resp.Close()
  $rwsUp = $true
  Write-Check "PASS" "Local ABB RWS" "Responded HTTP $code at $rwsUrl"
} catch [System.Net.WebException] {
  $httpResp = $_.Exception.Response
  if ($httpResp) {
    $code = [int]$httpResp.StatusCode
    $www = $httpResp.Headers["WWW-Authenticate"]
    if ($code -eq 401 -and $www -match "Digest|robapi|rws") {
      $rwsUp = $true
      Write-Check "PASS" "Local ABB RWS" "Genuine ABB RWS Digest challenge (HTTP 401) at $rwsUrl"
    } else {
      Write-Check "FAIL" "Local ABB RWS" "Port $VcLocalPort returned HTTP $code (WWW-Authenticate: '$www'), not ABB RWS."
    }
  } else {
    Write-Check "WARN" "Local ABB RWS" "No response at $rwsUrl. Start an ABB Virtual Controller station before connecting."
  }
}

# 5. External listener / portproxy + Windows Firewall
$listeners = @(Get-NetTCPConnection -State Listen -LocalPort $VcLocalPort -ErrorAction SilentlyContinue)
$wildcard = $listeners | Where-Object { $_.LocalAddress -in @("0.0.0.0", "::") }

if ($ApplyPortProxy) {
  if (-not (Test-IsAdmin)) {
    Write-Check "FAIL" "ApplyPortProxy" "Re-run PowerShell as Administrator to configure portproxy and Windows Firewall."
  } else {
    $fwPort = $ExternalPort
    if ($wildcard) {
      $fwPort = $VcLocalPort
      Write-Check "INFO" "Portproxy" "ABB RWS already listens on wildcard 0.0.0.0/:::$VcLocalPort; portproxy not needed."
    } else {
      $portToBind = $ExternalPort
      $existingExt = Get-NetTCPConnection -State Listen -LocalPort $portToBind -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -in @("0.0.0.0", "::") }
      if ($existingExt -and $portToBind -eq 80) {
        $portToBind = 8080
        Write-Check "WARN" "Port 80 Reserved" "0.0.0.0:80 is reserved by Windows HTTP.sys; exposing ABB RWS on external port 8080 instead."
      }
      & netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=$portToBind 2>$null | Out-Null
      & netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=$portToBind connectaddress=127.0.0.1 connectport=$VcLocalPort | Out-Null
      $fwPort = $portToBind
      Write-Check "PASS" "Portproxy" "Forwarded 0.0.0.0:$portToBind -> 127.0.0.1:$VcLocalPort"
    }
    $ruleName = "RWS Studio ABB VC (TCP $fwPort)"
    Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Out-Null
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $fwPort -Profile Any | Out-Null
    Write-Check "PASS" "Windows Firewall" "Allowed inbound TCP port $fwPort ($ruleName)"
    $ExternalPort = $fwPort
  }
} else {
  $proxyTxt = (& netsh interface portproxy show v4tov4) -join "`n"
  if ($wildcard -or ($proxyTxt -match "127\.0\.0\.1\s+$VcLocalPort")) {
    Write-Check "PASS" "External Exposure" "RWS port is exposed beyond guest 127.0.0.1."
  } else {
    Write-Check "WARN" "External Exposure" "ABB VC may only bind 127.0.0.1. Re-run as Administrator with -ApplyPortProxy."
  }
}

if ($ips.Count -gt 0) {
  Write-Host "`nRWS Studio connection target from host: $($ips[0]):$ExternalPort (or leave 127.0.0.1:$ExternalPort for VMware Tools auto-discovery)" -ForegroundColor Cyan
}
if ($script:Failed) { exit 1 }
