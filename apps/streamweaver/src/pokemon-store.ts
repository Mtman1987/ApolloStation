import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { openStreamWeaverPokemonPack, openStreamWeaverEeveePack, defaultStreamWeaverPokemonCollection, initiateStreamWeaverPokemonTrade, offerStreamWeaverPokemonTradeCard, acceptStreamWeaverPokemonTrade, createStreamWeaverGymBattle, attackStreamWeaverGymBattle, switchStreamWeaverGymBattle, toStreamWeaverGymCard, type StreamWeaverPokemonCollectionV1, type StreamWeaverPokemonCatalogCardV1, type StreamWeaverPokemonTradeV1, type StreamWeaverGymBattleV1 } from "./pokemon-runtime.js";

interface Trainer { displayName:string; collection:StreamWeaverPokemonCollectionV1; packs:Record<string,number>; team:string[]; }
interface PokemonState { season:string; seasons:string[]; catalogs:Record<string,{name:string;cards:StreamWeaverPokemonCatalogCardV1[]}>; trainers:Record<string,Trainer>; trades:Record<string,StreamWeaverPokemonTradeV1>; battles:Record<string,StreamWeaverGymBattleV1>; queue:string[]; leader:string|null; }
export interface PokemonActor { id:string; displayName:string; owner:boolean; }
export interface PokemonAction { action:string; requestId:string; set?:string; userId?:string; count?:number; season?:string; tradeId?:string; card?:string; team?:string[]; battleId?:string; catalog?:{name:string;cards:StreamWeaverPokemonCatalogCardV1[]}; collectionExport?:unknown; }

