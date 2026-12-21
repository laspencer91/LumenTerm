# Run after npm run release and npm run installer. Only this step needs the key.
[CmdletBinding()]
param(
    [string] $Tag,
    [string] $Portable = 'LumenTerm.exe',
    [string] $Installer,
    [string] $Destination = 'release'
)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
$version = (Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $Tag -cne "v$version" -or
    $version -ne (Get-Content -Raw -LiteralPath src-tauri/tauri.conf.json | ConvertFrom-Json).version) {
    throw 'Expected a stable tag matching package.json and tauri.conf.json.'
}
if (!$env:TAURI_SIGNING_PRIVATE_KEY) { throw 'Missing Tauri update signing key.' }
if (!$Installer) { $Installer = "src-tauri/target/release/bundle/nsis/Lumen Terminal_$($version)_x64-setup.exe" }

$out = [IO.Directory]::CreateDirectory((Join-Path $PWD $Destination)).FullName
$setup = Join-Path $out 'LumenTerm-Setup.exe'
Copy-Item -LiteralPath $Portable -Destination (Join-Path $out 'LumenTerm.exe')
Copy-Item -LiteralPath $Installer -Destination $setup
$cli = Join-Path $PWD 'node_modules/@tauri-apps/cli/tauri.js'
& node $cli signer sign --app-version $version --password= $setup | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Installer signing failed.' }

$signature = (Get-Content -Raw -LiteralPath "$setup.sig").Trim()
$manifest = [ordered]@{
    version = $version
    pub_date = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    platforms = @{
        'windows-x86_64' = @{
            url = "https://github.com/laspencer91/LumenTerm/releases/download/$Tag/LumenTerm-Setup.exe"
            signature = $signature
        }
    }
}
$utf8 = [Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText((Join-Path $out 'latest.json'), ($manifest | ConvertTo-Json -Depth 5), $utf8)
$checks = foreach ($asset in 'LumenTerm-Setup.exe','LumenTerm.exe','LumenTerm-Setup.exe.sig','latest.json') {
    (Get-FileHash -LiteralPath (Join-Path $out $asset)).Hash.ToLowerInvariant() + '  ' + $asset
}
[IO.File]::WriteAllLines((Join-Path $out 'SHA256SUMS.txt'), [string[]]$checks, $utf8)
