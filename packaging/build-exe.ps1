$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$Root = Split-Path -Parent $PSScriptRoot
$CacheDir = Join-Path $PSScriptRoot "_cache"
$SrsZip = Join-Path $CacheDir "SRS-Windows-x86_64-8.0-d4.zip"
$SrsExtract = Join-Path $CacheDir "srs-win\SRS-Windows-x86_64-8.0-d4"
$StageDir = Join-Path $CacheDir "stage"
$PayloadZip = Join-Path $CacheDir "payload.zip"
$OutExe = Join-Path $Root "远程调度系统.exe"
$Csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$SrsUrl = "https://github.com/ossrs/srs/releases/download/v8.0-d4/SRS-Windows-x86_64-8.0-d4.zip"

New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null

# 1. Ensure native SRS 8 Windows binary
if (-not (Test-Path (Join-Path $SrsExtract "objs\srs.exe"))) {
    if (-not (Test-Path $SrsZip)) {
        Write-Host "[1/6] Downloading native SRS 8 Windows x64..." -ForegroundColor Cyan
        curl.exe -L --progress-bar -o $SrsZip $SrsUrl
    }
    Write-Host "[1/6] Extracting SRS 8 Windows x64..." -ForegroundColor Cyan
    Expand-Archive -Force -Path $SrsZip -DestinationPath (Join-Path $CacheDir "srs-win")
} else {
    Write-Host "[1/6] Using cached native SRS 8 binary." -ForegroundColor Green
}

# 2. Build platform + mobile frontends
Write-Host "[2/6] Building platform & mobile Vue3 bundles..." -ForegroundColor Cyan
Push-Location (Join-Path $Root "platform")
npm run build
if ($LASTEXITCODE -ne 0) { throw "platform build failed" }
Pop-Location

Push-Location (Join-Path $Root "mobile")
npm run build
if ($LASTEXITCODE -ne 0) { throw "mobile build failed" }
Pop-Location

# 3. Typecheck & bundle backend into single server.cjs (zero node_modules needed)
Write-Host "[3/6] Typechecking & bundling backend into single server.cjs..." -ForegroundColor Cyan
Push-Location (Join-Path $Root "backend")
npm run typecheck
if ($LASTEXITCODE -ne 0) { throw "backend typecheck failed" }
.\node_modules\.bin\esbuild.cmd src/index.ts `
    --bundle `
    --platform=node `
    --target=node24 `
    --format=cjs `
    --outfile="$CacheDir\server.cjs" `
    --external:node:sqlite
if ($LASTEXITCODE -ne 0) { throw "backend esbuild failed" }
Pop-Location

# 4. Assemble minimal payload directory
Write-Host "[4/6] Staging runtime payload..." -ForegroundColor Cyan
if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
New-Item -ItemType Directory -Force -Path `
    (Join-Path $StageDir "srs\objs\nginx\html\recordings"), `
    (Join-Path $StageDir "node"), `
    (Join-Path $StageDir "app\platform"), `
    (Join-Path $StageDir "app\mobile"), `
    (Join-Path $StageDir "app\models") | Out-Null

Copy-Item (Join-Path $SrsExtract "objs\srs.exe") (Join-Path $StageDir "srs\objs\srs.exe")
Copy-Item (Join-Path $PSScriptRoot "srs.standalone.conf.template") (Join-Path $StageDir "srs\srs.standalone.conf.template")
Copy-Item (Get-Command node).Source (Join-Path $StageDir "node\node.exe")
Copy-Item (Join-Path $CacheDir "server.cjs") (Join-Path $StageDir "app\server.cjs")
Copy-Item -Recurse (Join-Path $Root "platform\dist\*") (Join-Path $StageDir "app\platform\")
Copy-Item -Recurse (Join-Path $Root "mobile\dist\*") (Join-Path $StageDir "app\mobile\")
if (Test-Path (Join-Path $Root "models\*.onnx")) {
    Copy-Item (Join-Path $Root "models\*.onnx") (Join-Path $StageDir "app\models\")
}

# 5. Compress payload.zip
Write-Host "[5/6] Compressing payload.zip..." -ForegroundColor Cyan
if (Test-Path $PayloadZip) { Remove-Item -Force $PayloadZip }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($StageDir, $PayloadZip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
$zipMb = [math]::Round((Get-Item $PayloadZip).Length / 1MB, 2)
Write-Host "      payload.zip size: $zipMb MB" -ForegroundColor Gray

# 6. Compile single-file WinForms EXE with embedded payload.zip
Write-Host "[6/6] Compiling single-file EXE launcher..." -ForegroundColor Cyan
$BuildId = (Get-Date).ToString("yyyyMMdd-HHmmss")
$LauncherSrc = Join-Path $CacheDir "Program.gen.cs"
(Get-Content -Raw -Encoding UTF8 (Join-Path $PSScriptRoot "launcher\Program.cs")).Replace("__BUILD_ID__", $BuildId) |
    Set-Content -Encoding UTF8 $LauncherSrc

& $Csc /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 `
    /out:"$OutExe" `
    /r:System.dll `
    /r:System.Drawing.dll `
    /r:System.Windows.Forms.dll `
    /r:System.IO.Compression.dll `
    /r:System.IO.Compression.FileSystem.dll `
    /resource:"$PayloadZip,payload.zip" `
    "$LauncherSrc"

if ($LASTEXITCODE -ne 0) { throw "csc compilation failed" }
$exeMb = [math]::Round((Get-Item $OutExe).Length / 1MB, 2)
Write-Host "`nDONE: $OutExe ($exeMb MB)" -ForegroundColor Green
