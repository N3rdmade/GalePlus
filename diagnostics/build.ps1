$ErrorActionPreference = 'Stop'
nuget install Mono.Cecil -Version 0.11.6 -OutputDirectory "$env:RUNNER_TEMP/inspect" -NonInteractive -Source https://api.nuget.org/v3/index.json
if ($LASTEXITCODE) { throw 'Mono.Cecil restore failed' }
Copy-Item "$env:RUNNER_TEMP/inspect/Mono.Cecil.0.11.6/lib/net40/Mono.Cecil.dll" .
& "$env:WINDIR/Microsoft.NET/Framework64/v4.0.30319/csc.exe" /nologo /codepage:65001 /r:Mono.Cecil.dll /r:System.Web.Extensions.dll /out:GalePlus.Inspect.exe "$PSScriptRoot\Inspect.cs"
if ($LASTEXITCODE) { throw 'Inspector compilation failed' }
