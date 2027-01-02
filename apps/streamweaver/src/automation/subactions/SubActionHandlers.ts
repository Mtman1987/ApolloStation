/**
 * SubAction Handlers - Implementation of all sub-action execution logic
 * Organized by category matching Streamer.bot structure
 */

import { SubAction } from '../types.js';
import { ExecutionContext } from '../SubActionExecutor.js';
import { applySavedSink, getAllAutomationCommands, playAutomationSound, setAutomationActionState } from '../automation-host.js';
import { readAutomationFile, writeAutomationFile } from '../automation-variables-store.js';

export interface SubActionHandlerResult {
  success: boolean;
  breakExecution?: boolean;
  error?: string;
  variables?: Record<string, any>;
}

/**
 * Core Logic Handlers
 */
export class CoreLogicHandlers {
  static async handleDelay(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const minDelayRaw = replaceVariables(String(subAction.minValue ?? subAction.value ?? subAction.min ?? 1000), context);
    const maxDelayRaw = replaceVariables(String(subAction.maxValue ?? subAction.max ?? minDelayRaw), context);
    const minDelay = Math.max(0, Number(minDelayRaw) || 0);
    const maxDelay = Math.max(minDelay, Number(maxDelayRaw) || minDelay);
    
    const delay = minDelay === maxDelay 
      ? minDelay 
      : Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;
    
    await new Promise(resolve => setTimeout(resolve, delay));
    
    return { success: true, variables: { delayUsed: delay } };
  }

  static async handleBreak(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    return { success: true, breakExecution: true };
  }

  static async handleComment(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    // Comments do nothing - just return success
    return { success: true };
  }

  static async handleIfElse(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const inputField = subAction.input || '';
    const compareValue = replaceVariables(subAction.value || '', context);
    const operation = subAction.operation || 0;
    
    // Get the actual value to check - could be from variables or args
    let input = replaceVariables(inputField, context);
    
    // If input field matches a variable name, use the variable value
    if (context.variables?.[inputField]) {
      input = String(context.variables[inputField]);
    } else if (context.args?.[inputField]) {
      input = String(context.args[inputField]);
    }
    
    let condition = false;
    
    switch (operation) {
      case 0: // Equals
        condition = input === compareValue;
        break;
      case 1: // Not Equals
        condition = input !== compareValue;
        break;
      case 2: // Contains
        condition = input.includes(compareValue);
        break;
      case 3: // Does Not Contain
        condition = !input.includes(compareValue);
        break;
      case 4: // Starts With
        condition = input.startsWith(compareValue);
        break;
      case 5: // Ends With
        condition = input.endsWith(compareValue);
        break;
      case 6: // Is Empty
        condition = !input || input.trim() === '' || input === inputField; // Also true if variable wasn't replaced
        break;
      case 7: // Is Not Empty
        condition = input.trim() !== '' && input !== inputField; // False if variable wasn't replaced
        break;
      case 8: // Greater Than
        condition = parseFloat(input) > parseFloat(compareValue);
        break;
      case 9: // Greater Than or Equal
        condition = parseFloat(input) >= parseFloat(compareValue);
        break;
      case 10: // Less Than
        condition = parseFloat(input) < parseFloat(compareValue);
        break;
      case 11: // Less Than or Equal
        condition = parseFloat(input) <= parseFloat(compareValue);
        break;
      case 12: // Regex Match
        try {
          const regex = new RegExp(compareValue);
          condition = regex.test(input);
        } catch (e) {
          return { success: false, error: `Invalid regex: ${compareValue}` };
        }
        break;
    }
    
    console.log(`[If/Else] Checking "${inputField}" (value: "${input}") operation ${operation} against "${compareValue}" = ${condition}`);
    
    return { 
      success: true, 
      variables: { 
        conditionResult: condition,
        _executeIfBlock: condition,
        _executeElseBlock: !condition
      } 
    };
  }

  static async handleRandomNumber(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const min = parseInt(replaceVariables(String(subAction.min || 1), context));
    const max = parseInt(replaceVariables(String(subAction.max || 100), context));
    
    const randomNumber = Math.floor(Math.random() * (max - min + 1)) + min;
    const variableName = subAction.variableName || 'randomNumber';
    
    return { 
      success: true, 
      variables: { [variableName]: randomNumber } 
    };
  }

