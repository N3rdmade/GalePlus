// Repairs use the exact packages approved by the planner. Never let the download
// queue expand the set a second time or silently substitute another source.
use std::collections::{HashMap, HashSet};
use eyre::{Result, ensure, eyre};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::AppHandle;
use uuid::Uuid;
use crate::{
    profile::{Profile, install::{InstallOptions, ModInstall}, server},
    state::ManagerExt,
    thunderstore::{Backend, BorrowedMod, FromBackend, Thunderstore, VersionIdent},
    util::cmd,
};

#[derive(Deserialize)]
pub struct Request {
    ident: VersionIdent,
    backend: Backend,
}

#[derive(Deserialize)]
pub struct Change {
    #[serde(flatten)]
    request: Request,
    uuid: Uuid,
    action: String,
}

#[derive(Deserialize)]
pub struct State {
    uuid: Uuid,
    enabled: bool,
    version: Option<String>,
}

fn check(p:&Profile, id:i64, expected:&[State]) -> Result<()> {
    ensure!(p.id==id && !p.missing && p.sync.is_none() &&
        matches!(p.game.slug.as_ref(),"peak"|"lethal-company"), "Switch to an unlocked local profile.");
    ensure!(p.mods.len()==expected.len(),"Profile changed. Scan again.");
    let mut ids=HashSet::new();
    for state in expected {
        let m=p.mods.iter().find(|m|m.uuid()==state.uuid).ok_or_else(||eyre!("Profile changed. Scan again."))?;
        ensure!(ids.insert(state.uuid) && m.enabled==state.enabled &&
            state.version.as_ref().is_none_or(|v|m.ident().version()==v),"Profile changed. Scan again.");
    }
    Ok(())
}

fn exact<'a>(store:&'a Thunderstore, p:&Profile, r:&Request)->Result<BorrowedMod<'a>> {
    let item=store.find_ident(&r.ident,FromBackend::Only(r.backend))?;
    ensure!(item.version.ident==r.ident && item.package.backend==r.backend, "No exact release in this catalog");
    ensure!(!item.package.is_deprecated,"Deprecated package");
    ensure!(!p.ignored_version_updates.contains(&item.version.uuid) &&
        !p.ignored_package_updates.contains(&item.package.uuid),"Update ignored in Gale");
    Ok(item)
}

#[tauri::command]
pub fn diagnostic_catalog(app:AppHandle,id:i64,wanted:Vec<Request>)->cmd::Result<Vec<Value>>{
    let manager=app.lock_manager();
    let p=manager.active_profile();
    if p.id!=id {return Err(eyre!("Profile changed").into());}
    let store=app.lock_thunderstore();
    Ok(wanted.iter().map(|r|match exact(&store,p,r){
        Ok(item)=>json!({"ident":r.ident,"backend":r.backend,"uuid":item.package.uuid,"deps":item.version.dependencies}),
        Err(e)=>json!({"ident":r.ident,"backend":r.backend,"blocked":e.to_string()})
    }).collect())
}

