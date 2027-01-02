// Core automation framework types - similar to Streamer.bot's structure

export interface Command {
  id: string;
  name: string;
  enabled: boolean;
  command: string; // The actual command text like "!shoutout"
  mode: CommandMode;
  regexExplicitCapture?: boolean;
  location: CommandLocation;
  ignoreBotAccount: boolean;
  ignoreInternal: boolean;
  sources: number; // Bitfield for platforms (Twitch, Discord, etc.)
  persistCounter: boolean;
  persistUserCounter: boolean;
  caseSensitive: boolean;
  globalCooldown: number;
  userCooldown: number;
  group?: string;
  grantType: GrantType;
  permittedUsers: string[];
  permittedGroups: string[];
}

export interface Action {
  id: string;
  name: string;
  enabled: boolean;
  group?: string;
  alwaysRun: boolean;
  randomAction: boolean;
  concurrent: boolean;
  excludeFromHistory: boolean;
  excludeFromPending: boolean;
  queue?: string;
  triggers: Trigger[];
  subActions: SubAction[];
}

export interface Trigger {
  id: string;
  type: TriggerType;
  enabled: boolean;
  exclusions: string[];
  // Command-specific
  commandId?: string;
  // Chat message-specific
  pattern?: string;
  excludeBots?: boolean;
  // Event-specific
  min?: number;
  max?: number;
  tiers?: number;
  // Channel point reward-specific
  rewardId?: string;
}

export interface SubAction {
  id: string;
  type: SubActionType;
  enabled: boolean;
  weight: number;
  parentId?: string;
  index: number;
  
  // Nested structure for IF/ELSE blocks
  subActions?: SubAction[];
  random?: boolean;
  
  // Common properties
  text?: string;
  useBot?: boolean;
  fallback?: boolean;
  
  // Variable operations
  variableName?: string;
  value?: any;
  autoType?: boolean;
  persisted?: boolean;
  destination?: number; // 0=Global, 1=User, 2=Target User
  source?: number; // 0=Value, 1=Math, 2=Variable
  defaultValue?: any;
  destinationVariable?: string;
  
  // Conditional logic
  input?: string;
  operation?: number; // 0=Equals, 1=Not Equals, 2=Contains, 6=IsEmpty
  
  // HTTP requests
  url?: string;
  headers?: Record<string, string>;
  parseAsJson?: boolean;
  
  // File operations
  file?: string;
  append?: boolean;
  
  // User operations
  userLogin?: string;
  
  // Sound operations
  soundFile?: string;
  volume?: number;
  finishBeforeContinuing?: boolean;
  device?: string;
  
  // Action execution
  actionId?: string;
  runImmedately?: boolean;
  
  // Wait operations
  maxValue?: string;
  
  // OBS operations
  sceneName?: string;
  sourceName?: string;
  state?: number; // 0=Hide, 1=Show
  connectionId?: string;
  fileName?: string;
  
  // C# code execution
  name?: string;
  description?: string;
  references?: string[];
  byteCode?: string;
  precompile?: boolean;
  delayStart?: boolean;
  saveResultToVariable?: boolean;
  saveToVariable?: string;
  
  // Dynamic properties for extensibility
  [key: string]: any;
}

export enum CommandMode {
  EXACT = 0,
  REGEX = 1
}

export enum CommandLocation {
  START = 0,
  ANYWHERE = 1
}

export enum GrantType {
  EVERYONE = 0,
  SPECIFIC_USERS_GROUPS = 1
}

export enum TriggerType {
  COMMAND = 401,
  CHAT_MESSAGE = 200,
  FOLLOW = 101,
  CHEER = 102,
  SUBSCRIBE = 103,
  RESUB = 104,
  GIFT_SUB = 105,
  GIFT_BOMB = 106,
  RAID = 107,
  CHANNEL_POINT_REWARD = 112
}

export enum SubActionType {
  // Core actions (matching Streamer.bot exactly)
  PLAY_SOUND = 1,
  WRITE_TO_FILE = 3,
  RUN_ACTION = 4,
  SEND_MESSAGE = 10,
  TWITCH_SLOW_MODE = 14,
  TWITCH_SET_TITLE = 15,
  TWITCH_SET_GAME = 16,
  TWITCH_CREATE_MARKER = 17,
  GET_DATE_TIME = 21,

  // Voice control (id already advertised in SubActionRegistry)
  VOICE_COMMAND = 7001,
  OBS_SET_SCENE = 25,
  OBS_TOGGLE_SOURCE = 30,
  OBS_SET_TEXT = 31,
  OBS_SET_BROWSER_SOURCE = 32,
  GET_USER_INFO = 50,
  GET_USER_INFO_BY_LOGIN = 51,

  // AI memory (ids already advertised in SubActionRegistry)
  AI_MEMORY_CONVERSATION = 7010,
  AI_MEMORY_CLEAR = 7011,
  
  // Variables (matching Streamer.bot)
  GET_GLOBAL_VAR = 121,
  SET_GLOBAL_VAR = 122,
  SET_ARGUMENT = 123,
  
  // Control flow
  IF_ELSE = 120,
  BREAK = 124,
  
  // Nested blocks for IF/ELSE structure
  IF_BLOCK = 99901,
  ELSE_BLOCK = 99902,
  
  // Advanced actions
  WAIT = 1002,
  RANDOM_NUMBER = 1003,
  ACTION_STATE = 1004,
  HTTP_REQUEST = 1007,
  COMMENT = 1009,
  GET_COMMANDS = 1013,

  // For loop (id already advertised in SubActionRegistry)
  FOR_LOOP = 7020,