  static async handleGetCommands(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    // GET_COMMANDS (1013) was the one sub-action type the executor
    // never routed: it fell into the legacy default, logged
    // "Unknown sub-action type", and reported success with no
    // variables set. The host road already exists (the consumer
    // binds commandsList to the tenant engine's CommandManager);
    // unbound, it now fails plainly instead of inventing an
    // empty command list.
    try {
      const commands = await getAllAutomationCommands(context.tenantId);
      const variableName = subAction.variableName || 'commands';
      return {
        success: true,
        variables: {
          [variableName]: commands,
          commandCount: commands.length,
          enabledCommandCount: commands.filter((entry) => entry.enabled).length,
        },
      };
    } catch (error) {
      return { success: false, error: `Failed to get commands: ${error}` };
    }
  }
}

/**
 * Variable Handlers
 */
export class VariableHandlers {
  private static globalVariablesByTenant = new Map<string, Map<string, any>>();
  private static userVariablesByTenant = new Map<string, Map<string, Map<string, any>>>();
  private static loadedTenants = new Set<string>();

  private static tenantKey(tenantId?: string): string {
    return tenantId || '__global__';
  }

  private static async ensureStoreLoaded(tenantId?: string): Promise<void> {
    const tenantKey = this.tenantKey(tenantId);
    if (this.loadedTenants.has(tenantKey)) return;
    if (typeof window !== 'undefined') {
      // Browser/editor environment: keep variables in-memory only.
      this.globalVariablesByTenant.set(tenantKey, new Map());
      this.userVariablesByTenant.set(tenantKey, new Map());
      this.loadedTenants.add(tenantKey);
      return;
    }
    try {
      const { listGlobalVariables, readAutomationVariables } = await import('../automation-variables-store.js');
      const data = await readAutomationVariables(tenantId);
      this.globalVariablesByTenant.set(tenantKey, new Map(Object.entries(await listGlobalVariables(tenantId))));
      this.userVariablesByTenant.set(tenantKey, new Map(
        Object.entries(data.users || {}).map(([user, vars]) => [user, new Map(Object.entries(vars || {}))])
      ));
      this.loadedTenants.add(tenantKey);
    } catch (error) {
      console.warn(`[VariableHandlers] Failed to load persisted variables for tenant ${tenantKey}:`, error);
      this.globalVariablesByTenant.set(tenantKey, new Map());
      this.userVariablesByTenant.set(tenantKey, new Map());
      this.loadedTenants.add(tenantKey);
    }
  }
  
  static async handleSetGlobalVariable(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    await this.ensureStoreLoaded(context.tenantId);
    const tenantKey = this.tenantKey(context.tenantId);
    const globalVariables = this.globalVariablesByTenant.get(tenantKey)!;
    const variableName = subAction.variableName!;
    const value = replaceVariables(subAction.value || '', context);
    
    globalVariables.set(variableName, value);

    // Automation variables are tenant-owned app state. Persist them in the
    // existing tenant store; the in-memory map is only a runtime cache.
    if (typeof window === 'undefined') {
      const { setGlobalVariable } = await import('../automation-variables-store.js');
      await setGlobalVariable(variableName, value, context.tenantId);
    }
    
    return { success: true };
  }

  static async handleGetGlobalVariable(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    await this.ensureStoreLoaded(context.tenantId);
    const globalVariables = this.globalVariablesByTenant.get(this.tenantKey(context.tenantId))!;
    const variableName = subAction.variableName!;
    const defaultValue = subAction.defaultValue;
    const destinationVariable = subAction.destinationVariable || variableName;
    
    const value = globalVariables.get(variableName) ?? defaultValue;
    
    return { 
      success: true, 
      variables: { [destinationVariable]: value } 
    };
  }

