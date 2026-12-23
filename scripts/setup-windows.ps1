$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Split-Path $PSScriptRoot -Parent)
if ((node.exe -p 'process.arch') -ne 'x64') {throw 'Windows x64 required'}
npm.cmd ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) {throw 'Gateway dependencies failed'}
npm.cmd install --prefix .runtime --ignore-scripts --no-audit --no-fund node-win-x64@24.22.3
if ($LASTEXITCODE -ne 0) {throw 'Local Node runtime failed'}
$env:PATH = (Join-Path $PWD '.runtime\node_modules\node-win-x64\bin') + ';' + $env:PATH
if (Test-Path 'template\package-lock.json') {
  npm.cmd ci --prefix template --ignore-scripts --no-audit --no-fund
} else {
  npm.cmd install --prefix template --ignore-scripts --no-audit --no-fund
}
if ($LASTEXITCODE -ne 0) {throw 'DSH dependencies failed'}
node.exe template/node_modules/@deepseek-ai/dsh/lib/bin.js --version
if ($LASTEXITCODE -ne 0) {throw 'DSH launch failed'}
npm.cmd run build
if ($LASTEXITCODE -ne 0) {throw 'Build failed'}
npm.cmd test
if ($LASTEXITCODE -ne 0) {throw 'Tests failed'}
