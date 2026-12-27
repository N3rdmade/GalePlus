// Fixed roots only. The webview never supplies a filesystem path or command.
use crate::state::ManagerExt;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::AppHandle;
use walkdir::WalkDir;

fn require(condition: bool, message: &'static str) -> crate::util::cmd::Result<()> {
    if !condition {
        return Err(eyre::eyre!("{}",message).into());
    }
    Ok(())
}

fn stamp(path: &Path) -> Option<(u64,u64)> {
    let m = path.metadata().ok()?;
    if !m.is_file() { return None; }
    Some((m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64,m.len()))
}

fn log_tail(path: &Path, previous: &str) -> Value {
    let Some((time,size)) = stamp(path) else { return Value::Null };
    let key = format!("{time}-{size}");
    if previous == key { return json!({"key":key,"time":time}); }
    let offset = size.saturating_sub(524288);
    let read = || -> std::io::Result<Vec<u8>> {
        let mut f = File::open(path)?;
        f.seek(SeekFrom::Start(offset))?;
        let mut bytes = Vec::new();
        f.take(524288).read_to_end(&mut bytes)?;
        Ok(bytes)
    };
    match read() {
        Ok(bytes) => json!({"time":time,"key":key,"text":String::from_utf8_lossy(&bytes),"truncated":offset>0}),
        Err(_) => json!({"time":time,"error":true})
    }
}

fn provision_inspector() -> eyre::Result<PathBuf> {
    use eyre::ensure;
    let program = include_bytes!(concat!(env!("OUT_DIR"), "/GalePlus.Inspect.exe")).as_slice();
    let library = include_bytes!(concat!(env!("OUT_DIR"), "/Mono.Cecil.dll")).as_slice();
    ensure!(!program.is_empty() && !library.is_empty(), "This build lacks the inspector. Install the current Windows beta.");
    let digest = blake3::Hasher::new().update(program).update(library).finalize();
    let dir = crate::util::path::default_app_cache_dir().join("inspector").join(digest.to_hex().to_string());
    fs::create_dir_all(&dir)?;
    for (name,bytes) in [("Mono.Cecil.dll",library),("GalePlus.Inspect.exe",program)] {
        let target=dir.join(name);
        if fs::read(&target).is_ok_and(|data|data==bytes) {continue;}
        let mut temp=tempfile::NamedTempFile::new_in(&dir)?;
        temp.write_all(bytes)?;
        temp.persist(&target)?;
        ensure!(fs::read(&target)?==bytes, "Unable to verify {name}");
    }
    Ok(dir.join("GalePlus.Inspect.exe"))
}

fn inspect(root: &Path, game: &Path, files: &[String]) -> Result<Value,String> {
    let exe = provision_inspector().map_err(|e|format!("Unable to prepare the bundled inspector. {e}"))?;
    let mut list = tempfile::NamedTempFile::new().map_err(|e|e.to_string())?;
    for name in files {
        writeln!(list,"{name}").map_err(|e|e.to_string())?;
    }
    let mut cmd = std::process::Command::new(&exe);
    cmd.current_dir(exe.parent().unwrap());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let list = list.into_temp_path();
    let out = cmd.arg(game).arg(&*list).arg(root).output().map_err(|e|e.to_string())?;
    if !out.status.success() { return Err("The bundled inspector could not read this profile. Check Windows app permissions and rescan.".into()); }
    serde_json::from_slice(&out.stdout).map_err(|e|e.to_string())
}

pub(crate) fn check_inspector() -> bool {
    let Ok(root) = tempfile::tempdir() else { return false };
    inspect(root.path(), &root.path().join("missing.dll"), &[])
        .is_ok_and(|v| v["pluginCount"] == 0 && v["notes"].is_array())
}

fn identical_files(root:&Path, files:&[String]) -> bool {
    let mut first=None;
    for file in files {
        let path=root.join(file);
        let Ok(mut f)=File::open(path) else {return false};
        let mut hash=blake3::Hasher::new();
        if std::io::copy(&mut f,&mut hash).is_err() {return false;}
        let digest=hash.finalize();
        if first.is_some_and(|expected|expected!=digest) {return false;}
        first=Some(digest);
    }
    files.len()>1
}