  /**
   * Add Active Chatter (registry id 7002): keep the tenant's
   * active-chatters list current for voice matching. The list lives
   * in the `activeChatters` global variable (comma-joined, the same
   * persisted tenant store as other global variables) so a later
   * automation -- the voice-command handler reads an
   * `activeChatters` variable -- sees who has been chatting.
   * Matching is case-insensitive, a leading @ is dropped, a repeat
   * chatter moves to the end (most recently active), and the list
   * keeps only the 100 most recent names so the persisted variable
   * cannot grow without bound.
   */
  static async handleAddActiveChatter(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    let username = replaceVariables(String(subAction.username ?? subAction.userName ?? ''), context).trim();
    // The registry placeholder is %user%, which replaceVariables does
    // not resolve from the context itself; fall back to the chatter
    // who triggered this automation.
    if (!username || username === '%user%' || username === '%userName%') {
      username = String(context.userName || context.user || '').trim();
    }
    username = username.replace(/^@+/, '').trim();
    if (!username || username.includes('%')) {
      return { success: false, error: 'Add Active Chatter: no username was given, so nobody was added.' };
    }

    await this.ensureStoreLoaded(context.tenantId);
    const globalVariables = this.globalVariablesByTenant.get(this.tenantKey(context.tenantId))!;
    const stored = globalVariables.get('activeChatters');
    const existing: string[] = (Array.isArray(stored) ? stored : String(stored ?? '').split(','))
      .map((name: any) => String(name).trim().replace(/^@+/, ''))
      .filter(Boolean);

    const activeChatters = existing
      .filter(name => name.toLowerCase() !== username.toLowerCase())
      .concat(username)
      .slice(-100);

    globalVariables.set('activeChatters', activeChatters.join(','));
    if (typeof window === 'undefined') {
      const { setGlobalVariable } = await import('../automation-variables-store.js');
      await setGlobalVariable('activeChatters', activeChatters.join(','), context.tenantId);
    }

    return {
      success: true,
      variables: {
        activeChatters,
        activeChatterCount: activeChatters.length,
        activeChatter: username,
      },
    };
  }

  static async handleSetArgument(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const variableName = subAction.variableName!;
    const value = replaceVariables(subAction.value || '', context);
    
    return { 
      success: true, 
      variables: { [variableName]: value } 
    };
  }

  static async handleSetUserVariable(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    await this.ensureStoreLoaded(context.tenantId);
    const tenantKey = this.tenantKey(context.tenantId);
    const userVariables = this.userVariablesByTenant.get(tenantKey)!;
    const userName = replaceVariables(subAction.userName || context.userName || '', context);
    const variableName = subAction.variableName!;
    const value = replaceVariables(subAction.value || '', context);
    
    if (!userVariables.has(userName)) {
      userVariables.set(userName, new Map());
    }
    
    userVariables.get(userName)!.set(variableName, value);

    if (typeof window === 'undefined') {
      const { setUserVariable } = await import('../automation-variables-store.js');
      await setUserVariable(userName, variableName, value, context.tenantId);
    }
    
    return { success: true };
  }

  static async handleGetUserVariable(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    await this.ensureStoreLoaded(context.tenantId);
    const userVariables = this.userVariablesByTenant.get(this.tenantKey(context.tenantId))!;
    const userName = replaceVariables(subAction.userName || context.userName || '', context);
    const variableName = subAction.variableName!;
    const defaultValue = subAction.defaultValue;
    const destinationVariable = subAction.destinationVariable || variableName;
    
    const userVars = userVariables.get(userName);
    const value = userVars?.get(variableName) ?? defaultValue;
    
    return { 
      success: true, 
      variables: { [destinationVariable]: value } 
    };
  }

  static async handleMathOperation(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const operand1 = parseFloat(replaceVariables(String(subAction.operand1 || 0), context));
    const operand2 = parseFloat(replaceVariables(String(subAction.operand2 || 0), context));
    const opRaw = (subAction as any).operation;
    const operation = typeof opRaw === 'number'
      ? ({
          0: 'add',
          1: 'subtract',
          2: 'multiply',
          3: 'divide',
          4: 'modulo',
          5: 'power',
        } as Record<number, string>)[opRaw] || String(opRaw)
      : String(opRaw || 'add');
    const variableName = subAction.variableName || 'mathResult';
    
    let result: number;
    
    switch (operation) {
      case 'add':
        result = operand1 + operand2;
        break;
      case 'subtract':
        result = operand1 - operand2;
        break;
      case 'multiply':
        result = operand1 * operand2;
        break;
      case 'divide':
        result = operand2 !== 0 ? operand1 / operand2 : 0;
        break;
      case 'modulo':
        result = operand1 % operand2;
        break;
      case 'power':
        result = Math.pow(operand1, operand2);
        break;
      default:
        return { success: false, error: `Unknown operation: ${operation}` };
    }
    
    return { 
      success: true, 
      variables: { [variableName]: result } 
    };
  }

