import type { ConfigEntryId, ConfigFile, ConfigValue, ProfileMod, ProfileQuery, LegacyImportData } from '../types';

export interface Finding {
	level: 'error' | 'warn' | 'info';
	title: string;
	detail: string;
	count?: number;
	path?: string;
	mod?: ProfileMod;
	dependency?: string;
	context?: string;
	copies?: string[];
}
export interface Report {
	build: string | null;
	located: boolean;
	api: boolean;
	core: boolean;
	observer: boolean;
	bundled: boolean;
	count: number;
	unreadable: number;
	duplicates: string[][];
	identical?: string[][];
	meta: { notes?: Finding[]; pluginCount?: number; patchCount?: number; apiChecked?: boolean; error?: string };
}
export interface LogData { key?: string; text?: string; time?: number; truncated?: boolean; error?: boolean }
export interface Scan { logs: (LogData | null)[]; report: Report }
export const nameOf = (m: ProfileMod) => [m.data.author,m.data.name].filter(Boolean).join('-');
const keyOf = (m: ProfileMod) => nameOf(m).toLowerCase();
function dep(raw: string) {
	const part = raw.match(/^(.+?)-(\d+\.\d+\.\d+.*)$/);
	return { key: (part?.[1] ?? raw).toLowerCase(), version: part?.[2] };
}
function older(actual: string, expected: string) {
	const parse = (v:string) => v.split('-')[0].split('.').map(Number);
	const a = parse(actual), b = parse(expected);
	for (let i=0;i<3;i++) if (a[i] !== b[i]) return a[i]<b[i];
	return actual.includes('-') && !expected.includes('-');
}

