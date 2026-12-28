import { createHash } from "node:crypto";
import { NEBULA_ARCADE_GAMES, parseNebulaMessage } from "./game-hub.js";
import { canonicalNebulaGameId } from "./legacy-nebula-migration.js";

export const NEBULA_GAME_SCORE_INTERVAL_MS = 30_000;
export const NEBULA_GAME_POINTS_INTERVAL_MS = 90_000;
export const NEBULA_GAME_LEDGER_LIMIT = 500;

export type NebulaGameMembershipV1 = { joinedAt:string; lastActiveAt?:string; lastScoreAt?:string; active:boolean; score:number; wins:number; plays:number };
export type NebulaGamePlayerV1 = { id:string; username:string; displayName:string; gamePointsBalance:number; lifetimeEarned:number; lifetimeSpent:number; lastPointsAwardAt?:string; joinedGames:Record<string,NebulaGameMembershipV1> };
export type NebulaPlayerGameFocusV1 = { gameId:string; runId:string; lastUsedAt:string };
export type NebulaGameChannelSettingsV1 = { extraGameIds:string[]; stoppedGameIds:string[]; updatedAt?:string; gameStartedAt?:Record<string,string>; gameRunIds?:Record<string,string>; playerGameFocus?:Record<string,NebulaPlayerGameFocusV1> };
export const NEBULA_GAME_FOCUS_TTL_MS = 30 * 60_000;
export type NebulaGameLedgerEntryV1 = { at:string; playerId:string; amount:number; reason:string; gameId?:string; channel?:string; sourceId?:string };
export type NebulaCheckinBonusReceiptV1 = { awardId:string; channel:string; playerId:string; amount:number; balance:number; at:string };
export type NebulaGameRuntimeStateV1 = { channels:Record<string,NebulaGameChannelSettingsV1>; players:Record<string,NebulaGamePlayerV1>; ledger:NebulaGameLedgerEntryV1[]; processedCommandIds:string[]; checkinBonusReceipts:Record<string,NebulaCheckinBonusReceiptV1> };

