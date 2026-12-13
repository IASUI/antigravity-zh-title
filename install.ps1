param(
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$isUninstall = $Uninstall.IsPresent -or ($env:AGY_ZH_UNINSTALL -eq '1')

$sidecarId = 'auto-zh-title'
$configRoot = Join-Path $env:USERPROFILE '.gemini\config'
$targetDir = Join-Path $configRoot ('sidecars\' + $sidecarId)
$configPath = Join-Path $configRoot 'config.json'
$baseUrl = 'https://github.com/IASUI/antigravity-zh-title/releases/latest/download'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw '未检测到 Node.js，请先安装 Node.js 18+（https://nodejs.org/）后再运行本脚本。'
}

$nodeVerRaw = (& node -v).Trim().TrimStart('v')
$nodeMajor = 0
if (-not [int]::TryParse(($nodeVerRaw.Split('.')[0]), [ref]$nodeMajor) -or $nodeMajor -lt 18) {
    throw "当前 Node.js 版本为 v$nodeVerRaw，需要 Node.js 18 及以上版本。"
}

if ($isUninstall) {
    if (Test-Path $configPath) {
        $env:AGY_CFG_PATH = $configPath
        $env:AGY_SIDECAR_ID = $sidecarId
        $jsUninstall = @'
const fs = require('fs');
const p = process.env.AGY_CFG_PATH;
const id = process.env.AGY_SIDECAR_ID;
const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
const d = JSON.parse(raw);
if (d.sidecars && typeof d.sidecars === 'object') {
  delete d.sidecars[id];
  fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n', 'utf8');
}
'@
        & node -e $jsUninstall
        Remove-Item Env:AGY_CFG_PATH -ErrorAction SilentlyContinue
        Remove-Item Env:AGY_SIDECAR_ID -ErrorAction SilentlyContinue
    }
    if (Test-Path $targetDir) {
        Remove-Item -Recurse -Force -Path $targetDir
    }
    Write-Host '已完成卸载：已移除 auto-zh-title Sidecar 及配置项。' -ForegroundColor Green
    Write-Host '请重启一次 Antigravity 客户端使其完全生效。' -ForegroundColor Cyan
    return
}

New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

$useLocal = (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) -and
    (Test-Path (Join-Path $PSScriptRoot 'sidecar.json')) -and
    (Test-Path (Join-Path $PSScriptRoot 'worker.mjs'))

foreach ($file in @('sidecar.json', 'worker.mjs')) {
    $dest = Join-Path $targetDir $file
    if ($useLocal) {
        Copy-Item -Force -Path (Join-Path $PSScriptRoot $file) -Destination $dest
    } else {
        Write-Host "正在下载 $file ..."
        Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/$file" -OutFile $dest
    }
}

$env:AGY_CFG_PATH = $configPath
$env:AGY_SIDECAR_ID = $sidecarId
$jsInstall = @'
const fs = require('fs');
const path = require('path');
const p = process.env.AGY_CFG_PATH;
const id = process.env.AGY_SIDECAR_ID;
fs.mkdirSync(path.dirname(p), { recursive: true });
let d = {};
if (fs.existsSync(p)) {
  const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
  if (raw) d = JSON.parse(raw);
}
if (!d.sidecars || typeof d.sidecars !== 'object' || Array.isArray(d.sidecars)) {
  d.sidecars = {};
}
d.sidecars[id] = { enabled: true };
fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n', 'utf8');
'@
& node -e $jsInstall
Remove-Item Env:AGY_CFG_PATH -ErrorAction SilentlyContinue
Remove-Item Env:AGY_SIDECAR_ID -ErrorAction SilentlyContinue

Write-Host ''
Write-Host '安装成功！已部署 Antigravity 侧边栏中文标题守护（auto-zh-title）。' -ForegroundColor Green
Write-Host "安装目录: $targetDir"
Write-Host '请重启一次 Antigravity 客户端即可自动生效。' -ForegroundColor Cyan
