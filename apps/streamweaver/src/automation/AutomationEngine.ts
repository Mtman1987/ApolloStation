import { CommandManager } from './CommandManager.js';
import { ActionManager } from './ActionManager.js';
import { SubActionExecutor, ExecutionContext } from './SubActionExecutor.js';
import { Action, Command, GrantType, TriggerType, SubActionType } from './types.js';
import { normalizeGroupUser, userInGroup } from './automation-variables-store.js';

export interface AutomationEvent {
  type: 'command' | 'chat' | 'follow' | 'cheer' | 'subscribe' | 'raid' | 'channelPointReward';
  platform: string;
  user?: string;
  message?: string;
  data?: any;
  tenantId?: string;
  /** Internal recursion stack carried into the action context. */
  actionStack?: string[];
}

export interface AutomationCommandExecutionResult {
  executed: boolean;
  actionCount: number;
  reason?: string;
}

export class AutomationEngine {
  private commandManager = new CommandManager();
  private actionManager = new ActionManager();
  private subActionExecutor = new SubActionExecutor();
  private cooldowns = new Map<string, number>();
  private userCooldowns = new Map<string, Map<string, number>>();

  async processEvent(event: AutomationEvent): Promise<void> {
    try {
      if (event.type === 'command') {
        await this.processCommand(event);
      } else {
        await this.processStreamEvent(event);
      }
    } catch (error) {
      console.error('Error processing automation event:', error);
    }
  }

  private async processCommand(event: AutomationEvent): Promise<void> {
    if (!event.message) return;

    const platformBit = this.getPlatformBit(event.platform);
    console.log(`[AutomationEngine] Looking for command: "${event.message}" on platform bit: ${platformBit}`);
    
    const command = this.commandManager.findCommandByTrigger(event.message, platformBit, event.tenantId);
    
    if (!command) {
      console.log(`[AutomationEngine] No command found for: "${event.message}"`);
      return;
    }

    console.log(`[AutomationEngine] Found command: ${command.name} (ID: ${command.id})`);
    await this.executeMatchedCommand(command, event);
  }

  /**
   * Executes an already-matched command by id for Process Voice
   * Command. Voice is an internal source, so the chat platform-source
   * bitfield is not rechecked here; the command must still exist and
   * be enabled, and grant rules, cooldowns, enabled COMMAND-trigger
   * actions, argument parsing, and cooldown recording are exactly the
   * chat command road's. A command with no enabled action, a denied
   * grant, a cooldown, or a recursive voice dispatch reports plainly
   * instead of looking executed.
   */
  async executeCommandById(
    commandId: string,
    event: AutomationEvent,
  ): Promise<AutomationCommandExecutionResult> {
    const command = this.commandManager.getCommand(commandId);
    if (!command || !command.enabled) {
      return {
        executed: false,
        actionCount: 0,
        reason: `Process Voice Command: matched command ${commandId} is missing or disabled, so nothing was executed.`,
      };
    }
    const marker = `voice-command:${command.id}`;
    if ((event.actionStack ?? []).includes(marker)) {
      return {
        executed: false,
        actionCount: 0,
        reason: `Process Voice Command: prevented recursive voice dispatch of ${command.command}.`,
      };
    }
    return this.executeMatchedCommand(command, {
      ...event,
      actionStack: [...(event.actionStack ?? []), marker],
    });
  }

