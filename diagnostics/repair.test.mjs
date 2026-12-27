import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planRepairs,customOrder,findingKey} from '../src/lib/diagnostics/repair.ts';
import {health} from '../src/lib/diagnostics/checks.ts';

const mod=(name,dependencies=[],version='1.0.0',enabled=true)=>({enabled,data:{uuid:name,author:'A',name,dependencies,version,type:'remote',backend:'Thunderstore'}});
const query=(...mods)=>({mods,unknownMods:[],totalModCount:mods.length,updates:[]});
const lib='A-Lib-2.0.0';
const client=mod('Client',[lib]);
const resolve=async requests=>requests.map(r=>({...r,uuid:r.ident.split('-')[1],deps:[]}));
const plan=(q,fn=resolve,ignored=[])=>planRepairs(q,new Set(ignored),fn);
test('two mods need one library and only one exact download is planned',async()=>{
	const r=await plan(query(client,mod('Other',[lib])));
	assert.deepEqual(r.changes.map(c=>[c.action,c.ident]),[['install',lib]]);
});
test('upgrade in place, retain newer, reuse disabled copy',async()=>{
	assert.equal((await plan(query(client,mod('Lib')))).changes[0].action,'update');
	assert.equal((await plan(query(client,mod('Lib',[],'3.0.0')))).changes.length,0);
	const r=await plan(query(client,mod('Lib',[],'2.0.0',false)),async()=>{throw Error('must not download');});
	assert.equal(r.changes[0].action,'enable');
});
test('conflicting versions or sources are skipped, unrelated fixes still run',async()=>{
	const other=mod('Other',['A-Lib-1.0.0','A-Different-1.0.0']);
	const r=await plan(query(client,other));
	assert.deepEqual(r.changes.map(c=>c.uuid),['Different']);
	assert.match(r.skipped[0],/Conflicting/);
	const x=mod('X',[lib]);x.data.backend='Hexium';
	assert.equal((await plan(query(client,x))).changes.length,0);
});
test('do not install unavailable, ignored or ambiguous identities',async()=>{
	assert.equal((await plan(query(client),async()=>[])).changes.length,0);
	assert.equal((await plan(query(client),resolve,[lib])).changes.length,0);
	assert.equal((await plan(query(client),async rs=>(await resolve(rs)).map(x=>({...x,blocked:'ignored'})))).changes.length,0);
	assert.equal((await plan(query(client,client))).changes.length,0);
	assert.equal((await plan({...query(client),unknownMods:[{}]})).changes.length,0);
});
test('resolve transitive requirements first, skip incomplete trees and cycles',async()=>{
	const nested=async rs=>(await resolve(rs)).map(t=>({...t,deps:t.uuid==='Lib'?['A-Child-1.0.0']:[]}));
	const r=await plan(query(client),nested);
	assert.deepEqual(r.changes.map(c=>c.uuid),['Child','Lib']);
	const bad=await plan(query(client),async rs=>(await nested(rs)).filter(t=>t.uuid!=='Child'));
	assert.equal(bad.changes.length,0);
	const cycle=await plan(query(client),async rs=>(await nested(rs)).map(t=>t.uuid==='Child'?{...t,deps:[lib]}:t));
	assert.equal(cycle.changes.length,0);
});
test('never replace local packages or silently switch UUID',async()=>{
	const local=mod('Lib');local.data.type='local';
	assert.equal((await plan(query(client,local))).changes.length,0);
	assert.equal((await plan(query(client,mod('Lib')),async rs=>(await resolve(rs)).map(t=>({...t,uuid:'Wrong'})))).changes.length,0);
});
test('sort is stable, keeps disabled positions and rejects cycles',()=>{
	const off=mod('Off',[],'1.0.0',false);
	assert.deepEqual(customOrder(query(client,off,mod('Lib'),mod('Other'))),['Lib','Off','Client','Other']);
	assert.throws(()=>customOrder(query(client,mod('Lib',['A-Client-1.0.0']))),/cycle/);
});
test('false positive changes with evidence, game build or plugin version but not frequency',()=>{
	const note={title:'Mismatch',detail:'Game.Player',mod:client};
	assert.equal(findingKey(note,'1'),findingKey({...note,count:2},'1'));
	assert.notEqual(findingKey(note,'1'),findingKey(note,'2'));
	assert.notEqual(findingKey(note,'1'),findingKey({...note,detail:'Other'},'1'));
	assert.notEqual(findingKey(note,'1'),findingKey({...note,mod:mod('Client',[],'2.0.0')},'1'));
});
test('one missing inspector warning, distinguish same name and same bytes',()=>{
	const duplicates=[['BepInEx/plugins/A/Test.dll','BepInEx/plugins/B/Test.dll']];
	const report={duplicates,core:true,api:true,located:true,meta:{error:'failed'}};
	const notes=health(query(),report).notes;
	assert.equal(notes.length,2);
	assert.equal(notes[1].copies,undefined);
	assert.deepEqual(health(query(),{...report,identical:duplicates}).notes[1].copies,duplicates[0]);
});
import {preferredCopy} from '../src/lib/diagnostics/repair.ts';
test('only prefer an unambiguous package folder for identical copies',()=>{
	const original='BepInEx\\plugins\\x753-More_Suits\\MoreSuits.dll';
	const bundled='BepInEx\\plugins\\Drunger-Broly_Model_Suit\\MoreSuits.dll';
	assert.equal(preferredCopy([original,bundled]),original);
	assert.equal(preferredCopy([original,original.replace('x753','Other')]),undefined);
	assert.equal(preferredCopy([original,bundled.replace('plugins','patchers')]),undefined);
});
test('one checkoff covers both plugin ID and identical files, without mutating scan results',()=>{
	const files=['BepInEx/plugins/Pack/MoreSuits.dll','BepInEx/plugins/x753-More_Suits/MoreSuits.dll'];
	const report={api:true,located:true,core:true,count:2,duplicates:[files],identical:[files],meta:{apiChecked:true,notes:[{title:'Duplicate plugin ID MoreSuits',level:'error',detail:files.join(' and ')}]}};
	const {notes}=health(query(client,mod('Lib',[],'2.0.0')),report);
	assert.equal(notes.length,1);
	assert.equal(notes[0].level,'error');
	assert.deepEqual(notes[0].copies,files);
	assert.equal(report.meta.notes.length,1);
	assert.equal(health(query(),{...report,identical:[]}).notes[0].copies,undefined);
});
test('a disabled same-name release from another catalog stays off',async()=>{
	const other=mod('Lib',[],'2.0.0',false);
	other.data.backend='Hexium';
	const result=await plan(query(client,other),async()=>{throw Error('must not fetch another copy');});
	assert.deepEqual(result.changes,[]);
	assert.match(result.skipped[0],/different catalog/);
});
