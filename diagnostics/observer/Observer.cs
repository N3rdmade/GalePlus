using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using BepInEx;
using HarmonyLib;
using UnityEngine;

namespace GalePlus {
    // No detours. Query Harmony after startup and once more after the menu loads.
    [BepInPlugin("com.n3rdmade.galeplus.observer", "GalePlus Observer", "0.1.0")]
    public sealed class Observer : BaseUnityPlugin {
        private readonly HashSet<string> seen = new HashSet<string>();
        private IEnumerator Start() {
            Logger.LogInfo("GP_GAME " + Application.version);
            yield return new WaitForSecondsRealtime(12);
            Report();
            yield return new WaitForSecondsRealtime(48);
            Report();
        }
        private static IEnumerable<string> Owners(IEnumerable<Patch> patches,string kind) {
            return patches.Select(p=>p.owner+" ["+kind+" "+p.priority+"]");
        }
        private void Report() {
            try {
                foreach(var method in Harmony.GetAllPatchedMethods().ToArray()) {
                    var info=Harmony.GetPatchInfo(method);
                    if(info==null || info.Owners.Distinct().Count()<2) continue;
                    var owners=Owners(info.Prefixes,"prefix")
                        .Concat(Owners(info.Postfixes,"postfix"))
                        .Concat(Owners(info.Transpilers,"transpiler"))
                        .Concat(Owners(info.Finalizers,"finalizer"));
                    var line=method.DeclaringType?.FullName+"."+method.Name+" | "+String.Join(", ",owners);
                    if(seen.Add(line)) Logger.LogInfo("GP_PATCH "+line);
                    if(seen.Count>=250) break;
                }
                Logger.LogInfo("GP_COMPLETE "+seen.Count);
            } catch(Exception ex) {
                Logger.LogWarning("GP_FAILED "+ex.Message);
            }
        }
    }
}
