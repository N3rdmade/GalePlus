<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { invoke } from '@tauri-apps/api/core';
	import { listen } from '@tauri-apps/api/event';
	import { confirm } from '@tauri-apps/plugin-dialog';
	import { healthBadge } from './status.svelte';
	import { profileQuery } from '$lib/state/misc.svelte';
	import { customOrder, findingKey, planRepairs, preferredCopy, type Target } from './repair';
	import * as api from '$lib/api';
	import Dialog from '$lib/components/ui/Dialog.svelte';
	import profiles from '$lib/state/profile.svelte';
	import games from '$lib/state/game.svelte';
	import config from '$lib/state/config.svelte';
	import { pushToast } from '$lib/toast';
	import { ImportConfigOption, type FetchEvent, type LegacyImportData, type ConfigEntryId,
		type ProfileQuery, type ProfileMod, type ConfigFile } from '$lib/types';
	import { analyzeLog, compare, configDiff, health, nameOf, settings, testGroup,
		type Finding, type LogData, type Report, type Scan } from './checks';

	let { proceed }: { proceed: (args?:string, checkedProfile?:number)=>Promise<void> } = $props();
	const slug=$derived(games.active?.slug ?? '');
	const supported=$derived(slug==='lethal-company' || slug==='peak');
	const id=$derived(profiles.activeId);
	const writable=$derived(!profiles.activeLocked && !profiles.active?.sync && !profiles.active?.missing);
	const tabs=['Overview','Conflicts','Logs','Load order','Config','Multiplayer','Snapshots','Troubleshoot','Ignored'];
	let ignored=$state.raw<Record<string,string>>({});
	const ignoreKey=$derived('gp-ignore-v1-'+slug+'-'+id);
	function isIgnored(n:Finding){return !!ignored[findingKey(n,report?.build)];}
	function setIgnored(next:Record<string,string>){
		try {localStorage.setItem(ignoreKey,JSON.stringify(next));ignored=next;}
		catch {notice='Unable to save ignored issues. Check available storage.';}
	}
	function dismiss(n:Finding){
		setIgnored({...ignored,[findingKey(n,report?.build)]:n.title});
	}
	function restore(key:string){
		const next={...ignored};delete next[key];setIgnored(next);
	}
	let results=$state<string[]>([]);
	let undo=$state<number|null>(null);
	let repairPhase=$state('');
	let autoSort=$state(false);
	let lastOrderError=$state('');
	const autoKey=$derived('gp-sort-'+slug+'-'+id);
	let tab=$state('Overview'), open=$state(false), busy=$state(false), working=$state(false);
	let pending=$state<{id:number; args?:string}|null>(null);
	let failure=$state(''), notice=$state(''), search=$state(''), changed=$state(false);
	let query=$state.raw<ProfileQuery|null>(null), report=$state.raw<Report|null>(null);
	let files=$state.raw<ConfigFile[]>([]);
	let archived=$state.raw<(LogData|null)[]>([]);
	let comparison=$state.raw<ReturnType<typeof configDiff>|null>(null);
	const sources=['BepInEx (profile)','Unity Player.log (game-wide)','Unity crash report (game-wide)'];
	let logs=$state.raw<(LogData|null)[]>([]);
	let launched=$state(0), baseline=$state<string[]>([]);
	let code=$state(''), comparedCode=$state(''), friend=$state.raw<LegacyImportData['manifest']|null>(null);
	let chosen=$state<string[]>([]), syncConfig=$state(false);
	let limit=$state(80);
	let serial=0, pollBusy=false, announced=false;
	let timer: ReturnType<typeof setTimeout>;
	let lastScan=$state(0);
	type Trial = {id:number; origin:number; mods:ProfileMod[]; pool:string[]; disabled:string[]; round:number};
	let trial=$state.raw<Trial|null>(null);
	const activeTrial=$derived(trial?.id===id?trial:null);
	const scan=$derived(query && report ? health(query,report) : null);
	const cfg=$derived(settings(files,slug));
	const allProblems=$derived([...(scan?.notes ?? []),...cfg.notes].sort((a,b)=>rank(a)-rank(b)));
	const problems=$derived(allProblems.filter(n=>!isIgnored(n)));
	const alerts=$derived(problems.filter(n=>n.level!=='info'));
	const updates=$derived(scan?.updates ?? []);
	
	const rows=$derived(cfg.rows.filter(r=>(!changed||r.changed) && (r.label+' '+r.value+' '+r.entry.description).toLowerCase().includes(search.toLowerCase())));
	const diffs=$derived(friend && query ? compare(query.mods,friend) : []);
	const snapshots=$derived(profiles.list.filter(p=>p.name.startsWith('GP Snapshot ')&&!p.missing).sort((a,b)=>b.id-a.id));
	const rawLogs=$derived(logs.map((l,i)=>({
		source:sources[i],
		log:l, fresh:!!(launched && l?.key && l.key!==baseline[i] && (l.time??0)>=launched-2000),
		...analyzeLog(l?.text??'',query?.mods)
	})));
	const parsed=$derived(rawLogs.map(p=>({...p,notes:p.notes.filter(n=>!isIgnored(n))})));
	const recentErrors=$derived(parsed[0]?.notes.filter(n=>n.level==='error'||/API or library mismatch|Plugin or dependency failed|Patch failed/.test(n.title))??[]);
	const live=$derived(parsed.filter(p=>p.fresh).flatMap(p=>p.notes));
	const count=$derived(alerts.length+live.length);
	const danger=$derived([...alerts,...live].some(n=>n.level==='error'));
	$effect(()=>{
		healthBadge.updates=updates.filter(u=>u.mod?.enabled&&!u.ignore).length;healthBadge.count=count;healthBadge.danger=danger;healthBadge.busy=busy||working;healthBadge.failed=!!failure;
	});
	const key=$derived('gp-good-'+slug+'-'+id);
	let good=$state<{build:string|null;mods:string[];snapshot:number}|null>(null);
	const inventory=$derived((query?.mods??[]).map(m=>nameOf(m)+' '+(m.data.version??'?')+(m.enabled?'':' (off)')));
	const delta=$derived(good ? [...inventory.filter(m=>!good?.mods.includes(m)).map(x=>'+ '+x),
		...good.mods.filter(m=>!inventory.includes(m)).map(x=>'− '+x)] : []);
	function rank(n:Finding){return {error:0,warn:1,info:2}[n.level];}
	function reason(e:unknown){return (e as {message?:string})?.message ?? String(e);}
	function schedule(){
		clearTimeout(timer);
		timer=setTimeout(()=>{
			if(!supported)return;
			if(busy||working){schedule();return;}
			void rescan();
		},700);
	}
	$effect(()=>{
		const current=id, game=slug;
		untrack(()=>{
			serial++; busy=false; comparison=null; archived=[]; pending=null; launched=0; logs=[]; query=null; report=null; files=[];
			failure=''; notice=''; friend=null;syncConfig=false; code=''; chosen=[]; search=''; good=null;ignored={};results=[];undo=null;autoSort=false;lastOrderError='';
			try {
				ignored=JSON.parse(localStorage.getItem(ignoreKey)??'{}')??{};
				autoSort=localStorage.getItem(autoKey)==='true';
			} catch {}
			if(!working){open=false;tab='Overview';}
			if(current!==null && supported) {
				try { good=JSON.parse(localStorage.getItem('gp-good-'+game+'-'+current)??'null'); } catch {}
				schedule();
			}
		});
		return ()=>clearTimeout(timer);
	});
	$effect(()=>{if(!open) pending=null;});
	onMount(()=>{
		const listeners=[
			listen<FetchEvent>('fetch_event',e=>{if(e.payload.type==='done')schedule();}),
			listen('profile_changed',schedule),
			listen('gp-diagnostics',()=>show(live.length?'Logs':'Overview'))
		];
		const interval=setInterval(()=>void poll(),4000);
		return ()=>{serial++; clearInterval(interval); clearTimeout(timer); listeners.forEach(l=>void l.then(off=>off()));};
	});
	async function rescan(){
		if(!supported || id===null || profiles.active?.missing) return false;
		clearTimeout(timer);
		const token=++serial;
		busy=true;failure='';
		try{
			const [q,configs,data]=await Promise.all([
				api.profile.query({searchTerm:'',includeCategories:[],excludeCategories:[],includeNsfw:true,
					includeDeprecated:true,includeDisabled:true,includeEnabled:true,sortBy:'custom',sortOrder:'ascending',maxCount:null}),
				api.config.getFiles(),
				invoke<Scan>('diagnostic_scan',{id,slug,full:true,previous:[]})
			]);
			if(token!==serial) return false;
			lastScan=Date.now();query=q; files=configs; report=data.report; logs=data.logs;
			if(autoSort && writable && !working && !q.unknownMods.length){
				try {
					if(!await api.profile.install.hasPendingInstallations() && token===serial){
						await sortProfile(q,false);
						lastOrderError='';
					}
				}catch(e){lastOrderError=reason(e);}
			}
			return true;
		}catch(e){
			if(token===serial){failure='Scan incomplete • '+reason(e);query=null;report=null;files=[];}
			return false;
		}finally{if(token===serial)busy=false;}
	}
	async function poll(){
		if(!supported || id===null || pollBusy || busy || (!launched && !open)) return;
		const token=serial;
		pollBusy=true;
		try{
			const result=await invoke<Scan>('diagnostic_scan',{id,slug,full:false,previous:logs.map(l=>l?.key??'')});
			if(token!==serial)return;
			if(result.logs.every((l,i)=>l?.key===logs[i]?.key && l?.error===logs[i]?.error))return;
			logs=result.logs.map((l,i)=>l?.key && l.key===logs[i]?.key ? logs[i] : l);
			if(live.length && !announced){
				announced=true;
				pushToast({type:'error',name:'GalePlus • '+live[0].title,message:'Open Diagnostics → Logs for evidence and next steps.'});
			}
		}catch{if(token===serial)notice='Log monitoring interrupted. Rescan to reconnect.';}
		finally{pollBusy=false;}
	}
	function show(page:string){
		if(!supported)return;
		tab=page;open=true;limit=80;
		if(!busy && (!query || Date.now()-lastScan>5000))void rescan();
	}
	export async function preflight(args?:string){
		if(!supported){await proceed(args);return;}
		if(id===null || profiles.active?.missing)return;
		const before=id;
		if(profiles.active?.sync && (await api.prefs.get()).pullBeforeLaunch) await api.profile.sync.pull();
		if(id!==before)return;
		pending={id:before,args};notice='';tab='Overview';open=true;
		const ready=await rescan();
		if(ready && pending && !live.length && !(good?.build && report?.build && good.build!==report.build) && !recentErrors.length && !alerts.length  && !lastOrderError) await launch();
	}
	async function launch(){
		const request=pending;
		if(!request || id!==request.id || busy || working)return;
		if(await api.profile.install.hasPendingInstallations()){notice='Wait for pending installations to finish.';return;}
		if(id!==request.id || !pending)return;
		baseline=logs.map(l=>l?.key??'');
		launched=Date.now();announced=false;pending=null;open=false;
		archived=[];try{
			await proceed(request.args,request.id);
			if(id===request.id){tab='Logs';open=true;}
		}catch{launched=0;}
	}
	async function act(fn:()=>Promise<void>){
		if(working||busy)return;
		working=true;notice='';
		try{
			if(await api.profile.install.hasPendingInstallations())throw Error('Finish pending installs first.');
			await fn();
		}catch(e){notice=reason(e);}
		finally{working=false;await rescan();}
	}
	async function copy(kind:string,source=id){
		if(!writable || id===null || source===null)throw Error('Use a local unlocked profile.');
		const copyId=await invoke<number>('diagnostic_copy',{id,kind,source});
		await profiles.refresh();
		if(kind!=='Snapshot' && profiles.activeId!==copyId) throw Error('Could not activate the copy.');
		return copyId;
	}
	async function saveGood(){
		const snapshot=await copy('Snapshot');
		good={build:report?.build??null,mods:inventory,snapshot};
		localStorage.setItem(key,JSON.stringify(good));
		notice='Saved working profile and game build.';
	}
	async function compareSettings(source:number){
		const original=await invoke<ConfigFile[]>('diagnostic_config',{source});
		comparison=configDiff(original,files,slug);
	}
	async function reset(row:ConfigEntryId){
		if(!await confirm('Create a snapshot and reset '+row.entry.name+' to its default?'))return;
		await copy('Snapshot');
		await api.config.resetEntry(row);
		await config.refresh();
		notice='Setting reset. A snapshot was saved first.';
	}
	async function edit(path:string){
		await config.refresh();config.gotoModConfig(path);open=false;
	}
	function states(q:ProfileQuery){
		return q.mods.map(m=>({uuid:m.data.uuid,version:m.data.version,enabled:m.enabled}));
	}
	async function sortProfile(q:ProfileQuery,manual:boolean){
		const order=customOrder(q);
		const moved=order.some((uuid,i)=>uuid!==q.mods[i].data.uuid);
		if(moved)await invoke('diagnostic_sort',{id,expected:states(q),order});
		if(moved||manual){
			profileQuery.current.sortBy='custom';
			profileQuery.current.sortOrder='ascending';
			if(moved)await profiles.refresh();
		}
		return moved;
	}
	async function sortNow(){
		if(!query||!writable)return;
		const moved=await sortProfile(query,true);
		lastOrderError='';
		notice=moved?'Saved dependency order to the Custom list.':'Dependencies already come first.';
	}
	function chooseSort(value:boolean){
		autoSort=value;
		localStorage.setItem(autoKey,String(value));
		lastOrderError='';
		if(value)void act(sortNow);
	}
	async function removeCopies(files:string[],keep:string){
		await invoke('diagnostic_copies',{id,files,keep});
	}
	async function keepCopy(files:string[],keep:string){
		if(!await confirm('Save a snapshot, keep '+keep+' and disable the other identical DLL copies? Close the game first.'))return;
		await copy('Snapshot');
		await removeCopies(files,keep);
		notice='Kept '+keep+'. Restore the snapshot to undo.';
	}
	async function fix(play=false){
		if(working||busy)return;
		working=true;notice='';repairPhase='Checking requirements…';
		let complete=false;
		try{
			if(await api.profile.install.hasPendingInstallations())throw Error('Finish pending installs first.');
			complete=await repair();
		}catch(e){
			notice=reason(e);
			await rescan();
		}finally{
			working=false;repairPhase='';
		}
		if(play && complete && pending && !alerts.length && !failure && !lastOrderError)await launch();
	}
	async function repair():Promise<boolean>{
		const original=id;
		results=[];
		if(!writable || original===null || !await rescan() || !query || !report || original!==id)return false;
		const q=query;
		const skip=new Set(allProblems.filter(n=>isIgnored(n)&&n.dependency).map(n=>n.dependency!));
		const plan=await planRepairs(q,skip,wanted=>invoke<Target[]>('diagnostic_catalog',{id:original,wanted}));
		const extras=problems.flatMap(n=>{
			if(!n.copies)return [];
			const keep=preferredCopy(n.copies);
			return keep?[{files:n.copies,keep}]:[];
		});
		if(original!==id)throw Error('Profile changed. Scan again.');
		results=plan.skipped;
		let checkpoint:number|null=null;
		try{
			const needsSort=(()=>{try{return customOrder(q).some((u,i)=>u!==q.mods[i].data.uuid);}catch{return false;}})();
			if(plan.changes.length||extras.length||needsSort){
				repairPhase='Saving snapshot…';
				checkpoint=await copy('Snapshot');undo=checkpoint;
				if(original!==id)throw Error('Profile changed.');
			}
			if(plan.changes.length){
				repairPhase='Repairing dependencies…';
				await invoke('diagnostic_repair',{id:original,expected:states(q),changes:plan.changes});
				results=[...plan.changes.map(c=>({install:'Installed ',update:'Updated ',enable:'Enabled '})[c.action]+c.ident),...results];
				if(!await rescan())throw Error('Could not verify the repaired profile.');
			}
			repairPhase='Checking extra copies…';
			for(const {files,keep} of extras){
				if(original!==id)throw Error('Profile changed.');
				if(!report.identical?.some(g=>g.length===files.length&&g.every(f=>files.includes(f))))continue;
				try{
					await removeCopies(files,keep);
					results.push('Kept '+keep+' and disabled '+(files.length-1)+' identical extra copies.');
				}catch(e){results.push(reason(e));}
			}
			if(original!==id)throw Error('Profile changed.');
			lastOrderError='';
			repairPhase='Sorting and verifying…';
			try{
				if(query && await sortProfile(query,true))results.push('Saved dependency-first order.');
			}catch(e){lastOrderError=reason(e);results.push(lastOrderError);}
			if(!await rescan())throw Error('Could not verify the result.');
			notice=(checkpoint?'Snapshot saved. ':'')+(alerts.length?alerts.length+' issues still need review.':'No active preflight warnings remain.');
			tab='Overview';
			return plan.skipped.length===0 || plan.skipped.every(s=>s.endsWith('marked as a false positive'));
		}catch(e){
			throw Error(reason(e)+(checkpoint?' Open Snapshots to restore the copy saved before this attempt.':''));
		}
	}
	async function toggle(m:ProfileMod){
		if(!await confirm((m.enabled?'Disable ':'Enable ')+nameOf(m)+' in this profile?'))return;
		const result=await api.profile.toggleMod(m.data.uuid);
		if(result.type!=='done') notice='Review linked dependencies in the installed mods list before changing this mod.';
	}
	async function compareCode(){
		friend=null;chosen=[];comparedCode=code.trim();
		const manifest=await invoke<LegacyImportData['manifest']>('compare_code',{key:comparedCode});
		if(manifest.community && manifest.community!==slug)throw Error('This code belongs to '+manifest.community+'.');
		friend=manifest;
	}
	async function synchronize(){
		if(!friend || comparedCode!==code.trim())return;
		if(!await confirm('Create a new local copy and merge '+chosen.length+' selected mods'+(syncConfig?' and the shared profile’s safe config files':'')+'? Use trusted codes only.'))return;
		const selected=[...chosen], include=syncConfig;
		const data=await api.profile.import.readCode(comparedCode);
		if(data.manifest.community && data.manifest.community!==slug)throw Error('Wrong game.');
		data.manifest.mods=data.manifest.mods.filter(m=>selected.includes(m.name));
		if(data.manifest.mods.length!==selected.length)throw Error('Some versions are unavailable. Refresh the catalog.');
		await copy('Multiplayer');
		data.manifest.profileName=profiles.active!.name;
		await api.profile.import.profile(data,{merge:true,config:include?ImportConfigOption.Safe:ImportConfigOption.None});
		notice='Merged into a new profile. Check its dependencies before launch.'; tab='Overview';
	}
	async function step(t:Trial){
		const disabled=t.pool.length>1?testGroup(t.mods,t.pool):[];
		if(t.pool.length>1 && t.pool.every(x=>disabled.includes(x))) {
			// Prefer a leaf when halving selects a library used by every other candidate.
			for(const x of t.pool){
				const alt=testGroup(t.mods,[x]);
				if(!t.pool.every(v=>alt.includes(v))){disabled.splice(0,disabled.length,...alt);break;}
			}
		}
		if(t.pool.length>1 && t.pool.every(x=>disabled.includes(x)))throw Error('These mods depend on each other. Test this group manually.');
		await invoke('diagnostic_trial',{id:t.id,disabled,original:t.mods.map(m=>m.data.uuid)});
		trial={...t,disabled};
	}
	async function begin(){
		if(!scan || !query || query.unknownMods.length)throw Error('Finish loading the catalog first.');
		const mods=scan.order.slice().reverse().filter(m=>!/^BepInEx-BepInExPack/i.test(nameOf(m)));
		if(mods.length<2)throw Error('Two or more enabled mods are needed.');
		const origin=id!;
		const test=await copy('Test');
		tab='Troubleshoot';
		await step({id:test,origin,mods,pool:mods.map(m=>m.data.uuid),disabled:[],round:1});
	}
	async function outcome(fixed:boolean){
		const t=activeTrial;
		if(!t)return;
		const pool=t.pool.filter(x=>t.disabled.includes(x)===fixed);
		await step({...t,pool,round:t.round+1});
	}
	async function returnToOriginal(){
		if(!trial)return;
		const index=profiles.list.findIndex(p=>p.id===trial?.origin);
		if(index<0)throw Error('Original profile unavailable.');
		await profiles.setActive(index);await profiles.refresh();trial=null;open=false;
	}
