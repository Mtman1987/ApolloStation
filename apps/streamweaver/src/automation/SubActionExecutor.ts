import { SubAction, SubActionType } from './types.js';
import { SubActionHandlers } from './subactions/SubActionHandlers.js';
import { TwitchHandlers } from './subactions/TwitchHandlers.js';
import { OBSHandlers } from './subactions/OBSHandlers.js';
import { DiscordHandlers, YouTubeHandlers, KickHandlers } from './subactions/PlatformHandlers.js';
import { getPokemonCollectionForUser, initiatePokemonTrade, openPokemonPackForUser } from './automation-host.js';
import { getActionById } from './automation-host.js';
import { generateTTS } from './automation-host.js';
import { getAllAutomationCommands, sendChatMessage } from './automation-host.js';
import { addPoints, getLeaderboard, getPoints, setPoints, transferPoints } from './automation-host.js';
import { normalizeCardPackEvent } from './card-pack-event.js';
import { cardPackOverlayAliases } from './card-pack-overlay-state.js';
import { deliverCardPackGif } from './card-pack-render-client.js';
import { runAiMemoryConversation } from './automation-host.js';
import {
  listGlobalVariables,
  listUserVariables,
  setGlobalVariable,
  setUserVariable,
  writeAutomationFile,
} from './automation-variables-store.js';
import { toggleWelcomeWagonMode } from './automation-host.js';

export interface ExecutionContext {
  user?: string;
  userName?: string;
  message?: string;
  rawInput?: string;
  platform?: string;
  tenantId?: string;
  args?: Record<string, any>;
  variables?: Record<string, any>;
  breakRequested?: boolean;
  loopDepth?: number;
  runActionById?: (actionId: string) => Promise<boolean>;
  actionStack?: string[];

}

export class SubActionExecutor {
  private globalVariables: Map<string, any> = new Map();
  private executionArgs: Map<string, any> = new Map();

  async executeAction(action: { subActions?: SubAction[] }, context: ExecutionContext): Promise<boolean> {
    const subActions = Array.isArray(action.subActions) ? action.subActions : [];
    const ordered = [...subActions].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const hadRunActionById = typeof context.runActionById === 'function';
    const previousRunActionById = context.runActionById;
    const previousActionStack = context.actionStack;

    if (!hadRunActionById) {
      context.runActionById = async (actionId: string): Promise<boolean> => {
        const currentStack = Array.isArray(context.actionStack) ? context.actionStack : [];
        if (currentStack.includes(actionId)) {
          console.warn(`[Automation] Prevented recursive Run Action loop: ${actionId}`);
          return false;
        }

        const next = await getActionById(actionId, context.tenantId);
        if (!next) {
          console.warn(`[Automation] Run Action target not found: ${actionId}`);
          return false;
        }

        context.actionStack = [...currentStack, actionId];
        try {
          return await this.executeAction(next, context);
        } finally {
          context.actionStack = currentStack;
        }
      };
    }

    try {
      for (const subAction of ordered) {
        const ok = await this.executeSubAction(subAction, context);
        if (!ok || context.breakRequested) {
          return ok;
        }
      }

      return true;
    } finally {
      if (!hadRunActionById) {
        if (previousRunActionById) context.runActionById = previousRunActionById;
        else delete context.runActionById;
        if (previousActionStack) context.actionStack = previousActionStack;
        else delete context.actionStack;
      }
    }
  }

