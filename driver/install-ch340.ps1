<#
    Installs the CH340 / CH341 USB-to-serial driver bundled with the ACS-15 tool.

    The package in .\ch340 is the official WCH CH341SER driver for Windows
    (x86 + x64), installed through pnputil so no GUI is required.
    Must run elevated - driver\install-ch340.cmd requests UAC automatically.

    Exit codes: 0 = ok, 2 = not elevated, 3 = package missing, 4 = install failed.
#>
[CmdletBinding()]
param([switch]$Quiet)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$inf = Join-Path $root 'ch340\CH341SER.INF'
$setup = Join-Path $root 'ch340\SETUP.EXE'
function Test-Admin {
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function Get-PnputilBlocks {
    param([string[]]$Arguments)

    $pnputil = Join-Path $env:SystemRoot 'System32\pnputil.exe'
    if (-not (Test-Path -LiteralPath $pnputil)) { return $null }
    $lines = & $pnputil @Arguments 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $lines) { return $null }

    $blocks = New-Object System.Collections.ArrayList
    $current = $null
    foreach ($line in $lines) {
        if ($line -match '^Instance ID:\s+(.+?)\s*$') {
            if ($current) { [void]$blocks.Add(($current -join "`n")) }
            $current = @($line)
        } elseif ($current) {
            $current += $line
        }
    }
    if ($current) { [void]$blocks.Add(($current -join "`n")) }
    return $blocks
}

function Get-Ch340State {
    $ports = Get-PnputilBlocks -Arguments @('/enum-devices', '/connected', '/class', 'Ports')
    if ($ports) {
        $ch340 = @($ports | Where-Object { $_ -match 'CH34' })
        if ($ch340.Count -gt 0) {
            if (@($ch340 | Where-Object { $_ -match 'Status:\s+Started' }).Count -eq $ch340.Count) { return 'OK' }
            return 'PROBLEM'
        }
    }
    $problems = Get-PnputilBlocks -Arguments @('/enum-devices', '/connected', '/problem')
    if ($problems) {
        if (@($problems | Where-Object { $_ -match 'VID_1A86&PID_7523' }).Count -gt 0) { return 'PROBLEM' }
        return 'ABSENT'
    }
    return 'UNKNOWN'
}

Write-Host ''
Write-Host '  CH340 driver setup - ACS-15 JPOS Web Tool'
Write-Host '  -----------------------------------------'
Write-Host ''

if (-not (Test-Admin)) {
    Write-Host '  ERROR: administrator rights are required.' -ForegroundColor Red
    Write-Host '  Please start driver\install-ch340.cmd instead (it asks for elevation).'
    if (-not $Quiet) { Read-Host '  Press Enter to close' | Out-Null }
    exit 2
}

if (-not (Test-Path -LiteralPath $inf)) {
    Write-Host "  ERROR: driver package not found: $inf" -ForegroundColor Red
    Write-Host '  Reinstall the tool folder - the driver\ch340 directory is missing.'
    if (-not $Quiet) { Read-Host '  Press Enter to close' | Out-Null }
    exit 3
}

$before = Get-Ch340State
Write-Host ("  Device state before install: {0}" -f $before)
if ($before -eq 'OK') {
    Write-Host '  The CH340 driver is already installed and working.' -ForegroundColor Green
    if (-not $Quiet) { Read-Host '  Press Enter to close' | Out-Null }
    exit 0
}

Write-Host ''
Write-Host '  Installing the driver package (pnputil /add-driver /install)...'

$output = & pnputil.exe /add-driver $inf /install 2>&1
$code = $LASTEXITCODE
foreach ($line in $output) { Write-Host ("    " + $line) }

Start-Sleep -Seconds 1
$after = Get-Ch340State

Write-Host ''
Write-Host ("  Device state after install: {0}" -f $after)

if ($code -eq 0 -and $after -ne 'PROBLEM') {
    Write-Host ''
    if ($after -eq 'OK') {
        Write-Host '  Driver installed. The COM port is ready.' -ForegroundColor Green
    } else {
        Write-Host '  Driver installed into the Windows driver store.' -ForegroundColor Green
        Write-Host '  Plug the scale in - the COM port will appear automatically.' -ForegroundColor Green
    }
    if (-not $Quiet) { Read-Host '  Press Enter to close' | Out-Null }
    exit 0
}

Write-Host ''
Write-Host '  pnputil could not finish the installation.' -ForegroundColor Yellow
if (Test-Path -LiteralPath $setup) {
    Write-Host '  Starting the WCH graphical installer as a fallback...'
    try {
        Start-Process -FilePath $setup -Wait
    } catch {
        Write-Host ("  Could not start SETUP.EXE: {0}" -f $_.Exception.Message) -ForegroundColor Red
    }
    $afterSetup = Get-Ch340State
    if ($afterSetup -eq 'OK') {
        Write-Host '  Driver installed by SETUP.EXE.' -ForegroundColor Green
        if (-not $Quiet) { Read-Host '  Press Enter to close' | Out-Null }
        exit 0
    }
}

Write-Host '  If the device still has a warning sign, open Device Manager, right-click the'
Write-Host '  unknown device, choose "Update driver" -> "Browse" -> this folder:'
Write-Host ("    {0}" -f (Join-Path $root 'ch340'))
if (-not $Quiet) { Read-Host '  Press Enter to close' | Out-Null }
exit 4