fn prepare(p:&Profile,store:&Thunderstore,changes:&[Change])->Result<(Vec<ModInstall>,Vec<Uuid>)>{
    let mut installs=Vec::new();
    let mut enables=Vec::new();
    let mut touched=HashSet::new();
    let mut selected=HashMap::new();
    for c in changes {
        let r=&c.request;
        let name=r.ident.full_name().to_lowercase();
        let old=p.mods.iter().find(|m|m.uuid()==c.uuid);
        ensure!(touched.insert(c.uuid) && selected.insert(name.clone(),c).is_none(), "Duplicate repair request");
        ensure!(!p.mods.iter().any(|m|m.uuid()!=c.uuid && m.full_name().eq_ignore_ascii_case(&name)), "Duplicate package {name}");
        if let Some(m)=old {
            ensure!(m.kind.as_thunderstore().is_some() && m.backend()==r.backend &&
                m.full_name().eq_ignore_ascii_case(&name),"Source mismatch for {name}");
        }
        match c.action.as_str(){
            "enable"=>{
                let m=old.ok_or_else(||eyre!("Missing {name}"))?;
                ensure!(!m.enabled && m.ident().as_str()==r.ident.as_str(),"State changed for {name}");
                enables.push(c.uuid);
            }
            "install"|"update"=>{
                let item=exact(store,p,r)?;
                ensure!(item.package.uuid==c.uuid && item.version.parsed_version().pre.is_empty(),"Unverified release for {name}");
                let mut install=ModInstall::new(item);
                if let Some(m)=old {
                    ensure!(c.action=="update" && item.version.parsed_version()>semver::Version::parse(m.ident().version())?,
                        "Refusing to duplicate or downgrade {name}");
                    install=install.with_index(p.index_of(c.uuid)?).with_time(m.install_time);
                } else {
                    ensure!(c.action=="install","Missing prior version of {name}");
                }
                installs.push(install);
            }
            _=>return Err(eyre!("Invalid repair action"))
        }
    }
    // Check the final graph, including requirements introduced by a proposed upgrade.
    let mut requested=HashSet::new();
    let mut inspect=|deps:&[VersionIdent],changed:bool,backend:Backend|->Result<()> {
        for dep in deps {
            let key=dep.full_name().to_lowercase();
            if let Some(c)=selected.get(&key) {
                requested.insert(c.uuid);
                if c.action=="enable" {
                    ensure!(c.request.backend==backend,"Different catalog requested for {key}");
                    ensure!(semver::Version::parse(c.request.ident.version())?>=semver::Version::parse(dep.version())?, "Disabled dependency is too old");
                } else {
                    ensure!(c.request.ident==*dep && c.request.backend==backend,"Competing requests for {key}");
                }
            } else if changed {
                let existing=p.mods.iter().find(|m|m.enabled && m.full_name().eq_ignore_ascii_case(&key))
                    .ok_or_else(||eyre!("Missing child requirement {dep}"))?;
                ensure!(semver::Version::parse(existing.ident().version())?>=semver::Version::parse(dep.version())?,
                    "Unresolved child requirement {dep}");
            }
        }
        Ok(())
    };
    for m in &p.mods {
        if m.enabled && !touched.contains(&m.uuid()){
            inspect(m.direct_dependencies(store).unwrap_or_default(),false,m.backend())?;
        }
    }
    for c in changes {
        let target=store.find_ident(&c.request.ident,FromBackend::Only(c.request.backend))?;
        inspect(&target.version.dependencies,true,c.request.backend)?;
    }
    ensure!(requested==touched,"Requirements changed since the scan");
    Ok((installs,enables))
}

#[tauri::command]
pub async fn diagnostic_repair(app:AppHandle,id:i64,expected:Vec<State>,changes:Vec<Change>)->cmd::Result<()> {
    server::ensure_active_profile_unlocked(&app)?;
    let (installs,enables)={
        // Match the queue -> manager -> catalog lock order used by normal installs.
        let queue=app.install_queue().lock();
        let manager=app.lock_manager();
        let p=manager.active_profile();
        check(p,id,&expected)?;
        if queue.has_any_for_profile(id) { return Err(eyre!("Installations pending").into()); }
        prepare(p,&app.lock_thunderstore(),&changes)?
    };
    let options=InstallOptions::default().cancel_individually().before_install(Box::new(move |item,p|{
        ensure!(p.id==id && p.sync.is_none(),"Profile changed");
        let uuid=item.uuid();
        let old=expected.iter().find(|v|v.uuid==uuid);
        ensure!(p.has_mod(uuid)==old.is_some(),"Package already installed or removed");
        if let Some(old)=old {
            let m=p.get_mod(uuid)?;
            ensure!(Some(m.ident().version())==old.version.as_deref() && m.enabled==old.enabled,"Package changed during repair");
            p.force_remove_mod(uuid)?;
        }
        Ok(())
    }));
    if !installs.is_empty() {
        app.install_queue().install(installs,id,options,&app).await.map_err(|e|eyre!("{e}"))?;
    }
    let mut manager=app.lock_manager();
    let (_,p)=manager.profile_by_id_mut(id)?;
    for uuid in enables {
        if !p.get_mod(uuid)?.enabled { p.force_toggle_mod(uuid)?; p.save(&app,true)?; }
    }
    for c in changes {
        let m=p.get_mod(c.uuid)?;
        if !m.enabled || m.ident().as_str()!=c.request.ident.as_str() {
            return Err(eyre!("Repair incomplete for {}",c.request.ident).into());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn diagnostic_sort(app:AppHandle,id:i64,expected:Vec<State>,order:Vec<Uuid>)->cmd::Result<()> {
    server::ensure_active_profile_unlocked(&app)?;
    let queue=app.install_queue().lock();
    let mut manager=app.lock_manager();
    let p=manager.active_profile_mut();
    check(p,id,&expected)?;
    let positions:HashMap<_,_>=order.iter().enumerate().map(|(i,v)|(*v,i)).collect();
    if order.len()!=p.mods.len() || positions.len()!=order.len() ||
        p.mods.iter().any(|m|!positions.contains_key(&m.uuid())) || queue.has_any_for_profile(id) {
        return Err(eyre!("Profile changed before sorting").into());
    }
    let old=p.mods.clone();
    p.mods.sort_by_key(|m|positions[&m.uuid()]);
    if let Err(e)=p.save(&app,true) { p.mods=old; return Err(e.into()); }
    Ok(())
}