fn files_report(root: PathBuf, dir: Option<PathBuf>, peak: bool) -> Value {
    let base = root.join("BepInEx");
    let mut names = BTreeMap::<String, Vec<String>>::new();
    let mut files = Vec::new();
    let mut unreadable = 0usize;
    for folder in ["plugins","patchers"] {
        let path = base.join(folder);
        if !path.exists() { continue; }
        for entry in WalkDir::new(path).follow_root_links(false).max_depth(32) {
            let Ok(entry) = entry else { unreadable+=1; continue };
            if !entry.file_type().is_file() { continue; }
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if !name.ends_with(".dll") { continue; }
            let Ok(relative) = entry.path().strip_prefix(&root) else {continue};
            let file = relative.to_string_lossy().to_string();
            if file.contains(['\n','\r']) {unreadable+=1; continue;}
            names.entry(name).or_default().push(file.clone());
            files.push(file);
        }
    }
    let duplicates: Vec<_> = names.into_values().filter(|v|v.len()>1).collect();
    let identical: Vec<_> = duplicates.iter().filter(|group| identical_files(&root,group)).collect();
    let mut build = None;
    let mut api = PathBuf::new();
    if let Some(dir) = &dir {
        let (data,manifest) = if peak {("PEAK_Data","appmanifest_3527290.acf")} else {("Lethal Company_Data","appmanifest_1966720.acf")};
        api = dir.join(data).join("Managed/Assembly-CSharp.dll");
        if let Some(parent) = dir.parent().and_then(Path::parent)
            && let Ok(text) = fs::read_to_string(parent.join(manifest)) {
            build = text.lines().find(|l|l.trim_start().starts_with("\"buildid\""))
                .and_then(|l|l.split('"').nth(3)).map(str::to_owned);
        }
    }
    let meta = inspect(&root,&api,&files).unwrap_or_else(|e|json!({"error":e}));
    json!({"build":build,"located":dir.is_some(),"api":api.is_file(),"count":files.len(),
           "core":base.join("core/BepInEx.dll").is_file(),"duplicates":duplicates,"identical":identical,
           "observer":root.join(OBSERVER_FILE).is_file(),"bundled":!OBSERVER.is_empty(),
           "unreadable":unreadable,"meta":meta})
}

#[tauri::command]
pub async fn diagnostic_scan(app: AppHandle, id: i64, slug: String, full: bool, previous: Vec<String>) -> Result<Value,String> {
    let (root,game) = {
        let manager = app.lock_manager();
        let p = manager.active_profile();
        if p.id != id || p.game.slug.to_string() != slug || !matches!(slug.as_str(),"lethal-company"|"peak") {
            return Err("Profile changed".into());
        }
        (p.path.clone(),p.game)
    };
    let peak = slug == "peak";
    let dir = if full { super::locate_game_dir(game,&app.lock_prefs()).ok() } else {None};
    tokio::task::spawn_blocking(move || {
        let logs = read_logs(&root,peak,&previous);
        let report = full.then(||files_report(root,dir,peak));
        json!({"logs":logs,"report":report})
    }).await.map_err(|e|e.to_string())
}

#[tauri::command]
pub async fn compare_code(app: AppHandle, key: String) -> crate::util::cmd::Result<super::super::export::ProfileManifest> {
    let key = uuid::Uuid::parse_str(&key).map_err(|_|eyre::eyre!("Invalid profile code"))?;
    let data = super::super::import::read_code(key,&app).await?;
    if data.delete_after_import { let _ = fs::remove_dir_all(data.path); }
    Ok(data.manifest)
}

