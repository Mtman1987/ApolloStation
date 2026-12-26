import type { HearMeOutPrincipalV1, HearMeOutRoomV1, SqliteHearMeOutRoomMediaRuntime } from "./room-media-core.js";

// The crew table: one permanent, private HearMeOut room whose only members
// are MT and the three crew Muse seats (Athena, Stella, Hermes), each seat
// acting under its own SPMT service identity. The room is the crew's single
// shared record: one transcript, server-stamped seats and times, relays
// shown as relays, and disputes carried as mediation packets (the packet
// store itself lives with the room console store in web-server-v3.ts).
//
// A seat is an identity, not a claim. Each seat holds exactly one service
// credential, and the seat a caller speaks as is derived from the validated
// credential — a seat cannot stamp another seat's name on anything.

export const CREW_TABLE_ROOM_ID = "system-crew-table";
export const CREW_TABLE_ROOM_NAME = "Crew Table";

export const CREW_SEAT_IDS = ["athena", "stella", "hermes"] as const;
export type CrewSeatId = (typeof CREW_SEAT_IDS)[number];
export type CrewTableSeat = "mt" | CrewSeatId;

/** Every seat at the table, MT first. */
export const CREW_TABLE_SEATS: readonly CrewTableSeat[] = ["mt", ...CREW_SEAT_IDS];

const CREW_SEAT_DISPLAY_NAMES: Record<CrewSeatId, string> = {
  athena: "Athena",
  stella: "Stella",
  hermes: "Hermes",
};

export function isCrewSeatId(value: unknown): value is CrewSeatId {
  return value === "athena" || value === "stella" || value === "hermes";
}

export function crewSeatDisplayName(seat: CrewSeatId): string {
  return CREW_SEAT_DISPLAY_NAMES[seat];
}

/**
 * The crew seat bound to an SPMT service identity, or undefined when the
 * identity is not one of the three crew seats. The service identity's actor
 * identifier IS the seat identifier, so one credential binds exactly one
 * seat and no other seat can be reached through it.
 */
export function crewSeatForServiceId(actorId: unknown): CrewSeatId | undefined {
  return isCrewSeatId(actorId) ? actorId : undefined;
}

/** The HearMeOut principal a crew seat acts as, built from its seat alone. */
export function crewServicePrincipal(tenantId: string, seat: CrewSeatId): HearMeOutPrincipalV1 {
  return { tenantId, userId: `service:${seat}`, displayName: CREW_SEAT_DISPLAY_NAMES[seat], roles: ["member"] };
}

/**
 * The seat a principal speaks as at the crew table, derived only from the
 * authenticated principal: a crew service identity speaks as its own seat;
 * any other principal is the room's human owner, MT. Nothing a caller puts
 * in a request body can change this answer.
 */
export function crewSeatForPrincipal(principal: HearMeOutPrincipalV1): CrewTableSeat {
  if (principal.userId.startsWith("service:")) {
    const seat = crewSeatForServiceId(principal.userId.slice("service:".length));
    if (seat) return seat;
  }
  return "mt";
}

/**
 * Provision the crew table room exactly once, and verify it on every later
 * call. Idempotent: running it any number of times yields exactly one room
 * and exactly one seat set — MT as owner, and the three crew service
 * identities admitted by invitation, each with its admission recorded in
 * hmo_room_admissions. No password is ever set; membership records are the
 * only road in.
 *
 * Provisioning runs under MT's owner principal (an SPMT admin), because
 * creating a system room requires an admin and the room's owner must be MT
 * himself. The seats' service identities must already exist; this function
 * mints no credentials.
 */
export function ensureCrewTableRoom(
  runtime: SqliteHearMeOutRoomMediaRuntime,
  ownerPrincipal: HearMeOutPrincipalV1,
  now?: string,
): HearMeOutRoomV1 {
  if (!ownerPrincipal?.tenantId || !ownerPrincipal?.userId || !ownerPrincipal.roles?.includes("admin")) {
    throw new Error("Crew Table provisioning requires an SPMT admin principal");
  }
  let room = runtime.getRoom(ownerPrincipal.tenantId, CREW_TABLE_ROOM_ID, now);
  if (!room) {
    room = runtime.createRoom(ownerPrincipal, {
      roomId: CREW_TABLE_ROOM_ID,
      name: CREW_TABLE_ROOM_NAME,
      privacy: "private",
      systemRoom: true,
      operationId: "crew-table:ensure:v1",
      ...(now ? { now } : {}),
    });
  }
  if (!room.systemRoom || room.privacy !== "private") {
    throw new Error("Crew Table must be a permanent private room");
  }
  const memberIds = new Set(
    runtime.listMembers(ownerPrincipal.tenantId, CREW_TABLE_ROOM_ID, now).map((member) => member.userId),
  );
  for (const seat of CREW_SEAT_IDS) {
    const seatPrincipal = crewServicePrincipal(ownerPrincipal.tenantId, seat);
    if (memberIds.has(seatPrincipal.userId)) continue;
    const operationId = `crew-table:${seat}:${room.instanceId ?? "v1"}`;
    runtime.inviteToRoom(ownerPrincipal, {
      roomId: CREW_TABLE_ROOM_ID,
      inviteeUserId: seatPrincipal.userId,
      operationId: `invite:${operationId}`,
      ...(now ? { now } : {}),
    });
    runtime.joinRoom(seatPrincipal, CREW_TABLE_ROOM_ID, `join:${operationId}`, now);
  }
  return runtime.getRoom(ownerPrincipal.tenantId, CREW_TABLE_ROOM_ID, now) ?? room;
}
