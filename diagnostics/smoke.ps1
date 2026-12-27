$ErrorActionPreference = 'Stop'
$compiler = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$base = Join-Path $env:RUNNER_TEMP 'GaleFixture'
New-Item -ItemType Directory -Path "$base/old","$base/new","$base/plugins" -Force | Out-Null
'public class Player { public static void RemovedMethod() {} }' | Set-Content "$base/old/Game.cs"
'public class Player { public static void OtherMethod() {} }' | Set-Content "$base/new/Game.cs"
foreach ($dir in 'old','new') {
    & $compiler /nologo /target:library "/out:$base\$dir\Assembly-CSharp.dll" "$base\$dir\Game.cs"
    if ($LASTEXITCODE) { throw 'Game fixture failed' }
}
@'
using System;
namespace BepInEx {
 public class BepInPlugin : Attribute { public BepInPlugin(string id,string name,string version) {} }
 public class BepInDependency : Attribute { public BepInDependency(string id,string version) {} }
}
namespace HarmonyLib {
 public class HarmonyPatch : Attribute { public HarmonyPatch(Type target,string method) {} }
}
[BepInEx.BepInPlugin("org.fixture","Fixture","1.0.0")]
[BepInEx.BepInDependency("missing.library","1.2.0")]
[HarmonyLib.HarmonyPatch(typeof(Player),"OtherMethod")]
public class Sample {
 public static void Call() { Player.RemovedMethod(); }
}
'@ | Set-Content "$base/Plugin.cs"
& $compiler /nologo /target:library "/out:$base\plugins\One.dll" "/r:$base\old\Assembly-CSharp.dll" "$base\Plugin.cs"
if ($LASTEXITCODE) { throw 'Plugin fixture failed' }
Copy-Item "$base/plugins/One.dll" "$base/plugins/Two.dll"
"plugins\One.dll","plugins\Two.dll" | Set-Content "$base/list.txt" -Encoding utf8
foreach ($dir in 'old','new') {
    $report = & .\GalePlus.Inspect.exe "$base\$dir\Assembly-CSharp.dll" "$base\list.txt" $base | ConvertFrom-Json
    if (!$report.apiChecked -or $report.pluginCount -ne 1 -or $report.patchCount -ne 1) { throw 'Incorrect scan totals' }
    foreach ($expected in 'Duplicate plugin','Required plugin','Shared Harmony') {
        if (!($report.notes.title -match $expected)) { throw "Missing $expected" }
    }
    if ([bool]($report.notes.title -match 'Game API mismatch') -ne ($dir -eq 'new')) { throw 'Wrong game compatibility finding' }
    if ([bool]($report.notes.title -match "Patch target not found") -ne ($dir -eq "old")) { throw "Wrong Harmony target finding" }
}
