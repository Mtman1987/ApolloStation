/**
 * Discord & YouTube Sub-Action Handlers
 */

import { SubAction } from '../types.js';
import { ExecutionContext } from '../SubActionExecutor.js';
import { SubActionHandlerResult } from './SubActionHandlers.js';
import { addDiscordReaction, addDiscordRole, createDiscordChannel, deleteDiscordChannel, removeDiscordRole, sendDiscordDM, sendDiscordMessage, updateDiscordPresence, deleteYouTubeMessage, sendYouTubeMessage, timeoutYouTubeUser, banYouTubeUser, unbanYouTubeUser, modYouTubeUser, unmodYouTubeUser, getYouTubeViewerCount, setYouTubeBroadcastTitle, setYouTubeBroadcastDescription, getYouTubeStreamInfo } from '../automation-host.js';


// The platform service setters below are never called by the Apollo host
// (only Discord send-message, send-DM, add/remove role,
// create/delete channel, add reaction, and update presence (the
// gateway road in provider-runtime, not a provider grant), plus
// YouTube send,
// delete chat message, timeout user, ban user, unban user, mod user,
// unmod user,
// get viewer count, set broadcast title, set broadcast
// description, and get stream info, have real host
// roads, bound in provider-runtime to the tenant's SPMT provider
// grants),
// so these handlers used to log and report success for actions that never
// happened -- a ban, role change, or DM the streamer believed went through.
// Fail plainly instead until a real service is bound.
function notConnected(platform: string, action: string): SubActionHandlerResult {
  return {
    success: false,
    error: `${platform} ${action} is not connected in Apollo yet, so nothing was done.`,
  };
}

/**
 * Discord Handlers
 */
export class DiscordHandlers {
  private static discordService: any;

  static setDiscordService(service: any) {
    this.discordService = service;
  }

  static async handleDiscordSendMessage(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const channelId = replaceVariables(subAction.channelId || '', context);
    const message = replaceVariables(subAction.message || subAction.text || '', context);
    const embed = subAction.embed || false;
    
    try {
      console.log(`[Discord] Send message to channel ${channelId}: ${message}`);

      if (!channelId) {
        return { success: false, error: 'Discord channelId is required for send message.' };
      }

      // Embed set carries the donor embed shape (message as
      // description, embedColor or the donor default) through the
      // tenant grant host road, so Send as Embed really sends an
      // embed instead of silently falling back to plain text. Embed
      // unset sends plain content exactly as before, and an unbound
      // host road fails plainly in both cases.
      const embedPayload = embed
        ? { description: message, color: subAction.embedColor || 0x5865F2 }
        : undefined;
      if (embedPayload && this.discordService?.sendEmbed) {
        await this.discordService.sendEmbed(channelId, embedPayload);
      } else if (!embedPayload && this.discordService?.sendMessage) {
        await this.discordService.sendMessage(channelId, message);
      } else {
        await sendDiscordMessage(channelId, message, context.tenantId, embedPayload);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to send Discord message: ${error}` };
    }
  }

  static async handleDiscordSendDM(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userId = replaceVariables(subAction.userId || '', context);
    const message = replaceVariables(subAction.message || subAction.text || '', context);
    
    try {
      console.log(`[Discord] Send DM to user ${userId}: ${message}`);
      
      if (!userId) {
        return { success: false, error: 'Discord userId is required for send DM.' };
      }

      if (this.discordService?.sendDirectMessage) {
        await this.discordService.sendDirectMessage(userId, message);
      } else {
        await sendDiscordDM(userId, message, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to send Discord DM: ${error}` };
    }
  }

