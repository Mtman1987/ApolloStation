import { DEVICE_AUTOMATION_ACTIONS, SPMT_SUITE_ACTION_CATALOG } from "@spmt/contracts";
import { STREAMWEAVER_DONOR_COMMANDS } from "./donor-command-catalog.js";

export interface StreamWeaverAiFlowPromptContextV1 {
  devices?: unknown[];
  connections?: unknown[];
}
export const STREAMWEAVER_AI_FLOW_IDEA_LIMIT=1_500;
export const STREAMWEAVER_AI_FLOW_REPAIR_LIMIT=2;

/** Apollo's registered StreamWeaver tools are the authoring truth. Live StreamWeaver is reference material only. */
export function buildStreamWeaverAiFlowPrompt(idea: string, context: StreamWeaverAiFlowPromptContextV1 = {}) {
  const suiteGroups=new Map<string,string[]>();
  for(const item of SPMT_SUITE_ACTION_CATALOG){const key=`${item.minimumRole}/${item.risk}`,group=suiteGroups.get(key)??[];group.push(item.id);suiteGroups.set(key,group);}
  // Lossless compact catalog encoding: every registered tool stays listed, but
  // repeated prefixes/capabilities and derivable native triggers are stated
  // once so the complete catalog fits the 8,000-character developer budget
  // alongside a maximum-length idea and maximum device/connection context.
  const suite = [...suiteGroups].map(([authority,ids])=>{
    const byPrefix=new Map<string,string[]>();
    for(const id of ids){const dot=id.indexOf("."),prefix=id.slice(0,dot),group=byPrefix.get(prefix)??[];group.push(id.slice(dot+1));byPrefix.set(prefix,group);}
    return `[${authority}] ${[...byPrefix].map(([prefix,suffixes])=>`${prefix}{${suffixes.join(",")}}`).join(",")}`;
  }).join("; ");
  const native = STREAMWEAVER_DONOR_COMMANDS.filter(item=>item.donorId!=="secure-choice-session")
    .map((item) => item.trigger===`!${item.donorId.replaceAll("-","")}` ? item.donorId : `${item.donorId}=${item.trigger}`).join(",");
  const deviceGroups=new Map<string,string[]>();
  for(const [action,capability] of Object.entries(DEVICE_AUTOMATION_ACTIONS)){const group=deviceGroups.get(capability)??[];group.push(action);deviceGroups.set(capability,group);}
  const deviceActions = [...deviceGroups].map(([capability,actions])=>`${capability}{${actions.join(",")}}`).join(";");
  const devices = context.devices?.slice(0, 40).flatMap((value) => {
    const item = record(value), id = clean(item?.deviceId);
    return id ? [`${id}:${clean(item?.kind) || "device"}:${list(item?.capabilities).join("+")}`] : [];
  }).join(",").slice(0,600) || "none";
  const connections = context.connections?.slice(0, 40).flatMap((value) => {
    const item = record(value), id = clean(item?.connectionId), provider = clean(item?.provider), channel = clean(item?.channelId);
    return id && provider ? [`${provider}:${id}:${channel}`] : [];
  }).join(",").slice(0,600) || "none";

  if(idea.length>STREAMWEAVER_AI_FLOW_IDEA_LIMIT)throw new Error(`Flow builder ideas must be at most ${STREAMWEAVER_AI_FLOW_IDEA_LIMIT} characters`);

  const prompt = [
    "You are Stellar Core's StreamWeaver command-flow coder. ApolloStation contracts below are the source of truth; old/live StreamWeaver is behavior reference only.",
    "Return one strict JSON object only: one uninstalled private reviewable flow package, never markdown or an unrelated library.",
    `User request: ${idea}`,
    "Root: schemaVersion=1 kind=streamweaver.flow-package installUnit=flow packageKind=command_flow visibility=private plus packageId,name,description,collection,tags,commands,actions.",
    "Exactly one command is role=primary required=true. Commands need id,trigger,aliases,role,required,actionIds,family=custom,cooldownSeconds,matcher(command|regex|bare),runtime=flow,enabled=true; optional minimumRole,caseSensitive,globalCooldownSeconds,edges.",
    "Each action is {id,type,enabled:true,config:{...}}. Config by type: send-chat{text}; send-discord{text,connectionId?,channelId?}; wait{milliseconds}; run-action{action,args,saveAs?,sendResult?}; run-native{capability:streamweaver.donor-command.v1,donorId,...settings}; set-variable{key,value,scope}; condition{left,operator,right}; ai-response{input,saveAs?}; obs-scene{deviceId,sceneName}; obs-source{deviceId,sceneName,sourceName,visible}; device-command{deviceId,action,payload}. Never emit http-request or execute-code.",
    "SECURE SIMULTANEOUS CHOICE: use run-native donorId=secure-choice-session when two linked users must choose privately before reveal. Config also needs title,target=first-mention,expiresSeconds(30..900),options=[{id,label}] 2..12,relations=[{winner,loser,message}]. Relations must resolve every unordered pair exactly once. The runtime creates an accept link, identity-locks each seat, independently shuffles each player's numbered grid, commits choices without reveal, reveals only after both commit, retries ties with fresh grids, and posts the result back to the source channel. Do not create your own URLs, tokens, whispers, or reveal protocol.",
    "Graph: condition requires edges {source,target,outcome:true|false}; normal edges may use success. No cycles/dangling/orphan actions. Ordered flows may omit edges. First actionId is the entry step.",
    "Templates: %userName% %user% %message% %rawInput% %args% %targetUser% {{args.0}} {{vars.name}} {{name}}. saveAs outputs feed later steps.",
    "Flow Code is the safe pure gap filler inside string fields: {{= argsText | trim | upper }}. Sources message,argsText,userName,user,targetUser,lastOutput,args[n],argN,vars.name,literals. Ops trim,lower,upper,string,number,length,add,subtract,multiply,divide,mod,abs,round,floor,ceil,min,max,contains,startsWith,endsWith,replace,slice,split,join,pick,default,json. No network/files/secrets/eval/JS.",
    "Prefer registered native/run-action/device/AI tools over Flow Code. Never invent tool IDs, devices, connections, secrets, provider APIs or hidden routes. If capability is missing, build the supported portion and say what setup is missing in description.",
    `Suite actions (prefix{suffix,...} expands to prefix.suffix): ${suite}`,
    `Native commands donorId (trigger=!donorId without hyphens unless =trigger shown): ${native}`,
    `Device actions by capability{action,...}: ${deviceActions}`,
    `Paired devices: ${devices}`,
    `Chat connections: ${connections}`,
  ].join("\n");
  if (prompt.length > 8_000) throw new Error("Flow builder request is too large for Stellar; shorten the command description");
  return prompt;
}

/** Give Stellar the validator's exact objection and its prior draft, while staying inside its message budget. */
export function buildStreamWeaverAiFlowRepairPrompt(originalPrompt:string,invalidOutput:string,error:unknown) {
  const reason=String(error instanceof Error?error.message:error??"Flow validation failed").replace(/\0/g,"").slice(0,500);
  const prior=invalidOutput.replace(/\0/g,"").slice(0,1_000);
  const prompt=[
    originalPrompt.slice(0,6_000),
    "Your previous JSON draft did not pass Apollo's validator. Regenerate the complete package from scratch; return strict JSON only.",
    `Validator error: ${reason}`,
    `Rejected draft excerpt: ${prior}`,
  ].join("\n");
  return prompt.slice(0,7_900);
}

function record(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function clean(value: unknown) { return typeof value === "string" ? value.replace(/[\r\n\0,:+]/g, "").trim().slice(0, 160) : ""; }
function list(value: unknown) { return Array.isArray(value) ? [...new Set(value.flatMap((item) => typeof item === "string" ? [clean(item)] : []).filter(Boolean))].slice(0, 20) : []; }