/** Game state and receipts commit in one transaction, including both sides of a trade. */
export class StreamWeaverPokemonStore {
  private readonly db:DatabaseSync;
  constructor(path:string,private readonly now:()=>number=Date.now,private readonly random:()=>number=Math.random){
    this.db=new DatabaseSync(path);this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS sw_pokemon_state(tenant TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sw_pokemon_receipts(tenant TEXT NOT NULL,actor TEXT NOT NULL,request TEXT NOT NULL,input TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(tenant,actor,request));
      CREATE TABLE IF NOT EXISTS sw_pokemon_outbox(tenant TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,sent INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(tenant,id));
      CREATE TABLE IF NOT EXISTS sw_pokemon_imports(tenant TEXT NOT NULL,digest TEXT NOT NULL,source_tenant TEXT NOT NULL,user_id TEXT NOT NULL,imported_at TEXT NOT NULL,PRIMARY KEY(tenant,digest));`);
  }
  snapshot(tenant:string,actor:PokemonActor){const state=this.load(tenant);return{season:state.season,seasons:state.seasons,sets:[...Object.entries(state.catalogs).map(([id,c])=>({id,name:c.name,cards:c.cards.length})),...(this.eeveeCards(state).length>=9?[{id:"eevee",name:"Eevee family",cards:this.eeveeCards(state).length}]:[])],trainer:state.trainers[actor.id]??trainer(actor),trainers:Object.entries(state.trainers).map(([id,t])=>({id,displayName:t.displayName,cards:t.collection.cards.length,packsOpened:t.collection.packsOpened})),trades:Object.entries(state.trades).filter(([,t])=>[t.initiator,t.target].includes(actor.id)).map(([id,t])=>({id,...t})),battles:Object.entries(state.battles).filter(([,b])=>[b.challenger.username,b.gymLeader.username].includes(actor.id)).map(([id,b])=>({id,...b})),queue:state.queue,leader:state.leader};}
  act(tenant:string,actor:PokemonActor,input:PokemonAction) {
    validId(actor.id);validId(tenant);validId(input.requestId);
    const fingerprint=JSON.stringify(input);this.db.exec("BEGIN IMMEDIATE");
    try{
      const old=this.db.prepare("SELECT input,result FROM sw_pokemon_receipts WHERE tenant=? AND actor=? AND request=?").get(tenant,actor.id,input.requestId);
      if(old){if(old.input!==fingerprint)throw new Error("Request identifier was reused with different game input");this.db.exec("COMMIT");return JSON.parse(String(old.result)) as Record<string,unknown>;}
      const state=this.load(tenant),user=state.trainers[actor.id]??=trainer(actor);let result:Record<string,unknown>={};
      const owner=()=>{if(!actor.owner)throw new Error("Only the workspace owner can manage packs, sets and seasons");};
      switch(input.action){
        case "catalog":{owner();const set=validId(input.set),catalog=input.catalog;if(!catalog||!catalog.name?.trim()||!Array.isArray(catalog.cards)||catalog.cards.length<9||catalog.cards.length>2000)throw new Error("A set needs 9–2000 cards");for(const card of catalog.cards){if(typeof card.name!=="string"||!card.name||card.name.length>120||typeof card.number!=="string"||!card.number||card.number.length>40||card.setCode!==set)throw new Error("Invalid card catalog");
          if(card.types!==undefined&&(!Array.isArray(card.types)||card.types.length>10||card.types.some(t=>typeof t!=="string"||t.length>40)))throw Error("Invalid card types");
          if(card.nationalPokedexNumbers!==undefined&&(!Array.isArray(card.nationalPokedexNumbers)||card.nationalPokedexNumbers.length>16||card.nationalPokedexNumbers.some(n=>!Number.isSafeInteger(n)||n<1||n>20000)))throw Error("Invalid Pokédex numbers");
          if(card.attacks!==undefined&&(!Array.isArray(card.attacks)||card.attacks.length>8||card.attacks.some(a=>!a||typeof a.name!=="string"||a.name.length>200||(a.text!==undefined&&(typeof a.text!=="string"||a.text.length>2000))||(a.cost!==undefined&&(!Array.isArray(a.cost)||a.cost.length>20||a.cost.some(c=>typeof c!=="string"||c.length>40))))))throw Error("Invalid card attacks");if(card.imageUrl){const u=new URL(card.imageUrl);if(u.protocol!=="https:"||u.username||u.password)throw new Error("Card images must use HTTPS");}}state.catalogs[set]=structuredClone(catalog);result={text:`Imported ${catalog.cards.length} cards from ${catalog.name}.`};break;}
        case "grant":{owner();const target=validId(input.userId),set=validId(input.set),count=Number(input.count);if(!state.catalogs[set]&&!(set==="eevee"&&this.eeveeCards(state).length>=9))throw new Error("Import the card set first");if(!Number.isSafeInteger(count)||count<1||count>1000)throw new Error("Grant 1–1000 packs");const recipient=state.trainers[target]??=trainer({id:target,displayName:target,owner:false});recipient.packs[set]=(recipient.packs[set]??0)+count;result={text:`Granted ${count} packs.`,userId:target,set,count};break;}
        case "open":{const set=input.set??Object.keys(user.packs).find(s=>(user.packs[s]??0)>0);if(!set||(!state.catalogs[set]&&set!=="eevee")||!(user.packs[set]!>0))throw new Error("You do not own a pack from that set");const catalog=state.catalogs[set]!,pack=set==="eevee"?openStreamWeaverEeveePack({username:actor.id,cards:this.eeveeCards(state),collection:user.collection,seasonId:state.season,now:new Date(this.now()),random:this.random}):openStreamWeaverPokemonPack({username:actor.id,setCode:set,setName:catalog.name,cards:catalog.cards,collection:user.collection,seasonId:state.season,now:new Date(this.now()),random:this.random});if(!pack)throw new Error("The set has insufficient cards");user.packs[set]!--;result={text:`${actor.displayName} opened ${pack.setName}: ${pack.pack.map(c=>c.name).join(', ')}`,pack};break;}
        case "collection": result={text:`${actor.displayName} owns ${user.collection.cards.length} cards from ${user.collection.packsOpened} packs. ${user.collection.cards.slice(-8).map(c=>`${c.name} (${c.setCode}-${c.number})`).join(", ")}`,collection:user.collection};break;
        case "show":{const card=this.ownedCard(tenant,actor,String(input.card??""));result={text:`${card.name} · ${card.setCode}-${card.number} · ${card.rarity}${card.hp?` · ${card.hp} HP`:""}`,card};break;}
        case "season":{owner();const season=validId(input.season);if(!state.seasons.includes(season))state.seasons.push(season);state.season=season;result={text:`Active season: ${season}. Existing collections are preserved.`};break;}
        case "trade":{const target=validId(input.userId);if(!state.trainers[target])throw new Error("The other trainer must join first");for(const trade of Object.values(state.trades))if(trade.expiresAt>this.now()&&[trade.initiator,trade.target].some(id=>id===actor.id||id===target))throw new Error("A trainer already has an active trade");const id=randomUUID();state.trades[id]=initiateStreamWeaverPokemonTrade(tenant,actor.id,target,this.now());result={text:`Trade started: ${id}`,tradeId:id};break;}
        case "offer":{const trade=this.trade(state,actor,input);offerStreamWeaverPokemonTradeCard(trade,actor.id,user.collection.cards,String(input.card??""),this.now());result={text:"Card offered. Both trainers must accept.",trade};break;}
        case "accept":{const trade=this.trade(state,actor,input),collections=Object.fromEntries(Object.entries(state.trainers).map(([id,t])=>[id,t.collection]));const accepted=acceptStreamWeaverPokemonTrade(trade,actor.id,collections,this.now());const complete=trade.initiatorAccepted&&trade.targetAccepted;if(complete)delete state.trades[input.tradeId!];result={text:complete?"Trade completed.":"Accepted. Waiting for the other trainer.",trade:accepted};break;}
        case "cancel-trade":{this.trade(state,actor,input);delete state.trades[input.tradeId!];result={text:"Trade cancelled."};break;}
        case "team":{const ids=input.team;if(!Array.isArray(ids)||ids.length!==3||new Set(ids).size!==3||ids.some(id=>!user.collection.cards.some(c=>`${c.setCode}-${c.number}`===id)))throw new Error("Choose three different owned cards");user.team=[...ids];result={text:"Gym team saved."};break;}
        case "leader":{owner();const target=validId(input.userId);if(!state.trainers[target])throw new Error("The gym leader must join first");state.leader=target;result={text:"Gym leader selected."};break;}
        case "queue":{if(!state.leader)throw new Error("Choose a gym leader first");if(state.leader===actor.id)throw new Error("Gym leader does not queue");if(user.team.length!==3)throw new Error("Choose a three-card team first");if(!state.queue.includes(actor.id))state.queue.push(actor.id);result={text:`Gym queue position: ${state.queue.indexOf(actor.id)+1}`};break;}
        case "battle":{if(state.leader!==actor.id&&!actor.owner)throw new Error("Only the gym leader can start the next battle");const challenger=state.queue[0],leader=state.leader;if(!challenger||!leader)throw new Error("No challenger is queued");if(Object.values(state.battles).some(b=>!b.winner&&b.expiresAt>this.now()&&[b.challenger.username,b.gymLeader.username].some(id=>id===challenger||id===leader)))throw new Error("Finish the active battle first");const id=randomUUID();state.battles[id]=createStreamWeaverGymBattle(challenger,this.team(state,challenger),leader,this.team(state,leader),this.now());state.queue.shift();result={text:`Gym battle started: ${id}`,battleId:id,battle:state.battles[id]};break;}
        case "attack":case "switch":{const battle=state.battles[String(input.battleId)];if(!battle||battle.winner||battle.expiresAt<this.now())throw new Error("Battle is missing, finished or expired");const turn=input.action==="attack"?attackStreamWeaverGymBattle(battle,actor.id,this.now()):switchStreamWeaverGymBattle(battle,actor.id,this.now());result={text:battle.winner?`Winner: ${state.trainers[battle.winner]?.displayName??battle.winner}`:`Turn ${battle.turnCount}: ${battle.currentTurn}`,battle:turn};break;}
        case "import":{result=this.importCollection(tenant,actor,state,input.collectionExport);break;}
        case "join":result={text:`${actor.displayName} joined Pokémon.`};break;
        default:throw new Error("Unknown Pokémon action");
      }
      this.db.prepare("INSERT INTO sw_pokemon_state VALUES(?,?) ON CONFLICT(tenant) DO UPDATE SET body=excluded.body").run(tenant,JSON.stringify(state));
      this.db.prepare("INSERT INTO sw_pokemon_receipts VALUES(?,?,?,?,?)").run(tenant,actor.id,input.requestId,fingerprint,JSON.stringify(result));
      this.db.prepare("INSERT INTO sw_pokemon_outbox(tenant,id,payload) VALUES(?,?,?)").run(tenant,`${actor.id}:${input.requestId}`,JSON.stringify({actorId:actor.id,displayName:actor.displayName,action:input.action,...result}));
      this.db.exec("COMMIT");return result;
    }catch(error){this.db.exec("ROLLBACK");throw error;}
  }
  ownedCard(tenant:string,actor:PokemonActor,cardId:string){const state=this.load(tenant),owned=state.trainers[actor.id]?.collection.cards.find(c=>`${c.setCode}-${c.number}`===cardId);if(!owned)throw Error("You do not own this card");const catalog=state.catalogs[owned.setCode]?.cards.find(c=>c.number===owned.number);return {...catalog,...owned};}
  exportCollection(tenant:string,actor:PokemonActor){const state=this.load(tenant),owned=state.trainers[actor.id]??trainer(actor);return {schemaVersion:1,tenantId:tenant,userId:actor.id,exportedAt:new Date(this.now()).toISOString(),activeSeason:state.season,trainer:owned,digest:collectionDigest(tenant,actor.id,owned)};}
  private importCollection(tenant:string,actor:PokemonActor,state:PokemonState,raw:unknown){
    const exp=parseCollectionExport(raw);
    if(!actor.owner&&actor.id!==exp.userId)throw new Error("Only the collection owner or the workspace owner can import this collection");
    if(exp.tenantId===tenant&&exp.userId===actor.id&&!actor.owner)throw new Error("This collection already belongs to this workspace");
    const digest=collectionDigest(exp.tenantId,exp.userId,exp.trainer);
    if(exp.digest!==undefined&&exp.digest!==digest)throw new Error("Collection export digest does not match its contents");
    const prior=this.db.prepare("SELECT digest FROM sw_pokemon_imports WHERE tenant=? AND digest=?").get(tenant,digest);
    if(prior)return {text:"This collection export was already imported here; nothing was duplicated.",duplicate:true,digest,userId:exp.userId,cards:exp.trainer.collection.cards.length};
    const destination=state.trainers[exp.userId];
    if(destination&&(destination.collection.cards.length||destination.collection.packsOpened||Object.values(destination.packs).some(n=>n>0)))throw new Error("Import target already owns cards or packs; migration needs a fresh trainer so cards cannot be duplicated");
    for(const card of exp.trainer.collection.cards){const catalogCard=state.catalogs[card.setCode]?.cards.find(c=>c.number===card.number);if(!catalogCard)throw new Error(`Import the ${card.setCode} card set before migrating this collection`);if(catalogCard.name!==card.name||(catalogCard.rarity||"Common")!==card.rarity)throw new Error("Exported card does not match the destination catalog");}
    for(const set of Object.keys(exp.trainer.packs))if(!state.catalogs[set]&&!(set==="eevee"&&this.eeveeCards(state).length>=9))throw new Error(`Import the ${set} card set before migrating this collection`);
    state.trainers[exp.userId]=structuredClone(exp.trainer);
    this.db.prepare("INSERT INTO sw_pokemon_imports VALUES(?,?,?,?,?)").run(tenant,digest,exp.tenantId,exp.userId,new Date(this.now()).toISOString());
    return {text:`Imported ${exp.trainer.collection.cards.length} cards for ${exp.trainer.displayName} from ${exp.tenantId}.`,duplicate:false,digest,userId:exp.userId,cards:exp.trainer.collection.cards.length,packsOpened:exp.trainer.collection.packsOpened};
  }
  pokedex(tenant:string,actor:PokemonActor,search="",offset=0,limit=48){if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100||search.length>200)throw Error("Invalid Pokédex page");const state=this.load(tenant),owned=state.trainers[actor.id]?.collection.cards??[],counts=new Map<string,number>();for(const c of owned){const key=`${c.setCode}-${c.number}`;counts.set(key,(counts.get(key)??0)+1)}const query=search.trim().toLowerCase(),cards=Object.values(state.catalogs).flatMap(c=>c.cards).filter(c=>!query||`${c.name} ${c.setCode}-${c.number} ${(c.nationalPokedexNumbers??[]).join(" ")} ${(c.types??[]).join(" ")}`.toLowerCase().includes(query));return {cards:cards.slice(offset,offset+limit).map(c=>({...c,ownedCount:counts.get(`${c.setCode}-${c.number}`)??0})),total:cards.length,offset,nextOffset:offset+limit<cards.length?offset+limit:null};}
  private eeveeCards(state:PokemonState){const family=new Set([133,134,135,136,196,197,470,471,700]);return Object.values(state.catalogs).flatMap(c=>c.cards).filter(c=>c.nationalPokedexNumbers?.some(n=>family.has(n)));}
  async flush(publish:(tenant:string,type:string,payload:Record<string,unknown>,key:string)=>Promise<unknown>){for(const row of this.db.prepare("SELECT tenant,id,payload FROM sw_pokemon_outbox WHERE sent=0 ORDER BY rowid LIMIT 100").all()){await publish(String(row.tenant),"streamweaver.pokemon.activity.v1",JSON.parse(String(row.payload)),`pokemon:${row.id}`);this.db.prepare("UPDATE sw_pokemon_outbox SET sent=1 WHERE tenant=? AND id=?").run(String(row.tenant),String(row.id));}}
  close(){this.db.close();}
  private trade(state:PokemonState,actor:PokemonActor,input:PokemonAction){const trade=state.trades[String(input.tradeId)];if(!trade||![trade.initiator,trade.target].includes(actor.id))throw new Error("Your trade was not found");return trade;}
  private team(state:PokemonState,id:string){const user=state.trainers[id]!;if(user.team.length!==3)throw new Error("Both trainers need a three-card team");return user.team.map(key=>{const owned=user.collection.cards.find(c=>`${c.setCode}-${c.number}`===key);if(!owned)throw new Error("A team card is no longer owned");const card=state.catalogs[owned.setCode]?.cards.find(c=>c.number===owned.number)??owned;return toStreamWeaverGymCard(card);});}
  private load(tenant:string):PokemonState{const row=this.db.prepare("SELECT body FROM sw_pokemon_state WHERE tenant=?").get(tenant);return row?JSON.parse(String(row.body)):{season:"default",seasons:["default"],catalogs:{},trainers:{},trades:{},battles:{},queue:[],leader:null};}
}
function trainer(actor:PokemonActor):Trainer{return{displayName:actor.displayName,collection:defaultStreamWeaverPokemonCollection(),packs:{},team:[]};}
function validId(value:unknown){if(typeof value!=="string"||!/^[A-Za-z0-9_.-]{1,180}$/.test(value))throw new Error("A valid identifier is required");return value;}

interface CollectionExport { schemaVersion:1; tenantId:string; userId:string; exportedAt?:string; activeSeason?:string; trainer:Trainer; digest?:string }
function collectionDigest(tenantId:string,userId:string,owned:Trainer){return createHash("sha256").update(JSON.stringify({tenantId,userId,trainer:owned})).digest("hex");}
function parseCollectionExport(raw:unknown):CollectionExport{
  const fail=()=>{throw new Error("Invalid Pokémon collection export");};
  if(!raw||typeof raw!=="object"||Array.isArray(raw))fail();
  const exp=raw as Record<string,unknown>;
  if(exp.schemaVersion!==1)fail();
  const tenantId=validId(exp.tenantId),userId=validId(exp.userId);
  if(exp.digest!==undefined&&(typeof exp.digest!=="string"||!/^[a-f0-9]{64}$/.test(exp.digest)))fail();
  const t=exp.trainer as Record<string,unknown>|undefined;
  if(!t||typeof t!=="object"||typeof t.displayName!=="string"||!t.displayName.trim()||t.displayName.length>120)fail();
  const collection=t!.collection as Record<string,unknown>|undefined;
  if(!collection||!Array.isArray(collection.cards)||collection.cards.length>10000||!Number.isSafeInteger(collection.packsOpened)||(collection.packsOpened as number)<0||(collection.packsOpened as number)>100000)fail();
  const cards=(collection!.cards as unknown[]).map((entry)=>{const c=entry as Record<string,unknown>;if(!c||typeof c!=="object"||typeof c.name!=="string"||!c.name||c.name.length>120||typeof c.number!=="string"||!c.number||c.number.length>40||typeof c.setCode!=="string"||!/^[A-Za-z0-9_.-]{1,40}$/.test(c.setCode)||typeof c.rarity!=="string"||!c.rarity||c.rarity.length>60)fail();
    if(c.imageUrl!==undefined){if(typeof c.imageUrl!=="string"||c.imageUrl.length>500)fail();const u=new URL(c.imageUrl as string);if(u.protocol!=="https:"||u.username||u.password)fail();}
    if(c.seasonId!==undefined&&(typeof c.seasonId!=="string"||c.seasonId.length>180))fail();
    if(c.openedAt!==undefined&&(typeof c.openedAt!=="string"||Number.isNaN(Date.parse(c.openedAt))))fail();
    return {name:c.name as string,number:c.number as string,setCode:c.setCode as string,rarity:c.rarity as string,...(c.imageUrl?{imageUrl:c.imageUrl as string}:{}),...(c.seasonId?{seasonId:c.seasonId as string}:{}),...(c.openedAt?{openedAt:c.openedAt as string}:{})};});
  const packsRaw=t!.packs as Record<string,unknown>|undefined;
  if(!packsRaw||typeof packsRaw!=="object"||Array.isArray(packsRaw)||Object.keys(packsRaw).length>100)fail();
  const packs:Record<string,number>={};for(const [set,count] of Object.entries(packsRaw!)){validId(set);if(!Number.isSafeInteger(count)||(count as number)<0||(count as number)>1000)fail();packs[set]=count as number;}
  if(!Array.isArray(t!.team)||![0,3].includes(t!.team.length)||new Set(t!.team).size!==t!.team.length||t!.team.some(id=>typeof id!=="string"||!cards.some((c:{setCode:string;number:string})=>`${c.setCode}-${c.number}`===id)))fail();
  return {schemaVersion:1,tenantId,userId,trainer:{displayName:(t!.displayName as string).trim(),collection:{cards,packsOpened:collection!.packsOpened as number},packs,team:[...(t!.team as string[])]},...(exp.digest?{digest:exp.digest as string}:{})};
}
