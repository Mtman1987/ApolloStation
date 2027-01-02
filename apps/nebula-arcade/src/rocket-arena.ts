// Rocket Arena (parity ledger IMPROVE row): preserve match-local kill score
// and settle capped completion/win/milestone XP once per verified match.
// No per-kill canonical XP: kills only move match-local score, and canonical
// XP is computed once, at settlement, under a hard per-match cap. This
// replaces the donor road where every practice-drone or player kill posted
// 1 canonical XP under a fresh random idempotency id, uncapped and farmable.
//
// A "verified match" here means the match state lives in this server-side
// store: clients join, move, and shoot through it, and the store alone
// decides hits, kills, deaths, the winner, and the settlement. A client
// cannot claim a kill, a win, or an award amount. Practice matches (the
// donor solo drone road) are explicitly not verified and never settle.

export const ROCKET_ARENA_MATCH_SETTLED = "nebula.rocket-arena.match.settled.v1";

/** Frozen settlement policy. Crew-tunable in one place; cap is the hard bound. */
export const ROCKET_ARENA_SETTLEMENT_POLICY = Object.freeze({
  completionXp: 10,
  winXp: 25,
  milestones: Object.freeze([
    Object.freeze({ kills: 5, xp: 5 }),
    Object.freeze({ kills: 10, xp: 10 }),
  ]),
  /** Hard per-player, per-match canonical XP cap, whatever the score. */
  capXp: 40,
});

/** Donor PvP constants preserved: 100 hp, 25 damage per confirmed hit. */
export const ROCKET_ARENA_PLAYER_HP = 100;
export const ROCKET_ARENA_SHOT_DAMAGE = 25;
/** Donor arena field and client hit radius, now enforced server-side. */
export const ROCKET_ARENA_FIELD = Object.freeze({ width: 800, height: 600 });
export const ROCKET_ARENA_HIT_RADIUS = 58;
/** Donor state sync cadence, now also the minimum time between shots. */
export const ROCKET_ARENA_SHOT_COOLDOWN_MS = 250;
export const ROCKET_ARENA_MAX_PLAYERS = 8;
export const ROCKET_ARENA_MAX_KILL_TARGET = 25;

export type RocketArenaMatchStatus = "lobby" | "live" | "finished" | "settled";

export interface RocketArenaPlayerV1 {
  userId: string;
  displayName: string;
  x: number;
  y: number;
  angle: number;
  hp: number;
  kills: number;
  deaths: number;
  lastShotAtMs: number | null;
}

export interface RocketArenaAwardV1 {
  userId: string;
  xp: number;
  completionXp: number;
  winXp: number;
  milestoneXp: number;
  capped: boolean;
  idempotencyKey: string;
}

export interface RocketArenaSettlementV1 {
  tenantId: string;
  matchId: string;
  winnerUserId: string | null;
  settledAt: string;
  awards: RocketArenaAwardV1[];
}

export interface RocketArenaMatchV1 {
  tenantId: string;
  matchId: string;
  hostUserId: string;
  practice: boolean;
  killTarget: number;
  status: RocketArenaMatchStatus;
  players: RocketArenaPlayerV1[];
  winnerUserId: string | null;
  createdAt: string;
  finishedAt: string | null;
  settlement: RocketArenaSettlementV1 | null;
}

export interface RocketArenaLeaderboardRowV1 {
  userId: string;
  displayName: string;
  matches: number;
  wins: number;
  kills: number;
  deaths: number;
  settledXp: number;
}

export class RocketArenaError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RocketArenaError";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new RocketArenaError(code, message);
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) {
    fail("invalid-argument", `${field} must be a non-empty string of at most 128 characters`);
  }
  return value.trim();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function settlementKey(tenantId: string, matchId: string, userId: string): string {
  return `rocket-arena:${tenantId}:${matchId}:${userId}`.slice(0, 200);
}

/** Pure capped settlement arithmetic for one player's match-local score. */
export function rocketArenaAwardForScore(input: {
  tenantId: string;
  matchId: string;
  userId: string;
  kills: number;
  won: boolean;
}): RocketArenaAwardV1 {
  const policy = ROCKET_ARENA_SETTLEMENT_POLICY;
  const completionXp = policy.completionXp;
  const winXp = input.won ? policy.winXp : 0;
  const milestoneXp = policy.milestones
    .filter((milestone) => input.kills >= milestone.kills)
    .reduce((total, milestone) => total + milestone.xp, 0);
  const uncapped = completionXp + winXp + milestoneXp;
  const xp = Math.min(policy.capXp, uncapped);
  return {
    userId: input.userId,
    xp,
    completionXp,
    winXp,
    milestoneXp,
    capped: xp < uncapped,
    idempotencyKey: settlementKey(input.tenantId, input.matchId, input.userId),
  };
}