const GAME_IDS = new Set(NEBULA_ARCADE_GAMES.map((game)=>game.id));
export function defaultNebulaGameRuntimeState():NebulaGameRuntimeStateV1{return{channels:{},players:{},ledger:[],processedCommandIds:[],checkinBonusReceipts:{}};}
export function normalizeNebulaChannel(value:unknown){return String(value??"").trim().toLowerCase().replace(/^#/,"").slice(0,80);}
export function normalizeNebulaPlayerId(userId:unknown,username?:unknown){const raw=String(userId??"").trim().replace(/^user_/,"");if(raw)return/^(?:spmt|provider|twitch|discord|kick):/.test(raw)?raw:`twitch:${raw}`;const login=normalizeNebulaChannel(username);return login?`login:${login}`:"";}
export function normalizeNebulaGameIds(values:unknown,limit=50,stored=false){const list=Array.isArray(values)?values:[];return[...new Set(list.map((value)=>stored?canonicalNebulaGameId(value):String(value??"").trim().toLowerCase()).filter((id)=>GAME_IDS.has(id)))].slice(0,limit);}
function membership(value:Partial<NebulaGameMembershipV1>|undefined,now=new Date()):NebulaGameMembershipV1{return{joinedAt:String(value?.joinedAt||now.toISOString()),...(value?.lastActiveAt?{lastActiveAt:String(value.lastActiveAt)}:{}),...(value?.lastScoreAt?{lastScoreAt:String(value.lastScoreAt)}:{}),active:value?.active!==false,score:Math.max(0,Number(value?.score||0)),wins:Math.max(0,Number(value?.wins||0)),plays:Math.max(0,Number(value?.plays||0))};}
/** Donor restart/restore records (gameStartedAt/gameRunIds): keep only known
 * games with non-empty string stamps so a restored runtime keeps run identity. */
function normalizeNebulaGameRunRecord(value:unknown):Record<string,string>|undefined{
  if(!value||typeof value!=="object")return undefined;
  const record:Record<string,string>={};
  for(const[k,v]of Object.entries(value as Record<string,unknown>)){const gameId=canonicalNebulaGameId(k),stamp=String(v??"").trim().slice(0,80);if(GAME_IDS.has(gameId)&&stamp)record[gameId]=stamp;}
  return Object.keys(record).length?record:undefined;
}
function normalizeNebulaPlayerGameFocus(value:unknown):Record<string,NebulaPlayerGameFocusV1>|undefined{
  if(!value||typeof value!=="object")return undefined;
  const focus:Record<string,NebulaPlayerGameFocusV1>={};
  for(const[playerId,entry]of Object.entries(value as Record<string,unknown>).slice(-500)){
    const id=String(playerId).trim().slice(0,160),gameId=canonicalNebulaGameId((entry as any)?.gameId),runId=String((entry as any)?.runId??"").trim().slice(0,80),lastUsedAt=String((entry as any)?.lastUsedAt??"");
    if(id&&GAME_IDS.has(gameId)&&runId&&Number.isFinite(Date.parse(lastUsedAt)))focus[id]={gameId,runId,lastUsedAt:new Date(lastUsedAt).toISOString()};
  }
  return Object.keys(focus).length?focus:undefined;
}
export function normalizeNebulaGameRuntimeState(value:Partial<NebulaGameRuntimeStateV1>|null|undefined):NebulaGameRuntimeStateV1{
  const channels:Record<string,NebulaGameChannelSettingsV1>={};for(const[k,v]of Object.entries(value?.channels??{})){const channel=normalizeNebulaChannel(k);if(!channel)continue;const gameStartedAt=normalizeNebulaGameRunRecord(v?.gameStartedAt),gameRunIds=normalizeNebulaGameRunRecord(v?.gameRunIds),playerGameFocus=normalizeNebulaPlayerGameFocus(v?.playerGameFocus);channels[channel]={extraGameIds:normalizeNebulaGameIds(v?.extraGameIds,50,true),stoppedGameIds:normalizeNebulaGameIds(v?.stoppedGameIds,50,true),...(v?.updatedAt?{updatedAt:String(v.updatedAt)}:{}),...(gameStartedAt?{gameStartedAt}:{}),...(gameRunIds?{gameRunIds}:{}),...(playerGameFocus?{playerGameFocus}:{})};}
  const players:Record<string,NebulaGamePlayerV1>={};for(const[k,v]of Object.entries(value?.players??{})){const id=String(v?.id||k).trim();if(!id)continue;const joinedGames:Record<string,NebulaGameMembershipV1>={};for(const[g,m]of Object.entries(v?.joinedGames??{})){const gameId=canonicalNebulaGameId(g);if(GAME_IDS.has(gameId))joinedGames[gameId]=membership(m);}players[id]={id,username:normalizeNebulaChannel(v?.username),displayName:String(v?.displayName||v?.username||id).trim().slice(0,80),gamePointsBalance:Math.max(0,Number(v?.gamePointsBalance||0)),lifetimeEarned:Math.max(0,Number(v?.lifetimeEarned||0)),lifetimeSpent:Math.max(0,Number(v?.lifetimeSpent||0)),...(v?.lastPointsAwardAt?{lastPointsAwardAt:String(v.lastPointsAwardAt)}:{}),joinedGames};}
  const ledger=Array.isArray(value?.ledger)?value.ledger.slice(-NEBULA_GAME_LEDGER_LIMIT).map((entry)=>({...entry,...(entry.gameId?{gameId:canonicalNebulaGameId(entry.gameId)}:{})})):[];
  const processedCommandIds=Array.isArray(value?.processedCommandIds)?[...new Set(value.processedCommandIds.map((item)=>String(item??"").trim()).filter(Boolean))].slice(-500):[];
  const checkinBonusReceipts:Record<string,NebulaCheckinBonusReceiptV1>={};for(const[key,receipt]of Object.entries(value?.checkinBonusReceipts??{}).slice(-10_000)){const awardId=String(receipt?.awardId??"").trim(),channel=normalizeNebulaChannel(receipt?.channel),playerId=String(receipt?.playerId??"").trim(),amount=Math.max(0,Math.floor(Number(receipt?.amount??0))),balance=Math.max(0,Math.floor(Number(receipt?.balance??0))),at=String(receipt?.at??"");if(key&&awardId&&channel&&playerId&&amount&&Number.isFinite(Date.parse(at)))checkinBonusReceipts[key]={awardId,channel,playerId,amount,balance,at};}
  return{channels,players,ledger,processedCommandIds,checkinBonusReceipts};
}
export function claimNebulaGameCommand(state:NebulaGameRuntimeStateV1,commandIdValue:unknown){const commandId=String(commandIdValue??"").trim();if(!commandId||commandId.length>240||/[\r\n\0]/.test(commandId))throw new Error("Nebula command id is invalid");if(state.processedCommandIds.includes(commandId))return false;state.processedCommandIds=[...state.processedCommandIds,commandId].slice(-500);return true;}
export function getNebulaChannelSettings(state:NebulaGameRuntimeStateV1,channelValue:unknown){const channel=normalizeNebulaChannel(channelValue);if(!channel)throw new Error("Nebula channel is required");const current=state.channels[channel]??{extraGameIds:[],stoppedGameIds:[]};current.extraGameIds=normalizeNebulaGameIds(current.extraGameIds);current.stoppedGameIds=normalizeNebulaGameIds(current.stoppedGameIds);state.channels[channel]=current;return current;}
export function setNebulaChannelGameRunning(state:NebulaGameRuntimeStateV1,channelValue:unknown,gameIdValue:unknown,running:boolean,now=new Date()){
  const channel=normalizeNebulaChannel(channelValue),gameId=String(gameIdValue??"").trim().toLowerCase();if(!channel||!GAME_IDS.has(gameId))throw new Error("Valid channel and game are required.");const settings=getNebulaChannelSettings(state,channel),extras=new Set(settings.extraGameIds),stopped=new Set(settings.stoppedGameIds),wasConfigured=extras.has(gameId),wasStopped=stopped.has(gameId);extras.add(gameId);
  if(running){
    // Donor restart semantics: a start after a stop (or first configuration)
    // opens a new run; re-starting an already-running game keeps its run id
    // so per-run state (focus, choices) is not orphaned. Same-millisecond
    // restarts bump a #sequence suffix instead of colliding.
    settings.gameStartedAt??={};if(wasStopped||!settings.gameStartedAt[gameId])settings.gameStartedAt[gameId]=now.toISOString();
    if(wasStopped||!wasConfigured){settings.gameRunIds??={};const stamp=now.toISOString(),[previousStamp,previousSequenceText]=String(settings.gameRunIds[gameId]||"").split("#"),sequence=previousStamp===stamp?Math.max(2,Number(previousSequenceText||1)+1):1;settings.gameRunIds[gameId]=sequence===1?stamp:`${stamp}#${sequence}`;}
    stopped.delete(gameId);
  }else{stopped.add(gameId);
    // Donor stop semantics: stopping a game drops every player's focus on it
    // so a later restart never routes commands into the dead run.
    if(settings.playerGameFocus)for(const[playerId,focus]of Object.entries(settings.playerGameFocus))if(focus.gameId===gameId)delete settings.playerGameFocus[playerId];
  }
  settings.extraGameIds=normalizeNebulaGameIds([...extras]);settings.stoppedGameIds=normalizeNebulaGameIds([...stopped]);settings.updatedAt=now.toISOString();return settings;
}
/** Donor run identity for per-run state; games never (re)started are "initial". */
export function getNebulaChannelGameRunId(state:NebulaGameRuntimeStateV1,channelValue:unknown,gameIdValue:unknown){
  const channel=normalizeNebulaChannel(channelValue),gameId=String(gameIdValue??"").trim().toLowerCase();
  return (channel&&GAME_IDS.has(gameId)&&state.channels[channel]?.gameRunIds?.[gameId])||"initial";
}
/** Donor playerGameFocus: remember which game a player's bare commands mean. */
export function rememberNebulaPlayerGameFocus(state:NebulaGameRuntimeStateV1,channelValue:unknown,playerIdValue:unknown,gameIdValue:unknown,nowMs=Date.now()){
  const channel=normalizeNebulaChannel(channelValue),playerId=String(playerIdValue??"").trim().slice(0,160),gameId=canonicalNebulaGameId(gameIdValue);
  if(!channel||!playerId||!GAME_IDS.has(gameId))return null;
  const settings=getNebulaChannelSettings(state,channel),now=Math.max(0,Math.floor(Number(nowMs)||Date.now()));
  settings.playerGameFocus??={};
  settings.playerGameFocus[playerId]={gameId,runId:settings.gameRunIds?.[gameId]||"initial",lastUsedAt:new Date(now).toISOString()};
  settings.playerGameFocus=Object.fromEntries(Object.entries(settings.playerGameFocus).slice(-500));
  return settings.playerGameFocus[playerId];
}
/** Donor focus resolution: candidate game, same run, inside the 30-minute TTL. */
export function resolveNebulaPlayerGameFocus(state:NebulaGameRuntimeStateV1,channelValue:unknown,playerIdValue:unknown,candidateGameIds:readonly string[],nowMs=Date.now()){
  const channel=normalizeNebulaChannel(channelValue),playerId=String(playerIdValue??"").trim();
  if(!channel||!playerId)return null;
  const settings=state.channels[channel];if(!settings)return null;
  const focus=settings.playerGameFocus?.[playerId];if(!focus)return null;
  if(!normalizeNebulaGameIds(candidateGameIds).includes(focus.gameId))return null;
  if(settings.stoppedGameIds.includes(focus.gameId))return null;
  if(focus.runId!==(settings.gameRunIds?.[focus.gameId]||"initial"))return null;
  const lastUsedAt=Date.parse(focus.lastUsedAt),now=Math.max(0,Math.floor(Number(nowMs)||Date.now()));
  if(!Number.isFinite(lastUsedAt)||now-lastUsedAt>NEBULA_GAME_FOCUS_TTL_MS)return null;
  return focus.gameId;
}
export function resolveNebulaChannelGameIds(state:NebulaGameRuntimeStateV1,channelValue:unknown,profileGameIds:readonly string[]=[]){const channel=normalizeNebulaChannel(channelValue);if(!channel)return[];const settings=getNebulaChannelSettings(state,channel),configured=normalizeNebulaGameIds([...profileGameIds,...settings.extraGameIds]),stopped=new Set(settings.stoppedGameIds);return configured.filter((id)=>!stopped.has(id));}
export function getOrCreateNebulaPlayer(state:NebulaGameRuntimeStateV1,input:{userId?:unknown;username?:unknown;displayName?:unknown}){
  const id=normalizeNebulaPlayerId(input.userId,input.username);if(!id)throw new Error("A Twitch player identity is required.");const old=state.players[id],username=normalizeNebulaChannel(input.username||old?.username),displayName=String(input.displayName||old?.displayName||username).trim().slice(0,80)||username;
  if(old){old.username=username;old.displayName=displayName;return old;}
  const player:NebulaGamePlayerV1={id,username,displayName,gamePointsBalance:0,lifetimeEarned:0,lifetimeSpent:0,joinedGames:{}};state.players[id]=player;return player;
}
export function joinNebulaGame(state:NebulaGameRuntimeStateV1,input:{userId?:unknown;username?:unknown;displayName?:unknown;gameId:string},now=new Date()){
  const gameId=String(input.gameId||"").trim().toLowerCase();if(!GAME_IDS.has(gameId))throw new Error("Unknown game.");const player=getOrCreateNebulaPlayer(state,input),existing=player.joinedGames[gameId],alreadyJoined=Boolean(existing?.active);if(!existing)player.joinedGames[gameId]={joinedAt:now.toISOString(),active:true,score:0,wins:0,plays:1};else if(!existing.active){existing.active=true;existing.plays++;existing.lastActiveAt=now.toISOString();}return{player,membership:player.joinedGames[gameId],alreadyJoined};
}
export function leaveNebulaGame(state:NebulaGameRuntimeStateV1,playerId:string,gameId:string,now=new Date()){const m=state.players[playerId]?.joinedGames?.[gameId];if(!m?.active)return false;m.active=false;m.lastActiveAt=now.toISOString();return true;}
function append(state:NebulaGameRuntimeStateV1,e:NebulaGameLedgerEntryV1){state.ledger.push(e);state.ledger=state.ledger.slice(-NEBULA_GAME_LEDGER_LIMIT);}
export function awardNebulaGamePoints(state:NebulaGameRuntimeStateV1,player:NebulaGamePlayerV1,amountValue:number,reason:string,extra:{gameId?:string;channel?:string;sourceId?:string}={},now=new Date()){
  const amount=Math.max(0,Math.floor(Number(amountValue||0)));if(!amount)return player;player.gamePointsBalance+=amount;player.lifetimeEarned+=amount;append(state,{at:now.toISOString(),playerId:player.id,amount,reason:String(reason||"gameplay").slice(0,160),...extra});return player;
}
export function awardNebulaCheckinBonus(state:NebulaGameRuntimeStateV1,input:{awardId:unknown;channel:unknown;userId:unknown;username?:unknown;displayName?:unknown},now=new Date()){
  const awardId=String(input.awardId??"").trim(),channel=normalizeNebulaChannel(input.channel),playerId=normalizeNebulaPlayerId(input.userId,input.username);
  if(!awardId||awardId.length>180||(awardId.includes("\r")||awardId.includes("\n")||awardId.includes("\0"))||!channel||!playerId)throw new Error("A valid channel, player and check-in award ID are required.");
  state.checkinBonusReceipts??={};
  const receiptId=createHash("sha256").update(channel+":"+awardId).digest("hex"),prior=state.checkinBonusReceipts[receiptId];
  if(prior){if(prior.playerId!==playerId)throw new Error("This check-in bonus was already credited to another player.");return{...prior,duplicate:true};}
  const player=getOrCreateNebulaPlayer(state,{userId:playerId,username:input.username,displayName:input.displayName}),amount=100;
  awardNebulaGamePoints(state,player,amount,"Front-seat check-in bonus",{channel,sourceId:receiptId},now);
  const receipt={awardId,channel,playerId:player.id,amount,balance:player.gamePointsBalance,at:now.toISOString()};
  state.checkinBonusReceipts[receiptId]=receipt;
  return{...receipt,duplicate:false};
}
export function spendNebulaGamePoints(state:NebulaGameRuntimeStateV1,player:NebulaGamePlayerV1,amountValue:number,reason:string,now=new Date()){
  const amount=Math.max(1,Math.floor(Number(amountValue||0)));if(player.gamePointsBalance<amount)throw new Error("Not enough Games Points.");player.gamePointsBalance-=amount;player.lifetimeSpent+=amount;append(state,{at:now.toISOString(),playerId:player.id,amount:-amount,reason:String(reason||"Nebula Arcade purchase").slice(0,160)});return player;
}
export function recordNebulaGameChatActivity(state:NebulaGameRuntimeStateV1,input:{channel:string;userId?:unknown;username?:unknown;displayName?:unknown;message?:unknown;profileGameIds?:readonly string[];eligibleGameIds?:readonly string[]},nowMs=Date.now()){
  if(!parseNebulaMessage(String(input.message??""))?.body)return{activeGameIds:[],scoredGameIds:[],pointsAwarded:0};
  const channel=normalizeNebulaChannel(input.channel),activeGameIds=resolveNebulaChannelGameIds(state,channel,input.profileGameIds??[]).filter(id=>!input.eligibleGameIds||input.eligibleGameIds.includes(id));if(!activeGameIds.length)return{activeGameIds,scoredGameIds:[],pointsAwarded:0};const id=normalizeNebulaPlayerId(input.userId,input.username),existing=state.players[id];if(!existing)return{activeGameIds,scoredGameIds:[],pointsAwarded:0};const player=getOrCreateNebulaPlayer(state,input),now=new Date(nowMs),iso=now.toISOString(),scoredGameIds:string[]=[];
  for(const gameId of activeGameIds){const m=player.joinedGames[gameId];if(!m?.active)continue;const last=m.lastScoreAt?Date.parse(m.lastScoreAt):NaN;if(!Number.isFinite(last)||nowMs-last>=NEBULA_GAME_SCORE_INTERVAL_MS){m.lastActiveAt=iso;m.lastScoreAt=iso;m.score++;scoredGameIds.push(gameId);}}
  let pointsAwarded=0;if(scoredGameIds.length){const last=player.lastPointsAwardAt?Date.parse(player.lastPointsAwardAt):NaN;if(!Number.isFinite(last)||nowMs-last>=NEBULA_GAME_POINTS_INTERVAL_MS){pointsAwarded=1;player.lastPointsAwardAt=iso;awardNebulaGamePoints(state,player,1,"Active Nebula Arcade participation",{channel},now);}}
  return{activeGameIds,scoredGameIds,pointsAwarded,player};
}
export function recordNebulaGameWin(state:NebulaGameRuntimeStateV1,playerId:string,gameId:string,points=0,now=new Date()){if(!GAME_IDS.has(gameId))throw new Error("Unknown game.");const player=state.players[playerId],m=player?.joinedGames?.[gameId];if(!player||!m)throw new Error("Nebula player membership not found");m.wins++;if(points>0)awardNebulaGamePoints(state,player,points,"Nebula Arcade win",{gameId},now);return{player,membership:m};}
export function getNebulaGameStats(state:NebulaGameRuntimeStateV1,gameId:string){if(!GAME_IDS.has(gameId))throw new Error("Unknown game.");const players=Object.values(state.players).filter((p)=>p.joinedGames[gameId]).map((p)=>({id:p.id,username:p.username,displayName:p.displayName,gamePointsBalance:p.gamePointsBalance,...membership(p.joinedGames[gameId])}));return{game:NEBULA_ARCADE_GAMES.find((g)=>g.id===gameId)!,leaderboard:[...players].sort((a,b)=>b.score-a.score||b.wins-a.wins||a.joinedAt.localeCompare(b.joinedAt)).slice(0,50),players:players.filter((p)=>p.active).sort((a,b)=>(b.lastActiveAt||"").localeCompare(a.lastActiveAt||"")||a.displayName.localeCompare(b.displayName)).slice(0,100)};}
