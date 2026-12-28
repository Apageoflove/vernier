# Build the Node-API binding and copy the DLL to rust/target/vernier_node.node.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File rust/tools/build-node.ps1
$ErrorActionPreference = 'Stop'
$rustRoot = Split-Path -Parent $PSScriptRoot
cargo build --locked --release -p vernier-node -p vernier-engine --manifest-path (Join-Path $rustRoot 'Cargo.toml') --target-dir (Join-Path $rustRoot 'target')
if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
$dll = Join-Path $rustRoot 'target/release/vernier_node.dll'
$node = Join-Path $rustRoot 'target/vernier_node.node'
Copy-Item -LiteralPath $dll -Destination $node -Force
Write-Output "built $node ($((Get-Item -LiteralPath $node).Length) bytes)"