export class RocketArenaStore {
  private readonly matches = new Map<string, RocketArenaMatchV1>();

  private key(tenantId: string, matchId: string): string {
    return `${tenantId}\n${matchId}`;
  }

  createMatch(input: {
    tenantId: string;
    matchId: string;
    hostUserId: string;
    hostDisplayName?: string;
    killTarget?: number;
    practice?: boolean;
    now?: Date;
  }): RocketArenaMatchV1 {
    const tenantId = requireId(input.tenantId, "tenantId");
    const matchId = requireId(input.matchId, "matchId");
    const hostUserId = requireId(input.hostUserId, "hostUserId");
    const killTarget = input.killTarget ?? 10;
    if (!Number.isInteger(killTarget) || killTarget < 1 || killTarget > ROCKET_ARENA_MAX_KILL_TARGET) {
      fail("invalid-argument", `killTarget must be an integer from 1 to ${ROCKET_ARENA_MAX_KILL_TARGET}`);
    }
    if (this.matches.has(this.key(tenantId, matchId))) {
      fail("match-exists", `Rocket Arena match ${matchId} already exists in this tenant`);
    }
    const match: RocketArenaMatchV1 = {
      tenantId,
      matchId,
      hostUserId,
      practice: input.practice === true,
      killTarget,
      status: "lobby",
      players: [this.newPlayer(hostUserId, input.hostDisplayName, 0)],
      winnerUserId: null,
      createdAt: (input.now ?? new Date()).toISOString(),
      finishedAt: null,
      settlement: null,
    };
    this.matches.set(this.key(tenantId, matchId), match);
    return structuredClone(match);
  }

  private newPlayer(userId: string, displayName: string | undefined, seat: number): RocketArenaPlayerV1 {
    return {
      userId,
      displayName: (displayName?.trim() || userId).slice(0, 80),
      x: 100 + seat * 90,
      y: 300,
      angle: 0,
      hp: ROCKET_ARENA_PLAYER_HP,
      kills: 0,
      deaths: 0,
      lastShotAtMs: null,
    };
  }

  private requireMatch(tenantId: string, matchId: string): RocketArenaMatchV1 {
    const match = this.matches.get(this.key(requireId(tenantId, "tenantId"), requireId(matchId, "matchId")));
    if (!match) fail("match-not-found", `Rocket Arena match ${matchId} was not found in this tenant`);
    return match;
  }

  getMatch(tenantId: string, matchId: string): RocketArenaMatchV1 {
    return structuredClone(this.requireMatch(tenantId, matchId));
  }

  joinMatch(tenantId: string, matchId: string, userId: string, displayName?: string): RocketArenaMatchV1 {
    const match = this.requireMatch(tenantId, matchId);
    const id = requireId(userId, "userId");
    if (match.status === "finished" || match.status === "settled") {
      fail("match-finished", "Cannot join a finished Rocket Arena match");
    }
    if (match.players.some((player) => player.userId === id)) {
      return structuredClone(match);
    }
    if (match.players.length >= ROCKET_ARENA_MAX_PLAYERS) {
      fail("match-full", `Rocket Arena match is full at ${ROCKET_ARENA_MAX_PLAYERS} players`);
    }
    match.players.push(this.newPlayer(id, displayName, match.players.length));
    return structuredClone(match);
  }

  startMatch(tenantId: string, matchId: string, requestedByUserId: string): RocketArenaMatchV1 {
    const match = this.requireMatch(tenantId, matchId);
    if (requireId(requestedByUserId, "requestedByUserId") !== match.hostUserId) {
      fail("not-host", "Only the match host can start a Rocket Arena match");
    }
    if (match.status !== "lobby") fail("match-not-in-lobby", "Rocket Arena match is not in the lobby");
    if (!match.practice && match.players.length < 2) {
      fail("not-enough-players", "A verified Rocket Arena match needs at least two players; solo play is practice and never settles");
    }
    match.status = "live";
    return structuredClone(match);
  }

  updatePosition(
    tenantId: string,
    matchId: string,
    userId: string,
    position: { x: number; y: number; angle: number },
  ): RocketArenaMatchV1 {
    const match = this.requireMatch(tenantId, matchId);
    const player = this.requirePlayer(match, userId);
    if (![position.x, position.y, position.angle].every((value) => Number.isFinite(value))) {
      fail("invalid-argument", "position x, y, and angle must be finite numbers");
    }
    player.x = clamp(position.x, 0, ROCKET_ARENA_FIELD.width);
    player.y = clamp(position.y, 0, ROCKET_ARENA_FIELD.height);
    player.angle = position.angle;
    return structuredClone(match);
  }