</script>

{#snippet finding(n:Finding)}
	<article class={n.level}>
		<div class="line">
			<strong>{n.title}</strong>
			{#if n.count && n.count>1}<b>×{n.count}</b>{/if}
			{#if n.path}<button onclick={()=>edit(n.path!)}>Edit</button>{/if}
			<button class="dismiss" disabled={working} title="Ignore this finding in the current profile" onclick={()=>dismiss(n)}>✓ False positive</button>
			{#if n.mod && writable}<button disabled={working||busy} onclick={()=>act(()=>toggle(n.mod!))}>{n.mod.enabled?'Disable':'Enable'}</button>{/if}
		</div>
		<p class="evidence">{n.detail}</p>
		{#if n.copies && writable}
			<details><summary>Choose which identical copy to keep</summary>
				{#each n.copies as file}
					<button disabled={busy||working} onclick={()=>act(()=>keepCopy(n.copies!,file))}>Keep {file}</button>
				{/each}
			</details>
		{/if}
	</article>
{/snippet}

{#if supported}
	<Dialog bind:open title={pending?'Before you launch':'Diagnostics'} large canClose={!working}>
		<div class="gp text-primary-900 dark:text-primary-100">
			<div class="line summary">
				<span>{games.active?.name} / <strong>{profiles.active?.name}</strong></span>
				<span>Steam build {report?.build??'unknown'}</span>
				{#if writable}<button disabled={working||busy||!query} class="primary" onclick={()=>fix()}>{repairPhase||'Fix & sort'}</button>{/if}
				<button disabled={working||busy} onclick={()=>rescan()}>{busy?'Scanning…':'Rescan'}</button>
			</div>
			<nav aria-label="Diagnostic tools">
				{#each tabs as page}
					<button class:current={tab===page} onclick={()=>{tab=page;limit=80;}}>{page}{page==='Ignored'?' ('+Object.keys(ignored).length+')':''}{page==='Logs' && live.length?' ('+live.length+')':''}</button>
				{/each}
			</nav>
			{#if failure}<article class="error" role="alert">{failure}</article>{/if}
			{#if notice}<article class="info" role="status">{notice}
				{#if undo && snapshots.some(p=>p.id===undo)}
					<button disabled={busy||working} onclick={()=>act(async()=>{await copy('Restored',undo);notice='Opened the pre-repair profile in a new copy.';})}>Undo in a copy</button>
				{/if}
			</article>{/if}
			{#if lastOrderError}<article class="warn">{lastOrderError}</article>{/if}
			<div class="body">
				{#if tab==='Overview'}
					{#if writable}<p>Close the game first. Fix &amp; sort backs up the profile, repairs dependencies, disables identical DLL copies when one package name matches, then sorts your list.</p>{/if}
					{#if results.length}
						<details open><summary>Repair report</summary>
							{#each results as item}<div>{item}</div>{/each}
						</details>
					{/if}
					<div class="metrics">
						<button onclick={()=>tab='Conflicts'}><strong>{query?alerts.length:'—'}</strong>Preflight issues</button>
						<button onclick={()=>tab='Logs'}><strong>{launched?live.length:'—'}</strong>Live errors</button>
						<button onclick={()=>tab='Load order'}><strong>{scan?.order.length??'—'}</strong>Enabled mods</button>
						<button onclick={()=>tab='Conflicts'}><strong>{report?.meta.pluginCount??'—'}</strong>Plugin IDs</button>
					</div>
					{#if scan && report}
						<p>{report.count} DLLs · {report.meta.patchCount??'—'} static patch targets · {report.meta.apiChecked?'Game API checked':'Game API unverified'}</p>
						{#if good && good.build && report.build && good.build!==report.build}
							<article class="warn">Game updated since working snapshot (build {good.build}). Retest before replacing it.</article>
						{/if}
						{#if !live.length && recentErrors.length}
							<article class="warn">
								<strong>Prior BepInEx log · {recentErrors.length} signals</strong>
								<p>{recentErrors[0].title}. This may predate your current mod selection.</p>
								<button onclick={()=>tab='Logs'}>Review evidence</button>
							</article>
						{/if}
						{#if !alerts.length}<p>No preflight issues detected by these checks. Dynamic patches and untested game versions may still fail.</p>{/if}
						{#each alerts.slice(0,10) as note}{@render finding(note)}{/each}
						{#if alerts.length>10}<button onclick={()=>tab='Conflicts'}>All {alerts.length} issues</button>{/if}
						{#if live.length}<h3>Latest session</h3>{@render finding(live[0])}{/if}
						<div class="line"><h3>Available updates · {updates.length}</h3>
							<button onclick={()=>api.thunderstore.triggerModFetch()}>Refresh catalog</button>
						</div>
						<p>Based on Gale’s loaded catalog. A newer release alone does not mean a mod is broken.</p>
						{#each updates as u}
							<article class="info"><div class="line">
								<strong>{u.mod?nameOf(u.mod):u.fullName}</strong>
								<span>{u.old} → {u.new} {u.ignore?'· ignored':''} {u.mod && !u.mod.enabled?'· disabled':''}</span>
								{#if writable && u.mod && !u.isCrossBackend}
									<button disabled={busy||working} onclick={()=>act(async()=>{
										if(!await confirm('Save a snapshot and update '+u.fullName+'?'))return;
										await copy('Snapshot'); await api.profile.update.mods([u.mod!.data.uuid],false);
									})}>Update</button>
								{/if}
							</div></article>
						{/each}
					{/if}
				{:else if tab==='Ignored'}
					<p>Ignored findings won’t interrupt launch. A different game build or changed evidence can bring them back.</p>
					{#if Object.keys(ignored).length}<button onclick={()=>setIgnored({})}>Restore all</button>{/if}
					{#each Object.entries(ignored) as [hash,title]}
						<article class="info"><div class="line"><strong>{title}</strong>
							<button onclick={()=>restore(hash)}>Restore</button></div>
							<p class="evidence">{[...allProblems,...rawLogs.flatMap(p=>p.notes)].find(n=>findingKey(n,report?.build)===hash)?.detail??'Saved for this profile.'}</p>
						</article>
					{:else}<p>No ignored findings.</p>{/each}
				{:else if tab==='Conflicts'}
					<p>Red indicates a direct problem. Amber needs review. Shared patch targets are informational and may be intentional.</p>
					{#each problems.slice(0,limit) as note}{@render finding(note)}{:else}<p>No findings to display.</p>{/each}
					{#if problems.length>limit}<button onclick={()=>limit+=80}>Show more</button>{/if}
				{:else if tab==='Logs'}
					<div class="line"><p>{launched?'Monitoring every 4 seconds. You can close this window.':'Latest files on disk. These may belong to earlier sessions.'}</p>
						<button onclick={()=>api.profile.openGameLog()}>Open BepInEx log</button>
					</div>
					{#if parsed[0]?.gameVersion}<p>Reported game version {parsed[0].gameVersion}</p>{/if}
					{#each parsed as p}
						<h3>{p.source} · {p.fresh?'Current launch':p.log?'Previous / unverified':'No file'}</h3>
						{#if p.log}
							<p>{new Date(p.log.time??0).toLocaleString()} {p.log.truncated?'· Last 512 KiB only':''} · {p.notes.length} distinct signals</p>
							{#if p.log.error}<p>Cannot read this log yet.</p>{/if}
							{#each p.notes as note}{@render finding(note)}{/each}
						{/if}
					{/each}
					<button disabled={busy||working} onclick={()=>act(async()=>{
						archived=await invoke<(LogData|null)[]>('diagnostic_previous',{id});
						if(!archived.length)notice='No archived logs yet.';
					})}>Review previous launch</button>
					{#each archived as past,i}
						{#if past?.text}
							<h3>Archived {sources[i]} · {new Date(past.time??0).toLocaleString()}</h3>
							{#each analyzeLog(past.text).notes.filter(n=>!isIgnored(n)) as n}{@render finding(n)}{:else}<p>No signals in this excerpt.</p>{/each}
						{/if}
					{/each}
					<p>Mentions in a stack trace are clues. An exception alone does not establish a crash.</p>
				{:else if tab==='Load order'}
					<div class="line">
						<button class="primary" disabled={!writable||!query||working||busy} onclick={()=>act(sortNow)}>Sort dependencies first</button>
						<label><input type="checkbox" checked={autoSort} disabled={!writable||busy||working} onchange={e=>chooseSort(e.currentTarget.checked)}/> Auto-sort after mod changes</label>
					</div>
					<p>GalePlus saves the Custom list order. BepInEx controls actual startup and Harmony controls patch priorities.</p>
					<h3>Runtime Harmony inspection</h3>
					<p>Optional BepInEx plugin for this profile. It records shared targets, owners and priorities at 12 and 60 seconds. Close the game before changing it.</p>
					{#if report?.bundled}
						<button disabled={!writable || busy || working} onclick={()=>act(async()=>{
							await invoke('diagnostic_observer',{id,enable:!report?.observer});
							notice='Observer setting changed for your next modded launch.';
						})}>{report.observer?'Remove observer':'Install observer'}</button>
					{:else}<p>This build has no bundled observer.</p>{/if}
					<p>{parsed[0]?.observerStatus || 'No report in the current log.'}</p>
					{#each parsed[0]?.patches??[] as patch}
						<article class="info">{patch}</article>
					{/each}
					<h3>Observed BepInEx loading sequence</h3>
					{#each parsed[0]?.loaded??[] as item,i}<div>{i+1}. {item}</div>{:else}<p>No loader entries in the available log.</p>{/each}
					<h3>Recommended dependency order</h3>
					<p>Enabled mods are listed after their requirements.</p>
					{#each scan?.order??[] as m,i}
						<article class="info"><strong>{i+1}. {nameOf(m)}</strong>
							{#if m.data.dependencies?.length}<p>Requires {m.data.dependencies.join(', ')}</p>{/if}
						</article>
					{/each}
				{:else if tab==='Config'}
					<div class="line">
						<input type="search" placeholder="Search across mods, settings and values" bind:value={search} aria-label="Find settings"/>
						<label><input type="checkbox" bind:checked={changed}/> Changed only</label>
					</div>
					{#each cfg.notes.filter(n=>!isIgnored(n)) as note}{@render finding(note)}{/each}
					<h3>{rows.length} settings</h3>
					{#each rows.slice(0,limit) as row}
						<article class="info">
							<div class="line"><strong>{row.label}</strong>
								<button onclick={()=>edit(row.file.relativePath)}>Edit</button>
								{#if writable && row.changed}<button disabled={working||busy} onclick={()=>act(()=>reset(row))}>Reset</button>{/if}
							</div>
							<p>Current <b>{row.value}</b> · Default {row.baseline}</p>
						</article>
					{/each}
					{#if rows.length>limit}<button onclick={()=>limit+=80}>Show more</button>{/if}
				{:else if tab==='Multiplayer'}
					<p>Compare a friend’s profile code without installing it. Client-only differences may be harmless.</p>
					<div class="line">
						<input placeholder="Thunderstore or Gale profile code" aria-label="Profile code" bind:value={code}/>
						<button disabled={busy||working||!code.trim()} onclick={()=>act(compareCode)}>Compare</button>
					</div>
					{#if friend && code.trim()===comparedCode}
						<h3>{friend.profileName} · {diffs.filter(d=>d.status!=='Match').length} differences</h3>
						<table><thead><tr><th>Package</th><th>Here</th><th>Friend</th><th>Result</th></tr></thead>
							<tbody>{#each diffs as d}
								<tr><td>{#if d.status!=='Only here' && d.status!=='Match'}<input type="checkbox" aria-label={'Include '+d.name} bind:group={chosen} value={d.name}/>{/if} {d.name}</td><td>{d.here}</td><td>{d.there}</td><td>{d.status}</td></tr>
							{/each}</tbody>
						</table>
						<div class="line">
							<label><input type="checkbox" bind:checked={syncConfig}/> Include all shared configs using Gale’s safe filter</label>
							<button disabled={!writable||working||busy||(!chosen.length&&!syncConfig)} onclick={()=>act(synchronize)}>Merge into a copy</button>
						</div>
					{/if}
				{:else if tab==='Snapshots'}
					<p>Snapshots copy the profile, local mods and configuration. They use disk space and exclude external game saves. Restore opens a separate working copy.</p>
					<div class="line">
						<button disabled={!writable||busy||working} onclick={()=>act(async()=>{await copy('Snapshot');notice='Snapshot saved.';})}>Create snapshot</button>
						<button disabled={!writable||!query||busy||working} onclick={()=>act(saveGood)}>Mark as working</button>
					</div>
					{#if good}
						<h3>Changes since working build {good.build??'unknown'}</h3>
						{#each delta as d}<div>{d}</div>{:else}<p>No package changes.</p>{/each}
					{/if}
					{#if comparison}
						<h3>Configuration differences · {comparison.length}</h3>
						<table><thead><tr><th>Setting</th><th>Snapshot</th><th>Active</th></tr></thead>
							<tbody>{#each comparison as d}<tr><td>{d.label}</td><td>{d.before}</td><td>{d.after}</td></tr>{/each}</tbody>
						</table>
						<button onclick={()=>comparison=null}>Dismiss comparison</button>
					{/if}
					{#each snapshots as p}
						<article class="info"><div class="line"><strong>{p.name} {good?.snapshot===p.id?'· Working':''}</strong>
							<span>{p.modCount} mods</span>
							<button disabled={busy||working} onclick={()=>act(()=>compareSettings(p.id))}>Compare config</button><button disabled={!writable||working||busy} onclick={()=>act(async()=>{await copy('Restored',p.id);notice='Restored into a new profile.';})}>Restore copy</button>
						</div></article>
					{/each}
				{:else}
					<p>For a repeatable issue, test half the suspects at a time in an isolated copy. Dependants are disabled together. Use a disposable save and fully exit the game before each change.</p>
					{#if activeTrial}
						<h3>Round {activeTrial.round} · {activeTrial.pool.length} candidates</h3>
						{#if activeTrial.pool.length===1}
							<article class="warn">Likely suspect or interaction • {activeTrial.mods.filter(m=>activeTrial?.pool.includes(m.data.uuid)).map(nameOf).join(', ')}. Verify in a clean session.</article>
						{:else}
							<p>Disabled for this test • {activeTrial.mods.filter(m=>activeTrial?.disabled.includes(m.data.uuid)).map(nameOf).join(', ')}</p>
							<p>Close this panel, launch modded, reproduce the issue and return here after exiting.</p>
							<div class="line">
								<button disabled={busy||working} onclick={()=>act(()=>outcome(true))}>Issue gone</button>
								<button disabled={busy||working} onclick={()=>act(()=>outcome(false))}>Still happens</button>
							</div>
						{/if}
						<button disabled={busy||working} onclick={()=>act(returnToOriginal)}>Return to original</button>
					{:else}
						<button disabled={!writable||working||busy||!scan} onclick={()=>act(begin)}>Create test profile and isolate mods</button>
					{/if}
				{/if}
			</div>
			{#if !writable}<p>Switch to an unlocked local profile to make changes.</p>{/if}
			{#if pending}
				<footer><button disabled={working} onclick={()=>open=false}>Cancel</button>
					{#if writable && alerts.length && query}
						<button class="primary" disabled={working||busy} onclick={()=>fix(true)}>Fix &amp; play</button>
					{/if}
					<button class:primary={!writable||!alerts.length} disabled={working||busy} onclick={launch}>{busy?'Checking…':alerts.length||failure?'Launch anyway':'Launch modded'}</button></footer>
			{/if}
		</div>
	</Dialog>
{/if}

<style>
	.gp button{border-radius:7px;font-weight:600;font-size:.82rem;line-height:1.25;padding:.5rem .65rem;background:color-mix(in srgb,currentColor 8%,transparent)}
	.gp button.dismiss{font-size:.75rem;opacity:.85}
	.gp summary{cursor:pointer;font-weight:600;padding:.45rem 0}
	.gp details{margin:.4rem 0}
	.gp details button{display:block;margin:.25rem 0;text-align:left}
	.gp details div{padding:.2rem .4rem}
	.gp{display:flex;flex-direction:column;max-height:calc(85vh - 5.5rem);overflow:auto;font-size:.875rem;line-height:1.45;overflow-wrap:anywhere}
	.gp button:hover{background:color-mix(in srgb,currentColor 15%,transparent)}
	.gp button:disabled{opacity:.45;cursor:default}
	.line,nav,footer{display:flex;flex-wrap:wrap;align-items:center;gap:.45rem;margin:.45rem 0}
	.summary span:first-child,.line strong{flex:1;min-width:10rem}
	nav,footer,.summary{flex-shrink:0}
	nav{gap:3px;padding:.45rem 0;border-block:1px solid #8884}
	nav button{background:transparent;padding:.45rem}
	.gp .current,.gp .primary{background:#146c66;color:white}
	.body{min-height:6rem;height:clamp(13rem,46vh,36rem);overflow:auto;padding-right:.45rem;scrollbar-gutter:stable}
	.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:.5rem;margin:.45rem 0}
	.metrics strong{display:block;font-size:1.35rem}
	article{padding:.6rem .8rem;margin:.5rem 0;border-radius:6px;border-left:4px solid #7294bc;background:#7294bc12}
	article.error{border-color:#ea5555;background:#ea555514}
	article.warn{border-color:#d69931;background:#d6993112}
	article .line{margin:0}
	h3{font-weight:700;margin-top:.8rem}
	p{opacity:.85;margin:.35rem 0}
	.evidence{white-space:pre-wrap;font-size:.82rem}
	input:not([type=checkbox]){padding:.5rem;border:1px solid #8888;border-radius:6px;flex:1;min-width:12rem}
	table{width:100%;text-align:left}
	td,th{padding:.35rem;border-bottom:1px solid #8884}
	footer{justify-content:flex-end;border-top:1px solid #8884;padding-top:.7rem}
</style>