export function health(query: ProfileQuery, report: Report) {
	const notes: Finding[] = [];
	const order: ProfileMod[] = [];
	const all = new Map(query.mods.map(m=>[keyOf(m),m]));
	const active = query.mods.filter(m=>m.enabled);
	const done = new Set<string>(), visiting = new Set<string>();
	function visit(mod: ProfileMod) {
		const key = keyOf(mod);
		if (done.has(key)) return;
		if (visiting.has(key)) {
			notes.push({level:'warn',title:'Dependency cycle • '+nameOf(mod),detail:'Check the package requirements. Sorting cannot satisfy this cycle.'});
			return;
		}
		visiting.add(key);
		if (mod.data.isDeprecated) notes.push({level:'warn',title:nameOf(mod)+' is deprecated',detail:'Look for a maintained replacement before upgrading the game.',mod});
		for (const raw of mod.data.dependencies ?? []) {
			const d = dep(raw), target = all.get(d.key);
			if (!target?.enabled) {
				const uncertain = !target && query.unknownMods.length>0;
				notes.push({level:uncertain?'warn':'error',title:nameOf(mod)+' • '+(target?'disabled':uncertain?'unverified':'missing')+' dependency',
					detail:raw+' • '+(target?'Enable it before launching.':uncertain?'Refresh the catalog and recheck.':'Install it from Browse.'),mod:target,dependency:raw,context:mod.data.version??undefined});
			} else {
				if(d.version && target.data.version && older(target.data.version,d.version))
					notes.push({level:'warn',title:nameOf(mod)+' requests '+raw,detail:'Installed '+target.data.version+' is older. Check the author’s requirements.',mod:target,dependency:raw,context:mod.data.version??undefined});
				visit(target);
			}
		}
		visiting.delete(key);
		done.add(key);
		order.push(mod);
	}
	for (const m of active) visit(m);
	for (const m of query.unknownMods) notes.push({level:'warn',title:'Catalog unavailable • '+m.fullName,detail:'Version and dependency checks are incomplete. Refresh the catalog.'});
	if (query.mods.length+query.unknownMods.length<query.totalModCount)
		notes.push({level:'warn',title:'Incomplete profile listing',detail:'Some installed packages could not be checked.'});
	if (!report.core) notes.push({level:'error',title:'BepInEx loader not found',detail:'Install or enable BepInExPack. The profile has no active BepInEx/core/BepInEx.dll.'});
	if (!report.located || !report.api) notes.push({level:'warn',title:'Game files not located',detail:'Select the game installation folder in Settings. Assembly-CSharp.dll was not found.'});
	else if (!report.meta.apiChecked && !report.meta.error && !report.meta.notes?.some(n=>n.title==='Cannot inspect game API'))
		notes.push({level:'warn',title:'Game API check incomplete',detail:'The installed game assembly could not be read.'});
	if (report.unreadable) notes.push({level:'warn',title:'Incomplete file scan',detail:report.unreadable+' paths could not be inspected.'});
	if (active.length && report.count===0 && active.some(m=>!m.data.name.toLowerCase().includes('bepinexpack')))
		notes.push({level:'warn',title:'No active plugin files',detail:'No DLLs found in plugins or patchers. Check the install location unless these are content-only mods.'});
	if (report.meta.error) notes.push({level:'warn',title:'DLL inspection unavailable',detail:report.meta.error});
	const metadata=new Set(report.meta.notes ?? []);
	for(const group of report.duplicates) {
		const files=[...group].sort();
		const same=report.identical?.some(g=>g.length===files.length&&g.every(f=>files.includes(f)));
		const dll=files[0].split(/[\\/]/).pop();
		const ids=[...metadata].filter(n=>n.title.startsWith('Duplicate plugin ID ') && files.filter(f=>n.detail.includes(f)).length>1);
		for(const id of ids)metadata.delete(id);
		const title=ids.length?[...new Set(ids.map(n=>n.title))].join(', ')+' • ':'';
		notes.push({level:ids.length?'error':'warn',title:title+(same?'Identical copies • ':'Same filename • ')+dll,
			detail:files.join('\n')+(same?'\nThe contents match exactly.':'\nDifferent or unreadable files. No copy was removed.'),
			copies:same&&files.every(f=>/^BepInEx[\\/]plugins[\\/]/i.test(f))?files:undefined});
	}
	notes.push(...metadata);
	const updates = query.updates.map(u=>({ ...u, mod:query.mods.find(m=>m.data.uuid===u.updatedId.packageUuid || keyOf(m)===dep(u.fullName).key) }));
	return {notes,order,updates};
}

export function display(v: ConfigValue | null): string {
	if(!v) return '—';
	switch(v.type) {
		case 'int': case 'float': return String(v.content.value);
		case 'enum': return v.content.options[v.content.index] ?? 'Invalid choice';
		case 'flags': { const c=v.content; return c.indicies.map(i=>c.options[i]).join(', '); }
		default: return String(v.content);
	}
}