  private requirePlayer(match: RocketArenaMatchV1, userId: string): RocketArenaPlayerV1 {
    const id = requireId(userId, "userId");
    const player = match.players.find((candidate) => candidate.userId === id);
    if (!player) fail("not-a-player", `User ${id} is not a player in this Rocket Arena match`);
    return player;
  }

  /**
   * One server-decided shot. The aim point must land within the donor hit
   * radius of the target's server-side position; damage, kills, deaths,
   * respawn, and match end are decided here, never claimed by the client.
   * A kill moves match-local score only and awards no canonical XP.
   */
  shoot(
    tenantId: string,
    matchId: string,
    shooterUserId: string,
    targetUserId: string,
    aim: { x: number; y: number },
    nowMs: number = Date.now(),
  ): { hit: boolean; damage: number; killed: boolean; targetHp: number; match: RocketArenaMatchV1 } {
    const match = this.requireMatch(tenantId, matchId);
    if (match.status !== "live") fail("match-not-live", "Rocket Arena match is not live");
    const shooter = this.requirePlayer(match, shooterUserId);
    const target = this.requirePlayer(match, targetUserId);
    if (shooter.userId === target.userId) fail("invalid-target", "A player cannot shoot themselves");
    if (!Number.isFinite(aim.x) || !Number.isFinite(aim.y)) {
      fail("invalid-argument", "aim x and y must be finite numbers");
    }
    if (shooter.lastShotAtMs !== null && nowMs - shooter.lastShotAtMs < ROCKET_ARENA_SHOT_COOLDOWN_MS) {
      fail("shot-cooldown", "Shot refused: weapon is still cycling");
    }
    shooter.lastShotAtMs = nowMs;
    const distance = Math.hypot(target.x - aim.x, target.y - aim.y);
    if (distance > ROCKET_ARENA_HIT_RADIUS) {
      return { hit: false, damage: 0, killed: false, targetHp: target.hp, match: structuredClone(match) };
    }
    target.hp = Math.max(0, target.hp - ROCKET_ARENA_SHOT_DAMAGE);
    let killed = false;
    if (target.hp <= 0) {
      killed = true;
      shooter.kills += 1;
      target.deaths += 1;
      target.hp = ROCKET_ARENA_PLAYER_HP;
      target.x = ROCKET_ARENA_FIELD.width - target.x;
      target.y = ROCKET_ARENA_FIELD.height - target.y;
      if (shooter.kills >= match.killTarget) {
        this.finish(match, shooter.userId, new Date(nowMs));
      }
    }
    return { hit: true, damage: ROCKET_ARENA_SHOT_DAMAGE, killed, targetHp: target.hp, match: structuredClone(match) };
  }

  private finish(match: RocketArenaMatchV1, winnerUserId: string | null, now: Date): void {
    match.status = "finished";
    match.winnerUserId = winnerUserId;
    match.finishedAt = now.toISOString();
  }

  /** Host ends a live match early; highest kills wins, a tie has no winner. */
  endMatch(tenantId: string, matchId: string, requestedByUserId: string, now: Date = new Date()): RocketArenaMatchV1 {
    const match = this.requireMatch(tenantId, matchId);
    if (requireId(requestedByUserId, "requestedByUserId") !== match.hostUserId) {
      fail("not-host", "Only the match host can end a Rocket Arena match");
    }
    if (match.status !== "live") fail("match-not-live", "Rocket Arena match is not live");
    const best = Math.max(...match.players.map((player) => player.kills));
    const leaders = match.players.filter((player) => player.kills === best);
    this.finish(match, best > 0 && leaders.length === 1 ? leaders[0]!.userId : null, now);
    return structuredClone(match);
  }

  /**
   * Settle a finished verified match exactly once. Re-settling returns the
   * recorded settlement as a duplicate and computes no new awards, so a
   * retry can never pay twice. Practice matches never settle.
   */
  settleMatch(
    tenantId: string,
    matchId: string,
    now: Date = new Date(),
  ): { duplicate: boolean; settlement: RocketArenaSettlementV1 } {
    const match = this.requireMatch(tenantId, matchId);
    if (match.settlement) {
      return { duplicate: true, settlement: structuredClone(match.settlement) };
    }
    if (match.practice) {
      fail("practice-match", "Practice Rocket Arena matches are not verified and never settle canonical XP");
    }
    if (match.status !== "finished") {
      fail("match-not-finished", "Rocket Arena match must finish before it can settle");
    }
    const settlement: RocketArenaSettlementV1 = {
      tenantId: match.tenantId,
      matchId: match.matchId,
      winnerUserId: match.winnerUserId,
      settledAt: now.toISOString(),
      awards: match.players.map((player) =>
        rocketArenaAwardForScore({
          tenantId: match.tenantId,
          matchId: match.matchId,
          userId: player.userId,
          kills: player.kills,
          won: match.winnerUserId === player.userId,
        }),
      ),
    };
    match.settlement = settlement;
    match.status = "settled";
    return { duplicate: false, settlement: structuredClone(settlement) };
  }

