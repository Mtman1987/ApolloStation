export const BINGO_CENTER_INDEX = 12;
export const BINGO_CENTER_PLACEHOLDER = "SET YOUR PERSONAL PHRASE";
export const BINGO_CARD_SIZE = 25;
export const BINGO_SHARED_SQUARES = 24;

/** Donor commonBingoPhrases (chat-tag src/lib/bingo-data.ts), verbatim. */
export const BINGO_DONOR_COMMON_PHRASES: readonly string[] = Object.freeze([
  "Streamer dies", "Chat spams emotes", "New follower", "Sub train",
  "Technical difficulties", "Streamer drinks water", "Mod bans someone", "Streamer laughs",
  "Streamer sneezes", "Streamer stretches", "Streamer yawns", "Streamer mentions weather",
  "Streamer mentions food", "Streamer mentions time", "Streamer mentions sleep", "Streamer mentions work",
  "Streamer mentions game", "Streamer mentions chat", "Streamer mentions mods", "Streamer mentions bots",
  "Streamer mentions lurkers", "Streamer mentions discord", "Streamer mentions twitter", "Streamer mentions youtube",
  "Streamer mentions instagram", "Streamer mentions tiktok", "Streamer mentions facebook", "Streamer mentions reddit",
  "Streamer mentions snapchat", "Streamer mentions linkedin",
]);
/** Donor starter template: first 24 common phrases around the personal center. */
export const BINGO_DONOR_STARTER_TEMPLATE: readonly string[] = Object.freeze([
  ...BINGO_DONOR_COMMON_PHRASES.slice(0, BINGO_CENTER_INDEX),
  BINGO_CENTER_PLACEHOLDER,
  ...BINGO_DONOR_COMMON_PHRASES.slice(BINGO_CENTER_INDEX, BINGO_SHARED_SQUARES),
]);

export type BingoClaimV1 = { claimedAt?: string; actorUserId?: string; [key: string]: unknown };
export type PersonalBingoBoardV1 = {
  centerPhrase: string;
  covered: Record<string, BingoClaimV1>;
  wonAt?: string;
  updatedAt?: string;
};
export type BingoStateV1 = { templatePhrases: string[]; personalBoards: Record<string, PersonalBingoBoardV1> };

export function normalizeBingoTemplatePhrases(values: readonly unknown[]): string[] {
  const source = Array.isArray(values) ? values.map((value) => String(value ?? "").slice(0, 120)) : [];
  const phrases = source.slice(0, BINGO_CARD_SIZE);
  while (phrases.length < BINGO_CARD_SIZE) phrases.push("");
  phrases[BINGO_CENTER_INDEX] = BINGO_CENTER_PLACEHOLDER;
  return phrases;
}

export function defaultBingoState(templatePhrases: readonly unknown[] = []): BingoStateV1 {
  return { templatePhrases: normalizeBingoTemplatePhrases(templatePhrases), personalBoards: {} };
}

export function normalizePersonalBingoBoard(value: Partial<PersonalBingoBoardV1> | null | undefined): PersonalBingoBoardV1 {
  return {
    centerPhrase: String(value?.centerPhrase ?? "").trim().slice(0, 120),
    covered: value?.covered && typeof value.covered === "object" ? { ...value.covered } : {},
    ...(value?.wonAt ? { wonAt: String(value.wonAt) } : {}),
    ...(value?.updatedAt ? { updatedAt: String(value.updatedAt) } : {}),
  };
}

export function normalizeBingoState(value: Partial<BingoStateV1> | null | undefined): BingoStateV1 {
  return {
    templatePhrases: normalizeBingoTemplatePhrases(value?.templatePhrases ?? []),
    personalBoards: Object.fromEntries(Object.entries(value?.personalBoards ?? {}).map(([playerKey, board]) => [cleanPlayerKey(playerKey), normalizePersonalBingoBoard(board)])),
  };
}

export function getPersonalBingoBoard(state: BingoStateV1, playerKeyValue: string, create = true): PersonalBingoBoardV1 | null {
  const playerKey = cleanPlayerKey(playerKeyValue);
  let board = state.personalBoards[playerKey];
  if (!board && create) {
    board = { centerPhrase: "", covered: {}, updatedAt: new Date().toISOString() };
    state.personalBoards[playerKey] = board;
  }
  if (!board) return null;
  const normalized = normalizePersonalBingoBoard(board);
  state.personalBoards[playerKey] = normalized;
  return normalized;
}

export function personalBingoView(stateInput: BingoStateV1, playerKey?: string | null) {
  const state = normalizeBingoState(stateInput);
  const phrases = [...state.templatePhrases];
  if (!playerKey) return { phrases, covered: {}, centerPhrase: "", centerPhraseSet: false, wonAt: null };
  const board = getPersonalBingoBoard(state, playerKey, false);
  const centerPhrase = String(board?.centerPhrase ?? "").trim();
  phrases[BINGO_CENTER_INDEX] = centerPhrase || BINGO_CENTER_PLACEHOLDER;
  return { phrases, covered: board?.covered ?? {}, centerPhrase, centerPhraseSet: Boolean(centerPhrase), wonAt: board?.wonAt ?? null };
}