export function settings(files: ConfigFile[], slug: string) {
	const notes: Finding[] = [];
	const rows: (ConfigEntryId & {label:string; value:string; baseline:string; changed:boolean})[] = [];
	const groups = new Map<string,Set<string>>();
	for (const file of files) {
		const path=file.relativePath;
		if (file.type==='err') notes.push({level:'warn',title:'Config parse failed • '+path,detail:file.error,path});
		if(file.type!=='ok') continue;
		for (const section of file.sections) for (const entry of section.entries) {
			const label=(file.displayName || path)+' / '+section.name+' / '+entry.name;
			if(/password|token|secret|api.?key|webhook|credential/i.test(label)) continue;
			const value=display(entry.value), baseline=display(entry.default);
			rows.push({file,section,entry,label,value,baseline,changed:!!entry.default && value!==baseline});
			const v=entry.value;
			if (((v.type==='float' || v.type==='int') && v.content.range &&
				(v.content.value<v.content.range.start || v.content.value>v.content.range.end)) || value==='Invalid choice')
				notes.push({level:'warn',title:'Outside allowed values • '+label,detail:'Check '+value+' or reset this setting.',path});
			const name=entry.name.replace(/[\s_-]/g,'').toLowerCase();
			let group='';
			if(/keybind|hotkey|shortcut|keyboard|bindings|key$/i.test(section.name+' '+entry.name) && /^(string|enum)$/.test(v.type) &&
				!/^(none|disabled|false|true|unbound|null|0|)$/i.test(value.trim())) group='Shared key • '+value.toUpperCase().replace(/\s/g,'');
			else if (/^(maxplayers|playerlimit|lobbysize|maximumplayers)$/.test(name)) group='Lobby size';
			else if (/^(staminamultiplier|staminadrainmultiplier|inventorysize|inventoryslots|movespeedmultiplier)$/.test(name)
				|| (slug==='peak'? /^(climbspeed|climbstaminamultiplier|coldmultiplier)$/:/^(scrapmultiplier|enemydensity|moonprice|spawnratemultiplier)$/).test(name)) group='Shared setting • '+name;
			if (group) {
				if(!groups.has(group)) groups.set(group,new Set());
				groups.get(group)!.add(label+' = '+value);
			}
		}
	}
	for(const [title,items] of groups) if(items.size>1) notes.push({level:'warn',title,detail:[...items].join(' • ')+' — Check active mods and contexts. Config files can survive uninstall.'});
	return {notes,rows};
}

