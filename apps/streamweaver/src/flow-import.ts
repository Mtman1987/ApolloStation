import { createHash } from "node:crypto";
import { SPMT_SUITE_ACTION_CATALOG } from "@spmt/contracts";
import { normalizeFlowPackage, type StreamWeaverFlowActionV1, type StreamWeaverFlowCommandV1, type StreamWeaverFlowPackageV1 } from "./flow-packages.js";

type Json=Record<string,unknown>;
export interface StreamWeaverImportReviewV1 { packages:StreamWeaverFlowPackageV1[]; warnings:Array<{packageId:string;stepId?:string;message:string}>; }
/** Lossless source retention with explicit typed replacements; unknown steps never become executable JavaScript. */
export function importStreamWeaverLegacy(value:unknown,author:{id:string;displayName?:string},now=new Date().toISOString(),scopeId=author.id):StreamWeaverImportReviewV1 {
  const source=object(value),digest=createHash("sha256").update(scopeId+"\0"+JSON.stringify(source)).digest("hex").slice(0,16),warnings:StreamWeaverImportReviewV1["warnings"]=[],packages:StreamWeaverFlowPackageV1[]=[];
  const rawCommands=list(source.commands??source.Commands),rawActions=list(source.actions??source.Actions);
  if(!rawCommands.length&&!rawActions.length&&!Array.isArray(source.nodes))throw new Error("Import a StreamWeaver graph/package or a Streamer.bot commands/actions JSON archive");
  if(rawCommands.length>32||rawActions.length>128)throw new Error("Import at most 32 commands and 128 actions at once");
  const actionsById=new Map(rawActions.map(a=>[String(a.id),a])),used=new Set<string>();
  const entries:Json[]=rawActions.length?[...rawCommands,...rawActions.map(a=>({id:a.id,name:a.name,actionId:a.id}))]:rawCommands.length?rawCommands: [{id:'graph',name:source.name??'Imported graph',actionId:'graph'}];
  if(Array.isArray(source.nodes))actionsById.set('graph',{id:'graph',flow:source});
  for(const [index,command] of entries.entries()){
    const packageId=`import.${digest}.${index}`,steps:StreamWeaverFlowActionV1[]=[],edges:NonNullable<StreamWeaverFlowCommandV1['edges']>=[],references=new Set<string>();let graph=false;
    const warn=(stepId:string,message:string)=>warnings.push({packageId,stepId,message});
    function add(raw:Json,type:StreamWeaverFlowActionV1['type'],config:Json){const id=`step.${steps.length}`;steps.push({id,type,enabled:raw.enabled!==false,config:{...config,legacy:structuredClone(raw)}});return id;}
    function unmapped(raw:Json,reason:string){const id=add(raw,'execute-code',{migrationRequired:reason});warn(id,reason);return [id];}
    function mapStep(raw:Json):string[]{
      const c={...raw,...object(raw.config??raw.data)},type=String(raw.subtype??raw.$type??raw.type??'').replace(/^.*\./,'').replace(/,.*$/,'').replace(/\s+/g,'').toLowerCase();
      if(['runaction','executeaction'].includes(type)){const ids=expand(String(c.actionId??''),String(c.actionName??''));if(raw.enabled===false)for(const step of steps)if(ids.includes(step.id))step.enabled=false;return ids;}
      if(['send-chat','sendchatmessage','twitchchatmessage','action:send-chat'].includes(type))return [add(raw,'send-chat',{text:c.text??c.message??''})];
      if(['send-discord','discordsendmessage','discordmessage','discord','senddiscordmessage'].includes(type))return [add(raw,'send-discord',{text:c.text??c.message??'',channelId:c.channelId??'',connectionId:c.connectionId??''})];
      if(['delay','wait'].includes(type)){const ms=c.milliseconds??(raw.subtype==='delay'?Number(c.seconds??c.duration??0)*1000:c.duration??c.value??0);return [add(raw,'wait',{milliseconds:Number(ms)})];}
      if(type==='start')return [add(raw,'wait',{milliseconds:0})];
      if(['set-variable','setargument','setvariable','setglobalvariable'].includes(type))return [add(raw,'set-variable',{key:c.key??c.variableName??c.name??'value',value:c.value??c.default??'',scope:type==='setglobalvariable'?'persistent':'run'})];
      if(['speak','tts','texttospeech','say','speaktext'].includes(type))return [add(raw,'speak',{text:c.text??c.message??'',...(c.voice?{voice:c.voice}:{})})];
      if(['points','addpoints','removepoints'].includes(type))return [add(raw,'points',{delta:type==='removepoints'?-Number(c.amount??c.points??0):c.delta??c.amount??c.points??0})];
      if(type==='ai-response')return [add(raw,'ai-response',{input:c.input??'',saveAs:c.saveAs??'aiResponse'})];
      if(type==='text-includes')return [add(raw,'condition',{left:c.source??'{{lastOutput}}',right:c.value??'',operator:'includes'})];
      if(type==='compare')return [add(raw,'condition',{left:c.left??'',right:c.right??'',operator:c.operator??'=='})];
      if(type==='plugin-command'&&SPMT_SUITE_ACTION_CATALOG.some(a=>a.id===c.command))return [add(raw,'run-action',{action:c.command,args:c.payload??{}})];
      // Donor core variable nodes reconcile onto the existing set-variable
      // node plus Flow Code; no new node type or UI surface is introduced.
      if(type==='comment')return [add(raw,'wait',{milliseconds:0,comment:String(c.text??c.comment??'')})];
      if(type==='randomnumber'){const min=flowAtom(c.min??1),max=flowAtom(c.max??100);if(!min||!max)return unmapped(raw,'Random Number bounds must be numbers or %variable% references.');return [add(raw,'set-variable',{key:varKey(c.variableName,'randomNumber'),value:`{{= 0 | random(${min}, ${max}) }}`,scope:'run'})];}
      if(type==='mathoperation'){const ops:Record<string,string>={'0':'add','1':'subtract','2':'multiply','3':'divide','4':'mod','5':'power',add:'add',subtract:'subtract',multiply:'multiply',divide:'divide',modulo:'mod',mod:'mod',power:'power'},op=ops[String(c.operation??'add').toLowerCase()],a=flowAtom(c.operand1??0),b=flowAtom(c.operand2??0);if(!op||!a||!b)return unmapped(raw,'Math Operation needs a supported operation and numeric or %variable% operands.');return [add(raw,'set-variable',{key:varKey(c.variableName,'mathResult'),value:`{{= ${a} | ${op}(${b}) }}`,scope:'run'})];}
      if(type==='stringoperation'){const ops:Record<string,string>={'0':'upper','1':'lower','2':'trim','3':'length','4':'replace','5':'slice','6':'split',uppercase:'upper',lowercase:'lower',trim:'trim',length:'length',replace:'replace',substring:'slice',split:'split'},op=ops[String(c.operation??'trim').toLowerCase()],input=flowAtom(c.input??'',true);if(!op||!input)return unmapped(raw,'String Operation needs a supported operation and text or %variable% input.');const p1=flowAtom(c.param1??'',true),p2=flowAtom(c.param2??'',true),args=op==='replace'?`${p1}, ${p2}`:op==='slice'?(c.param2===undefined||c.param2===''?`${flowAtom(c.param1??0)}`:`${flowAtom(c.param1??0)}, ${flowAtom(c.param2)}`):op==='split'?`${p1}`:'';if(args.includes('undefined'))return unmapped(raw,'String Operation parameters must be numbers, text, or %variable% references.');return [add(raw,'set-variable',{key:varKey(c.variableName,'stringResult'),value:`{{= ${input} | ${op}(${args}) }}`,scope:'run'})];}
      if(type==='getdatetime')return [add(raw,'set-variable',{key:varKey(c.variableName,'dateTime'),value:`{{= "" | datetime(${JSON.stringify(String(c.format??'YYYY-MM-DD HH:mm:ss'))}) }}`,scope:'run'})];
      if(type==='getglobalvariable'){const name=varKey(c.variableName,'value'),fallback=c.defaultValue===undefined?'':` | default(${JSON.stringify(String(c.defaultValue))})`;return [add(raw,'set-variable',{key:varKey(c.destinationVariable,name),value:`{{= vars.${name}${fallback} }}`,scope:'run'})];}
      if(type==='break')return [add(raw,'break',{})];
      if(type==='setuservariable')return [add(raw,'set-variable',{key:varKey(c.variableName,'value'),value:c.value??'',scope:'user',userName:c.userName??'%user%'})];
      if(type==='getuservariable')return [add(raw,'set-variable',{key:varKey(c.destinationVariable,varKey(c.variableName,'value')),sourceKey:varKey(c.variableName,'value'),scope:'user-get',userName:c.userName??'%user%',defaultValue:c.defaultValue??''})];
      if(['httprequest','http-request','http'].includes(type))return [add(raw,'http-request',{url:c.url??'',method:String(c.method??'GET').toUpperCase(),headers:c.headers??'',body:c.body??'',saveAs:varKey(c.variableName,'httpResponse')})];
      const modOps:Record<string,string>={timeoutuser:'timeout',twitchtimeoutuser:'timeout',banuser:'ban',twitchbanuser:'ban',unbanuser:'unban',twitchunbanuser:'unban',deletechatmessage:'delete-message',twitchdeletechatmessage:'delete-message',clearchat:'clear-chat',twitchclearchat:'clear-chat',setslowmode:'slow-mode',twitchsetslowmode:'slow-mode'};
      if(modOps[type])return [add(raw,'twitch-moderation',{operation:modOps[type],userName:c.userName??'%targetUser%',durationSeconds:Number(c.duration??600),reason:c.reason??'',messageId:c.messageId??'',enabled:c.enabled!==false})];
      if(type==='writetofile')return [add(raw,'file-write',{file:c.file??c.filePath??'',text:c.text??'',append:c.append===true})];
      if(type==='readfromfile')return [add(raw,'file-read',{file:c.file??c.filePath??'',saveAs:varKey(c.variableName,'fileContent')})];
      const obsOps:Record<string,[string,Json]>={obsgetcurrentscene:['obs.scene.get',{}],getcurrentscene:['obs.scene.get',{}],obssetgditext:['obs.source.text.set',{sourceName:c.sourceName??'',text:c.text??''}],setgditext:['obs.source.text.set',{sourceName:c.sourceName??'',text:c.text??''}],obssetbrowsersourceurl:['obs.browser.url.set',{sourceName:c.sourceName??'',url:c.url??''}],setbrowsersourceurl:['obs.browser.url.set',{sourceName:c.sourceName??'',url:c.url??''}],obsstartrecording:['obs.record.start',{}],startrecording:['obs.record.start',{}],obsstoprecording:['obs.record.stop',{}],stoprecording:['obs.record.stop',{}],obsstartstreaming:['obs.stream.start',{}],startstreaming:['obs.stream.start',{}],obsstopstreaming:['obs.stream.stop',{}],stopstreaming:['obs.stream.stop',{}]};
      if(obsOps[type]){const [action,payload]=obsOps[type]!;const id=add(raw,'device-command',{deviceId:c.deviceId??c.connectionId??'',action,payload,...(type.includes('getcurrentscene')?{saveAs:varKey(c.variableName,'currentScene')}:{})});if(!c.deviceId&&!c.connectionId)warn(id,'Choose the paired OBS device for this step.');return [id];}
      const routes:Record<string,StreamWeaverFlowActionV1['type']>={obssetscene:'obs-scene',obssetsourcevisibility:'obs-source'};
      if(routes[type]){const id=add(raw,routes[type]!,c);warn(id,`${String(raw.type??raw.subtype)} needs its paired ecosystem capability selected.`);return [id];}
      return unmapped(raw,`Map ${String(raw.type??raw.subtype??raw.$type??'unknown action')} to an authorized ecosystem capability before enabling it.`);
    }
    function connect(previous:string[],next:string[],outcome?:'success'|'true'|'false'){
      if(!previous.length||!next.length)return;
      for(const source of previous){
        const outgoing=edges.filter(edge=>edge.source===source&&previous.includes(edge.target)),condition=steps.find(step=>step.id===source)?.type==='condition';
        if(condition){for(const branch of ['true','false'] as const)if((outcome===undefined||outcome==='success'||outcome===branch)&&!outgoing.some(edge=>edge.outcome===undefined||edge.outcome===branch))edges.push({source,target:next[0]!,outcome:branch});}
        else if(!outgoing.length)edges.push({source,target:next[0]!,...(outcome===undefined?{}:{outcome})});
      }
    }
    function expand(id:string,name=''):string[]{
      const target=actionsById.get(id)??rawActions.find(a=>name&&a.name===name);
      if(!target)return unmapped({actionId:id,actionName:name},'The referenced action is absent from this archive. Import the matching actions JSON.');
      const key=String(target.id);if(references.has(key))throw new Error('Imported actions recursively invoke each other');references.add(key);used.add(key);
      const flow=object(target.flow??target.graph??target.flowGraph);let ids:string[]=[];
      if(Array.isArray(flow.nodes)){
        graph=true;const mapping=new Map<string,string[]>(),nodes=list(flow.nodes),nodeIds=new Set(nodes.map(n=>String(n.id)));
        if(nodes.filter(n=>n.type==='trigger').length>1)throw new Error('Split multiple graph triggers into individual command packages before importing');
        const ordered=[...nodes.filter(n=>n.type==='trigger'),...nodes.filter(n=>n.type!=='trigger')];
        for(const node of ordered){const mapped=mapStep(node);mapping.set(String(node.id),mapped);ids.push(...mapped);}
        for(const edge of list(flow.edges)){
          if(!nodeIds.has(String(edge.source))||!nodeIds.has(String(edge.target)))throw new Error('Imported graph has an edge to a missing node');
          const from=mapping.get(String(edge.source))!,to=mapping.get(String(edge.target))!,outcomes=object(edge.conditions).outcome??edge.sourceHandle;
          for(const outcome of Array.isArray(outcomes)?outcomes:[outcomes]){if(outcome!==undefined&&!['success','true','false'].includes(String(outcome)))throw new Error(`Unsupported graph outcome: ${outcome}`);connect(from,to,outcome===undefined?undefined:String(outcome) as 'success'|'true'|'false');}
        }
      }else {const subs=list(target.subActions??target.subactions);if(!subs.length)ids=unmapped(target,'This action has no executable subactions. Select its ecosystem replacement.');else for(const sub of subs){const next=mapStep(sub);connect(ids,next);ids.push(...next);}}
      if(target.enabled===false)for(const step of steps)if(ids.includes(step.id))step.enabled=false;references.delete(key);return ids;
    }
    let actionIds:string[]=[];
    const ids=Array.isArray(command.actionIds)?command.actionIds.map(String):command.actionId?[String(command.actionId)]:[];
    if(!ids.length&&rawActions.length===1)ids.push(String(rawActions[0]!.id));
    if(!ids.length){const matches=rawActions.filter(a=>list(a.triggers).some(t=>object(t.config).commandId===command.id||t.commandId===command.id));ids.push(...matches.map(a=>String(a.id)));}
    for(const id of ids){const next=expand(id);connect(actionIds,next);actionIds.push(...next);}
    if(!actionIds.length)actionIds=unmapped(command,'Choose the action that should run for this imported command.');
    const triggers=String(command.command??command.trigger??('!'+String(command.name??'imported').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,90))).split(/[\r\n]+/).filter(Boolean),trigger=triggers[0]??'!imported';
    const commands=[{id:`command.${index}`,trigger,aliases:[...triggers.slice(1),...listStrings(command.aliases)],actionIds,enabled:command.enabled!==false,caseSensitive:command.caseSensitive===true,globalCooldownSeconds:Number(command.globalCooldown??object(command.cooldown).global??0),...(command.permittedUsers||command.permittedGroups||command.permissions||command.sources?{migrationNote:'Review imported access rules and choose an Apollo access level before enabling.'}:{}),runtime:'flow',matcher:command.mode===1||command.regex?'regex':trigger.startsWith('!')?'command':'bare',cooldownSeconds:Number(command.userCooldown??object(command.cooldown).user??0),...(graph?{edges}:{})}];
    if(command.permittedUsers||command.permittedGroups||command.permissions||command.sources||command.globalCooldown)warnings.push({packageId,message:'Review legacy permissions, source filters and global cooldown before enabling this import; the original values are retained.'});
    const candidate=normalizeFlowPackage({schemaVersion:1,kind:'streamweaver.flow-package',packageId,packageKind:commands.length?'command_flow':'action_flow',name:String(command.name??source.name??trigger).slice(0,120),description:String(command.description??source.description??'Imported flow').slice(0,1000),author,commands,actions:steps,legacySource:{format:'legacy-streamweaver-or-streamerbot',source:structuredClone(source),commandIndex:index}}, {now,author,visibility:'private'});
    packages.push(candidate);
  }
  for(const raw of rawActions)if(!used.has(String(raw.id)))warnings.push({packageId:packages[0]!.packageId,message:`Unreferenced action ${String(raw.name??raw.id)} is retained in the original archive. Import it as an action package to edit it independently.`});
  return {packages,warnings};
}
function object(value:unknown):Json{return value&&typeof value==='object'&&!Array.isArray(value)?value as Json:{};}
function list(value:unknown):Json[]{return Array.isArray(value)?value.map(object):[];}
function listStrings(value:unknown):string[]{return Array.isArray(value)?value.map(String):[];}

function varKey(value:unknown,fallback:string){const name=String(value??'').trim();return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)?name:fallback;}
/** Donor operand to a Flow Code atom: number, %variable%, or quoted text. */
function flowAtom(value:unknown,text=false):string|undefined{
  if(typeof value==='number')return Number.isFinite(value)?String(value):undefined;
  const raw=String(value??'').trim(),variable=/^%([A-Za-z][A-Za-z0-9_]{0,63})%$/.exec(raw)??/^\{\{\s*(?:vars\.)?([A-Za-z][A-Za-z0-9_]{0,63})\s*\}\}$/.exec(raw);
  if(variable)return `vars.${variable[1]}`;
  if(/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw))return raw;
  return text?JSON.stringify(raw):undefined;
}