// A restore creates a fresh working profile. Neither source nor current profile is overwritten.
#[tauri::command]
pub async fn diagnostic_copy(app: AppHandle, id: i64, source: i64, kind: String) -> crate::util::cmd::Result<i64> {
    super::super::server::ensure_active_profile_unlocked(&app)?;
    let mut manager = app.lock_manager();
    let game = manager.active_game_mut();
    require(game.active_profile_id == id && !game.active_profile().missing,"Profile changed")?;
    require(matches!(kind.as_str(),"Snapshot"|"Test"|"Restored"|"Multiplayer"),"Unsupported copy type")?;
    let old = game.profile(source)?;
    require(!old.missing && (source==id || (kind=="Restored" && old.name.starts_with("GP Snapshot "))), "Invalid source")?;
    let name = format!("GP {kind} {}",chrono::Local::now().format("%Y-%m-%d %H-%M-%S-%3f"));
    let result = game.duplicate_profile(name,source,app.db()).and_then(|p| {
        p.save(&app,false)?;
        Ok(p.id)
    });
    if result.is_err() || kind=="Snapshot" { game.active_profile_id=id; }
    let copy = result?;
    game.save(&app)?;
    game.update_window_title(&app)?;
    Ok(copy)
}

#[tauri::command]
pub async fn diagnostic_trial(app: AppHandle, id: i64, disabled: Vec<uuid::Uuid>, original: Vec<uuid::Uuid>) -> crate::util::cmd::Result<()> {
    super::super::server::ensure_active_profile_unlocked(&app)?;
    let mut manager = app.lock_manager();
    let p=manager.active_profile_mut();
    require(p.id==id && p.name.starts_with("GP Test ") && p.sync.is_none(),"Select the test copy")?;
    let changes: Vec<_> = p.mods.iter().filter(|m|original.contains(&m.uuid()) &&
        !m.full_name().starts_with("BepInEx-BepInExPack") && m.enabled==disabled.contains(&m.uuid()))
        .map(|m|m.uuid()).collect();
    for uuid in changes {
        if let Err(e)=p.force_toggle_mod(uuid) {
            p.save(&app,true)?;
            return Err(e.into());
        }
    }
    p.save(&app,true)?;
    Ok(())
}

const OBSERVER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/observer.bin"));
const OBSERVER_FILE: &str = "BepInEx/plugins/GalePlus.Observer.dll";

#[tauri::command]
pub fn diagnostic_observer(app: AppHandle, id: i64, enable: bool) -> crate::util::cmd::Result<()> {
    use eyre::Context;
    super::super::server::ensure_active_profile_unlocked(&app)?;
    let manager=app.lock_manager();
    let p=manager.active_profile();
    require(!OBSERVER.is_empty() && p.id==id && !p.missing && p.sync.is_none() &&
        matches!(p.game.slug.as_ref(),"peak"|"lethal-company"),"Observer unavailable")?;
    let target=p.path.join(OBSERVER_FILE);
    let dir=target.parent().unwrap();
    fs::create_dir_all(dir).context("Unable to open plugins folder")?;
    require(dir.canonicalize().context("Unable to resolve plugins")?.starts_with(p.path.canonicalize().context("Unable to resolve profile")?), "Unexpected plugins directory")?;
    if enable {
        let mut tmp=tempfile::NamedTempFile::new_in(dir).context("Unable to create observer")?;
        tmp.write_all(OBSERVER).context("Unable to save observer")?;
        tmp.persist_noclobber(target).context("Observer file already exists or cannot be installed")?;
    } else {
        require(fs::read(&target).context("Unable to check observer")? == OBSERVER,"File differs from this build. Check the plugins folder manually.")?;
        fs::remove_file(target).context("Close the game before removing the observer")?;
    }
    Ok(())
}

// Keep the previous launch outside the mod profile so it never enters a shared profile code.
fn history_dir(id: i64) -> PathBuf {
    crate::util::path::default_app_data_dir().join("diagnostics").join(id.to_string())
}

fn player_dir(peak: bool) -> &'static str {
    if peak { "LandCrab/PEAK" } else { "ZeekerssRBLX/Lethal Company" }
}

fn read_logs(root: &Path, peak: bool, previous: &[String]) -> Vec<Value> {
    let log = root.join("BepInEx/LogOutput.log");
    let alt = root.join("BepInEx/LogOutput.txt");
    let bep = if stamp(&alt)>stamp(&log) {alt} else {log};
    let player = dirs_next::data_local_dir().and_then(|p|p.parent().map(|p|p.join("LocalLow")))
        .map(|p|p.join(player_dir(peak)).join("Player.log"));
    let last = |i:usize| previous.get(i).map(String::as_str).unwrap_or("");
    let crashes = std::env::temp_dir().join(player_dir(peak)).join("Crashes");
    let newest = fs::read_dir(crashes).ok().into_iter().flatten().flatten()
        .filter(|e|e.file_type().is_ok_and(|t|t.is_dir()))
        .map(|e|e.path().join("error.log")).filter_map(|p|Some((stamp(&p)?,p))).max();
    vec![log_tail(&bep,last(0)),player.as_ref().map(|p|log_tail(p,last(1))).unwrap_or_default(),
         newest.map(|(_,p)|log_tail(&p,last(2))).unwrap_or_default()]
}

