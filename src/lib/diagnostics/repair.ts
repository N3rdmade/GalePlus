import type { Backend, ProfileQuery } from '../types';
import type { Finding } from './checks';

export interface Request { ident:string; backend:Backend }
export interface Target extends Request { uuid:string; deps:string[]; blocked?:string }
export interface Change extends Target { action:'install'|'enable'|'update'; from:string|null }
export interface Plan { changes:Change[]; skipped:string[] }
export type Resolve = (wanted:Request[])=>Promise<Target[]>;

function parse(ident:string) {
	const m=/^(.+?)-(\d+\.\d+\.\d+(?:[-+].*)?)$/.exec(ident);
	return {key:(m?.[1]??ident).toLowerCase(),version:m?.[2]??''};
}
const stable=(v:string)=>/^\d+\.\d+\.\d+$/.test(v);
function satisfies(v:string, requested:string){
	if(v===requested)return true;
	if(!stable(v)||!stable(requested))return false;
	const a=v.split('.').map(Number), b=requested.split('.').map(Number);
	for(let i=0;i<3;i++)if(a[i]!==b[i])return a[i]>b[i];
	return true;
}

// Only store opaque identifiers. Never persist raw log lines or settings in the webview.
export function findingKey(n:Finding,build:string|null|undefined){
	const text=JSON.stringify([build,n.title,n.detail,n.path,n.mod?.data.version,n.context]);
	let a=2166136261,b=5381;
	for(let i=0;i<text.length;i++){
		a=Math.imul(a^text.charCodeAt(i),16777619);
		b=Math.imul(b,33)^text.charCodeAt(i);
	}
	return (a>>>0).toString(36)+'-'+(b>>>0).toString(36);
}

export async function planRepairs(q:ProfileQuery,ignored:Set<string>,resolve:Resolve):Promise<Plan>{
	const stop=(why:string)=>({changes:[],skipped:[why]});
	if(q.unknownMods.length || q.totalModCount!==q.mods.length)return stop('Refresh the catalog first. Some installed packages are unknown.');
	const installed=new Map(q.mods.map(m=>[[m.data.author,m.data.name].filter(Boolean).join('-').toLowerCase(),m] as const));
	if(installed.size!==q.mods.length || new Set(q.mods.map(m=>m.data.uuid)).size!==q.mods.length)
		return stop('Duplicate package identities need manual review before repair.');
	const ignoredKeys=new Set([...ignored].map(x=>parse(x).key));
	const cache=new Map<string,Target>();
	let selected=new Map<string,Change>();
	const seen=new Set<string>();
	for(let round=0;round<48;round++){
		const requirements=new Map<string,Map<string,{request:Request;owners:Set<string>}>>();
		function collect(owner:string,backend:Backend,deps:string[]){
			for(const ident of deps){
				const {key}=parse(ident);
				if(!requirements.has(key))requirements.set(key,new Map());
				const requests=requirements.get(key)!;
				const tag=backend+'/'+ident.toLowerCase();
				if(!requests.has(tag))requests.set(tag,{request:{ident,backend},owners:new Set()});
				requests.get(tag)!.owners.add(owner);
			}
		}
		for(const [key,m] of installed)if(m.enabled&&!selected.has(key))collect(key,m.data.backend,m.data.dependencies??[]);
		for(const [key,c] of selected)collect(key,c.backend,c.deps);
		const next=new Map<string,Change>(),blocked=new Map<string,string>(),pending:Request[]=[];
		const need=new Map<string,Request>();
		for(const [key,requests] of requirements){
			const m=installed.get(key),v=m?.data.version??'', options=[...requests.values()];
			const enough=m && options.every(x=>satisfies(v,parse(x.request.ident).version));
			if(m?.enabled && enough)continue;
			if(ignoredKeys.has(key)){blocked.set(key,key+' • marked as a false positive');continue;}
			if(m?.data.type==='local'||q.mods.some(x=>x.data.type==='local' && key.endsWith('-'+x.data.name.toLowerCase()))){
				blocked.set(key,key+' • a local mod may already provide this package');continue;
			}
			if(m && options.some(x=>x.request.backend!==m.data.backend)){
				blocked.set(key,key+' • installed from a different catalog. Check the source before enabling or updating.');continue;
			}
			if(enough && m){
				next.set(key,{action:'enable',uuid:m.data.uuid,ident:[m.data.author,m.data.name,v].join('-'),backend:m.data.backend,from:v,deps:m.data.dependencies??[]});
				continue;
			}
			if(options.length!==1){
				blocked.set(key,'Conflicting requests • '+options.map(x=>[...x.owners].join(', ')+' needs '+x.request.ident+' ('+x.request.backend+')').join(' • '));
				continue;
			}
			const request=options[0].request, target=parse(request.ident).version;
			if(!stable(target)||(m && (!stable(v)||m.data.backend!==request.backend))){
				blocked.set(key,key+' • check the source or prerelease version manually');continue;
			}
			need.set(key,request);
			if(!cache.has(request.backend+'/'+request.ident))pending.push(request);
		}
		if(pending.length){
			for(const item of await resolve(pending))cache.set(item.backend+'/'+item.ident,item);
		}
		const used=new Set<string>();
		for(const [key,r] of need){
			const target=cache.get(r.backend+'/'+r.ident), m=installed.get(key);
			if(!target || target.blocked){blocked.set(key,r.ident+' • '+(target?.blocked??'exact release unavailable'));continue;}
			if((m && m.data.uuid!==target.uuid)||(!m && q.mods.some(x=>x.data.uuid===target.uuid))||used.has(target.uuid))
				return stop('Package identity changed for '+r.ident+'. No automatic changes made.');
			used.add(target.uuid);
			next.set(key,{...target,action:m?'update':'install',from:m?.data.version??null});
		}
		const signature=(set:Map<string,Change>)=>JSON.stringify([...set.values()].map(x=>[x.backend,x.ident,x.action]).sort());
		const sig=signature(next);
		if(sig!==signature(selected)){
			if(seen.has(sig))return stop('Conflicting transitive requirements. Review dependencies manually.');
			seen.add(sig);selected=next;continue;
		}
		// Resolve dependencies before dependants. Never install a partially satisfiable subtree.
		const valid=new Set<string>(),visiting=new Set<string>();
		function visit(k:string,depth:number):boolean{
			if(blocked.has(k))return false;
			if(valid.has(k))return true;
			if(visiting.has(k)||depth>256){blocked.set(k,k+' • circular or excessively deep requirements');return false;}
			const deps=next.get(k)?.deps??installed.get(k)?.data.dependencies??[];
			visiting.add(k);
			const ok=deps.every(d=>visit(parse(d).key,depth+1));
			visiting.delete(k);
			if(ok)valid.add(k);
			else if(next.has(k)&&!blocked.has(k))blocked.set(k,k+' • unresolved child requirement');
			return ok;
		}
		for(const k of next.keys())visit(k,0);
		const changes:Change[]=[],done=new Set<string>();
		function include(k:string){
			if(done.has(k)||blocked.has(k))return;
			done.add(k);
			const c=next.get(k);
			if(!c)return;
			for(const d of c.deps)include(parse(d).key);
			changes.push(c);
		}
		for(const m of q.mods)if(m.enabled)for(const d of m.data.dependencies??[])include(parse(d).key);
		return {changes,skipped:[...blocked.values()]};
	}
	return stop('Dependency graph did not converge. No packages changed.');
}

