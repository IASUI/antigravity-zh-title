param(
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2 for GitHub HTTPS downloads on Windows PowerShell 5.1
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
}

function Test-LaunchedFromExplorer {
    try {
        if ($Host.Name -ne 'ConsoleHost') { return $false }
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $PID" -ErrorAction SilentlyContinue
        if (-not $proc) { return $false }
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.ParentProcessId)" -ErrorAction SilentlyContinue
        return ($null -ne $parent) -and ($parent.Name -ieq 'explorer.exe')
    } catch {
        return $false
    }
}

function Find-NodeRuntime {
    # 1. Prefer system node >= 18 if available
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        try {
            $verRaw = (& $nodeCmd.Source -v 2>$null).Trim().TrimStart('v')
            $major = 0
            if ([int]::TryParse(($verRaw.Split('.')[0]), [ref]$major) -and $major -ge 18) {
                return @{
                    Kind = 'node'
                    Path = $nodeCmd.Source
                    Version = "v$verRaw"
                }
            }
        } catch {
        }
    }

    # 2. Fallback to Antigravity bundled Electron/Node runtime (used natively by Antigravity Sidecars)
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity\Antigravity.exe'),
        (Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe')
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path -LiteralPath $p)) {
            return @{
                Kind = 'antigravity'
                Path = $p
                Version = 'bundled'
            }
        }
    }

    return $null
}

function Update-SidecarConfig {
    param(
        [string]$ConfigPath,
        [string]$SidecarId,
        [bool]$Remove,
        [hashtable]$Runtime
    )

    $configDir = Split-Path -Parent $ConfigPath
    if (-not (Test-Path -LiteralPath $configDir)) {
        New-Item -ItemType Directory -Force -Path $configDir | Out-Null
    }

    # Prefer Node/Antigravity JSON.stringify for clean 2-space UTF-8 output without escaping issues
    if ($null -ne $Runtime) {
        $tmpScript = Join-Path ([IO.Path]::GetTempPath()) ("agy_zh_cfg_" + [Guid]::NewGuid().ToString('N') + ".cjs")
        $jsCode = @'
const fs = require('fs');
const path = require('path');
const p = process.env.AGY_CFG_PATH;
const id = process.env.AGY_SIDECAR_ID;
const isRemove = process.env.AGY_CFG_REMOVE === '1';
fs.mkdirSync(path.dirname(p), { recursive: true });
let d = {};
if (fs.existsSync(p)) {
  const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
  if (raw) d = JSON.parse(raw);
}
if (isRemove) {
  if (d.sidecars && typeof d.sidecars === 'object') {
    delete d.sidecars[id];
    fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n', 'utf8');
  }
} else {
  if (!d.sidecars || typeof d.sidecars !== 'object' || Array.isArray(d.sidecars)) {
    d.sidecars = {};
  }
  d.sidecars[id] = { enabled: true };
  fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n', 'utf8');
}
'@
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [IO.File]::WriteAllText($tmpScript, $jsCode, $utf8NoBom)

        $prevCfg = $env:AGY_CFG_PATH
        $prevId = $env:AGY_SIDECAR_ID
        $prevRm = $env:AGY_CFG_REMOVE
        $prevElectron = $env:ELECTRON_RUN_AS_NODE
        try {
            $env:AGY_CFG_PATH = $ConfigPath
            $env:AGY_SIDECAR_ID = $SidecarId
            $env:AGY_CFG_REMOVE = if ($Remove) { '1' } else { '0' }
            if ($Runtime.Kind -eq 'antigravity') {
                $env:ELECTRON_RUN_AS_NODE = '1'
                $proc = Start-Process -FilePath $Runtime.Path -ArgumentList @($tmpScript) -Wait -PassThru -NoNewWindow
                if ($proc.ExitCode -ne 0) {
                    throw "Failed to update config.json via Antigravity runtime (exit code $($proc.ExitCode))."
                }
            } else {
                & $Runtime.Path $tmpScript
                if ($LASTEXITCODE -ne 0) {
                    throw "Failed to update config.json via node (exit code $LASTEXITCODE)."
                }
            }
            return
        } finally {
            Remove-Item -LiteralPath $tmpScript -Force -ErrorAction SilentlyContinue
            if ($null -eq $prevCfg) { Remove-Item Env:AGY_CFG_PATH -ErrorAction SilentlyContinue } else { $env:AGY_CFG_PATH = $prevCfg }
            if ($null -eq $prevId) { Remove-Item Env:AGY_SIDECAR_ID -ErrorAction SilentlyContinue } else { $env:AGY_SIDECAR_ID = $prevId }
            if ($null -eq $prevRm) { Remove-Item Env:AGY_CFG_REMOVE -ErrorAction SilentlyContinue } else { $env:AGY_CFG_REMOVE = $prevRm }
            if ($null -eq $prevElectron) { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue } else { $env:ELECTRON_RUN_AS_NODE = $prevElectron }
        }
    }

    # Pure PowerShell fallback if neither node nor Antigravity.exe was detected
    $obj = [ordered]@{}
    if (Test-Path -LiteralPath $ConfigPath) {
        $raw = [IO.File]::ReadAllText($ConfigPath, [Text.Encoding]::UTF8).TrimStart([char]0xFEFF).Trim()
        if ($raw) {
            $obj = $raw | ConvertFrom-Json
        }
    }
    if ($Remove) {
        if ($obj.PSObject.Properties['sidecars'] -and $null -ne $obj.sidecars) {
            if ($obj.sidecars.PSObject.Properties[$SidecarId]) {
                $obj.sidecars.PSObject.Properties.Remove($SidecarId)
            }
        }
    } else {
        if (-not $obj.PSObject.Properties['sidecars'] -or $null -eq $obj.sidecars) {
            $obj | Add-Member -NotePropertyName 'sidecars' -NotePropertyValue ([PSCustomObject]@{}) -Force
        }
        $obj.sidecars | Add-Member -NotePropertyName $SidecarId -NotePropertyValue ([PSCustomObject]@{ enabled = $true }) -Force
    }
    $jsonOut = ($obj | ConvertTo-Json -Depth 20) + "`n"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($ConfigPath, $jsonOut, $utf8NoBom)
}