  private async executeMatchedCommand(
    command: Command,
    event: AutomationEvent,
  ): Promise<AutomationCommandExecutionResult> {
    // Donor grant rules: a SPECIFIC_USERS_GROUPS command runs only for its
    // permitted users or members of its permitted groups (the groups the
    // Twitch group sub-actions maintain). EVERYONE commands, the default,
    // are unchanged. A specific command with nobody listed runs for nobody
    // rather than silently becoming public.
    if (!(await this.isCommandPermitted(command, event))) {
      console.log(`[AutomationEngine] User ${event.user || '(none)'} is not permitted to run command ${command.name}`);
      return {
        executed: false,
        actionCount: 0,
        reason: `Process Voice Command: ${event.user || 'this user'} is not permitted to run ${command.command}, so nothing was executed.`,
      };
    }

    // Check cooldowns
    if (!this.checkCooldowns(command, event.user || '')) {
      console.log(`[AutomationEngine] Command ${command.name} is on cooldown`);
      return {
        executed: false,
        actionCount: 0,
        reason: `Process Voice Command: ${command.command} is on cooldown, so nothing was executed.`,
      };
    }

    // Find actions triggered by this command
    const actions = this.actionManager.findActionsByTrigger(TriggerType.COMMAND, {
      commandId: command.id
    });

    console.log(`[AutomationEngine] Found ${actions.length} actions for command ${command.name}`);
    if (actions.length === 0) {
      return {
        executed: false,
        actionCount: 0,
        reason: `Process Voice Command: ${command.command} has no enabled action, so nothing was executed.`,
      };
    }

    // Execute all matching actions
    for (const action of actions) {
      await this.executeAction(action, event, command);
    }

    // Set cooldowns
    this.setCooldowns(command, event.user || '');
    return { executed: true, actionCount: actions.length };
  }

  private async processStreamEvent(event: AutomationEvent): Promise<void> {
    const triggerType = this.getTriggerTypeFromEvent(event.type);
    if (!triggerType) return;

    const actions = this.actionManager.findActionsByTrigger(triggerType, event.data);

    for (const action of actions) {
      await this.executeAction(action, event);
    }
  }

  private async executeAction(action: Action, event: AutomationEvent, command?: Command): Promise<void> {
    if (!action.enabled) return;

    console.log(`Executing action: ${action.name}`);

    const rawInput = this.extractRawInput(event.message || '', command?.command || '');
    const context: ExecutionContext = {
      ...(event.user !== undefined ? { user: event.user, userName: event.user } : {}),
      ...(event.message !== undefined ? { message: event.message } : {}),
      rawInput,
      platform: event.platform,
      // The donor's handlers read context.tenantId (points, variables, chat);
      // Apollo is multi-tenant, so the event's tenant must travel with the
      // context instead of falling back to a process-wide default.
      ...(event.tenantId !== undefined ? { tenantId: event.tenantId } : {}),
      args: { ...event.data },
      variables: {
        ...(event.user !== undefined ? { user: event.user, userName: event.user } : {}),
        platform: event.platform,
        ...(event.message !== undefined ? { message: event.message } : {}),
        rawInput,
      },
      breakRequested: false,
      actionStack: [...(event.actionStack ?? [])],
    };

    context.runActionById = async (actionId: string): Promise<boolean> => {
      const stack = context.actionStack || [];
      if (stack.includes(actionId)) {
        console.warn(`[Automation] Prevented recursive Run Action loop: ${actionId}`);
        return false;
      }
      const next = this.actionManager.getAction(actionId);
      if (!next) {
        console.warn(`[Automation] Run Action target not found: ${actionId}`);
        return false;
      }
      context.actionStack = [...stack, actionId];
      await this.executeActionWithContext(next, context);
      context.actionStack = stack;
      return true;
    };

    // Parse input arguments if it's a command
    if (command && event.message) {
      this.parseCommandArguments(context, event.message, command.command);
    }

    // Streamer.bot-style convenience vars
    const input0 = context.args?.input0;
    if (typeof input0 === 'string' && input0.trim()) {
      const normalized = input0.trim().replace(/^@/, '');
      context.variables = {
        ...context.variables,
        targetUser: normalized,
        targetUserName: normalized,
      };
    }

    await this.executeActionWithContext(action, context);
  }

  private async executeActionWithContext(action: Action, context: ExecutionContext): Promise<void> {
    // Execute sub-actions in order
    for (const subAction of action.subActions.sort((a, b) => a.index - b.index)) {
      if (!subAction.enabled) continue;

      const success = await this.subActionExecutor.executeSubAction(subAction, context);

      if (context.breakRequested) {
        break;
      }

      if (!success && !action.alwaysRun) {
        console.warn(`Sub-action failed, stopping execution of action: ${action.name}`);
        break;
      }
    }
  }