  static async handleStringOperation(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const input = replaceVariables(subAction.input || '', context);
    const opRaw = (subAction as any).operation;
    const operation = typeof opRaw === 'number'
      ? ({
          0: 'uppercase',
          1: 'lowercase',
          2: 'trim',
          3: 'length',
          4: 'replace',
          5: 'substring',
          6: 'split',
        } as Record<number, string>)[opRaw] || String(opRaw)
      : String(opRaw || 'trim');
    const param1 = replaceVariables(subAction.param1 || '', context);
    const param2 = replaceVariables(subAction.param2 || '', context);
    const variableName = subAction.variableName || 'stringResult';
    
    let result: any;
    
    switch (operation) {
      case 'uppercase':
        result = input.toUpperCase();
        break;
      case 'lowercase':
        result = input.toLowerCase();
        break;
      case 'trim':
        result = input.trim();
        break;
      case 'length':
        result = input.length;
        break;
      case 'replace':
        result = input.replaceAll(param1, param2);
        break;
      case 'substring':
        const start = parseInt(param1);
        const end = param2 ? parseInt(param2) : undefined;
        result = input.substring(start, end);
        break;
      case 'split':
        result = input.split(param1);
        break;
      default:
        return { success: false, error: `Unknown operation: ${operation}` };
    }
    
    return { 
      success: true, 
      variables: { [variableName]: result } 
    };
  }

  static async handleCreateArray(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    // CREATE_ARRAY (7030) was registry-advertised with no handler or
    // executor route, so it fell into the legacy default and reported
    // success while creating nothing. It now builds the array from
    // the comma-separated values field (variables substituted first)
    // and stores it under the named variable for later sub-actions.
    const arrayName = replaceVariables(String(subAction.arrayName || subAction.variableName || ''), context).trim();
    if (!arrayName) {
      return { success: false, error: 'Create Array: no array variable name given, so nothing was created.' };
    }
    const rawValues = Array.isArray(subAction.values)
      ? subAction.values.map((value: any) => replaceVariables(String(value), context))
      : replaceVariables(String(subAction.values ?? subAction.value ?? ''), context).split(',');
    const items = rawValues.map((value: string) => value.trim()).filter((value: string) => value !== '');
    if (items.length === 0) {
      return { success: false, error: `Create Array: no values given for ${arrayName}, so nothing was created.` };
    }
    return {
      success: true,
      variables: { [arrayName]: items, [`${arrayName}Count`]: items.length },
    };
  }

  static async handleGetRandomArrayItem(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    // GET_RANDOM_ARRAY_ITEM (7031), companion to CREATE_ARRAY: picks
    // one item from the named array variable. A missing or empty
    // array fails plainly instead of inventing an item.
    const arrayName = replaceVariables(String(subAction.arrayName || ''), context).trim();
    if (!arrayName) {
      return { success: false, error: 'Get Random Array Item: no array variable name given, so nothing was picked.' };
    }
    const stored = context.variables?.[arrayName] ?? context.args?.[arrayName];
    const items = Array.isArray(stored)
      ? stored
      : typeof stored === 'string'
        ? stored.split(',').map((value: string) => value.trim()).filter((value: string) => value !== '')
        : [];
    if (items.length === 0) {
      return { success: false, error: `Get Random Array Item: array ${arrayName} is missing or empty, so nothing was picked.` };
    }
    const index = Math.floor(Math.random() * items.length);
    const outputVariable = String(subAction.outputVariable || subAction.variableName || 'randomItem');
    return {
      success: true,
      variables: { [outputVariable]: items[index], randomItemIndex: index },
    };
  }

  static getGlobalVariables(tenantId?: string): Map<string, any> {
    return this.globalVariablesByTenant.get(this.tenantKey(tenantId)) || new Map();
  }

  static getUserVariables(tenantId?: string): Map<string, Map<string, any>> {
    return this.userVariablesByTenant.get(this.tenantKey(tenantId)) || new Map();
  }
}

/**
 * File Operation Handlers
 */