  static async handleDiscordAddRole(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const guildId = replaceVariables(subAction.guildId || '', context);
    const userId = replaceVariables(subAction.userId || '', context);
    const roleId = replaceVariables(subAction.roleId || '', context);
    
    try {
      console.log(`[Discord] Add role ${roleId} to user ${userId} in guild ${guildId}`);
      
      if (!guildId || !userId || !roleId) {
        return { success: false, error: 'Discord guildId, userId, and roleId are required for add role.' };
      }

      if (this.discordService?.addRole) {
        await this.discordService.addRole(guildId, userId, roleId);
      } else {
        await addDiscordRole(guildId, userId, roleId, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to add Discord role: ${error}` };
    }
  }

  static async handleDiscordRemoveRole(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const guildId = replaceVariables(subAction.guildId || '', context);
    const userId = replaceVariables(subAction.userId || '', context);
    const roleId = replaceVariables(subAction.roleId || '', context);
    
    try {
      console.log(`[Discord] Remove role ${roleId} from user ${userId} in guild ${guildId}`);
      
      if (!guildId || !userId || !roleId) {
        return { success: false, error: 'Discord guildId, userId, and roleId are required for remove role.' };
      }

      if (this.discordService?.removeRole) {
        await this.discordService.removeRole(guildId, userId, roleId);
      } else {
        await removeDiscordRole(guildId, userId, roleId, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to remove Discord role: ${error}` };
    }
  }

  static async handleDiscordCreateChannel(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const guildId = replaceVariables(subAction.guildId || '', context);
    const channelName = replaceVariables(subAction.channelName || '', context);
    const channelType = replaceVariables(subAction.channelType || 'GUILD_TEXT', context);
    
    try {
      console.log(`[Discord] Create channel ${channelName} in guild ${guildId}`);
      
      if (!guildId || !channelName) {
        return { success: false, error: 'Discord guildId and channelName are required for create channel.' };
      }

      if (this.discordService?.createChannel) {
        await this.discordService.createChannel(guildId, channelName, channelType);
      } else {
        await createDiscordChannel(guildId, channelName, channelType, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to create Discord channel: ${error}` };
    }
  }

  static async handleDiscordDeleteChannel(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const channelId = replaceVariables(subAction.channelId || '', context);
    
    try {
      console.log(`[Discord] Delete channel ${channelId}`);
      
      if (!channelId) {
        return { success: false, error: 'Discord channelId is required for delete channel.' };
      }

      if (this.discordService?.deleteChannel) {
        await this.discordService.deleteChannel(channelId);
      } else {
        await deleteDiscordChannel(channelId, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to delete Discord channel: ${error}` };
    }
  }

  static async handleDiscordReactToMessage(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const channelId = replaceVariables(subAction.channelId || '', context);
    const messageId = replaceVariables(subAction.messageId || '', context);
    const emoji = replaceVariables(subAction.emoji || '', context);
    
    try {
      console.log(`[Discord] React to message ${messageId} with ${emoji}`);
      
      if (!channelId || !messageId || !emoji) {
        return { success: false, error: 'Discord channelId, messageId, and emoji are required for add reaction.' };
      }

      if (this.discordService?.addReaction) {
        await this.discordService.addReaction(channelId, messageId, emoji);
      } else {
        await addDiscordReaction(channelId, messageId, emoji, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to add Discord reaction: ${error}` };
    }
  }

  static async handleDiscordUpdatePresence(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const status = replaceVariables(subAction.status || 'online', context); // online, idle, dnd, invisible
    const activity = replaceVariables(subAction.activity || '', context);
    const activityType = replaceVariables(subAction.activityType || 'PLAYING', context); // PLAYING, STREAMING, LISTENING, WATCHING
    
    try {
      console.log(`[Discord] Update presence: ${status} - ${activityType} ${activity}`);
      
      if (this.discordService?.updatePresence) {
        await this.discordService.updatePresence({
          status,
          activities: activity ? [{
            name: activity,
            type: activityType
          }] : []
        });
      } else {
        await updateDiscordPresence(status, activity, activityType, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to update Discord presence: ${error}` };
    }
  }
}

/**
 * YouTube Handlers
 */
export class YouTubeHandlers {
  private static youtubeService: any;

  static setYouTubeService(service: any) {
    this.youtubeService = service;
  }

  static async handleYouTubeSendMessage(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const message = replaceVariables(subAction.message || '', context);
    
    try {
      console.log(`[YouTube] Send message: ${message}`);

      if (!message) {
        return { success: false, error: 'YouTube message is required for send chat message.' };
      }

      if (this.youtubeService?.sendChatMessage) {
        await this.youtubeService.sendChatMessage(message);
      } else {
        await sendYouTubeMessage(message, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to send YouTube message: ${error}` };
    }
  }

  static async handleYouTubeDeleteMessage(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const messageId = replaceVariables(subAction.messageId || '', context);
    
    try {
      console.log(`[YouTube] Delete message: ${messageId}`);

      if (!messageId) {
        return { success: false, error: 'YouTube messageId is required for delete chat message.' };
      }

      if (this.youtubeService?.deleteChatMessage) {
        await this.youtubeService.deleteChatMessage(messageId);
      } else {
        await deleteYouTubeMessage(messageId, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to delete YouTube message: ${error}` };
    }
  }

  static async handleYouTubeTimeoutUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userId = replaceVariables(subAction.userId || context.args?.userId || '', context);
    const duration = parseInt(replaceVariables(String(subAction.duration || 300), context));
    
    try {
      console.log(`[YouTube] Timeout user ${userId} for ${duration}s`);
      
      if (!userId) {
        return { success: false, error: 'YouTube userId is required for timeout user.' };
      }
      if (!Number.isFinite(duration) || duration <= 0) {
        return { success: false, error: 'YouTube timeout duration must be a positive number of seconds.' };
      }

      if (this.youtubeService?.timeoutUser) {
        await this.youtubeService.timeoutUser(userId, duration);
      } else {
        await timeoutYouTubeUser(userId, duration, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to timeout YouTube user: ${error}` };
    }
  }

  static async handleYouTubeBanUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userId = replaceVariables(subAction.userId || context.args?.userId || '', context);
    
    try {
      console.log(`[YouTube] Ban user: ${userId}`);
      
      if (!userId) {
        return { success: false, error: 'YouTube userId is required for ban user.' };
      }

      if (this.youtubeService?.banUser) {
        await this.youtubeService.banUser(userId);
      } else {
        await banYouTubeUser(userId, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to ban YouTube user: ${error}` };
    }
  }

  static async handleYouTubeUnbanUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userId = replaceVariables(subAction.userId || context.args?.userId || '', context);
    
    try {
      console.log(`[YouTube] Unban user: ${userId}`);
      
      if (!userId) {
        return { success: false, error: 'YouTube userId is required for unban user.' };
      }

      if (this.youtubeService?.unbanUser) {
        await this.youtubeService.unbanUser(userId);
      } else {
        await unbanYouTubeUser(userId, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to unban YouTube user: ${error}` };
    }
  }

  static async handleYouTubeModUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userId = replaceVariables(subAction.userId || context.args?.userId || '', context);
    
    try {
      console.log(`[YouTube] Mod user: ${userId}`);
      
      if (!userId) {
        return { success: false, error: 'YouTube userId is required for mod user.' };
      }

      if (this.youtubeService?.modUser) {
        await this.youtubeService.modUser(userId);
      } else {
        await modYouTubeUser(userId, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to mod YouTube user: ${error}` };
    }
  }

  static async handleYouTubeUnmodUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userId = replaceVariables(subAction.userId || context.args?.userId || '', context);
    
    try {
      console.log(`[YouTube] Unmod user: ${userId}`);
      
      if (!userId) {
        return { success: false, error: 'YouTube userId is required for unmod user.' };
      }

      if (this.youtubeService?.unmodUser) {
        await this.youtubeService.unmodUser(userId);
      } else {
        await unmodYouTubeUser(userId, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to unmod YouTube user: ${error}` };
    }
  }

  static async handleYouTubeSetBroadcastTitle(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const title = replaceVariables(subAction.title || context.args?.title || '', context);

    try {
      console.log(`[YouTube] Set broadcast title: ${title}`);

      if (!title.trim() || title.trim().length > 100) {
        return { success: false, error: 'YouTube broadcast title must be between 1 and 100 characters.' };
      }

      if (this.youtubeService?.setBroadcastTitle) {
        await this.youtubeService.setBroadcastTitle(title);
      } else {
        await setYouTubeBroadcastTitle(title, context.tenantId);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to set YouTube broadcast title: ${error}` };
    }
  }

  static async handleYouTubeSetBroadcastDescription(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const rawDescription = subAction.description ?? context.args?.description;
    const description = replaceVariables(rawDescription || '', context);

    try {
      console.log(`[YouTube] Set broadcast description: ${description}`);

      // An explicitly empty description clears it; a missing one is a
      // configuration error, not a silent clear.
      if (rawDescription === undefined || rawDescription === null) {
        return { success: false, error: 'YouTube broadcast description is required for set broadcast description (use an empty description to clear it).' };
      }
      if (description.length > 5000) {
        return { success: false, error: 'YouTube broadcast description must be at most 5000 characters.' };
      }

      if (this.youtubeService?.setBroadcastDescription) {
        await this.youtubeService.setBroadcastDescription(description);
      } else {
        await setYouTubeBroadcastDescription(description, context.tenantId);
      }

      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to set YouTube broadcast description: ${error}` };
    }
  }

  static async handleYouTubeGetViewerCount(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const variableName = replaceVariables(subAction.variableName || 'youtubeViewerCount', context);
    
    try {
      console.log(`[YouTube] Get viewer count`);
      
      let viewerCount: number;

      if (this.youtubeService?.getViewerCount) {
        viewerCount = await this.youtubeService.getViewerCount();
      } else {
        viewerCount = await getYouTubeViewerCount(context.tenantId);
      }
      
      return {
        success: true,
        variables: {
          [variableName]: viewerCount,
          youtubeViewerCount: viewerCount
        }
      };
    } catch (error) {
      return { success: false, error: `Failed to get YouTube viewer count: ${error}` };
    }
  }

  static async handleYouTubeGetStreamInfo(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    try {
      console.log(`[YouTube] Get stream info`);
      
      let streamInfo: any;

      if (this.youtubeService?.getStreamInfo) {
        streamInfo = await this.youtubeService.getStreamInfo();
      } else {
        streamInfo = await getYouTubeStreamInfo(context.tenantId);
      }
      
      return {
        success: true,
        variables: {
          youtubeStreamId: streamInfo.id,
          youtubeStreamTitle: streamInfo.title,
          youtubeStreamDescription: streamInfo.description,
          youtubeStreamStatus: streamInfo.status,
          youtubeViewerCount: streamInfo.viewerCount
        }
      };
    } catch (error) {
      return { success: false, error: `Failed to get YouTube stream info: ${error}` };
    }
  }
}

/**
 * Kick Handlers (Kick.com platform)
 */
export class KickHandlers {
  private static kickService: any;

  static setKickService(service: any) {
    this.kickService = service;
  }

  static async handleKickSendMessage(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const message = replaceVariables(subAction.message || '', context);
    
    try {
      if (!message.trim()) {
        return { success: false, error: 'Kick message is required for send message.' };
      }
      console.log(`[Kick] Send message: ${message}`);
      
      if (!this.kickService?.sendMessage) {
      
        return notConnected('Kick', 'send message');
      
      }
      
      if (this.kickService) {
        await this.kickService.sendMessage(message);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to send Kick message: ${error}` };
    }
  }

  static async handleKickTimeoutUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || '', context);
    const duration = parseInt(replaceVariables(String(subAction.duration || 600), context));
    
    try {
      if (!userName.trim()) {
        return { success: false, error: 'Kick userName is required for timeout user.' };
      }
      if (!Number.isFinite(duration) || duration <= 0) {
        return { success: false, error: 'Kick duration must be a positive number of seconds for timeout user.' };
      }
      console.log(`[Kick] Timeout user ${userName} for ${duration}s`);
      
      if (!this.kickService?.timeoutUser) {
      
        return notConnected('Kick', 'timeout user');
      
      }
      
      if (this.kickService) {
        await this.kickService.timeoutUser(userName, duration);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to timeout Kick user: ${error}` };
    }
  }

  static async handleKickBanUser(subAction: SubAction, context: ExecutionContext): Promise<SubActionHandlerResult> {
    const userName = replaceVariables(subAction.userName || '', context);
    
    try {
      if (!userName.trim()) {
        return { success: false, error: 'Kick userName is required for ban user.' };
      }
      console.log(`[Kick] Ban user: ${userName}`);
      
      if (!this.kickService?.banUser) {
      
        return notConnected('Kick', 'ban user');
      
      }
      
      if (this.kickService) {
        await this.kickService.banUser(userName);
      }
      
      return { success: true };
    } catch (error) {
      return { success: false, error: `Failed to ban Kick user: ${error}` };
    }
  }
}

function replaceVariables(text: string, context: ExecutionContext): string {
  if (!text) return text;
  
  return text.replace(/%(\w+)%/g, (match, varName) => {
    const value = context.variables?.[varName] ?? context.args?.[varName] ?? match;
    return String(value);
  });
}