export function setPersonalBingoCenter(state: BingoStateV1, playerKey: string, phraseValue: unknown, now = new Date()): PersonalBingoBoardV1 {
  const phrase = String(phraseValue ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
  if (phrase.length < 2) throw new Error("Choose a personal Bingo phrase first.");
  const board = getPersonalBingoBoard(state, playerKey, true)!;
  if (board.covered[String(BINGO_CENTER_INDEX)]) throw new Error("Your center square is already claimed on this card. Change it after the next board reset.");
  board.centerPhrase = phrase;
  board.updatedAt = now.toISOString();
  return board;
}

export function claimPersonalBingoSquare(state: BingoStateV1, playerKey: string, squareInput: number, claim: BingoClaimV1 = {}, now = new Date()) {
  const square = Math.trunc(Number(squareInput));
  if (!Number.isInteger(square) || square < 0 || square >= BINGO_CARD_SIZE) throw new Error("Bingo square must be from 0 through 24");
  const board = getPersonalBingoBoard(state, playerKey, true)!;
  if (square === BINGO_CENTER_INDEX && !board.centerPhrase.trim()) throw new Error("Choose a personal Bingo phrase before claiming the center square.");
  const key = String(square);
  if(board.covered[key])throw new Error("That Bingo square is already claimed.");
  const claimChannel = normalizeBingoClaimChannel(claim.channel ?? claim.streamerChannel);
  if(claimChannel && Object.values(board.covered).some(item=>normalizeBingoClaimChannel(item.channel ?? item.streamerChannel)===claimChannel))throw new Error("This stream has already contributed a square to your card. Claim your next square in another participating stream.");
  const previouslyWon=Boolean(board.wonAt);
  board.covered[key] = { ...claim, claimedAt: claim.claimedAt ?? now.toISOString() };
  board.updatedAt = now.toISOString();
  const won = hasBingo(board.covered);
  if (won && !board.wonAt) board.wonAt = now.toISOString();
  return { board, square, newlyWon: won && !previouslyWon, won, winningLine: bingoWinningLine(board.covered) };
}

export function resetPersonalBingoProgress(state: BingoStateV1, now = new Date()): void {
  const updatedAt = now.toISOString();
  for (const board of Object.values(state.personalBoards)) {
    board.covered = {};
    delete board.wonAt;
    board.updatedAt = updatedAt;
  }
}


/** Donor update-phrase: edit one outer phrase without resetting progress.
 * Reset is a separate action. Square is the internal 0-24 index. */
export function updateBingoTemplatePhrase(state: BingoStateV1, squareInput: number, phraseValue: unknown): string {
  const square = Math.trunc(Number(squareInput));
  const phrase = String(phraseValue ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
  if (!Number.isInteger(square) || square < 0 || square >= BINGO_CARD_SIZE || square === BINGO_CENTER_INDEX || phrase.length < 2) {
    throw new Error("Choose one of the 24 shared outer squares and a phrase.");
  }
  state.templatePhrases[square] = phrase;
  return phrase;
}

/** Donor roster validation: when a community roster is known, the source
 * streamer must be in it. An empty roster allows the claim, as in the donor. */
export function validateBingoClaimRoster(channelValue: unknown, roster: Iterable<unknown>): string {
  const channel = normalizeBingoClaimChannel(channelValue);
  if (!channel) throw new Error("A source streamer is required for the claim.");
  const known = new Set([...roster].map(normalizeBingoClaimChannel).filter(Boolean));
  if (known.size > 0 && !known.has(channel)) throw new Error("That streamer is not in the current community roster.");
  return channel;
}

/** Donor Bingo winning patterns: 5 rows, 5 columns, both diagonals. No
 * four-corners/blackout variant exists in the donor; do not invent one. */
export const BINGO_WINNING_LINES: readonly (readonly number[])[] = Object.freeze([
  [0, 1, 2, 3, 4], [5, 6, 7, 8, 9], [10, 11, 12, 13, 14], [15, 16, 17, 18, 19], [20, 21, 22, 23, 24],
  [0, 5, 10, 15, 20], [1, 6, 11, 16, 21], [2, 7, 12, 17, 22], [3, 8, 13, 18, 23], [4, 9, 14, 19, 24],
  [0, 6, 12, 18, 24], [4, 8, 12, 16, 20],
].map((line) => Object.freeze(line)));

/** First completed donor pattern (row, then column, then diagonal order), or null. */
export function bingoWinningLine(covered: Record<string, unknown>): readonly number[] | null {
  const claimed = new Set(Object.keys(covered || {}).map(Number).filter((square) => Number.isInteger(square) && square >= 0 && square < BINGO_CARD_SIZE));
  return BINGO_WINNING_LINES.find((line) => line.every((square) => claimed.has(square))) ?? null;
}

export function hasBingo(covered: Record<string, unknown>): boolean {
  return bingoWinningLine(covered) !== null;
}

/** Donor claim channel identity: trimmed, lowercased, leading # stripped. */
export function normalizeBingoClaimChannel(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/^#/, "");
}

export function bingoCardStats(stateInput: BingoStateV1) {
  const state = normalizeBingoState(stateInput);
  const boards = Object.values(state.personalBoards);
  return {
    total: BINGO_CARD_SIZE,
    sharedSquares: BINGO_SHARED_SQUARES,
    centerIndex: BINGO_CENTER_INDEX,
    centerMode: "personal" as const,
    players: boards.length,
    claims: boards.reduce((sum, board) => sum + Object.keys(board.covered).length, 0),
    completedCards: boards.filter((board) => Boolean(board.wonAt)).length,
  };
}

function cleanPlayerKey(value: string) {
  const clean = String(value ?? "").trim().toLowerCase();
  if (!clean || clean.length > 160 || /[\r\n\0]/.test(clean)) throw new Error("Bingo player key is invalid");
  return clean;
}