  // Additional variable ops
  SET_USER_VAR = 1050,
  GET_USER_VAR = 1051,
  MATH_OPERATION = 1052,
  STRING_OPERATION = 1053,

  // Additional file ops
  READ_FROM_FILE = 4001,

  // Welcome wagon (id already advertised in SubActionRegistry)
  WELCOME_WAGON_TOGGLE = 9002,

  // Additional Twitch ops
  TWITCH_DELETE_MESSAGE = 2001,
  TWITCH_CLEAR_CHAT = 2002,
  TWITCH_TIMEOUT_USER = 2003,
  TWITCH_BAN_USER = 2004,
  TWITCH_UNBAN_USER = 2005,
  TWITCH_RUN_COMMERCIAL = 2010,
  TWITCH_ADD_USER_TO_GROUP = 2011,
  TWITCH_REMOVE_USER_FROM_GROUP = 2012,
  TWITCH_USER_IN_GROUP = 2013,
  TWITCH_SEND_SHOUTOUT = 2014,
  TWITCH_START_RAID = 2015,
  TWITCH_CANCEL_RAID = 2016,
  TWITCH_UPDATE_REWARD = 2017,
  TWITCH_PAUSE_REWARD = 2018,
  TWITCH_CREATE_POLL = 2019,
  TWITCH_END_POLL = 2020,

  // Additional OBS ops
  OBS_GET_CURRENT_SCENE = 3001,
  OBS_GET_SCENE_LIST = 3002,
  OBS_START_RECORDING = 3010,
  OBS_STOP_RECORDING = 3011,
  OBS_PAUSE_RECORDING = 3012,
  OBS_RESUME_RECORDING = 3013,
  OBS_START_STREAMING = 3020,
  OBS_STOP_STREAMING = 3021,
  OBS_START_VIRTUAL_CAMERA = 3022,
  OBS_STOP_VIRTUAL_CAMERA = 3023,
  OBS_MEDIA_PLAY = 3030,
  OBS_MEDIA_PAUSE = 3031,
  OBS_MEDIA_RESTART = 3032,
  OBS_MEDIA_STOP = 3033,
  OBS_SET_FILTER_STATE = 3040,
  OBS_REFRESH_BROWSER_SOURCE = 3041,
  OBS_SET_FREETYPE_TEXT = 3042,
  OBS_SAVE_SCREENSHOT = 3043,

  // Discord ops (continuing DISCORD_SEND_MESSAGE = 5001 below)
  DISCORD_SEND_DM = 5002,
  DISCORD_ADD_ROLE = 5003,
  DISCORD_REMOVE_ROLE = 5004,
  DISCORD_CREATE_CHANNEL = 5005,
  DISCORD_DELETE_CHANNEL = 5006,
  DISCORD_REACT_TO_MESSAGE = 5007,
  DISCORD_UPDATE_PRESENCE = 5008,

  // Additional platform ops
  DISCORD_SEND_MESSAGE = 5001,

  // Pokemon show/trade (ids already advertised in SubActionRegistry)
  POKEMON_SHOW_CARD = 8004,
  POKEMON_TRADE_INITIATE = 8005,
  YOUTUBE_SEND_MESSAGE = 6001,
  YOUTUBE_DELETE_MESSAGE = 6002,
  YOUTUBE_TIMEOUT_USER = 6003,
  YOUTUBE_BAN_USER = 6004,
  YOUTUBE_UNBAN_USER = 6005,
  YOUTUBE_MOD_USER = 6006,
  YOUTUBE_UNMOD_USER = 6007,
  YOUTUBE_SET_BROADCAST_TITLE = 6008,
  YOUTUBE_SET_BROADCAST_DESCRIPTION = 6009,
  YOUTUBE_GET_VIEWER_COUNT = 6010,
  YOUTUBE_GET_STREAM_INFO = 6011,

  // Array operations (registry ids 7030/7031)
  CREATE_ARRAY = 7030,
  GET_RANDOM_ARRAY_ITEM = 7031,
  
  // OBS Media
  OBS_SET_MEDIA_SOURCE = 322,

  // Pokemon (ids already advertised in SubActionRegistry)
  POKEMON_PACK_OPEN = 8001,
  POKEMON_COLLECTION_SHOW = 8002,
  POKEMON_CARDS_LIST = 8003,
  
  // Custom code execution
  EXECUTE_CODE = 99999,

  // StreamWeaver browser-assisted actions
  VOICE_REPLY_PROMPT = 9101,

  // Voice control (id already advertised in SubActionRegistry)
  ADD_ACTIVE_CHATTER = 7002,

  // Points (donor economy; host roads existed with no sub-action)
  POINTS_ADD = 9201,
  POINTS_GET = 9202,
  POINTS_SET = 9203,
  POINTS_LEADERBOARD = 9204,
  POINTS_TRANSFER = 9205,

  // Kick (donor handlers existed with no id, registry entry, or route;
  // 6501-6503 is the free platform sub-block between YouTube 6001-6011
  // and Voice 7001, since the donor assigned no Kick ids)
  KICK_SEND_MESSAGE = 6501,
  KICK_TIMEOUT_USER = 6502,
  KICK_BAN_USER = 6503
}

export interface ActionQueue {
  id: string;
  name: string;
  blocking: boolean;
  paused?: boolean;
  pendingCount?: number;
  completedCount?: number;
}

export interface ActionExecution {
  id: string;
  actionId: string;
  actionName: string;
  queueId?: string;
  state: 'pending' | 'running' | 'completed' | 'cancelled' | 'failed';
  variables: Record<string, any>;
  duration?: number;
  queuedAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  error?: string;
}

export interface AutomationState {
  commands: Command[];
  actions: Action[];
  queues: ActionQueue[];
  globalVariables: Record<string, any>;
}