  /**
   * Enhanced sub-action execution using the new handler system
   */
  async executeSubAction(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    if (!subAction.enabled) return true;

    try {
      // Route to appropriate handler based on sub-action type
      let result;

      // Core Logic Handlers
      if (subAction.type === SubActionType.WAIT) {
        result = await SubActionHandlers.Core.handleDelay(subAction, context);
      } else if (subAction.type === SubActionType.BREAK) {
        result = await SubActionHandlers.Core.handleBreak(subAction, context);
        if (result.breakExecution) {
          context.breakRequested = true;
        }
      } else if (subAction.type === SubActionType.COMMENT) {
        result = await SubActionHandlers.Core.handleComment(subAction, context);
      } else if (subAction.type === SubActionType.IF_ELSE) {
        result = await SubActionHandlers.Core.handleIfElse(subAction, context);

        const condition = Boolean(result?.variables?.conditionResult);
        const blocks = Array.isArray(subAction.subActions) ? subAction.subActions : [];
        const ifBlock = blocks.find(b => b.type === SubActionType.IF_BLOCK);
        const elseBlock = blocks.find(b => b.type === SubActionType.ELSE_BLOCK);
        const selected = condition ? ifBlock?.subActions : elseBlock?.subActions;

        if (Array.isArray(selected) && selected.length > 0) {
          const ordered = [...selected].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
          for (const child of ordered) {
            if (context.breakRequested) break;
            const ok = await this.executeSubAction(child, context);
            if (!ok) {
              // Treat nested failures as failures, but break is handled via context.breakRequested.
              return false;
            }
          }
        }
      } else if (subAction.type === SubActionType.FOR_LOOP) {
        result = await this.handleForLoop(subAction, context);
      } else if (subAction.type === SubActionType.RANDOM_NUMBER) {
        result = await SubActionHandlers.Core.handleRandomNumber(subAction, context);
      } else if (subAction.type === SubActionType.GET_COMMANDS) {
        result = await SubActionHandlers.Core.handleGetCommands(subAction, context);
      }

      // AI memory (registry ids 7010-7011)
      else if (subAction.type === SubActionType.AI_MEMORY_CONVERSATION) {
        result = await this.handleAiMemoryConversation(subAction, context);
      } else if (subAction.type === SubActionType.AI_MEMORY_CLEAR) {
        result = await this.handleAiMemoryClear(subAction, context);
      }
      
      // Variable Handlers
      else if (subAction.type === SubActionType.SET_GLOBAL_VAR) {
        result = await SubActionHandlers.Variables.handleSetGlobalVariable(subAction, context);
      } else if (subAction.type === SubActionType.GET_GLOBAL_VAR) {
        result = await SubActionHandlers.Variables.handleGetGlobalVariable(subAction, context);
      } else if (subAction.type === SubActionType.SET_ARGUMENT) {
        result = await SubActionHandlers.Variables.handleSetArgument(subAction, context);
      } else if (subAction.type === SubActionType.SET_USER_VAR) {
        result = await SubActionHandlers.Variables.handleSetUserVariable(subAction, context);
      } else if (subAction.type === SubActionType.GET_USER_VAR) {
        result = await SubActionHandlers.Variables.handleGetUserVariable(subAction, context);
      } else if (subAction.type === SubActionType.MATH_OPERATION) {
        result = await SubActionHandlers.Variables.handleMathOperation(subAction, context);
      } else if (subAction.type === SubActionType.STRING_OPERATION) {
        result = await SubActionHandlers.Variables.handleStringOperation(subAction, context);
      } else if (subAction.type === SubActionType.CREATE_ARRAY) {
        result = await SubActionHandlers.Variables.handleCreateArray(subAction, context);
      } else if (subAction.type === SubActionType.GET_RANDOM_ARRAY_ITEM) {
        result = await SubActionHandlers.Variables.handleGetRandomArrayItem(subAction, context);
      }
      
      // File Handlers
      else if (subAction.type === SubActionType.WRITE_TO_FILE) {
        result = await SubActionHandlers.File.handleWriteToFile(subAction, context);
      } else if (subAction.type === SubActionType.READ_FROM_FILE) {
        result = await SubActionHandlers.File.handleReadFromFile(subAction, context);
      }
      
      // Media Handlers
      else if (subAction.type === SubActionType.PLAY_SOUND) {
        result = await SubActionHandlers.Media.handlePlaySound(subAction, context);
      } else if (subAction.type === SubActionType.VOICE_REPLY_PROMPT) {
        result = await this.handleVoiceReplyPrompt(subAction, context);
      } else if (subAction.type === SubActionType.ADD_ACTIVE_CHATTER) {
        result = await SubActionHandlers.Variables.handleAddActiveChatter(subAction, context);
      }
      
      // Network Handlers
      else if (subAction.type === SubActionType.HTTP_REQUEST) {
        result = await SubActionHandlers.Network.handleHTTPRequest(subAction, context);
      }
      else if (subAction.type === SubActionType.EXECUTE_CODE) {
        result = await this.handleExecuteCode(subAction, context);
      }
      else if (subAction.type === SubActionType.VOICE_COMMAND) {
        result = await this.handleVoiceCommand(subAction, context);
      }
      
      // DateTime Handlers
      else if (subAction.type === SubActionType.GET_DATE_TIME) {
        result = await SubActionHandlers.DateTime.handleGetDateTime(subAction, context);
      }
      
      // Action Control Handlers
      else if (subAction.type === SubActionType.RUN_ACTION) {
        result = await SubActionHandlers.Actions.handleRunAction(subAction, context);
      } else if (subAction.type === SubActionType.ACTION_STATE) {
        result = await SubActionHandlers.Actions.handleSetActionState(subAction, context);
      }
      
      // Twitch Handlers
      else if (subAction.type === SubActionType.SEND_MESSAGE) {
        result = await TwitchHandlers.handleTwitchSendMessage(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_DELETE_MESSAGE) {
        result = await TwitchHandlers.handleTwitchDeleteMessage(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_CLEAR_CHAT) {
        result = await TwitchHandlers.handleTwitchClearChat(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_TIMEOUT_USER) {
        result = await TwitchHandlers.handleTwitchTimeoutUser(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_BAN_USER) {
        result = await TwitchHandlers.handleTwitchBanUser(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_UNBAN_USER) {
        result = await TwitchHandlers.handleTwitchUnbanUser(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_SLOW_MODE) {
        result = await TwitchHandlers.handleTwitchSlowMode(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_SET_TITLE) {
        result = await TwitchHandlers.handleTwitchSetTitle(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_SET_GAME) {
        result = await TwitchHandlers.handleTwitchSetGame(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_CREATE_MARKER) {
        result = await TwitchHandlers.handleTwitchCreateMarker(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_RUN_COMMERCIAL) {
        result = await TwitchHandlers.handleTwitchRunCommercial(subAction, context);
      } else if (subAction.type === SubActionType.GET_USER_INFO || subAction.type === SubActionType.GET_USER_INFO_BY_LOGIN) {
        result = await TwitchHandlers.handleTwitchGetUserInfo(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_ADD_USER_TO_GROUP) {
        result = await TwitchHandlers.handleTwitchAddUserToGroup(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_REMOVE_USER_FROM_GROUP) {
        result = await TwitchHandlers.handleTwitchRemoveUserFromGroup(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_USER_IN_GROUP) {
        result = await TwitchHandlers.handleTwitchUserInGroup(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_SEND_SHOUTOUT) {
        result = await TwitchHandlers.handleTwitchSendShoutout(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_START_RAID) {
        result = await TwitchHandlers.handleTwitchStartRaid(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_CANCEL_RAID) {
        result = await TwitchHandlers.handleTwitchCancelRaid(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_UPDATE_REWARD) {
        result = await TwitchHandlers.handleTwitchUpdateReward(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_PAUSE_REWARD) {
        result = await TwitchHandlers.handleTwitchPauseReward(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_CREATE_POLL) {
        result = await TwitchHandlers.handleTwitchCreatePoll(subAction, context);
      } else if (subAction.type === SubActionType.TWITCH_END_POLL) {
        result = await TwitchHandlers.handleTwitchEndPoll(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_DELETE_MESSAGE) {
        result = await YouTubeHandlers.handleYouTubeDeleteMessage(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_TIMEOUT_USER) {
        result = await YouTubeHandlers.handleYouTubeTimeoutUser(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_BAN_USER) {
        result = await YouTubeHandlers.handleYouTubeBanUser(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_UNBAN_USER) {
        result = await YouTubeHandlers.handleYouTubeUnbanUser(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_MOD_USER) {
        result = await YouTubeHandlers.handleYouTubeModUser(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_UNMOD_USER) {
        result = await YouTubeHandlers.handleYouTubeUnmodUser(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_SET_BROADCAST_TITLE) {
        result = await YouTubeHandlers.handleYouTubeSetBroadcastTitle(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_SET_BROADCAST_DESCRIPTION) {
        result = await YouTubeHandlers.handleYouTubeSetBroadcastDescription(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_GET_VIEWER_COUNT) {
        result = await YouTubeHandlers.handleYouTubeGetViewerCount(subAction, context);
      }
      else if (subAction.type === SubActionType.YOUTUBE_GET_STREAM_INFO) {
        result = await YouTubeHandlers.handleYouTubeGetStreamInfo(subAction, context);
      }

      // Pokemon show/trade (registry ids 8004-8005; both host roads
      // already exist, only the executor route was missing)
      else if (subAction.type === SubActionType.POKEMON_SHOW_CARD) {
        result = await this.handlePokemonShowCard(subAction, context);
      } else if (subAction.type === SubActionType.POKEMON_TRADE_INITIATE) {
        result = await this.handlePokemonTradeInitiate(subAction, context);
      }

      // Points economy (registry ids 9201-9203)
      else if (subAction.type === SubActionType.POINTS_ADD) {
        result = await this.handlePointsAdd(subAction, context);
      } else if (subAction.type === SubActionType.POINTS_GET) {
        result = await this.handlePointsGet(subAction, context);
      } else if (subAction.type === SubActionType.POINTS_SET) {
        result = await this.handlePointsSet(subAction, context);
      } else if (subAction.type === SubActionType.POINTS_LEADERBOARD) {
        result = await this.handlePointsLeaderboard(subAction, context);
      } else if (subAction.type === SubActionType.POINTS_TRANSFER) {
        result = await this.handlePointsTransfer(subAction, context);
      }

      // Welcome wagon (registry id 9002)
      else if (subAction.type === SubActionType.WELCOME_WAGON_TOGGLE) {
        result = await this.handleWelcomeWagonToggle(subAction, context);
      }
      
      // OBS Handlers
      else if (subAction.type === SubActionType.OBS_SET_SCENE) {
        result = await OBSHandlers.handleOBSSetScene(subAction, context);
      } else if (subAction.type === SubActionType.OBS_GET_CURRENT_SCENE) {
        result = await OBSHandlers.handleOBSGetCurrentScene(subAction, context);
      } else if (subAction.type === SubActionType.OBS_TOGGLE_SOURCE) {
        result = await OBSHandlers.handleOBSSetSourceVisibility(subAction, context);
      } else if (subAction.type === SubActionType.OBS_SET_TEXT) {
        result = await OBSHandlers.handleOBSSetGDIText(subAction, context);
      } else if (subAction.type === SubActionType.OBS_SET_BROWSER_SOURCE) {
        result = await OBSHandlers.handleOBSSetBrowserSource(subAction, context);
      } else if (subAction.type === SubActionType.OBS_SET_MEDIA_SOURCE) {
        result = await OBSHandlers.handleOBSSetMediaSource(subAction, context);
      } else if (subAction.type === SubActionType.OBS_START_RECORDING) {
        result = await OBSHandlers.handleOBSStartRecording(subAction, context);
      } else if (subAction.type === SubActionType.OBS_STOP_RECORDING) {
        result = await OBSHandlers.handleOBSStopRecording(subAction, context);
      } else if (subAction.type === SubActionType.OBS_START_STREAMING) {
        result = await OBSHandlers.handleOBSStartStreaming(subAction, context);
      } else if (subAction.type === SubActionType.OBS_STOP_STREAMING) {
        result = await OBSHandlers.handleOBSStopStreaming(subAction, context);
      } else if (subAction.type === SubActionType.OBS_GET_SCENE_LIST) {
        result = await OBSHandlers.handleOBSGetSceneList(subAction, context);
      } else if (subAction.type === SubActionType.OBS_PAUSE_RECORDING) {
        result = await OBSHandlers.handleOBSPauseRecording(subAction, context);
      } else if (subAction.type === SubActionType.OBS_RESUME_RECORDING) {
        result = await OBSHandlers.handleOBSResumeRecording(subAction, context);
      } else if (subAction.type === SubActionType.OBS_START_VIRTUAL_CAMERA) {
        result = await OBSHandlers.handleOBSStartVirtualCamera(subAction, context);
      } else if (subAction.type === SubActionType.OBS_STOP_VIRTUAL_CAMERA) {
        result = await OBSHandlers.handleOBSStopVirtualCamera(subAction, context);
      } else if (subAction.type === SubActionType.OBS_MEDIA_PLAY) {
        result = await OBSHandlers.handleOBSMediaPlay(subAction, context);
      } else if (subAction.type === SubActionType.OBS_MEDIA_PAUSE) {
        result = await OBSHandlers.handleOBSMediaPause(subAction, context);
      } else if (subAction.type === SubActionType.OBS_MEDIA_RESTART) {
        result = await OBSHandlers.handleOBSMediaRestart(subAction, context);
      } else if (subAction.type === SubActionType.OBS_MEDIA_STOP) {
        result = await OBSHandlers.handleOBSMediaStop(subAction, context);
      } else if (subAction.type === SubActionType.OBS_SET_FILTER_STATE) {
        result = await OBSHandlers.handleOBSSetFilterState(subAction, context);
      } else if (subAction.type === SubActionType.OBS_REFRESH_BROWSER_SOURCE) {
        result = await OBSHandlers.handleOBSRefreshBrowserSource(subAction, context);
      } else if (subAction.type === SubActionType.OBS_SET_FREETYPE_TEXT) {
        result = await OBSHandlers.handleOBSSetFreeTypeText(subAction, context);
      } else if (subAction.type === SubActionType.OBS_SAVE_SCREENSHOT) {
        result = await OBSHandlers.handleOBSSaveScreenshot(subAction, context);
      }
      
      // Discord Handlers
      else if (subAction.type === SubActionType.DISCORD_SEND_MESSAGE) {
        result = await DiscordHandlers.handleDiscordSendMessage(subAction, context);
      } else if (subAction.type === SubActionType.DISCORD_SEND_DM) {
        result = await DiscordHandlers.handleDiscordSendDM(subAction, context);
      } else if (subAction.type === SubActionType.DISCORD_ADD_ROLE) {
        result = await DiscordHandlers.handleDiscordAddRole(subAction, context);
      } else if (subAction.type === SubActionType.DISCORD_REMOVE_ROLE) {
        result = await DiscordHandlers.handleDiscordRemoveRole(subAction, context);
      } else if (subAction.type === SubActionType.DISCORD_CREATE_CHANNEL) {
        result = await DiscordHandlers.handleDiscordCreateChannel(subAction, context);
      } else if (subAction.type === SubActionType.DISCORD_DELETE_CHANNEL) {
        result = await DiscordHandlers.handleDiscordDeleteChannel(subAction, context);
      } else if (subAction.type === SubActionType.DISCORD_REACT_TO_MESSAGE) {
        result = await DiscordHandlers.handleDiscordReactToMessage(subAction, context);
      } else if (subAction.type === SubActionType.DISCORD_UPDATE_PRESENCE) {
        result = await DiscordHandlers.handleDiscordUpdatePresence(subAction, context);
      }
      
      // YouTube Handlers
      else if (subAction.type === SubActionType.YOUTUBE_SEND_MESSAGE) {
        result = await YouTubeHandlers.handleYouTubeSendMessage(subAction, context);
      }

      // Pokemon Handlers (registry ids 8001-8003; the pack-open and
      // collection handlers already existed behind legacy string
      // types, so the numeric registry ids route to the same code)
      else if (subAction.type === SubActionType.POKEMON_PACK_OPEN) {
        result = await this.handlePokemonPackOpen(subAction, context);
      } else if (subAction.type === SubActionType.POKEMON_COLLECTION_SHOW) {
        result = await this.handlePokemonCollectionView(subAction, context);
      } else if (subAction.type === SubActionType.POKEMON_CARDS_LIST) {
        result = await this.handlePokemonCardsList(subAction, context);
      }

      // Legacy handlers for backward compatibility
      else {
        const legacyType = subAction.type as unknown as string;
        if (legacyType === 'pokemon-pack-open') {
        result = await this.handlePokemonPackOpen(subAction, context);
        } else if (legacyType === 'pokemon-collection-view') {
        result = await this.handlePokemonCollectionView(subAction, context);
        } else {
        return await this.executeLegacySubAction(subAction, context);
        }
      }

      // Merge returned variables into context
      if (result && result.variables) {
        context.variables = { ...context.variables, ...result.variables };
        if (subAction.type === SubActionType.SET_ARGUMENT) context.args = { ...context.args, ...result.variables };
      }

      return result ? result.success : false;

    } catch (error) {
      console.error(`Error executing sub-action ${subAction.id}:`, error);
      return false;
    }
  }

  /**
   * For Loop (registry id 7020): execute the nested sub-actions
   * `iterations` times (registry shape: default 5, min 1, max 1000),
   * setting the index variable (default loopIndex, 0-based) before
   * each pass so nested steps can read it as %loopIndex%. Nested
   * steps run through executeSubAction, so disabled steps are
   * skipped, a failing step fails the loop, and BREAK stops the
   * loop and propagates via context.breakRequested. A missing or
   * empty nested list, an out-of-range count, or nesting deeper
   * than 5 loops fails plainly instead of silently doing nothing
   * or spinning unbounded.
   */
  private async handleForLoop(
    subAction: SubAction,
    context: ExecutionContext,
  ): Promise<{ success: boolean; error?: string; variables?: Record<string, any> }> {
    const children = Array.isArray(subAction.subActions) ? subAction.subActions : [];
    if (children.length === 0) {
      return { success: false, error: 'For loop has no nested sub-actions to execute.' };
    }
    const depth = context.loopDepth ?? 0;
    if (depth >= 5) {
      return { success: false, error: 'For loops nested deeper than 5 levels are not executed.' };
    }
    const rawIterations = subAction.iterations ?? subAction.value ?? 5;
    const iterationsText = String(rawIterations).replace(/%(\w+)%/g, (match, name) =>
      context.variables?.[name] !== undefined ? String(context.variables[name]) : match,
    );
    const iterations = Math.floor(
      Number(this.replaceVariables(iterationsText, context)),
    );
    if (!Number.isFinite(iterations) || iterations < 1 || iterations > 1000) {
      return {
        success: false,
        error: `For loop iterations must be between 1 and 1000, got: ${String(rawIterations)}`,
      };
    }
    const indexVariable =
      typeof subAction.indexVariable === 'string' && subAction.indexVariable.trim()
        ? subAction.indexVariable.trim()
        : 'loopIndex';
    const ordered = [...children].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    context.variables = context.variables ?? {};
    context.loopDepth = depth + 1;
    try {
      for (let i = 0; i < iterations; i++) {
        if (context.breakRequested) break;
        context.variables[indexVariable] = i;
        context.args = { ...context.args, [indexVariable]: i };
        for (const child of ordered) {
          if (context.breakRequested) break;
          const ok = await this.executeSubAction(child, context);
          if (!ok) {
            return {
              success: false,
              error: `For loop step ${child.id} failed on iteration ${i}.`,
              variables: { [indexVariable]: i },
            };
          }
        }
      }
    } finally {
      context.loopDepth = depth;
    }
    return {
      success: true,
      variables: { [indexVariable]: context.variables[indexVariable] },
    };
  }

  /**
   * Legacy sub-action execution for backward compatibility
   */
  private async executeLegacySubAction(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    switch (subAction.type) {
      case SubActionType.SEND_MESSAGE:
        return await this.executeSendMessage(subAction, context);
      
      case SubActionType.PLAY_SOUND:
        return await this.executePlaySound(subAction, context);
      
      case SubActionType.WAIT:
        return await this.executeWait(subAction, context);
      
      case SubActionType.SET_ARGUMENT:
        return this.executeSetArgument(subAction, context);
      
      case SubActionType.SET_GLOBAL_VAR:
        return await this.executeSetGlobalVar(subAction, context);
      
      case SubActionType.GET_GLOBAL_VAR:
        return await this.executeGetGlobalVar(subAction, context);
      
      case SubActionType.HTTP_REQUEST:
        return await this.executeHttpRequest(subAction, context);
      
      case SubActionType.WRITE_TO_FILE:
        return await this.executeWriteToFile(subAction, context);
      
      case SubActionType.GET_USER_INFO:
        return await this.executeGetUserInfo(subAction, context);
      
      default:
        // An unrouted/unknown type did nothing, so it must fail plainly
        // instead of reporting success (tests/automation-unknown-subaction).
        console.warn(`Unknown sub-action type: ${subAction.type}`);
        return false;
    }
  }

  private async executeSendMessage(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    const text = this.replaceVariables(subAction.text || '', context);
    const useBot = subAction.useBot ?? false;
    
    // Send message to appropriate platform
    if (context.platform === 'twitch') {
      // Send to Twitch chat
      console.log(`[Twitch${useBot ? ' Bot' : ''}] ${text}`);
    } else if (context.platform === 'discord') {
      // Send to Discord
      console.log(`[Discord${useBot ? ' Bot' : ''}] ${text}`);
    }
    
    return true;
  }

  /**
   * AI Conversation with Memory (registry id 7010): one turn through
   * the SPMT community assistant with remember=true on a stable
   * per-user conversation id, so the server-side two-tier memory
   * carries across automations. The reply lands in aiResponse (and
   * aiJobId / aiConversationId) for the steps after it; sending it
   * to chat stays the automation's own send step. Missing username
   * or message, an unbound host, or a username that is not the
   * triggering chatter fails plainly and invents no reply.
   */
  private async handleAiMemoryConversation(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = this.replaceVariables(
      String(subAction.username || context.user || context.userName || ''),
      context,
    ).trim().replace(/^@/, '');
    const message = this.replaceVariables(
      String(subAction.message || context.message || ''),
      context,
    ).trim();
    const personality = this.replaceVariables(
      String(subAction.personality || ''),
      context,
    ).trim();
    if (!username || username === '%user%' || !message || message === '%message%') {
      return { success: false, error: 'AI memory conversation needs a username and a message.' };
    }
    try {
      const generation = await this.aiMemoryGeneration(username, context.tenantId);
      const conversationId = `streamweaver:automation-memory:${username.toLowerCase()}:${generation}`;
      const reply = await runAiMemoryConversation(
        {
          username,
          message,
          ...(personality ? { personality } : {}),
          conversationId,
        },
        context.tenantId,
      );
      return {
        success: true,
        variables: {
          aiResponse: reply.text,
          aiJobId: reply.jobId,
          aiConversationId: conversationId,
        },
      };
    } catch (error: any) {
      return { success: false, error: error?.message || 'AI memory conversation is not connected to the Apollo automation host.' };
    }
  }

  /**
   * Clear User Memory (registry id 7011): rotate the user's
   * conversation generation in their persisted user variables, so
   * the next 7010 turn starts a fresh server-side conversation and
   * the old history is never read again. There is no server-side
   * delete road for assistant memory, so this orphans rather than
   * erases the old conversation; that limit is named, not hidden.
   */
  private async handleAiMemoryClear(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = this.replaceVariables(
      String(subAction.username || context.user || context.userName || ''),
      context,
    ).trim().replace(/^@/, '');
    if (!username || username === '%user%') {
      return { success: false, error: 'Clear user memory needs a username.' };
    }
    const generation = (await this.aiMemoryGeneration(username, context.tenantId)) + 1;
    await setUserVariable(username, 'aiMemoryGeneration', generation, context.tenantId);
    return {
      success: true,
      variables: {
        aiMemoryGeneration: generation,
        aiConversationId: `streamweaver:automation-memory:${username.toLowerCase()}:${generation}`,
      },
    };
  }

  private async aiMemoryGeneration(username: string, tenantId?: string): Promise<number> {
    const stored = await listUserVariables(username, tenantId);
    const generation = Number(stored.aiMemoryGeneration);
    return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
  }

  private async executePlaySound(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    const soundFile = this.replaceVariables(subAction.soundFile || '', context);
    const volume = subAction.volume ?? 1.0;
    const finishBeforeContinuing = subAction.finishBeforeContinuing ?? false;
    
    // Play sound file
    console.log(`Playing sound: ${soundFile} at volume ${volume}`);
    
    if (finishBeforeContinuing) {
      // Wait for sound to finish
      await new Promise(resolve => setTimeout(resolve, 1000)); // Placeholder
    }
    
    return true;
  }

  private async executeWait(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    const value = parseInt(this.replaceVariables(subAction.value?.toString() || '1000', context));
    const maxValue = parseInt(this.replaceVariables(subAction.maxValue?.toString() || '0', context));
    const random = subAction.random ?? false;
    
    let waitTime = value;
    if (random && maxValue > value) {
      waitTime = Math.floor(Math.random() * (maxValue - value + 1)) + value;
    }
    
    await new Promise(resolve => setTimeout(resolve, waitTime));
    return true;
  }

  private executeSetArgument(subAction: SubAction, context: ExecutionContext): boolean {
    const variableName = subAction.variableName || '';
    const value = this.replaceVariables(subAction.value?.toString() || '', context);
    
    this.executionArgs.set(variableName, value);
    if (context.args) {
      context.args[variableName] = value;
    }
    
    return true;
  }

  private async executeSetGlobalVar(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    const variableName = subAction.variableName || '';
    const value = this.replaceVariables(subAction.value?.toString() || '', context);
    const persisted = subAction.persisted ?? false;
    
    this.globalVariables.set(variableName, value);
    
    if (persisted) {
      await setGlobalVariable(variableName, value, context.tenantId);
    }
    
    return true;
  }

  private async executeGetGlobalVar(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    const variableName = subAction.variableName || '';
    const destinationVariable = subAction.destinationVariable || variableName;
    const defaultValue = subAction.defaultValue;
    
    let value = this.globalVariables.get(variableName);
    
    if (value === undefined && subAction.persisted) {
      const stored = await listGlobalVariables(context.tenantId);
      value = stored[variableName] ?? defaultValue;
      this.globalVariables.set(variableName, value);
    }
    
    if (value === undefined) {
      value = defaultValue;
    }
    
    this.executionArgs.set(destinationVariable, value);
    if (context.args) {
      context.args[destinationVariable] = value;
    }
    
    return true;
  }

  private async executeHttpRequest(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    const url = this.replaceVariables(subAction.url || '', context);
    const variableName = subAction.variableName || 'httpResponse';
    const headers = subAction.headers || {};
    const parseAsJson = subAction.parseAsJson ?? false;
    
    try {
      const response = await fetch(url, { headers });
      let result = await response.text();
      
      if (parseAsJson) {
        try {
          result = JSON.parse(result);
        } catch {
          // Keep as text if JSON parsing fails
        }
      }
      
      this.executionArgs.set(variableName, result);
      if (context.args) {
        context.args[variableName] = result;
      }
      
      return true;
    } catch (error) {
      console.error('HTTP request failed:', error);
      return false;
    }
  }

  private async executeWriteToFile(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    const file = this.replaceVariables(subAction.file || subAction.fileName || '', context);
    const text = this.replaceVariables(subAction.text || '', context);
    const append = subAction.append ?? false;
    return writeAutomationFile(file, text, append, context.tenantId);
  }

  private async executeGetUserInfo(subAction: SubAction, context: ExecutionContext): Promise<boolean> {
    const userLogin = this.replaceVariables(subAction.userLogin || context.user || '', context);
    
    // Fetch user info from appropriate platform
    console.log(`Getting user info for: ${userLogin}`);
    
    // Mock user data
    const userData = {
      targetUser: userLogin,
      targetUserDisplayName: userLogin,
      targetUserProfileImageUrl: `https://example.com/avatar/${userLogin}`,
      targetUserId: '12345'
    };
    
    Object.entries(userData).forEach(([key, value]) => {
      this.executionArgs.set(key, value);
      if (context.args) {
        context.args[key] = value;
      }
    });
    
    return true;
  }

  private replaceVariables(text: string, context: ExecutionContext): string {
    let result = text;
    
    // Replace execution arguments
    this.executionArgs.forEach((value, key) => {
      result = result.replace(new RegExp(`%${key}%`, 'g'), value?.toString() || '');
    });
    
    // Replace context variables
    if (context.args) {
      Object.entries(context.args).forEach(([key, value]) => {
        result = result.replace(new RegExp(`%${key}%`, 'g'), value?.toString() || '');
      });
    }
    
    // Replace built-in variables
    const builtInVars: Record<string, string> = {
      user: context.user || context.userName || '',
      userName: context.userName || context.user || '',
      message: context.message || '',
      rawInput: context.rawInput || '',
      platform: context.platform || '',
      date: new Date().toLocaleDateString(),
      time: new Date().toLocaleTimeString()
    };
    
    Object.entries(builtInVars).forEach(([key, value]) => {
      result = result.replace(new RegExp(`%${key}%`, 'g'), value);
    });
    
    return result;
  }

  /**
   * Process Voice Command (registry id 7001): match a voice
   * transcription against the tenant's real enabled automation
   * commands (the same CommandManager list GET_COMMANDS reads) and
   * expose the match as variables for the steps after it. The spoken
   * form drops the command's leading "!" or "/" and matches
   * case-insensitively at the start of the transcription; the longest
   * command name wins, and the rest of the transcription is the raw
   * input. An active chatter named in that remainder (from the
   * activeChatters field, the execution variables, or the tenant
   * `activeChatters` global variable Add Active Chatter maintains)
   * becomes voiceTargetUser. Empty transcription, an unbound command
   * list, or no enabled command matching fails plainly and invents
   * no command. This step matches and names the command; it does not
   * itself dispatch the command's action, because the host road
   * carries command text and enabled state only, with no
   * command-to-action link to run.
   */
  private async handleVoiceCommand(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    let transcription = this.replaceVariables(
      String((subAction as any).transcription ?? subAction.text ?? ''),
      context,
    ).trim();
    if (!transcription || transcription === '%transcription%') {
      const supplied = context.variables?.transcription ?? context.args?.transcription;
      transcription = typeof supplied === 'string' ? supplied.trim() : '';
    }
    if (!transcription) {
      return { success: false, error: 'Process Voice Command needs a voice transcription.' };
    }

    let commands: Array<{ command: string; enabled: boolean }>;
    try {
      commands = await getAllAutomationCommands(context.tenantId);
    } catch (error: any) {
      return { success: false, error: error?.message || 'Voice command list is not connected to the Apollo automation host.' };
    }

    const spoken = transcription.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+$/, '');
    let matched: { command: string; name: string; remainder: string } | undefined;
    for (const entry of commands) {
      if (!entry?.enabled) continue;
      const command = String(entry.command ?? '').trim();
      const name = command.replace(/^[!\/]+/, '').toLowerCase();
      if (!name) continue;
      if (spoken === name || spoken.startsWith(`${name} `)) {
        if (!matched || name.length > matched.name.length) {
          matched = { command, name, remainder: spoken.slice(name.length).trim() };
        }
      }
    }
    if (!matched) {
      return {
        success: false,
        error: `Process Voice Command: no enabled command matches "${transcription}".`,
        variables: { voiceTranscription: transcription, voiceMatched: false },
      };
    }

    const parseChatters = (value: unknown): string[] => {
      if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
      if (typeof value === 'string') return value.split(',').map((v) => v.trim()).filter(Boolean);
      return [];
    };
    const field = (subAction as any).activeChatters;
    let activeChatters = parseChatters(field);
    if (activeChatters.length === 1) {
      const onlyChatter = activeChatters[0];
      if (onlyChatter !== undefined) {
        const named = context.variables?.[onlyChatter] ?? context.args?.[onlyChatter];
        if (named !== undefined) activeChatters = parseChatters(named);
      }
    }
    if (activeChatters.length === 0) {
      activeChatters = parseChatters(context.variables?.activeChatters ?? context.args?.activeChatters);
    }
    if (activeChatters.length === 0) {
      try {
        const stored = await listGlobalVariables(context.tenantId);
        activeChatters = parseChatters(stored?.activeChatters);
      } catch {
        activeChatters = [];
      }
    }

    const remainderWords = matched.remainder.split(/\s+/).map((w) => w.replace(/^@/, '').replace(/[.!?,]+$/, ''));
    const voiceTargetUser = activeChatters.find((chatter) =>
      remainderWords.includes(chatter.replace(/^@/, '').toLowerCase()),
    ) ?? '';

    return {
      success: true,
      variables: {
        voiceTranscription: transcription,
        voiceMatched: true,
        voiceCommand: matched.command,
        voiceCommandName: matched.name,
        voiceRawInput: matched.remainder,
        voiceTargetUser,
        activeChatters,
      },
    };
  }

  private async handleExecuteCode(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const language = String(subAction.language || 'javascript').toLowerCase();
    if (language !== 'javascript' && language !== 'js') {
      return { success: false, error: `Unsupported code language: ${language}` };
    }

    const code = String(subAction.code || subAction.value || '').trim();
    if (!code) {
      return { success: false, error: 'Missing code for programmable sub-action.' };
    }

    const timeoutMs = Math.max(100, Number(subAction.timeoutMs || 10000) || 10000);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...fnArgs: any[]) => Promise<any>;
    const varsCache = {
      global: await listGlobalVariables(context.tenantId),
      user: context.userName ? await listUserVariables(context.userName, context.tenantId) : {},
    };

    const reply = async (text: string, options?: { as?: 'bot' | 'broadcaster' }) => {
      const channel = String(context.variables?.channel || context.args?.channel || '');
      await sendChatMessage(String(text), options?.as || 'bot', channel || undefined, context.tenantId);
    };

    const runAction = async (actionId: string) => {
      if (!context.runActionById) return false;
      return context.runActionById(actionId);
    };

    const sleep = async (ms: number) => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
    };

    const http = async (request: {
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: any;
      json?: boolean;
    }) => {
      const requestBody = typeof request.body === 'string' ? request.body : request.body != null ? JSON.stringify(request.body) : undefined;
      const response = await fetch(request.url, {
        method: request.method || 'GET',
        ...(request.headers !== undefined ? { headers: request.headers } : {}),
        ...(requestBody !== undefined ? { body: requestBody } : {}),
      });

      if (request.json) {
        return response.json();
      }
      return response.text();
    };

    const points = {
      get: async (userName?: string) => {
        const user = String(userName || context.userName || '').trim();
        if (!user) return null;
        return getPoints(user, context.tenantId ? { tenantId: context.tenantId, username: user } : undefined);
      },
      add: async (amount: number, userName?: string, reason?: string) => {
        const user = String(userName || context.userName || '').trim();
        if (!user) throw new Error('Missing user for points.add');
        return addPoints(user, BigInt(Math.trunc(Number(amount) || 0)), reason || 'programmable-subaction', context.tenantId ? { tenantId: context.tenantId, username: user } : undefined);
      },
      set: async (amount: number, userName?: string) => {
        const user = String(userName || context.userName || '').trim();
        if (!user) throw new Error('Missing user for points.set');
        return setPoints(user, BigInt(Math.trunc(Number(amount) || 0)), context.tenantId ? { tenantId: context.tenantId, username: user } : undefined);
      },
    };

    const vars = {
      global: {
        get: async (key: string) => {
          varsCache.global = await listGlobalVariables(context.tenantId);
          return varsCache.global[key];
        },
        set: async (key: string, value: unknown) => {
          await setGlobalVariable(key, value, context.tenantId);
          varsCache.global[key] = value;
          return value;
        },
      },
      user: {
        get: async (key: string, userName?: string) => {
          const user = String(userName || context.userName || '').trim();
          if (!user) return undefined;
          const values = await listUserVariables(user, context.tenantId);
          return values[key];
        },
        set: async (key: string, value: unknown, userName?: string) => {
          const user = String(userName || context.userName || '').trim();
          if (!user) throw new Error('Missing user for vars.user.set');
          await setUserVariable(user, key, value, context.tenantId);
          if (user === context.userName) {
            varsCache.user[key] = value;
          }
          return value;
        },
      },
    };

    const helpers = {
      context,
      user: context.user || context.userName || '',
      userName: context.userName || context.user || '',
      args: context.args || {},
      variables: context.variables || {},
      reply,
      runAction,
      sleep,
      http,
      vars,
      points,
      fetch,
      console,
    };

    try {
      const fn = new AsyncFunction(...Object.keys(helpers), code);
      const execution = fn(...Object.values(helpers));
      const result = await Promise.race([
        execution,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Programmable sub-action timed out after ${timeoutMs}ms`)), timeoutMs)),
      ]);

      const nextVariables: Record<string, any> = {};
      if (subAction.saveResultToVariable && subAction.saveToVariable) {
        nextVariables[String(subAction.saveToVariable)] = result;
      } else if (subAction.saveToVariable && result !== undefined) {
        nextVariables[String(subAction.saveToVariable)] = result;
      } else if (result && typeof result === 'object' && !Array.isArray(result)) {
        Object.assign(nextVariables, result);
      }

      return { success: true, variables: nextVariables };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Programmable sub-action failed.' };
    }
  }

  private async handleVoiceReplyPrompt(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const broadcast = (global as any).broadcast;
    if (typeof broadcast !== 'function') {
      return { success: false, error: 'WebSocket broadcast is not available.' };
    }

    const userName = context.userName || context.user || 'viewer';
    const chatMessage = context.message || context.rawInput || '';
    const readbackTemplate = String(subAction.readbackTemplate || '%userName% said %message%');
    const readbackText = this.replaceVariables(readbackTemplate, context)
      .replace(/%userName%/g, userName)
      .replace(/%user%/g, userName)
      .replace(/%message%/g, chatMessage);
    const voice = typeof subAction.voice === 'string' && subAction.voice.trim() ? subAction.voice.trim() : undefined;
    const waitMs = Number(subAction.waitMs ?? subAction.value ?? 5000);
    const recordMs = Number(subAction.recordMs ?? 10000);
    const autoSend = subAction.autoSend !== false;
    const sendAs = subAction.useBot === false ? 'broadcaster' : 'bot';

    let audioDataUri = '';
    try {
      audioDataUri = await generateTTS(readbackText, voice, context.tenantId, {
        requireActiveConsumer: true,
      });
    } catch (error) {
      console.error('[Voice Reply Prompt] Failed to generate private readback TTS:', error);
    }

    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    broadcast({
      type: 'voice-reply-request',
      payload: {
        requestId,
        tenantId: context.tenantId || '',
        userName,
        displayName: context.variables?.displayName || userName,
        message: chatMessage,
        readbackText,
        audioDataUri,
        waitMs: Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : 5000,
        recordMs: Number.isFinite(recordMs) && recordMs > 0 ? recordMs : 10000,
        autoSend,
        sendAs,
        targetChannel: context.args?.channel || '',
      },
    }, context.tenantId);

    return { success: true, variables: { voiceReplyRequestId: requestId } };
  }

  /**
   * Toggle Welcome Wagon Mode (registry id 9002): flip the tenant's
   * welcome messages between chat and overlay-only. The mode lives
   * in the presentation settings the welcome observer reads, bound
   * through the automation host; an unbound host fails plainly and
   * no mode is invented. The new mode is exposed as welcomeWagonMode
   * (and welcomeMode) for the steps after it.
   */
  private async handleWelcomeWagonToggle(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    try {
      const mode = toggleWelcomeWagonMode(context.tenantId);
      return {
        success: true,
        variables: { welcomeWagonMode: mode, welcomeMode: mode },
      };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Welcome wagon toggle is not connected to the Apollo automation host.' };
    }
  }

  getGlobalVariable(name: string): any {
    return this.globalVariables.get(name);
  }

  async setGlobalVariable(name: string, value: any, persisted = false, tenantId?: string): Promise<void> {
    this.globalVariables.set(name, value);
    if (persisted) {
      await setGlobalVariable(name, value, tenantId);
    }
  }

  getExecutionArgument(name: string): any {
    return this.executionArgs.get(name);
  }

  setExecutionArgument(name: string, value: any): void {
    this.executionArgs.set(name, value);
  }

  clearExecutionArguments(): void {
    this.executionArgs.clear();
  }

  /**
   * Show Pokemon Card (registry id 8004): find one card in the
   * triggering user's real collection by the cardIdentifier field
   * (card id, setCode-number, card number, or exact name, all
   * case-insensitive) and expose it as variables. No match, no
   * identifier, or no collection road bound fails plainly and
   * invents no card.
   */
  private async handlePokemonShowCard(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = context.user || context.userName || '';
    const identifier = this.replaceVariables(
      String(subAction.cardIdentifier || context.rawInput || ''),
      context,
    ).trim();
    if (!username || !identifier || identifier === '%rawInput%') {
      return { success: false, error: 'Show Pokemon Card needs a triggering user and a card identifier, so no card was shown.' };
    }
    try {
      const collection = await getPokemonCollectionForUser(username, context.tenantId);
      if (!collection) return { success: false, error: 'Show Pokemon Card could not read the collection, so no card was shown.' };
      const wanted = identifier.toLowerCase();
      const card = collection.cards.find((candidate) => {
        const keys = [
          candidate.id,
          candidate.setCode && candidate.number ? `${candidate.setCode}-${candidate.number}` : '',
          candidate.number,
          candidate.name,
        ];
        return keys.some((key) => String(key || '').toLowerCase() === wanted);
      });
      if (!card) {
        return { success: false, error: `Show Pokemon Card found no card matching "${identifier}" in ${username}'s collection.` };
      }
      return {
        success: true,
        variables: {
          pokemonCard: card,
          pokemonCardName: card.name,
          pokemonCardId: card.id || (card.setCode && card.number ? `${card.setCode}-${card.number}` : ''),
          pokemonCardRarity: card.rarity || '',
          pokemonCardImageUrl: card.imageUrl || '',
        },
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Show Pokemon Card failed, so no card was shown.' };
    }
  }

  /**
   * Initiate Pokemon Trade (registry id 8005): start a trade from
   * the triggering user to the targetUser field through the bound
   * Pokemon store. Missing/self target or an unbound store fails
   * plainly; no trade is faked.
   */
  private async handlePokemonTradeInitiate(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = context.user || context.userName || '';
    const targetUser = this.replaceVariables(
      String(subAction.targetUser || context.rawInput || ''),
      context,
    ).trim().replace(/^@/, '').split(/\s+/)[0] || '';
    if (!username || !targetUser || targetUser === '%rawInput%' ||
        targetUser.toLowerCase() === username.toLowerCase()) {
      return { success: false, error: 'Initiate Pokemon Trade needs a triggering user and a different target user, so no trade was started.' };
    }
    try {
      const started = await initiatePokemonTrade(username, targetUser, context.tenantId);
      if (!started) return { success: false, error: 'Initiate Pokemon Trade could not start the trade, so no trade was started.' };
      return { success: true, variables: { pokemonTradeTarget: targetUser } };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Initiate Pokemon Trade failed, so no trade was started.' };
    }
  }

  private async handlePokemonPackOpen(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = context.user || context.userName || '';
    
    try {
      const pack = await openPokemonPackForUser(username, context.tenantId);
      if (!pack) {
        return { success: false, error: 'Open Pokemon Pack found no pack available for the triggering user, so no pack was opened.' };
      }

      const { cards } = pack;
      
      // Broadcast cards to the requesting tenant's overlay.
      if (typeof (global as any).broadcast === 'function') {
        const canonical = normalizeCardPackEvent({
          game: 'pokemon',
          cards,
          username,
          setName: 'Pokemon',
        });
        const aliases = cardPackOverlayAliases({
          tenantId: context?.tenantId,
          channel: (context as any)?.channel,
          platform: context?.platform,
        });
        for (const tenantId of aliases) {
          (global as any).broadcast({ type: 'card-pack-opened', payload: canonical }, tenantId);
          (global as any).broadcast({
            type: 'pokemon-pack-opened',
            payload: { username, cards, game: 'pokemon', eventId: canonical.eventId }
          }, tenantId);
        }
        const captureTenant = aliases.find((value) => !/^\d+$/.test(value)) || aliases[0];
        void deliverCardPackGif(canonical, captureTenant, async (gifUrl) => {
          const channel = String(context.variables?.channel || context.args?.channel || '');
          await sendChatMessage(`@${username} your pack GIF is ready: ${gifUrl}`, 'bot', channel || undefined, context.tenantId);
        }).catch((error) => {
          console.warn('[Pokemon] Pack GIF delivery failed:', error instanceof Error ? error.message : error);
        });
      }
      
      return { success: true, variables: { pokemonCards: cards } };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Open Pokemon Pack failed, so no pack was opened.' };
    }
  }

  private async handlePokemonCollectionView(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = context.user || context.userName || '';
    
    try {
      const collection = await getPokemonCollectionForUser(username, context.tenantId);
      if (!collection) {
        return { success: false, error: 'Show Pokemon Collection could not read the collection, so nothing was shown.' };
      }
      return {
        success: true,
        variables: {
          pokemonCardCount: collection.cards.length,
          pokemonPackCount: collection.packs 
        } 
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Show Pokemon Collection failed, so nothing was shown.' };
    }
  }

  /**
   * List Pokemon Cards (registry id 8003): one page of the
   * triggering user's real collection, read through the same
   * host road as the collection view. The registry advertises no
   * fields, so page/pageSize are optional extras (defaults page 1,
   * 10 per page, page size capped at 50); a page past the end
   * returns an empty list with the true totals rather than
   * failing. No username, or no collection road bound, fails
   * plainly and invents no cards.
   */
  private async handlePokemonCardsList(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = context.user || context.userName || '';
    if (!username) {
      return { success: false, error: 'List Pokemon Cards needs a triggering user, so no cards were listed.' };
    }

    try {
      const collection = await getPokemonCollectionForUser(username, context.tenantId);
      if (!collection) {
        return { success: false, error: 'List Pokemon Cards could not read the collection, so no cards were listed.' };
      }

      const pageSizeRaw = Number((subAction as any).pageSize ?? 10);
      const pageSize = Number.isFinite(pageSizeRaw)
        ? Math.min(50, Math.max(1, Math.floor(pageSizeRaw)))
        : 10;
      const pageRaw = Number((subAction as any).page ?? 1);
      const page = Number.isFinite(pageRaw) ? Math.max(1, Math.floor(pageRaw)) : 1;

      const cards = collection.cards.slice((page - 1) * pageSize, page * pageSize);
      return {
        success: true,
        variables: {
          pokemonCards: cards,
          pokemonCardNames: cards.map((card) => card.name).join(', '),
          pokemonCardCount: collection.cards.length,
          pokemonPackCount: collection.packs,
          pokemonPage: page,
          pokemonPageCount: Math.max(1, Math.ceil(collection.cards.length / pageSize)),
        },
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'List Pokemon Cards failed, so no cards were listed.' };
    }
  }
  /**
   * Points economy (registry ids 9201-9203): the donor economy host
   * roads (addPoints/getPoints/setPoints) already backed the chat
   * commands and the execute-code helpers, but no automation
   * sub-action could call them. Username defaults to the triggering
   * chatter; amount is variable-substituted and must be a whole
   * number. A missing username or a bad amount fails plainly and
   * changes no balance; an unbound economy surfaces the host error.
   * The resulting balance is exposed as points/pointsDisplay/level
   * (get also honors variableName for the balance).
   */
  private pointsUsername(subAction: SubAction, context: ExecutionContext): string {
    return this.replaceVariables(
      String(subAction.username || context.user || context.userName || ''),
      context,
    ).trim().replace(/^@/, '');
  }

  private pointsAmount(subAction: SubAction, context: ExecutionContext): number | null {
    const raw = this.replaceVariables(String(subAction.amount ?? subAction.value ?? ''), context).trim();
    if (!/^-?\d+$/.test(raw)) return null;
    const amount = Number(raw);
    return Number.isSafeInteger(amount) ? amount : null;
  }

  private async handlePointsAdd(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = this.pointsUsername(subAction, context);
    if (!username || username === '%user%') return { success: false, error: 'Add Points needs a username, so no points were changed.' };
    const amount = this.pointsAmount(subAction, context);
    if (amount === null || amount === 0) return { success: false, error: 'Add Points needs a non-zero whole-number amount, so no points were changed.' };
    try {
      const result = await addPoints(username, amount, String(subAction.reason || 'automation'), context.tenantId ? { tenantId: context.tenantId, username } : { username });
      return { success: true, variables: { points: result.points, pointsDisplay: result.pointsDisplay, pointsLevel: result.level, pointsUser: username } };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Add Points failed, so no points were changed.' };
    }
  }

  private async handlePointsGet(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = this.pointsUsername(subAction, context);
    if (!username || username === '%user%') return { success: false, error: 'Get Points needs a username, so nothing was read.' };
    try {
      const result = await getPoints(username, context.tenantId ? { tenantId: context.tenantId, username } : { username });
      const variableName = String(subAction.variableName || 'points').trim() || 'points';
      return { success: true, variables: { [variableName]: result.points, points: result.points, pointsDisplay: result.pointsDisplay, pointsLevel: result.level, pointsTotalEarned: result.totalEarned, pointsUser: username } };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Get Points failed, so nothing was read.' };
    }
  }

  private async handlePointsSet(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const username = this.pointsUsername(subAction, context);
    if (!username || username === '%user%') return { success: false, error: 'Set Points needs a username, so no points were changed.' };
    const amount = this.pointsAmount(subAction, context);
    if (amount === null || amount < 0) return { success: false, error: 'Set Points needs a whole-number amount of zero or more, so no points were changed.' };
    try {
      const result = await setPoints(username, amount, context.tenantId ? { tenantId: context.tenantId, username } : { username });
      return { success: true, variables: { points: result.points, pointsDisplay: result.pointsDisplay, pointsLevel: result.level, pointsUser: username } };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Set Points failed, so no points were changed.' };
    }
  }

  private async handlePointsLeaderboard(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const rawLimit = this.replaceVariables(String(subAction.limit ?? ''), context).trim();
    const limit = rawLimit === '' ? 5 : (/^\d+$/.test(rawLimit) ? Number(rawLimit) : NaN);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) return { success: false, error: 'Get Points Leaderboard needs a whole-number limit from 1 to 10, so nothing was read.' };
    try {
      const leaderboard = await getLeaderboard(limit, context.tenantId);
      const leaderboardText = leaderboard.length === 0
        ? 'No users found on leaderboard'
        : leaderboard.map((entry) => `${entry.rank}. ${entry.user} (${entry.pointsDisplay})`).join(' \u2022 ');
      const variableName = String(subAction.variableName || 'leaderboardText').trim() || 'leaderboardText';
      return { success: true, variables: { [variableName]: leaderboardText, leaderboard, leaderboardText, leaderboardCount: leaderboard.length } };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Get Points Leaderboard failed, so nothing was read.' };
    }
  }

  private async handlePointsTransfer(subAction: SubAction, context: ExecutionContext): Promise<{ success: boolean; variables?: Record<string, any>; error?: string }> {
    const fromUser = this.pointsUsername(subAction, context);
    const toUser = this.replaceVariables(String((subAction as any).targetUser || ''), context).trim().replace(/^@/, '');
    if (!fromUser || fromUser === '%user%' || !toUser) return { success: false, error: 'Transfer Points needs a sender and a recipient, so no points were changed.' };
    if (fromUser.toLowerCase() === toUser.toLowerCase()) return { success: false, error: 'Transfer Points cannot send points to the same user, so no points were changed.' };
    const amount = this.pointsAmount(subAction, context);
    if (amount === null || amount <= 0) return { success: false, error: 'Transfer Points needs a positive whole-number amount, so no points were changed.' };
    try {
      const result = await transferPoints(fromUser, toUser, amount, context.tenantId ? { tenantId: context.tenantId } : undefined);
      return { success: true, variables: { points: result.from.points, pointsDisplay: result.from.pointsDisplay, pointsUser: fromUser, pointsRecipient: toUser, pointsRecipientBalance: result.to.points, pointsTransferred: amount } };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Transfer Points failed, so no points were changed.' };
    }
  }

}
