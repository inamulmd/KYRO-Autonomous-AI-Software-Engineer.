$ErrorActionPreference="Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)
node -e "require('esbuild').buildSync({entryPoints:['test/host.cjs'],bundle:true,platform:'node',external:['vscode'],outfile:'dist/host.cjs'})"
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
$temp=Join-Path ([System.IO.Path]::GetTempPath()) ("kyro-vscode-"+[guid]::NewGuid().ToString("N"))
$folder=Join-Path $temp 'sample'
$profile=Join-Path $temp 'profile'
$ext=Join-Path $temp 'extensions'
New-Item -ItemType Directory -Path $folder,$profile,$ext | Out-Null
Set-Content -LiteralPath (Join-Path $folder 'README.md') -Value '# KYRO test fixture'
$bundle=(Resolve-Path dist/kyro.vsix).Path
$tests=(Resolve-Path dist/host.cjs).Path
$code=Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\Code.exe'
$cli=Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\bin\code.cmd'
& $cli --user-data-dir $profile --extensions-dir $ext --install-extension $bundle
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
$install=Get-ChildItem -Path $ext -Directory -Filter 'inamulmd.kyro-*' | Select-Object -First 1 -ExpandProperty FullName
if(!$install){throw "VSIX install failed"}
$harness=Join-Path $temp 'harness'
$other=Join-Path $temp 'restricted'
New-Item -ItemType Directory -Path $harness,$other,(Join-Path $profile 'User') -Force | Out-Null
Set-Content -LiteralPath (Join-Path $harness 'package.json') -Encoding ASCII -Value '{"name":"kyro-smoke","publisher":"local","version":"0.0.1","engines":{"vscode":"^1.105.0"},"capabilities":{"untrustedWorkspaces":{"supported":true}}}'
Set-Content -LiteralPath (Join-Path $profile 'User/settings.json') -Encoding ASCII -Value '{"security.workspace.trust.startupPrompt":"never"}'
$env:KYRO_TEST_STORAGE=$profile
foreach ($case in @('restricted','sample')) {
$env:KYRO_TEST_CASE=$case
$env:KYRO_TEST_MARKER=Join-Path $temp "$case-result.txt"
$log=Join-Path $temp "$case.log"
$err=Join-Path $temp "$case.err"
$target=Join-Path $temp $case
$argsList=@('--user-data-dir',('"' + $profile + '"'),'--extensions-dir',('"' + $ext + '"'),'--disable-updates','--skip-welcome','--skip-release-notes','--disable-telemetry','--disable-gpu',('"--extensionDevelopmentPath=' + $harness + '"'),('"--extensionTestsPath=' + $tests + '"'),('"'+$target+'"'))
if ($case -eq 'sample') { $argsList += '--disable-workspace-trust' }
$env:ELECTRON_RUN_AS_NODE=$null
$env:VSCODE_IPC_HOOK_CLI=$null
$child=Start-Process -FilePath $code -ArgumentList $argsList -PassThru -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $err
$handle=$child.Handle
Write-Output $temp
if(!$child.WaitForExit(80000)){throw "Timed out waiting for isolated extension test"}
if(Test-Path -LiteralPath $env:KYRO_TEST_MARKER){Get-Content -LiteralPath $env:KYRO_TEST_MARKER}
if($child.ExitCode -ne 0 -or !(Test-Path -LiteralPath $env:KYRO_TEST_MARKER) -or !(Select-String -LiteralPath $env:KYRO_TEST_MARKER -Pattern 'KYRO smoke passed' -Quiet)){Get-Content -LiteralPath $err -Tail 12;Get-Content -LiteralPath $log -Tail 15;exit 1}
}
exit 0
