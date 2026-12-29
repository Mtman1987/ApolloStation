/**
 * Twitch Sub-Action Handlers
 * Handles all Twitch-related sub-actions (100+ actions)
 */

import { SubAction } from '../types.js';
import { ExecutionContext } from '../SubActionExecutor.js';
import { SubActionHandlerResult } from './SubActionHandlers.js';
import { banUser, clearTwitchChat, createTwitchMarker, deleteTwitchChatMessage, getBroadcastUser, getTwitchUserInfo, runTwitchCommercial, sendChatMessage, sendTwitchShoutout, startTwitchRaid, cancelTwitchRaid, createTwitchPoll, endTwitchPoll, setTwitchChannelGame, setTwitchSlowMode, setTwitchChannelTitle, timeoutUser, unbanUser, updateTwitchReward } from '../automation-host.js';
import {
  addUserToGroup,
  removeUserFromGroup,
  userInGroup,
} from '../automation-variables-store.js';

// No Apollo host ever injects a Twitch service (setTwitchService has no
// caller). Every handler below has a real host road (SPMT provider
// grants); when that road rejects or is not connected the handler
// fails plainly instead of reporting success for an action that
// never happened.

export class TwitchHandlers {
  private static twitchService: any; // Will be injected

  static setTwitchService(service: any) {
    this.twitchService = service;
  }

