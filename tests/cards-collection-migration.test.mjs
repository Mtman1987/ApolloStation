import test from 'node:test';
import assert from 'node:assert/strict';
import {StreamWeaverPokemonStore} from '../apps/streamweaver/dist/pokemon-store.js';
const owner={id:'owner',displayName:'Owner',owner:true},a={id:'a',displayName:'A',owner:false},b={id:'b',displayName:'B',owner:false};
const catalog={name:'Family set',cards:Array.from({length:20},(_,i)=>({name:'Eevee '+i,number:String(i),setCode:'test',rarity:'Common',imageUrl:'https://images.pokemontcg.io/test/'+i+'.png',nationalPokedexNumbers:[133],types:['Colorless'],hp:60,attacks:[{name:'Tackle',cost:['Colorless'],damage:'10'}]}))};
function seeded(){
 const s=new StreamWeaverPokemonStore(':memory:');let serial=0;
 const act=(tenant,actor,action,rest={})=>s.act(tenant,actor,{action,requestId:'r'+(++serial),...rest});
 act('source',owner,'catalog',{set:'test',catalog});act('source',a,'join');
 act('source',owner,'grant',{set:'test',userId:'a',count:2});act('source',a,'open',{set:'test'});
 const team=s.snapshot('source',a).trainer.collection.cards.slice(0,3).map(c=>c.setCode+'-'+c.number);
 act('source',a,'team',{team});
 return {s,act,exported:s.exportCollection('source',a)};
}
test('collection export migrates to a fresh tenant with ownership, team and unopened packs intact',()=>{
 const {s,act,exported}=seeded();
 try{
  assert.match(exported.digest,/^[a-f0-9]{64}$/);
  act('dest',owner,'catalog',{set:'test',catalog});
  const result=act('dest',a,'import',{collectionExport:exported});
  assert.equal(result.duplicate,false);assert.equal(result.cards,9);
  const snap=s.snapshot('dest',a);
  assert.equal(snap.trainer.collection.cards.length,9);
  assert.equal(snap.trainer.collection.packsOpened,1);
  assert.equal(snap.trainer.packs.test,1);
  assert.equal(snap.trainer.team.length,3);
  const card=snap.trainer.collection.cards[0];
  assert.equal(s.ownedCard('dest',a,card.setCode+'-'+card.number).attacks[0].name,'Tackle');
  assert.throws(()=>s.ownedCard('dest',b,card.setCode+'-'+card.number),/do not own/);
  // Source collection is untouched: migration is a copy until the crew retires the source.
  assert.equal(s.snapshot('source',a).trainer.collection.cards.length,9);
 }finally{s.close()}
});
test('re-importing the same export never duplicates cards',()=>{
 const {s,act,exported}=seeded();
 try{
  act('dest',owner,'catalog',{set:'test',catalog});
  act('dest',a,'import',{collectionExport:exported});
  const again=act('dest',a,'import',{collectionExport:exported});
  assert.equal(again.duplicate,true);
  assert.equal(s.snapshot('dest',a).trainer.collection.cards.length,9);
  // A different export into the now non-empty trainer is refused, not merged.
  act('source',a,'open',{set:'test'});
  const newer=s.exportCollection('source',a);
  assert.throws(()=>act('dest',a,'import',{collectionExport:newer}),/fresh trainer/);
  assert.equal(s.snapshot('dest',a).trainer.collection.cards.length,9);
 }finally{s.close()}
});
test('import refuses strangers, missing catalogs, tampered exports and same-workspace cloning',()=>{
 const {s,act,exported}=seeded();
 try{
  assert.throws(()=>act('dest',a,'import',{collectionExport:exported}),/Import the test card set/);
  act('dest',owner,'catalog',{set:'test',catalog});
  assert.throws(()=>act('dest',b,'import',{collectionExport:exported}),/collection owner or the workspace owner/);
  const tampered=structuredClone(exported);tampered.trainer.collection.cards[0].name='Eevee 999';
  assert.throws(()=>act('dest',a,'import',{collectionExport:tampered}),/digest does not match/);
  const forged=structuredClone(exported);delete forged.digest;forged.trainer.team=[];forged.trainer.collection.cards[0]={name:'Eevee 999',number:'999',setCode:'test',rarity:'Common'};
  assert.throws(()=>act('dest',a,'import',{collectionExport:forged}),/Import the test card set|does not match/);
  assert.throws(()=>act('source',a,'import',{collectionExport:exported}),/already belongs/);
  assert.throws(()=>act('dest',a,'import',{collectionExport:{schemaVersion:2}}),/Invalid/);
  assert.equal(s.snapshot('dest',a).trainer.collection.cards.length,0);
 }finally{s.close()}
});
