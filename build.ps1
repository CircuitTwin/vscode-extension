param(
    [string]$OutDir = (Join-Path $PSScriptRoot '..\..\target\ide-vscode')
)
$ErrorActionPreference = 'Stop'

# Needs Node.js 18 or newer with npm. Installs the pinned dev tools, type-checks
# and compiles, then packages the extension as a .vsix in $OutDir.
Push-Location $PSScriptRoot
try {
    if (Test-Path 'package-lock.json') { npm ci --no-audit --no-fund } else { npm install --no-audit --no-fund }
    if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
    npx tsc -p .
    if ($LASTEXITCODE -ne 0) { throw 'tsc failed' }
    New-Item -ItemType Directory -Force $OutDir | Out-Null
    $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
    npx vsce package --no-dependencies --out (Join-Path $OutDir "circuittwin-board-$version.vsix")
    if ($LASTEXITCODE -ne 0) { throw 'vsce package failed' }
} finally {
    Pop-Location
}