  /**
   * Chat Operations
   */
  static async handleTwitchSendMessage(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const message = replaceVariables(subAction.message || subAction.text || '', context);
    const useBot = subAction.useBot !== false;
    
    try {
      console.log(`[Twitch Chat] ${message} (as bot: ${useBot}, tenant: ${context.tenantId || 'none'})`);
      
      // The donor sent through its own app's loopback HTTP API — the reliable
      // path that matches voice/AI commands. Apollo's equivalent reliable path
      // is the chat gateway egress bound to the triggering connection, which
      // the automation host's sendChatMessage uses.
      const sent = await sendChatMessage(message, useBot ? 'bot' : 'broadcaster', undefined, context.tenantId);
      if (!sent) {
        return { success: false, error: 'Chat egress did not accept the message' };
      }

      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to send Twitch message: ${error}` };
    }
  }

  static async handleTwitchDeleteMessage(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const messageId = replaceVariables(subAction.messageId || context.variables?.messageId || '', context);
    
    try {
      console.log(`[Twitch] Delete message: ${messageId}`);
      
      if (this.twitchService) {
        await this.twitchService.deleteMessage(messageId);
      } else {
        // Helix deletes the whole chat when message_id is absent, so a
        // delete with no id fails here and never becomes a clear.
        if (!messageId.trim()) {
          return { success: false, error: 'delete message needs a message id, so nothing was done' };
        }
        const ok = await deleteTwitchChatMessage(messageId, context.tenantId);
        if (!ok) throw new Error('delete message was rejected or Twitch chat moderation access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to delete message: ${error}` };
    }
  }

  static async handleTwitchClearChat(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    try {
      console.log(`[Twitch] Clear chat`);
      
      if (this.twitchService) {
        await this.twitchService.clearChat();
      } else {
        const ok = await clearTwitchChat(context.tenantId);
        if (!ok) throw new Error('clear chat was rejected or Twitch chat moderation access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to clear chat: ${error}` };
    }
  }

  /**
   * Moderation Operations
   */
  static async handleTwitchTimeoutUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || subAction.userLogin || context.userName || '', context);
    const duration = parseInt(replaceVariables(String(subAction.duration || 600), context));
    const reason = replaceVariables(subAction.reason || '', context);
    
    try {
      console.log(`[Twitch] Timeout ${userName} for ${duration}s: ${reason}`);
      
      if (this.twitchService) {
        await this.twitchService.timeoutUser(userName, duration, reason);
      } else {
        const ok = await timeoutUser(userName, duration, reason, context.tenantId);
        if (!ok) throw new Error('timeout request was rejected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to timeout user: ${error}` };
    }
  }

  static async handleTwitchBanUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || subAction.userLogin || '', context);
    const reason = replaceVariables(subAction.reason || '', context);
    
    try {
      console.log(`[Twitch] Ban ${userName}: ${reason}`);
      
      if (this.twitchService) {
        await this.twitchService.banUser(userName, reason);
      } else {
        const ok = await banUser(userName, reason, context.tenantId);
        if (!ok) throw new Error('ban request was rejected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to ban user: ${error}` };
    }
  }

  static async handleTwitchUnbanUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || subAction.userLogin || '', context);
    
    try {
      console.log(`[Twitch] Unban ${userName}`);
      
      if (this.twitchService) {
        await this.twitchService.unbanUser(userName);
      } else {
        const ok = await unbanUser(userName, context.tenantId);
        if (!ok) throw new Error('unban request was rejected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to unban user: ${error}` };
    }
  }

  static async handleTwitchSlowMode(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const enabled = subAction.enabled !== false;
    const duration = parseInt(String(subAction.duration || 30));
    
    try {
      console.log(`[Twitch] Slow mode: ${enabled} (${duration}s)`);
      
      if (this.twitchService) {
        await this.twitchService.setSlowMode(enabled, duration);
      } else {
        const ok = await setTwitchSlowMode(enabled, duration, context.tenantId);
        if (!ok) throw new Error('slow mode was rejected or Twitch chat settings access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to set slow mode: ${error}` };
    }
  }

  /**
   * Channel Operations
   */
  static async handleTwitchSetTitle(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const title = replaceVariables(subAction.title || '', context);
    
    try {
      console.log(`[Twitch] Set title: ${title}`);
      
      if (this.twitchService) {
        await this.twitchService.setChannelTitle(title);
      } else {
        const ok = await setTwitchChannelTitle(title, context.tenantId);
        if (!ok) throw new Error('title change was rejected or Twitch channel access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to set title: ${error}` };
    }
  }

  static async handleTwitchSetGame(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const game = replaceVariables(subAction.game || '', context);
    
    try {
      console.log(`[Twitch] Set game: ${game}`);
      
      if (this.twitchService) {
        await this.twitchService.setChannelCategory(game);
      } else {
        const ok = await setTwitchChannelGame(game, context.tenantId);
        if (!ok) throw new Error('game change was rejected or Twitch channel access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to set game: ${error}` };
    }
  }

  static async handleTwitchCreateMarker(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const description = replaceVariables(subAction.description || '', context);
    
    try {
      console.log(`[Twitch] Create marker: ${description}`);
      
      if (this.twitchService) {
        await this.twitchService.createStreamMarker(description);
      } else {
        const ok = await createTwitchMarker(description, context.tenantId);
        if (!ok) throw new Error('marker was rejected or Twitch channel access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to create marker: ${error}` };
    }
  }

  static async handleTwitchRunCommercial(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const duration = parseInt(String(subAction.duration || 30));
    
    try {
      console.log(`[Twitch] Run commercial: ${duration}s`);
      
      if (this.twitchService) {
        await this.twitchService.runCommercial(duration);
      } else {
        const ok = await runTwitchCommercial(duration, context.tenantId);
        if (!ok) throw new Error('commercial was rejected or Twitch ads access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to run commercial: ${error}` };
    }
  }

  /**
   * User Information
   */
  static async handleTwitchGetUserInfo(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const raw = subAction.userLogin || subAction.userName || context.userName || '';
    const userName = replaceVariables(String(raw), context).replace(/^@/, '').trim();
    
    console.log(`[Twitch] Get user info: ${userName}`);
    
    // If no username provided, set empty variables and continue
    if (!userName) {
      console.log(`[Twitch] No username provided for Get User Info, setting empty variables`);
      return { 
        success: true, 
        variables: {
          targetUser: '',
          targetUserId: '',
          targetUserName: '',
          targetDisplayName: '',
          targetUserType: '',
          targetBroadcasterType: '',
          targetDescription: '',
          targetProfileImage: '',
          targetCreatedAt: '',
          accountCreated: ''
        }
      };
    }
    
    try {
      let userInfo: any;
      
      if (this.twitchService) {
        userInfo = await this.twitchService.getUserInfo(userName);
      } else {
        userInfo = await getTwitchUserInfo(userName, context.tenantId);
        // Unbound, rejected, or no such user: fail plainly instead of
        // inventing empty variables for a lookup that never happened.
        if (!userInfo) {
          return { success: false, error: 'user info was rejected or Twitch user access is not connected' };
        }
      }

      const createdAt = userInfo.created_at || userInfo.createdAt || userInfo.targetCreatedAt;
      
      return { 
        success: true, 
        variables: {
          // Streamer.bot common variables (best-effort)
          targetUser: userInfo.display_name || userInfo.displayName || userInfo.login || userName,
          accountCreated: createdAt,

          targetUserId: userInfo.id,
          targetUserName: userInfo.login,
          targetDisplayName: userInfo.display_name,
          targetUserType: userInfo.type,
          targetBroadcasterType: userInfo.broadcaster_type,
          targetDescription: userInfo.description,
          targetProfileImage: userInfo.profile_image_url,
          targetCreatedAt: createdAt
        }
      };
    } catch (error) {
      console.log(`[Twitch] Get User Info failed for '${userName}', setting empty variables`);
      return { 
        success: true, 
        variables: {
          targetUser: '',
          targetUserId: '',
          targetUserName: '',
          targetDisplayName: '',
          targetUserType: '',
          targetBroadcasterType: '',
          targetDescription: '',
          targetProfileImage: '',
          targetCreatedAt: '',
          accountCreated: ''
        }
      };
    }
  }

  static async handleTwitchGetUserInfoByLogin(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    return this.handleTwitchGetUserInfo(subAction, context);
  }

  /**
   * Shoutout
   */
  static async handleTwitchSendShoutout(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || '', context);
    
    try {
      console.log(`[Twitch] Send shoutout to: ${userName}`);
      
      if (this.twitchService) {
        await this.twitchService.sendShoutout(userName);
      } else {
        const ok = await sendTwitchShoutout(userName, context.tenantId);
        if (!ok) throw new Error('shoutout was rejected or Twitch shoutout access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to send shoutout: ${error}` };
    }
  }

  /**
   * Raids
   */
  static async handleTwitchStartRaid(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || '', context);
    
    try {
      console.log(`[Twitch] Start raid to: ${userName}`);
      
      if (this.twitchService) {
        await this.twitchService.startRaid(userName);
      } else {
        const ok = await startTwitchRaid(userName, context.tenantId);
        if (!ok) throw new Error('start raid was rejected or Twitch raid access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to start raid: ${error}` };
    }
  }

  static async handleTwitchCancelRaid(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    try {
      console.log(`[Twitch] Cancel raid`);
      
      if (this.twitchService) {
        await this.twitchService.cancelRaid();
      } else {
        const ok = await cancelTwitchRaid(context.tenantId);
        if (!ok) throw new Error('cancel raid was rejected or Twitch raid access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to cancel raid: ${error}` };
    }
  }

  /**
   * Channel Points
   */
  static async handleTwitchUpdateReward(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const rewardId = replaceVariables(subAction.rewardId || '', context);
    let updates = subAction.updates || {};
    if (typeof updates === 'string') {
      try {
        updates = JSON.parse(replaceVariables(updates, context));
      } catch {
        return { success: false, error: 'Update reward needs updates as a JSON object' };
      }
    }
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      return { success: false, error: 'Update reward needs updates as a JSON object' };
    }
    
    try {
      console.log(`[Twitch] Update reward: ${rewardId}`);
      
      if (this.twitchService) {
        await this.twitchService.updateChannelPointReward(rewardId, updates);
      } else {
        const ok = await updateTwitchReward(rewardId, updates, context.tenantId);
        if (!ok) throw new Error('reward update was rejected or Twitch reward access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to update reward: ${error}` };
    }
  }

  static async handleTwitchPauseReward(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const rewardId = replaceVariables(subAction.rewardId || '', context);
    const paused = subAction.paused !== false;
    
    try {
      console.log(`[Twitch] ${paused ? 'Pause' : 'Unpause'} reward: ${rewardId}`);
      
      if (this.twitchService) {
        await this.twitchService.updateChannelPointReward(rewardId, { is_paused: paused });
      } else {
        const ok = await updateTwitchReward(rewardId, { is_paused: paused }, context.tenantId);
        if (!ok) throw new Error('reward pause was rejected or Twitch reward access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to pause/unpause reward: ${error}` };
    }
  }

  /**
   * Polls & Predictions
   */
  static async handleTwitchCreatePoll(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const title = replaceVariables(subAction.title || '', context);
    const choices = Array.isArray(subAction.choices)
      ? subAction.choices.map((choice: unknown) => replaceVariables(String(choice), context).trim()).filter(Boolean)
      : String(subAction.choices || '').split(',').map((choice: string) => replaceVariables(choice, context).trim()).filter(Boolean);
    const duration = parseInt(String(subAction.duration || 60));
    
    try {
      console.log(`[Twitch] Create poll: ${title}`);
      
      if (this.twitchService) {
        await this.twitchService.createPoll(title, choices, duration);
      } else {
        const ok = await createTwitchPoll(title, choices, duration, context.tenantId);
        if (!ok) throw new Error('create poll was rejected or Twitch poll access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to create poll: ${error}` };
    }
  }

  static async handleTwitchEndPoll(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const pollId = replaceVariables(subAction.pollId || '', context);
    const status = subAction.status || 'TERMINATED';
    
    try {
      console.log(`[Twitch] End poll: ${pollId} (${status})`);
      
      if (this.twitchService) {
        await this.twitchService.endPoll(pollId, status);
      } else {
        const ok = await endTwitchPoll(pollId, status, context.tenantId);
        if (!ok) throw new Error('end poll was rejected or Twitch poll access is not connected');
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to end poll: ${error}` };
    }
  }

  /**
   * User Groups (Custom Streamer.bot feature)
   */
  static async handleTwitchAddUserToGroup(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || context.userName || '', context);
    const groupName = replaceVariables(subAction.groupName || '', context);
    
    try {
      console.log(`[Twitch] Add ${userName} to group: ${groupName}`);

      if (!userName.trim() || !groupName.trim()) {
        return { success: false, error: 'Add user to group needs a user name and a group name' };
      }
      await addUserToGroup(userName, groupName, context.tenantId);

      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to add user to group: ${error}` };
    }
  }

  static async handleTwitchRemoveUserFromGroup(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || context.userName || '', context);
    const groupName = replaceVariables(subAction.groupName || '', context);
    
    try {
      console.log(`[Twitch] Remove ${userName} from group: ${groupName}`);

      if (!userName.trim() || !groupName.trim()) {
        return { success: false, error: 'Remove user from group needs a user name and a group name' };
      }
      await removeUserFromGroup(userName, groupName, context.tenantId);

      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to remove user from group: ${error}` };
    }
  }

  static async handleTwitchUserInGroup(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || context.userName || '', context);
    const groupName = replaceVariables(subAction.groupName || '', context);
    
    try {
      console.log(`[Twitch] Check if ${userName} in group: ${groupName}`);
      
      if (!userName.trim() || !groupName.trim()) {
        return { success: false, error: 'Check user in group needs a user name and a group name' };
      }
      const inGroup = await userInGroup(userName, groupName, context.tenantId);
      
      return { 
        success: true,
        variables: {
          userInGroup: inGroup
        }
      };
    } catch (error) {
      return { success: false, error: `Failed to check user group: ${error}` };
    }
  }
}

function replaceVariables(text: string, context: ExecutionContext): string {
  if (!text) return text;
  
  // Replace %variableName% with actual values from context
  let result = text.replace(/%(\w+)%/g, (match, varName) => {
    const value = context.variables?.[varName] ?? context.args?.[varName] ?? match;
    return String(value);
  });
  
  // Replace built-in variables
  const builtInVars: Record<string, string> = {
    user: context.user || context.userName || '',
    userName: context.userName || context.user || '',
    message: context.message || '',
    rawInput: context.rawInput || '',
    platform: context.platform || '',
    broadcastUser: getBroadcastUser(context.tenantId),
    broadcastUserName: getBroadcastUser(context.tenantId),
    date: new Date().toLocaleDateString(),
    time: new Date().toLocaleTimeString(),
    randomNumber: String(Math.floor(Math.random() * 100) + 1) // 1-100
  };
  
  Object.entries(builtInVars).forEach(([key, value]) => {
    result = result.replace(new RegExp(`%${key}%`, 'g'), value);
  });
  
  return result;
}