  /** Leaderboard over settled matches only, in one tenant. */
  leaderboard(tenantId: string, limit = 20): RocketArenaLeaderboardRowV1[] {
    const tenant = requireId(tenantId, "tenantId");
    const rows = new Map<string, RocketArenaLeaderboardRowV1>();
    for (const match of this.matches.values()) {
      if (match.tenantId !== tenant || !match.settlement) continue;
      for (const player of match.players) {
        const row = rows.get(player.userId) ?? {
          userId: player.userId,
          displayName: player.displayName,
          matches: 0,
          wins: 0,
          kills: 0,
          deaths: 0,
          settledXp: 0,
        };
        row.displayName = player.displayName;
        row.matches += 1;
        row.wins += match.winnerUserId === player.userId ? 1 : 0;
        row.kills += player.kills;
        row.deaths += player.deaths;
        row.settledXp += match.settlement.awards.find((award) => award.userId === player.userId)?.xp ?? 0;
        rows.set(player.userId, row);
      }
    }
    return [...rows.values()]
      .sort((a, b) => b.wins - a.wins || b.kills - a.kills || a.deaths - b.deaths || a.userId.localeCompare(b.userId))
      .slice(0, clamp(Math.trunc(limit) || 20, 1, 100));
  }

  /** Serializable snapshot so a durable caller can persist and restore state. */
  snapshot(): { schemaVersion: 1; matches: RocketArenaMatchV1[] } {
    return { schemaVersion: 1, matches: structuredClone([...this.matches.values()]) };
  }

  static restore(snapshot: { schemaVersion: 1; matches: RocketArenaMatchV1[] }): RocketArenaStore {
    if (!snapshot || snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.matches)) {
      fail("invalid-snapshot", "Rocket Arena snapshot must be schemaVersion 1 with a matches array");
    }
    const store = new RocketArenaStore();
    for (const match of snapshot.matches) {
      requireId(match?.tenantId, "tenantId");
      requireId(match?.matchId, "matchId");
      if (!Array.isArray(match.players) || match.players.length === 0) {
        fail("invalid-snapshot", "Rocket Arena snapshot match has no players");
      }
      const key = store.key(match.tenantId, match.matchId);
      if (store.matches.has(key)) fail("invalid-snapshot", "Rocket Arena snapshot repeats a match");
      store.matches.set(key, structuredClone(match));
    }
    return store;
  }
}

export interface RocketArenaSettlementClient {
  publishEvent(
    tenantId: string,
    type: string,
    payload: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<unknown>;
  awardXp(
    tenantId: string,
    userId: string,
    delta: number,
    reason: string,
    idempotencyKey: string,
  ): Promise<unknown>;
}

/**
 * Apply a settlement through the canonical roads: one settled event and one
 * XP award per player, each under its deterministic idempotency key, so
 * replaying the whole application is safe. Badges/cosmetics are not awarded
 * here; no such canonical road exists in Apollo today.
 */
export async function applyRocketArenaSettlement(
  client: RocketArenaSettlementClient,
  settlement: RocketArenaSettlementV1,
): Promise<{ awardsApplied: number }> {
  await client.publishEvent(
    settlement.tenantId,
    ROCKET_ARENA_MATCH_SETTLED,
    {
      schemaVersion: 1,
      matchId: settlement.matchId,
      winnerUserId: settlement.winnerUserId,
      settledAt: settlement.settledAt,
      awards: settlement.awards.map((award) => ({ userId: award.userId, xp: award.xp })),
    },
    `rocket-arena:${settlement.tenantId}:${settlement.matchId}:settled`.slice(0, 200),
  );
  for (const award of settlement.awards) {
    if (award.xp <= 0) continue;
    await client.awardXp(
      settlement.tenantId,
      award.userId,
      award.xp,
      "nebula-rocket-arena-match-settlement",
      award.idempotencyKey,
    );
  }
  return { awardsApplied: settlement.awards.filter((award) => award.xp > 0).length };
}