$shouldPause = Test-LaunchedFromExplorer
$exitCode = 0

try {
    $isUninstall = $Uninstall.IsPresent -or ($env:AGY_ZH_UNINSTALL -eq '1')
    $sidecarId = 'auto-zh-title'
    $configRoot = Join-Path $env:USERPROFILE '.gemini\config'
    $targetDir = Join-Path $configRoot ('sidecars\' + $sidecarId)
    $configPath = Join-Path $configRoot 'config.json'
    $baseUrl = 'https://github.com/IASUI/antigravity-zh-title/releases/latest/download'

    $runtime = Find-NodeRuntime
    if ($null -eq $runtime) {
        Write-Host '[WARN] Neither system Node.js 18+ nor Antigravity.exe was found in default paths.' -ForegroundColor Yellow
        Write-Host '       Will continue using PowerShell JSON fallback; ensure Antigravity App is installed.' -ForegroundColor Yellow
    } else {
        Write-Host "[INFO] Runtime detected: $($runtime.Kind) ($($runtime.Version)) -> $($runtime.Path)" -ForegroundColor DarkGray
    }

    if ($isUninstall) {
        if (Test-Path -LiteralPath $configPath) {
            Update-SidecarConfig -ConfigPath $configPath -SidecarId $sidecarId -Remove $true -Runtime $runtime
        }
        if (Test-Path -LiteralPath $targetDir) {
            Remove-Item -Recurse -Force -LiteralPath $targetDir
        }
        Write-Host ''
        Write-Host '[OK] Uninstalled auto-zh-title sidecar and removed its config entry.' -ForegroundColor Green
        Write-Host '     Please restart Antigravity once for changes to take full effect.' -ForegroundColor Cyan
    } else {
        New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

        $scriptDir = $PSScriptRoot
        if ([string]::IsNullOrWhiteSpace($scriptDir) -and $MyInvocation.MyCommand.Path) {
            $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
        }
        $useLocal = (-not [string]::IsNullOrWhiteSpace($scriptDir)) -and
            (Test-Path -LiteralPath (Join-Path $scriptDir 'sidecar.json')) -and
            (Test-Path -LiteralPath (Join-Path $scriptDir 'worker.mjs'))

        foreach ($file in @('sidecar.json', 'worker.mjs')) {
            $dest = Join-Path $targetDir $file
            if ($useLocal) {
                Write-Host "[INFO] Copying local $file -> $dest"
                Copy-Item -Force -LiteralPath (Join-Path $scriptDir $file) -Destination $dest
            } else {
                Write-Host "[INFO] Downloading $file ..."
                Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/$file" -OutFile $dest
            }
        }

        Write-Host "[INFO] Merging sidecar config into $configPath ..."
        Update-SidecarConfig -ConfigPath $configPath -SidecarId $sidecarId -Remove $false -Runtime $runtime

        Write-Host ''
        Write-Host '[OK] Installed Antigravity auto-zh-title sidecar successfully!' -ForegroundColor Green
        Write-Host "     Sidecar dir : $targetDir"
        Write-Host "     Config file : $configPath"
        Write-Host '     Please restart Antigravity once to start the background daemon.' -ForegroundColor Cyan
    }
} catch {
    $exitCode = 1
    Write-Host ''
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
} finally {
    if ($shouldPause) {
        Write-Host ''
        Read-Host 'Press Enter to close this window'
    }
}

if ($exitCode -ne 0) {
    exit $exitCode
}
