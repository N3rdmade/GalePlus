import {test} from 'node:test';
import assert from 'node:assert/strict';
import {health, settings, configDiff, compare, analyzeLog, testGroup} from '../src/lib/diagnostics/checks.ts';
const mod = (name,dependencies=[],enabled=true) => ({enabled,data:{author:'A',name,uuid:name,dependencies,version:'1.2.0'}});
const run = (mods,extra={}) => health({mods,totalModCount:mods.length,unknownMods:[],updates:[],...extra},{core:true,api:true,located:true,duplicates:[],meta:{apiChecked:true}});
test('missing, disabled, older and unresolved dependency states',()=>{
	const x=mod('Client',['A-Lib-1.10.0']);
	assert.equal(run([x]).notes[0].level,'error');
	assert.match(run([x,mod('Lib',[],false)]).notes[0].title,/disabled/);
	assert.match(run([x,mod('Lib')]).notes[0].detail,/older/);
	assert.equal(run([x],{unknownMods:[{fullName:'A-Lib'}]}).notes[0].level,'warn');
	assert.equal(run([mod('Off',['A-Lib-1.0.0'],false)]).notes.length,0);
});
test('orders dependencies and detects cycles without recursion loops',()=>{
	assert.deepEqual(run([mod('A',['A-B-1.0.0']),mod('B')]).order.map(m=>m.data.name),['B','A']);
	assert.match(run([mod('A',['A-B-1.0.0']),mod('B',['A-A-1.0.0'])]).notes[0].title,/cycle/);
});
test('available updates are not incompatibilities',()=>{
	const result=run([mod('Lib')],{updates:[{fullName:'A-Lib-2.0.0',updatedId:{packageUuid:'Lib'}}]});
	assert.equal(result.notes.length,0);
	assert.equal(result.updates[0].mod.data.name,'Lib');
});
test('config overlap, number bounds and hidden secrets',()=>{
	const file=name=>({type:'ok',displayName:name,relativePath:name,sections:[{name:'Controls',entries:[{name:'Hotkey',value:{type:'string',content:'F2'}},{name:'Token',value:{type:'string',content:'secret'}},{name:'Size',value:{type:'int',content:{value:20,range:{start:0,end:10}}}}]}]});
	const result=settings([file('X'),file('Y')],'peak');
	assert.equal(result.rows.length,4);
	assert.equal(result.notes.length,3);
});
test('log grouping, traces, load sequence, fatal signals',()=>{
	const result=analyzeLog('[Info : BepInEx] Loading [Example 1.0]\nMissingMethodException: Foo\n  at Example.Test()\nMissingMethodException: Foo\nCrash!!!',[mod('Example')]);
	assert.equal(result.loaded[0],'Example 1.0');
	assert.equal(result.notes[0].level,'error');
	assert.equal(result.notes[1].count,2);
	assert.match(result.notes[1].title,/Example/);
	assert.equal(analyzeLog('0 errors\nLoading game').notes.length,0);
});
test('multiplayer differences include state, version and local extras',()=>{
	const results=compare([mod('A'),mod('B'),mod('D')],{mods:['A','B','C'].map(n=>({name:'A-'+n,enabled:n!=='A',version:{major:1,minor:5,patch:0}}))});
	assert.deepEqual(results.map(r=>r.status),['State differs','Version differs','Missing','Only here']);
});
test('test isolation follows transitive dependants',()=>{
	assert.deepEqual(testGroup([mod('A'),mod('B',['A-A-1.0.0']),mod('C',['A-B-1.0.0']),mod('D')],['A','D']),['A','B','C']);
});
test('runtime observer records patch priorities without labelling a conflict',()=>{
	const r=analyzeLog('GP_GAME 1.0\nGP_PATCH Player.Jump | A [prefix 400], B [postfix 200]\nGP_COMPLETE 1');
	assert.equal(r.gameVersion,'1.0');
	assert.equal(r.patches.length,1);
	assert.equal(r.notes.length,0);
});
test('snapshot differences show added, removed and edited keys',()=>{
	const files=keys=>[{type:'ok',relativePath:'Example.cfg',sections:[{name:'Values',entries:Object.entries(keys).map(([name,content])=>({name,value:{type:'string',content}}))}]}];
	const diff=configDiff(files({size:'1',old:'y',token:'private'}),files({size:'2',added:'test'}),'peak');
	assert.equal(diff.length,3);
	assert.deepEqual(diff[0],{label:'Example.cfg / Values / size',before:'1',after:'2'});
});
test('avoid partial or ambiguous attribution in 500-mod log storms',()=>{
	const mods=Array.from({length:500},(_,n)=>mod('Plugin'+n));
	const result=analyzeLog('[Error  : Plugin493] MissingMethodException: Inventory.Add(Item)\n'.repeat(8000),mods);
	assert.equal(result.notes.length,1);
	assert.equal(result.notes[0].mod.data.name,'Plugin493');
	assert.equal(result.notes[0].count,8000);
	assert.equal(analyzeLog('[Error : Plugin4] Plugin493 failed',mods).notes[0].mod,undefined);
	assert.equal(analyzeLog('[Error : Plugin4Plus] Failed',mods).notes[0].mod,undefined);
});