export class FileHandlers {
  static async handleWriteToFile(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const filePath = replaceVariables(subAction.file || subAction.fileName || '', context);
    const text = replaceVariables(subAction.text || '', context);
    const append = subAction.append || false;
    if (!filePath.trim()) return { success: false, error: 'Write to file: no file path given' };
    const ok = await writeAutomationFile(filePath, text, append, context.tenantId);
    return ok
      ? { success: true }
      : { success: false, error: `Failed to write to file: ${filePath} (empty path or file size cap)` };
  }

  static async handleReadFromFile(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const filePath = replaceVariables(subAction.file || subAction.fileName || '', context);
    const variableName = subAction.variableName || 'fileContent';
    if (!filePath.trim()) return { success: false, error: 'Read from file: no file path given' };
    const content = await readAutomationFile(filePath, context.tenantId);
    if (content === undefined) {
      return { success: false, error: `Failed to read from file: ${filePath} not found` };
    }
    return { success: true, variables: { [variableName]: content } };
  }
}

/**
 * Media Handlers
 */
export class MediaHandlers {
  static async handlePlaySound(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const soundFile = replaceVariables(subAction.soundFile || '', context).trim();
    const rawVolume = Number(subAction.volume ?? 100);
    const volume = (Number.isFinite(rawVolume) ? Math.min(100, Math.max(0, rawVolume)) : 100) / 100;
    const finishBeforeContinuing = subAction.finishBeforeContinuing || false;

    // The overlay player can only fetch a public HTTPS URL. A local
    // path or non-HTTPS address can never play there, so it fails
    // plainly instead of queueing a sound nobody hears.
    let soundUrl: URL;
    try {
      soundUrl = new URL(soundFile);
    } catch {
      return { success: false, error: `Play sound needs an HTTPS sound URL; "${soundFile}" is a local path or not a URL, so nothing was played.` };
    }
    if (soundUrl.protocol !== 'https:' || soundUrl.username || soundUrl.password) {
      return { success: false, error: `Play sound needs an HTTPS sound URL without credentials; "${soundFile}" cannot play on the overlay, so nothing was played.` };
    }

    try {
      if (typeof Audio === 'undefined') {
        // Server runtime: queue streamweaver.media.playback.v1
        // (kind sound-player) through the automation host road bound
        // to the tenant overlay outbox. Queued is all Apollo can
        // prove; whether the overlay finished playing is not
        // reported back, so wait-for-finish is named, never faked.
        await playAutomationSound({ soundUrl: soundUrl.href, volume }, context.tenantId);
        return {
          success: true,
          variables: {
            soundFile: soundUrl.href,
            soundQueued: true,
            soundFinishWaited: false,
            ...(finishBeforeContinuing
              ? { soundWaitNote: 'Apollo queued the sound on the overlay but cannot prove playback finished, so the automation did not wait.' }
              : {}),
          },
        };
      }

      // In browser, we can use the Audio API
      const audio = new Audio(soundUrl.href);
      audio.volume = volume;
      try {
        await applySavedSink(audio);
      } catch (e) {
        console.warn('applySavedSink failed', e);
      }
      if (finishBeforeContinuing) {
        await new Promise((resolve, reject) => {
          audio.onended = resolve;
          audio.onerror = reject;
          audio.play();
        });
        return { success: true, variables: { soundFile: soundUrl.href, soundQueued: false, soundFinishWaited: true } };
      }
      audio.play();
      return { success: true, variables: { soundFile: soundUrl.href, soundQueued: false, soundFinishWaited: false } };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : `Failed to play sound: ${error}` };
    }
  }
}

/**
 * Network Handlers
 */
export class NetworkHandlers {
  static async handleHTTPRequest(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const url = replaceVariables(subAction.url || '', context);
    const method = (subAction.method || 'GET') as string;
    const body = replaceVariables(subAction.body || '', context);
    const parseAsJson = subAction.parseAsJson !== false;
    const variableName = subAction.variableName || 'httpResponse';
    
    try {
      const headers: Record<string, string> = {};
      
      if (subAction.headers) {
        for (const [key, value] of Object.entries(subAction.headers)) {
          headers[key] = replaceVariables(value, context);
        }
      }
      
      const options: RequestInit = {
        method,
        headers
      };
      
      if (body && method !== 'GET') {
        options.body = body;
      }
      
      const response = await fetch(url, options);
      const responseData = parseAsJson ? await response.json() : await response.text();
      
      return { 
        success: true, 
        variables: { 
          [variableName]: responseData,
          httpStatus: response.status,
          httpStatusText: response.statusText
        } 
      };
    } catch (error) {
      return { success: false, error: `HTTP request failed: ${error}` };
    }
  }
}