export function analyzeLog(text: string, mods: ProfileMod[] = []) {
	const notes=new Map<string, Finding>();
	const loaded:string[]=[];
	const patches=new Set<string>();
	let gameVersion='', observerStatus='';
	const lines=text.split(/\r?\n/);
	const names=new Map<string,ProfileMod|null>();
	for(const m of mods.filter(m=>m.enabled && m.data.name.length>=4)){
		const name=m.data.name.toLowerCase();
		names.set(name,names.has(name)?null:m);
	}
	for(let i=0;i<lines.length;i++) {
		const line=lines[i].trim().slice(0,1400);
		const marker=line.match(/\bGP_(GAME|PATCH|COMPLETE|FAILED) (.*)/);
		if(marker) {
			if(marker[1]==='GAME') gameVersion=marker[2];
			if(marker[1]==='PATCH') patches.add(marker[2]);
			if(marker[1]==='COMPLETE') observerStatus='Observed '+marker[2]+' shared patch records (250 max).';
			if(marker[1]==='FAILED') observerStatus='Observer error • '+marker[2];
			continue;
		}
		const load=line.match(/\bLoading \[([^\]]+)\]/i);
		if(load) loaded.push(load[1]);
		let reason='', action='';
		if(/missingmethodexception|missingfieldexception|typeloadexception|method not found|field not found|could not resolve type/i.test(line)) {
			reason='API or library mismatch'; action='Check the game build and the referenced mod or library version.';
		} else if(/harmonyexception|patching exception|undefined target method|could not patch|failed to patch/i.test(line)) {
			reason='Patch failed'; action='Check for a game update or competing patches on this method.';
		} else if(/missing dependencies|could not load file or assembly|incompatible with|skipping .*because|could not load \[/i.test(line)) {
			reason='Plugin or dependency failed'; action='Check the listed requirements and installed versions.';
		} else if(/fatal error|crash!!!|access violation|crash handler received|outofmemoryexception|\[fatal\s*:/i.test(line)) {
			reason='Fatal error signal'; action='Compare with a clean run. This line alone cannot identify the cause.';
		} else if(/version mismatch|incompatible game version|unsupported game version|wrong game version|networkconfig mismatch|prefab hash|failed to spawn network/i.test(line)) {
			reason='Version or network mismatch'; action='Check game versions and compare host profiles.';
		} else if(/\[error\s*:|\b\w+Exception:|exception thrown|failed to load plugin/i.test(line)) {
			reason='Runtime error'; action='Check the stack and test in a copy of this profile.';
		} else continue;
		const key=line.replace(/0x[\da-f]+/gi,'0x…').replace(/^\[\d+:\d+:[\d.]+\]\s*/,'');
		const prior=notes.get(key);
		if(prior){prior.count=(prior.count??1)+1;continue;}
		if(notes.size>=150) {
			if(reason!=='Fatal error signal')continue;
			const replace=[...notes].find(([,n])=>n.level!=='error');
			if(!replace)continue;
			notes.delete(replace[0]);
		}
		const trace=[line];
		for(let j=i+1;j<Math.min(i+9,lines.length);j++){
			if(!/^\s*(at |--->|Caused by|Stack trace|\(wrapper|[A-Za-z_]\w*\.)/i.test(lines[j])) break;
			trace.push(lines[j].slice(0,500));
		}
		const evidence=trace.join('\n');
		// Match a complete logger or namespace token. Never blame 'Example' for 'ExamplePlus'.
		const mentions=new Set<ProfileMod>();
		for(const token of evidence.toLowerCase().match(/[a-z0-9_]+/g)??[]){
			const m=names.get(token);
			if(m)mentions.add(m);
		}
		const mod=mentions.size===1?[...mentions][0]:undefined;
		notes.set(key,{level:reason==='Fatal error signal'?'error':'warn',title:reason+(mod?' • mentions '+nameOf(mod):''),detail:action+'\n'+evidence,count:1,mod});
	}
	return {loaded,patches:[...patches],gameVersion,observerStatus,notes:[...notes.values()].sort((a,b)=>Number(b.level==='error')-Number(a.level==='error')||(b.count??0)-(a.count??0))};
}

export function compare(mods: ProfileMod[], manifest: LegacyImportData['manifest']) {
	const local=new Map(mods.map(m=>[keyOf(m),m]));
	const result: {name:string; here:string; there:string; status:string}[]=[];
	for(const m of manifest.mods) {
		const key=m.name.toLowerCase(), own=local.get(key), v=m.version as typeof m.version & {pre?:string};
		const version=[v.major,v.minor,v.patch].join('.')+(v.pre?'-'+v.pre:'');
		const enabled=String(m.enabled)==='true';
		const status=!own?'Missing':own.enabled!==enabled?'State differs':own.data.version!==version?'Version differs':'Match';
		result.push({name:m.name,here:own?(own.data.version??'?')+(own.enabled?'':' (off)'):'—',there:version+(enabled?'':' (off)'),status});
		local.delete(key);
	}
	for(const m of local.values()) result.push({name:nameOf(m),here:(m.data.version??'?')+(m.enabled?'':' (off)'),there:'—',status:'Only here'});
	return result.sort((a,b)=>Number(a.status==='Match')-Number(b.status==='Match'));
}

// Disable dependants along with their requirements. Never toggle the loader.
export function testGroup(mods: ProfileMod[], candidates: string[]) {
	const active=mods.filter(m=>m.enabled);
	const group=new Set(candidates.slice(0,Math.ceil(candidates.length/2)));
	const disabled=new Set(active.filter(m=>group.has(m.data.uuid)).map(keyOf));
	for(let count=-1;count!==disabled.size;) {
		count=disabled.size;
		for(const m of active) if(m.data.dependencies?.some(d=>disabled.has(dep(d).key))) disabled.add(keyOf(m));
	}
	return active.filter(m=>disabled.has(keyOf(m))).map(m=>m.data.uuid);
}

export function configDiff(before:ConfigFile[], after:ConfigFile[], slug:string) {
	const values=(files:ConfigFile[])=>new Map(settings(files,slug).rows.map(row=>[
		[row.file.relativePath,row.section.name,row.entry.name].join(' / '),row.value
	]));
	const a=values(before), b=values(after);
	return [...new Set([...a.keys(),...b.keys()])].filter(k=>a.get(k)!==b.get(k))
		.map(label=>({label, before:a.get(label)??'—', after:b.get(label)??'—'}));
}