  private async isCommandPermitted(command: Command, event: AutomationEvent): Promise<boolean> {
    if (command.grantType !== GrantType.SPECIFIC_USERS_GROUPS) return true;
    const user = normalizeGroupUser(event.user || '');
    if (!user) return false;
    const permittedUsers = (command.permittedUsers ?? []).map((name) => normalizeGroupUser(String(name)));
    if (permittedUsers.includes(user)) return true;
    for (const group of command.permittedGroups ?? []) {
      if (await userInGroup(user, String(group), event.tenantId)) return true;
    }
    return false;
  }

  private checkCooldowns(command: Command, user: string): boolean {
    const now = Date.now();

    // Check global cooldown
    if (command.globalCooldown > 0) {
      const lastUsed = this.cooldowns.get(command.id) || 0;
      if (now - lastUsed < command.globalCooldown * 1000) {
        return false;
      }
    }

    // Check user cooldown
    if (command.userCooldown > 0 && user) {
      const userCooldownMap = this.userCooldowns.get(command.id) || new Map();
      const lastUsed = userCooldownMap.get(user) || 0;
      if (now - lastUsed < command.userCooldown * 1000) {
        return false;
      }
    }

    return true;
  }

  private setCooldowns(command: Command, user: string): void {
    const now = Date.now();

    // Set global cooldown
    if (command.globalCooldown > 0) {
      this.cooldowns.set(command.id, now);
    }

    // Set user cooldown
    if (command.userCooldown > 0 && user) {
      let userCooldownMap = this.userCooldowns.get(command.id);
      if (!userCooldownMap) {
        userCooldownMap = new Map();
        this.userCooldowns.set(command.id, userCooldownMap);
      }
      userCooldownMap.set(user, now);
    }
  }

  private parseCommandArguments(context: ExecutionContext, message: string, commandTrigger: string): void {
    const args = message.slice(commandTrigger.length).trim().split(/\s+/);
    
    args.forEach((arg, index) => {
      if (context.args) {
        context.args[`input${index}`] = arg;
      }
    });

    if (context.args) {
      context.args.rawInput = args.join(' ');
    }
    context.rawInput = args.join(' ');
  }

  private extractRawInput(message: string, commandTrigger: string): string {
    return message.slice(commandTrigger.length).trim();
  }

  private getPlatformBit(platform: string): number {
    switch (platform.toLowerCase()) {
      case 'twitch': return 1;
      case 'discord': return 2;
      case 'youtube': return 4;
      case 'kick': return 8;
      default: return 1;
    }
  }

  private getTriggerTypeFromEvent(eventType: string): TriggerType | null {
    switch (eventType) {
      case 'follow': return TriggerType.FOLLOW;
      case 'cheer': return TriggerType.CHEER;
      case 'subscribe': return TriggerType.SUBSCRIBE;
      case 'raid': return TriggerType.RAID;
      case 'channelPointReward': return TriggerType.CHANNEL_POINT_REWARD;
      case 'chat': return TriggerType.CHAT_MESSAGE;
      default: return null;
    }
  }

  // Public API methods
  getCommandManager(): CommandManager {
    return this.commandManager;
  }

  getActionManager(): ActionManager {
    return this.actionManager;
  }

  getSubActionExecutor(): SubActionExecutor {
    return this.subActionExecutor;
  }

  // Import/Export functionality
  exportConfiguration(): string {
    const config = {
      commands: this.commandManager.exportCommands(),
      actions: this.actionManager.exportActions(),
      version: 1,
      timestamp: new Date().toISOString()
    };
    return JSON.stringify(config, null, 2);
  }

  importConfiguration(jsonData: string): boolean {
    try {
      const config = JSON.parse(jsonData);
      
      if (config.commands) {
        this.commandManager.importCommands(config.commands);
      }
      
      if (config.actions) {
        this.actionManager.importActions(config.actions);
      }
      
      return true;
    } catch (error) {
      console.error('Failed to import configuration:', error);
      return false;
    }
  }
}