/**
 * DateTime Handlers
 */
export class DateTimeHandlers {
  static async handleGetDateTime(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const format = subAction.format || 'YYYY-MM-DD HH:mm:ss';
    const variableName = subAction.variableName || 'dateTime';
    
    const now = new Date();
    
    // Simple date formatting (in production, use a library like date-fns)
    let formatted = format
      .replace('YYYY', String(now.getFullYear()))
      .replace('MM', String(now.getMonth() + 1).padStart(2, '0'))
      .replace('DD', String(now.getDate()).padStart(2, '0'))
      .replace('HH', String(now.getHours()).padStart(2, '0'))
      .replace('mm', String(now.getMinutes()).padStart(2, '0'))
      .replace('ss', String(now.getSeconds()).padStart(2, '0'));
    
    return { 
      success: true, 
      variables: { 
        [variableName]: formatted,
        timestamp: now.getTime(),
        year: now.getFullYear(),
        month: now.getMonth() + 1,
        day: now.getDate(),
        hour: now.getHours(),
        minute: now.getMinutes(),
        second: now.getSeconds()
      } 
    };
  }
}

/**
 * Action Control Handlers
 */
export class ActionControlHandlers {
  static async handleRunAction(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const actionId = subAction.actionId;
    const runImmediately = Boolean((subAction as any).runImmediately ?? (subAction as any).runImmedately ?? false);

    console.log(`[Run Action] Attempting to run action ID: ${actionId}, Immediate: ${runImmediately}`);

    if (!actionId) {
      console.log(`[Run Action] No action ID provided`);
      return { success: false, error: 'Run Action: no action ID provided, so nothing was run.' };
    }

    if (!context.runActionById) {
      console.error(`[Run Action] RunAction not available in execution context`);
      return { success: false, error: 'RunAction not available in this execution context' };
    }

    const ok = await context.runActionById(actionId);
    console.log(`[Run Action] Result for ${actionId}: ${ok}`);
    return { success: ok };
  }

  static async handleSetActionState(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const actionId = subAction.actionId;
    const raw = (subAction as any).state;
    const state: 'enable' | 'disable' | 'toggle' =
      raw === 'enable' || raw === 'disable' || raw === 'toggle'
        ? raw
        : raw === 0
          ? 'disable'
          : raw === 1
            ? 'enable'
            : 'toggle';
    
    console.log(`[Set Action State] Action ID: ${actionId}, State: ${state}`);

    if (!actionId) {
      return { success: false, error: 'Set Action State: no action ID provided, so nothing was changed.' };
    }
    const ok = setAutomationActionState(actionId, state, context.tenantId);
    return ok
      ? { success: true, variables: { actionId, actionState: state } }
      : { success: false, error: `Set Action State: action ${actionId} was not found, so nothing was changed.` };
  }
}

/**
 * Utility Functions
 */
function replaceVariables(text: string, context: ExecutionContext): string {
  if (!text) return text;
  
  // Replace %variableName% with actual values from context
  let result = text.replace(/%(\w+)%/g, (match, varName) => {
    const value = context.variables?.[varName] ?? context.args?.[varName] ?? match;
    return String(value);
  });
  
  // Handle common user variables that might not be set
  if (result.includes('%targetUser%') && !context.variables?.targetUser && !context.args?.targetUser) {
    // Try to use targetUserDisplayName or targetUserName as fallback
    const fallback = context.variables?.targetUserDisplayName || context.variables?.targetUserName || context.args?.input0 || 'someone';
    result = result.replace(/%targetUser%/g, fallback);
  }
  
  return result;
}

/**
 * Export all handlers
 */
export const SubActionHandlers = {
  Core: CoreLogicHandlers,
  Variables: VariableHandlers,
  File: FileHandlers,
  Media: MediaHandlers,
  Network: NetworkHandlers,
  DateTime: DateTimeHandlers,
  Actions: ActionControlHandlers
};