pub(super) fn archive(p: &super::super::Profile) -> eyre::Result<()> {
    let slug=p.game.slug.as_ref();
    if !matches!(slug,"peak"|"lethal-company") {return Ok(())}
    let logs=read_logs(&p.path,slug=="peak",&[]);
    if logs.iter().all(|l|l["text"].is_null()) {return Ok(())}
    let dir=history_dir(p.id);
    fs::create_dir_all(&dir)?;
    let mut tmp=tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer(&mut tmp,&logs)?;
    tmp.persist(dir.join("previous.json"))?;
    Ok(())
}

#[tauri::command]
pub fn diagnostic_previous(app: AppHandle,id:i64) -> crate::util::cmd::Result<Vec<Value>> {
    require(app.lock_manager().active_profile().id==id,"Profile changed")?;
    let path=history_dir(id).join("previous.json");
    if !path.is_file() {return Ok(Vec::new())}
    let f=File::open(path).map_err(eyre::Report::from)?;
    Ok(serde_json::from_reader(f.take(12_000_000)).map_err(eyre::Report::from)?)
}


// The UI supplies relative plugin names only. Verify the complete group again
// immediately before a reversible rename. Never unlink an installed DLL.
#[tauri::command]
pub fn diagnostic_copies(app:AppHandle,id:i64,keep:String,files:Vec<String>)->crate::util::cmd::Result<()> {
    use eyre::Context;
    super::super::server::ensure_active_profile_unlocked(&app)?;
    let queue=app.install_queue().lock();
    let manager=app.lock_manager();
    let p=manager.active_profile();
    require(p.id==id && !p.missing && p.sync.is_none() && !queue.has_any_for_profile(id),"Profile changed or install pending")?;
    let base=p.path.join("BepInEx/plugins").canonicalize().context("Cannot read plugins folder")?;
    require(base.starts_with(p.path.canonicalize().context("Profile unavailable")?), "Unsafe plugins folder")?;
    require(files.contains(&keep) && files.len()>=2 && files.len()<=128, "Select a copy to keep")?;
    let name=Path::new(&keep).file_name().and_then(|s|s.to_str()).unwrap_or_default();
    require(name.to_lowercase().ends_with(".dll"),"Select a plugin DLL")?;
    let mut moves=Vec::new();
    let mut unique=std::collections::HashSet::new();
    for relative in &files {
        let path=Path::new(relative);
        require(path.components().all(|c|matches!(c,std::path::Component::Normal(_))) &&
            path.file_name().and_then(|s|s.to_str()).is_some_and(|f|f.eq_ignore_ascii_case(name)), "Invalid duplicate file")?;
        let file=p.path.join(path);
        let real=file.canonicalize().context("DLL missing")?;
        require(real.starts_with(&base) && file.symlink_metadata().is_ok_and(|m|m.is_file() && m.len()>0)
             && unique.insert(real.to_string_lossy().to_lowercase()), "Only distinct installed plugin files can be disabled")?;
        if *relative!=keep {
            let disabled=file.with_extension("dll.gp-disabled");
            require(!disabled.exists(),"A disabled backup already exists. Check the plugin folder.")?;
            moves.push((file,disabled));
        }
    }
    require(identical_files(&p.path,&files),"The DLLs no longer match. Rescan first.")?;
    for (i,(from,to)) in moves.iter().enumerate() {
        if let Err(e)=fs::rename(from,to) {
            for (orig,backup) in moves[..i].iter().rev(){let _=fs::rename(backup,orig);}
            return Err(eyre::eyre!("Could not disable the extra DLL. Close the game and retry. {e}").into());
        }
    }
    Ok(())
}
