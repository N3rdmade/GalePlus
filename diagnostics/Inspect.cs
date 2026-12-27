// Metadata only. Never load a mod assembly into the CLR or run its code.
using System;
using System.IO;
using System.Collections.Generic;
using System.Linq;
using System.Web.Script.Serialization;
using Mono.Cecil;

class Inspect {
    static Dictionary<string, TypeDefinition> types;
    static DefaultAssemblyResolver resolver = new DefaultAssemblyResolver();
    static HashSet<string> methods;
    static HashSet<string> namedMethods;
    static HashSet<string> flaggedTargets = new HashSet<string>();
    static HashSet<string> fields;
    static List<object> notes = new List<object>();
    static Dictionary<string,List<string>> patches = new Dictionary<string,List<string>>();
    static Dictionary<string,string> plugins = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
    static Dictionary<string,Version> versions = new Dictionary<string,Version>(StringComparer.OrdinalIgnoreCase);
    static List<Action> checks = new List<Action>();
    static void Note(string level,string title,string detail) {
        if(notes.Count < 1200) notes.Add(new { level, title, detail });
    }
    static string Arg(CustomAttribute a,int index) {
        if(a.ConstructorArguments.Count<=index) return "";
        return Convert.ToString(a.ConstructorArguments[index].Value);
    }
    static void InspectType(TypeDefinition t, string file) {
        var attrs = t.CustomAttributes;
        foreach(var a in attrs) {
            var k = a.AttributeType.FullName;
            string id;
            if(k=="BepInEx.BepInPlugin") {
                id=Arg(a,0);
                if(plugins.ContainsKey(id)) Note("error","Duplicate plugin ID " + id,plugins[id]+" and "+file+" • Keep one copy enabled.");
                plugins[id]=file;
                Version v;
                if(Version.TryParse(Arg(a,2),out v)) versions[id]=v;
            }
            if(k=="BepInEx.BepInIncompatibility") {
                id=Arg(a,0);
                checks.Add(delegate {
                    if(plugins.ContainsKey(id)) Note("error","Declared incompatibility",file+" excludes "+plugins[id]+" ("+id+"). Disable one.");
                });
            }
            if(k=="BepInEx.BepInDependency") {
                id=Arg(a,0);
                string arg=Arg(a,1);
                if(arg=="2") continue;
                checks.Add(delegate {
                    Version required,found;
                    if(!plugins.ContainsKey(id)) Note("warn","Required plugin not found",file+" requires "+id+" • Check the plugin is enabled and installed.");
                    else if(Version.TryParse(arg,out required) && versions.TryGetValue(id,out found) && found<required)
                        Note("error","Plugin version too old",file+" requires "+id+" "+required+" or later. Found "+found+".");
                });
            }
        }
        var common=attrs.Where(a=>a.AttributeType.FullName=="HarmonyLib.HarmonyPatch").ToArray();
        RecordPatch(common,file);
        foreach(var m in t.Methods) {
            var local=m.CustomAttributes.Where(a=>a.AttributeType.FullName=="HarmonyLib.HarmonyPatch").ToArray();
            if(local.Length!=0) RecordPatch(local.Concat(common),file);
        }
    }
    static void RecordPatch(IEnumerable<CustomAttribute> attrs,string file) {
        string target=null,method=null;
        bool gameTarget=false;
        foreach(var a in attrs) foreach(var arg in a.ConstructorArguments) {
            if(target==null && arg.Value is TypeReference) {
                var type=(TypeReference)arg.Value;
                target=type.FullName;
                gameTarget=type.Scope!=null && type.Scope.Name=="Assembly-CSharp";
            }
            if(method==null && arg.Value is string) method=(string)arg.Value;
        }
        if(target==null || method==null) return;
        string key=target+"."+method;
        if(gameTarget && types!=null && !namedMethods.Contains(key) && !namedMethods.Contains(target+".get_"+method)
            && !namedMethods.Contains(target+".set_"+method) && flaggedTargets.Add(file+"|"+key)) {
            Note("warn","Patch target not found • "+file,key+" is absent from the installed game API. Check for an updated mod. Inherited methods may still resolve.");
        }
        if(!patches.ContainsKey(key)) patches[key]=new List<string>();
        if(!patches[key].Contains(file)) patches[key].Add(file);
    }
    static void InspectFile(string path,string file) {
        try {
            using(var mod=ModuleDefinition.ReadModule(path,new ReaderParameters { AssemblyResolver=resolver })) {
                foreach(var t in mod.GetTypes()) {
                    try { InspectType(t,file); }
                    catch(Exception) { Note("info","Partial attribute scan",file+" • "+t.FullName); break; }
                }
                if(types==null) return;
                var missing=new HashSet<string>();
                foreach(var r in mod.GetMemberReferences()) {
                    var owner=r.DeclaringType;
                    if(owner==null || owner.Scope==null || owner.Scope.Name!="Assembly-CSharp" || owner is TypeSpecification) continue;
                    TypeDefinition type;
                    if(!types.TryGetValue(owner.FullName,out type)) missing.Add(owner.FullName);
                    else if(r is MethodReference && !methods.Contains(r.FullName)) missing.Add(r.FullName);
                    else if(r is FieldReference && !fields.Contains(r.FullName)) missing.Add(r.FullName);
                }
                if(missing.Count>0) Note("warn","Game API mismatch • "+file, missing.Count+" reference(s) absent from this game assembly. Optional code, inheritance or other patches can affect this. Check for a compatible release. "+String.Join(" | ",missing.Take(5)));
            }
        } catch(BadImageFormatException) { Note("info","Native or unreadable DLL",file); }
          catch(Exception e) { Note("warn","Incomplete DLL scan",file+" • "+e.Message); }
    }
    static void Main(string[] args) {
        Console.OutputEncoding=new System.Text.UTF8Encoding(false);
        resolver.AddSearchDirectory(Path.Combine(args[2],"BepInEx","core"));
        if(File.Exists(args[0])) resolver.AddSearchDirectory(Path.GetDirectoryName(args[0]));
        if(File.Exists(args[0])) {
            try {
                using(var game=ModuleDefinition.ReadModule(args[0])) {
                    var table=game.GetTypes().ToArray();
                    namedMethods=new HashSet<string>(table.SelectMany(t=>t.Methods).Select(m=>m.DeclaringType.FullName+"."+m.Name));
                    methods=new HashSet<string>(table.SelectMany(t=>t.Methods).Select(m=>m.FullName));
                    fields=new HashSet<string>(table.SelectMany(t=>t.Fields).Select(f=>f.FullName));
                    types=table.ToDictionary(t=>t.FullName);
                }
            } catch(Exception e) { Note("warn","Cannot inspect game API",e.Message); }
        }
        foreach(var file in File.ReadAllLines(args[1])) InspectFile(Path.Combine(args[2],file),file);
        foreach(var check in checks) check();
        foreach(var p in patches.Where(p=>p.Value.Count>1))
            Note("info","Shared Harmony target • "+p.Key,String.Join(" + ",p.Value)+" • Check patch behavior if symptoms match. Overloads may differ.");
        Console.Write(new JavaScriptSerializer { MaxJsonLength=8388608 }.Serialize(new { notes, pluginCount=plugins.Count, patchCount=patches.Count, apiChecked=types!=null }));
    }
}