export function customOrder(q:ProfileQuery){
	if(q.unknownMods.length || q.mods.length!==q.totalModCount)throw Error('Refresh the catalog before sorting.');
	const index=new Map(q.mods.map(m=>[[m.data.author,m.data.name].filter(Boolean).join('-').toLowerCase(),m] as const));
	if(index.size!==q.mods.length)throw Error('Resolve duplicate packages before sorting.');
	const order:string[]=[],visiting=new Set<string>(),done=new Set<string>();
	function visit(k:string){
		const m=index.get(k);
		if(!m?.enabled||done.has(k))return;
		if(visiting.has(k))throw Error('Dependency cycle at '+k+'. Current order retained.');
		visiting.add(k);
		for(const dep of m.data.dependencies??[])visit(parse(dep).key);
		visiting.delete(k);done.add(k);order.push(m.data.uuid);
	}
	for(const k of index.keys())visit(k);
	// Preserve disabled slots and relative order among unrelated packages.
	let i=0;
	return q.mods.map(m=>m.enabled?order[i++]:m.data.uuid);
}

// Only prefer a package when its folder names the DLL and every copy sits
// under BepInEx/plugins. The native command verifies content before any move.
export function preferredCopy(files:string[]){
	const clean=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]/g,'');
	const parts=files.map(f=>f.split(/[\\/]/));
	if(parts.some(p=>p.length!==4 || p[0].toLowerCase()!=='bepinex'||p[1].toLowerCase()!=='plugins'))return;
	const matching=files.filter((_,i)=>{
		const p=parts[i],name=clean(p[3].replace(/\.dll$/i,''));
		return p[2].includes('-') && clean(p[2].split('-').pop()!)===name;
	});
	return matching.length===1?matching[0]:undefined;
}
