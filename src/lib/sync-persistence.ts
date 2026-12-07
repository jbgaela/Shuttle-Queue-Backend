import { isDeepStrictEqual } from "node:util";
import {
  mergeSyncSnapshots,
  mergeSyncMetadata,
  reviewSessionResetSnapshots,
  reviewSyncSnapshots,
  seedSyncMetadata,
  stampSnapshotChanges,
  skillWeight,
  validateScores,
  type CloudSnapshotV2,
  type SkillLevel,
  type SyncMetadata,
  type SyncChoices,
  type SessionResetMarker,
} from "@shuttle-queue/domain";
import { conflict } from "./errors.js";
import { normalizeName } from "./normalize.js";
import { publicRankingSnapshotFromCloudSnapshot } from "./public-rankings.js";

type SyncDatabase = any;
const DEFAULT_LATE_ARRIVAL_GRACE_MINUTES = 10;

export function protectSessionScoring(incoming: CloudSnapshotV2, current: CloudSnapshotV2) {
  const sameSession = incoming.workspace.startedAt === current.workspace.startedAt;
  if (
    sameSession &&
    incoming.workspace.scoringTarget == null &&
    current.workspace.scoringTarget != null
  )
    incoming.workspace.scoringTarget = current.workspace.scoringTarget;
  const target = incoming.workspace.scoringTarget;
  if (
    sameSession &&
    current.matches.length &&
    target !== current.workspace.scoringTarget &&
    !(target == null && current.workspace.scoringTarget == null)
  )
    throw conflict(
      "SCORING_LOCKED",
      "Scoring was locked by a match on another device. Review the session changes and keep its original scoring. Pending work is preserved.",
    );
  const existing = new Map(sameSession ? current.matches.map((match) => [match.id, match]) : []);
  for (const match of incoming.matches) {
    const saved = existing.get(match.id);
    if (saved) {
      if (
        ["pointsToWin", "winBy", "scoreCap", "bestOf"].some(
          (field) => match[field as "pointsToWin"] !== saved[field as "pointsToWin"],
        )
      )
        throw conflict(
          "SYNC_SCORING_CONFLICT",
          "An existing match must keep its saved scoring rules. Review the match changes before syncing. Pending work is preserved.",
        );
      continue;
    }
    if (target == null && (!sameSession || !current.matches.length))
      throw conflict(
        "SCORING_SETUP_REQUIRED",
        "Choose scoring before syncing new matches. Pending work is preserved.",
      );
    if (
      target != null &&
      (match.pointsToWin !== target ||
        match.winBy !== 1 ||
        (match.scoreCap ?? match.pointsToWin) !== target ||
        match.bestOf !== 1)
    )
      throw conflict(
        "SYNC_SCORING_CONFLICT",
        "A new match uses a different scoring target. Review the session and match changes before syncing. Pending work is preserved.",
      );
  }
}

export function publicRankingRowsFromSnapshot(snapshot: CloudSnapshotV2) {
  return publicRankingSnapshotFromCloudSnapshot(snapshot, snapshot.queueMasterId, new Date())
    .rankings;
}

async function finalizePublicRankingFromSnapshot(
  tx: SyncDatabase,
  queueMasterId: string,
  sessionStartedAt: string,
  sessionEndedAt: Date,
  snapshot: CloudSnapshotV2,
) {
  if (!tx.publicRankingPublication?.findFirst) return;
  const publication = await tx.publicRankingPublication.findFirst({
    where: { queueMasterId, sessionStartedAt: new Date(sessionStartedAt) },
  });
  if (!publication || publication.finalizedAt) return;
  await tx.publicRankingPublication.update({
    where: { id: publication.id },
    data: {
      sessionEndedAt,
      finalizedAt: sessionEndedAt,
      finalSnapshot: publicRankingSnapshotFromCloudSnapshot(
        snapshot,
        publication.id,
        sessionEndedAt,
      ),
      version: { increment: 1 },
    },
  });
  await tx.auditLog.create({
    data: {
      queueMasterId,
      action: "PUBLIC_RANKINGS_FINALIZED",
      entityType: "PUBLIC_RANKING",
      entityId: publication.id,
      reason: "Public rankings finalized during offline synchronization",
      beforeJson: { sessionStartedAt },
      afterJson: { sessionEndedAt: sessionEndedAt.toISOString() },
      requestId: `offline:sync:${sessionEndedAt.getTime()}`,
    },
  });
}

async function refreshFinalizedPublicRankingFromSnapshot(
  tx: SyncDatabase,
  queueMasterId: string,
  sessionStartedAt: string,
  snapshot: CloudSnapshotV2,
) {
  if (!tx.publicRankingPublication?.findFirst || !snapshot.workspace.endedAt) return;
  const publication = await tx.publicRankingPublication.findFirst({
    where: {
      queueMasterId,
      sessionStartedAt: new Date(sessionStartedAt),
      finalizedAt: { not: null },
    },
  });
  if (!publication) return;
  await tx.publicRankingPublication.update({
    where: { id: publication.id },
    data: {
      finalSnapshot: publicRankingSnapshotFromCloudSnapshot(
        snapshot,
        publication.id,
        publication.finalizedAt,
      ),
      version: { increment: 1 },
    },
  });
  await tx.auditLog.create({
    data: {
      queueMasterId,
      action: "PUBLIC_RANKINGS_UPDATED",
      entityType: "PUBLIC_RANKING",
      entityId: publication.id,
      reason: "Finalized public rankings refreshed after offline match correction",
      beforeJson: { finalizedAt: publication.finalizedAt.toISOString() },
      afterJson: { finalizedAt: publication.finalizedAt.toISOString() },
      requestId: `offline:sync:refresh:${Date.now()}`,
    },
  });
}

export type SyncUpload = {
  schemaVersion: 2 | 3;
  deviceId: string;
  operationId: string;
  baseCloudRevision: number;
  force: boolean;
  snapshot: CloudSnapshotV2;
  sessionReset?: SessionResetMarker;
  metadata?: SyncMetadata;
  baseSnapshot?: CloudSnapshotV2;
  resolutions?: SyncChoices;
  reviewedCloudRevision?: number;
  auditEvents: Array<Record<string, unknown>>;
};

export type ScoreRecovery = {
  matchId: string;
  localMatch: CloudSnapshotV2["matches"][number];
  cloudMatch: CloudSnapshotV2["matches"][number];
};

export const queueActivityFingerprint = (snapshot: CloudSnapshotV2) => {
  const normalize = (value: any, ignored: string[] = []): any => {
    if (Array.isArray(value))
      return value
        .map((item) => normalize(item))
        .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.keys(value)
          .filter((key) => !ignored.includes(key))
          .sort()
          .map((key) => [key, normalize(value[key])]),
      );
    return value;
  };
  const strip = (value: Record<string, any>, ignored: string[]) => normalize(value, ignored);
  return JSON.stringify(
    normalize({
      queuePlayers: snapshot.queuePlayers.map((row) =>
        strip(row as any, [
          "version",
          "createdAt",
          "updatedAt",
          "matchesPlayed",
          "wins",
          "losses",
          "pointsFor",
          "pointsAgainst",
          "lastMatchEndedAt",
          "amountDueMinor",
          "skillWeight",
        ]),
      ),
      courts: snapshot.courts.map((row) =>
        strip(row as any, ["version", "createdAt", "updatedAt"]),
      ),
      matches: snapshot.matches.map((row) =>
        strip(row as any, ["version", "createdAt", "updatedAt"]),
      ),
      workspace: strip(snapshot.workspace as any, ["version", "createdAt", "updatedAt"]),
      sessionRules: snapshot.settings
        ? {
            minimumRestMinutes: snapshot.settings.minimumRestMinutes,
            lateArrivalGraceMinutes: snapshot.settings.lateArrivalGraceMinutes,
            defaultLateArrivalCutoffTime: snapshot.settings.defaultLateArrivalCutoffTime,
          }
        : null,
      feeConfig: snapshot.feeConfig
        ? strip(snapshot.feeConfig as any, ["version", "createdAt", "updatedAt"])
        : null,
      synergyTeams: snapshot.synergyTeams?.map((row) =>
        strip(row as any, ["version", "createdAt", "updatedAt"]),
      ),
    }),
  );
};

function inactivityScoreRecovery(
  workspace: CloudSnapshotV2["workspace"],
  local: CloudSnapshotV2["matches"][number] | undefined,
  cloud: CloudSnapshotV2["matches"][number] | undefined,
  sameSession = true,
) {
  if (!local || local.status !== "COMPLETED")
    return {
      available: false,
      reason: "This device has no completed offline score for this match.",
    };
  const revision = local.scoreRevisions.find((item) => item.id === local.currentRevisionId);
  if (!local.completedAt || !revision?.games.length)
    return {
      available: false,
      reason: "This device has no complete game scores saved for this match.",
    };
  if (
    revision.matchId !== local.id ||
    revision.games.some((game) => game.scoreRevisionId !== revision.id)
  )
    return { available: false, reason: "The saved score does not belong to this match." };
  let validated: ReturnType<typeof validateScores>;
  try {
    validated = validateScores(
      [...revision.games]
        .sort((left, right) => left.gameNumber - right.gameNumber)
        .map(({ teamAScore, teamBScore }) => ({ teamAScore, teamBScore })),
      {
        pointsToWin: local.pointsToWin,
        winBy: local.winBy,
        scoreCap: local.scoreCap,
        bestOf: local.bestOf,
      },
    );
  } catch {
    return { available: false, reason: "The saved scores do not form a complete match result." };
  }
  const winner =
    validated.filter((game) => game.winnerTeam === "A").length > validated.length / 2 ? "A" : "B";
  if (winner !== revision.winnerTeam)
    return { available: false, reason: "The saved result does not match its game scores." };
  if (!cloud)
    return {
      available: false,
      reason: "The match exists only on this device and has no server match to recover.",
    };
  if (!sameSession)
    return {
      available: false,
      reason: "The queue was reset, so this score belongs to a different session.",
    };
  if (
    !workspace.endedAt ||
    cloud.status !== "CANCELLED" ||
    cloud.cancellationReason !== "Session ended after inactivity"
  )
    return {
      available: false,
      reason: "The server did not cancel this match when it automatically ended the session.",
    };
  if (
    local.participants.length !== cloud.participants.length ||
    local.participants.some((participant) => {
      const saved = cloud.participants.find((item) => item.id === participant.id);
      return (
        !saved ||
        saved.queuePlayerId !== participant.queuePlayerId ||
        saved.team !== participant.team ||
        saved.teamSlot !== participant.teamSlot
      );
    })
  )
    return {
      available: false,
      reason: "The match lineup changed, so this offline score cannot be applied safely.",
    };
  if (
    local.pointsToWin !== cloud.pointsToWin ||
    local.winBy !== cloud.winBy ||
    local.scoreCap !== cloud.scoreCap ||
    local.bestOf !== cloud.bestOf
  )
    return {
      available: false,
      reason: "The saved scoring rules changed, so this offline score cannot be applied safely.",
    };
  return { available: true, reason: "Recover this completed score into the ended session." };
}

export async function markQueueActivity(
  tx: SyncDatabase,
  before: CloudSnapshotV2,
  after: CloudSnapshotV2,
) {
  if (typeof tx.queueWorkspace?.updateMany !== "function") return;
  if (after.workspace.endedAt) return;
  const sessionReset = before.workspace.startedAt !== after.workspace.startedAt;
  if (
    !sessionReset &&
    (before.workspace.endedAt ||
      queueActivityFingerprint(before) === queueActivityFingerprint(after))
  )
    return;
  const workspace = await tx.queueWorkspace.findUnique({
    where: { queueMasterId: before.queueMasterId },
  });
  if (
    !workspace ||
    workspace.endedAt ||
    workspace.startedAt.getTime() !== new Date(after.workspace.startedAt).getTime()
  )
    return;
  const activityClaim = await tx.queueWorkspace.updateMany({
    where: {
      queueMasterId: before.queueMasterId,
      startedAt: workspace.startedAt,
      version: workspace.version,
    },
    data: { lastQueueActivityAt: new Date() },
  });
  if (activityClaim.count !== 1)
    throw conflict("SESSION_CHANGED", "The queue changed before its activity could be recorded.");
}

const duplicateValues = (values: string[]) => {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    else seen.add(value);
  }
  return [...duplicates];
};
const assertUnique = (values: string[], entity: string, field: string) => {
  const duplicates = duplicateValues(values);
  if (duplicates.length)
    throw conflict("SYNC_SNAPSHOT_CONFLICT", "The offline snapshot contains duplicate records.", {
      entity,
      field,
      values: duplicates,
    });
};

export function validateSyncSnapshot(snapshot: CloudSnapshotV2) {
  assertUnique(
    snapshot.players.map((player) => player.id),
    "players",
    "id",
  );
  assertUnique(
    snapshot.players.map((player) => normalizeName(player.displayName)),
    "players",
    "normalizedName",
  );
  assertUnique(
    snapshot.queuePlayers.map((player) => player.id),
    "queuePlayers",
    "id",
  );
  assertUnique(
    snapshot.queuePlayers.map((player) => player.playerId),
    "queuePlayers",
    "playerId",
  );
  assertUnique(
    snapshot.courts.map((court) => court.id),
    "courts",
    "id",
  );
  assertUnique(
    snapshot.courts.map((court) => normalizeName(court.name)),
    "courts",
    "normalizedName",
  );
  assertUnique(
    snapshot.matches.map((match) => match.id),
    "matches",
    "id",
  );
  assertUnique(
    snapshot.payments.map((payment) => payment.id),
    "payments",
    "id",
  );
  assertUnique(
    snapshot.audits.map((audit) => audit.id),
    "audits",
    "id",
  );
  assertUnique(
    (snapshot.synergyTeams ?? []).map((team) => String((team as any)?.id ?? "")),
    "synergyTeams",
    "id",
  );
  assertUnique(
    snapshot.matches.flatMap((match) => match.participants.map((participant) => participant.id)),
    "matchParticipants",
    "id",
  );
  assertUnique(
    snapshot.matches.flatMap((match) => match.scoreRevisions.map((revision) => revision.id)),
    "scoreRevisions",
    "id",
  );
  assertUnique(
    snapshot.matches.flatMap((match) =>
      match.scoreRevisions.flatMap((revision) => revision.games.map((game) => game.id)),
    ),
    "matchGames",
    "id",
  );

  const playerIds = new Set(snapshot.players.map((player) => player.id));
  const queuePlayerIds = new Set(snapshot.queuePlayers.map((player) => player.id));
  const matchIds = new Set(snapshot.matches.map((match) => match.id));
  const courtIds = new Set(snapshot.courts.map((court) => court.id));
  const revisionIds = new Set(
    snapshot.matches.flatMap((match) => match.scoreRevisions.map((revision) => revision.id)),
  );
  const paymentIds = new Set(snapshot.payments.map((payment) => payment.id));
  const synergyMembers = new Set<string>();
  for (const team of snapshot.synergyTeams ?? []) {
    const memberIds = (team as any)?.queuePlayerIds;
    if (
      !Array.isArray(memberIds) ||
      memberIds.length !== 2 ||
      memberIds.some((id: unknown) => typeof id !== "string") ||
      memberIds[0] === memberIds[1] ||
      memberIds.some((id: string) => !queuePlayerIds.has(id)) ||
      memberIds.some((id: string) => synergyMembers.has(id))
    )
      throw conflict(
        "SYNC_SNAPSHOT_CONFLICT",
        "The offline snapshot contains an invalid Synergy Team reference.",
      );
    memberIds.forEach((id: string) => synergyMembers.add(id));
  }
  if (snapshot.queuePlayers.some((player) => !playerIds.has(player.playerId)))
    throw conflict("SYNC_SNAPSHOT_CONFLICT", "The offline snapshot references a missing player.");
  if (snapshot.payments.some((payment) => !queuePlayerIds.has(payment.queuePlayerId)))
    throw conflict(
      "SYNC_SNAPSHOT_CONFLICT",
      "The offline snapshot references a missing queue player.",
    );
  if (
    snapshot.matches.some(
      (match) =>
        match.courtId !== null && match.courtId !== undefined && !courtIds.has(match.courtId),
    )
  )
    throw conflict("SYNC_SNAPSHOT_CONFLICT", "The offline snapshot references a missing court.");
  if (
    snapshot.queuePlayers.some(
      (player) =>
        player.currentMatchId !== null &&
        player.currentMatchId !== undefined &&
        !matchIds.has(player.currentMatchId),
    )
  )
    throw conflict(
      "SYNC_SNAPSHOT_CONFLICT",
      "The offline snapshot references a missing current match.",
    );
  if (
    snapshot.courts.some(
      (court) =>
        court.currentMatchId !== null &&
        court.currentMatchId !== undefined &&
        !matchIds.has(court.currentMatchId),
    )
  )
    throw conflict(
      "SYNC_SNAPSHOT_CONFLICT",
      "The offline snapshot references a missing court match.",
    );
  if (
    snapshot.payments.some(
      (payment) =>
        payment.reversalOfPaymentId !== null &&
        payment.reversalOfPaymentId !== undefined &&
        !paymentIds.has(payment.reversalOfPaymentId),
    )
  )
    throw conflict(
      "SYNC_SNAPSHOT_CONFLICT",
      "The offline snapshot references a missing payment reversal.",
    );

  for (const match of snapshot.matches) {
    assertUnique(
      match.participants.map((participant) => participant.id),
      "matchParticipants",
      "id",
    );
    assertUnique(
      match.participants.map((participant) => participant.queuePlayerId),
      "matchParticipants",
      "queuePlayerId",
    );
    assertUnique(
      match.participants.map((participant) => `${participant.team}:${participant.teamSlot}`),
      "matchParticipants",
      "teamSlot",
    );
    if (match.participants.some((participant) => !queuePlayerIds.has(participant.queuePlayerId)))
      throw conflict(
        "SYNC_SNAPSHOT_CONFLICT",
        "The offline snapshot references a missing match player.",
      );
    if (match.participants.some((participant) => participant.matchId !== match.id))
      throw conflict(
        "SYNC_SNAPSHOT_CONFLICT",
        "The offline snapshot contains a participant with the wrong match reference.",
      );
    assertUnique(
      match.scoreRevisions.map((revision) => revision.id),
      "scoreRevisions",
      "id",
    );
    assertUnique(
      match.scoreRevisions.map((revision) => String(revision.revisionNumber)),
      "scoreRevisions",
      "revisionNumber",
    );
    for (const revision of match.scoreRevisions) {
      if (revision.matchId !== match.id)
        throw conflict(
          "SYNC_SNAPSHOT_CONFLICT",
          "The offline snapshot contains a score revision with the wrong match reference.",
        );
      assertUnique(
        revision.games.map((game) => game.id),
        "matchGames",
        "id",
      );
      assertUnique(
        revision.games.map((game) => String(game.gameNumber)),
        "matchGames",
        "gameNumber",
      );
      if (revision.games.some((game) => game.scoreRevisionId !== revision.id))
        throw conflict(
          "SYNC_SNAPSHOT_CONFLICT",
          "The offline snapshot contains a game with the wrong score revision reference.",
        );
    }
    if (
      match.currentRevisionId !== null &&
      match.currentRevisionId !== undefined &&
      (!revisionIds.has(match.currentRevisionId) ||
        !match.scoreRevisions.some((revision) => revision.id === match.currentRevisionId))
    )
      throw conflict(
        "SYNC_SNAPSHOT_CONFLICT",
        "The offline snapshot references a missing score revision.",
      );
  }
  const active = snapshot.matches.filter((match) => match.status === "IN_PROGRESS");
  assertUnique(
    active.flatMap((match) => match.participants.map((participant) => participant.queuePlayerId)),
    "activeMatches",
    "queuePlayerId",
  );
  assertUnique(
    active.flatMap((match) => (match.courtId ? [match.courtId] : [])),
    "activeMatches",
    "courtId",
  );
  if ([...matchIds].length !== snapshot.matches.length)
    throw conflict("SYNC_SNAPSHOT_CONFLICT", "The offline snapshot contains duplicate matches.");
}

export async function assertStableNaturalKeys(
  tx: SyncDatabase,
  queueMasterId: string,
  snapshot: CloudSnapshotV2,
  currentSnapshot?: CloudSnapshotV2,
) {
  let players: any[];
  let queuePlayers: any[];
  let courts: any[];
  let participants: any[];
  let revisions: any[];
  let games: any[];
  if (currentSnapshot) {
    players = currentSnapshot.players.map(({ id, displayName }) => ({ id, displayName }));
    queuePlayers = currentSnapshot.queuePlayers.map(({ id, playerId }) => ({ id, playerId }));
    courts = currentSnapshot.courts.map(({ id, name }) => ({ id, name }));
    participants = currentSnapshot.matches.flatMap((match) =>
      match.participants.map(({ id, matchId, queuePlayerId, team, teamSlot }) => ({
        id,
        matchId,
        queuePlayerId,
        team,
        teamSlot,
      })),
    );
    revisions = currentSnapshot.matches.flatMap((match) =>
      match.scoreRevisions.map(({ id, matchId, revisionNumber }) => ({
        id,
        matchId,
        revisionNumber,
      })),
    );
    games = currentSnapshot.matches.flatMap((match) =>
      match.scoreRevisions.flatMap((revision) =>
        revision.games.map(({ id, scoreRevisionId, gameNumber }) => ({
          id,
          scoreRevisionId,
          gameNumber,
        })),
      ),
    );
  } else {
    [players, queuePlayers, courts, participants, revisions, games] = await Promise.all([
      tx.player.findMany({ where: { queueMasterId }, select: { id: true, displayName: true } }),
      tx.queuePlayer.findMany({ where: { queueMasterId }, select: { id: true, playerId: true } }),
      tx.court.findMany({ where: { queueMasterId }, select: { id: true, name: true } }),
      tx.matchParticipant.findMany({
        where: { match: { queueMasterId } },
        select: { id: true, matchId: true, queuePlayerId: true, team: true, teamSlot: true },
      }),
      tx.matchScoreRevision.findMany({
        where: { match: { queueMasterId } },
        select: { id: true, matchId: true, revisionNumber: true },
      }),
      tx.matchGame.findMany({
        where: { scoreRevision: { match: { queueMasterId } } },
        select: { id: true, scoreRevisionId: true, gameNumber: true },
      }),
    ]);
  }
  const playerByName = new Map(
    players.map((player: any) => [normalizeName(player.displayName), player.id]),
  );
  for (const player of snapshot.players) {
    const key = normalizeName(player.displayName);
    const existingId = playerByName.get(key);
    const moving = snapshot.players.find((row) => row.id === existingId);
    if (
      existingId &&
      existingId !== player.id &&
      (!moving || normalizeName(moving.displayName) === key)
    )
      throw conflict(
        "SYNC_IDENTITY_CONFLICT",
        "A player identity changed while offline. Review the current queue before syncing.",
        { entity: "player", existingId, snapshotId: player.id, normalizedName: key },
      );
  }
  const queuePlayerByPlayer = new Map(
    queuePlayers.map((player: any) => [player.playerId, player.id]),
  );
  const queuePlayerById = new Map(queuePlayers.map((player: any) => [player.id, player.playerId]));
  for (const player of snapshot.queuePlayers) {
    const existingPlayerId = queuePlayerById.get(player.id);
    if (existingPlayerId && existingPlayerId !== player.playerId)
      throw conflict(
        "SYNC_IDENTITY_CONFLICT",
        "A queue player was remapped to a different player while offline. Download the current queue before syncing.",
        {
          entity: "queuePlayer",
          existingId: player.id,
          snapshotId: player.id,
          existingPlayerId,
          snapshotPlayerId: player.playerId,
        },
      );
    const existingId = queuePlayerByPlayer.get(player.playerId);
    if (existingId && existingId !== player.id)
      throw conflict(
        "SYNC_IDENTITY_CONFLICT",
        "A queue player identity changed while offline. Download the current queue before syncing.",
        { entity: "queuePlayer", existingId, snapshotId: player.id, playerId: player.playerId },
      );
  }
  const courtByName = new Map(courts.map((court: any) => [normalizeName(court.name), court.id]));
  for (const court of snapshot.courts) {
    const key = normalizeName(court.name);
    const existingId = courtByName.get(key);
    const moving = snapshot.courts.find((row) => row.id === existingId);
    if (existingId && existingId !== court.id && (!moving || normalizeName(moving.name) === key))
      throw conflict(
        "SYNC_IDENTITY_CONFLICT",
        "A court identity changed while offline. Review the current queue before syncing.",
        { entity: "court", existingId, snapshotId: court.id, normalizedName: key },
      );
  }
  const participantByQueuePlayer = new Map<string, string>(
    participants.map((participant: any) => [
      `${participant.matchId}:${participant.queuePlayerId}`,
      participant.id,
    ]),
  );
  const participantBySlot = new Map<string, string>(
    participants.map((participant: any) => [
      `${participant.matchId}:${participant.team}:${participant.teamSlot}`,
      participant.id,
    ]),
  );
  const participantById = new Map<string, any>(
    participants.map((participant: any) => [participant.id, participant] as [string, any]),
  );
  const snapshotParticipantIds = new Set(
    snapshot.matches.flatMap((match) => match.participants.map((participant) => participant.id)),
  );
  const revisionByNumber = new Map<string, string>(
    revisions.map(
      (revision: any) =>
        [`${revision.matchId}:${revision.revisionNumber}`, revision.id] as [string, string],
    ),
  );
  const snapshotRevisionIds = new Set(
    snapshot.matches.flatMap((match) => match.scoreRevisions.map((revision) => revision.id)),
  );
  const snapshotGameIds = new Set(
    snapshot.matches.flatMap((match) =>
      match.scoreRevisions.flatMap((revision) => revision.games.map((game) => game.id)),
    ),
  );
  const revisionById = new Map<string, any>(
    revisions.map((revision: any) => [revision.id, revision] as [string, any]),
  );
  const gameByNumber = new Map<string, string>(
    games.map(
      (game: any) => [`${game.scoreRevisionId}:${game.gameNumber}`, game.id] as [string, string],
    ),
  );
  const gameById = new Map<string, any>(games.map((game: any) => [game.id, game] as [string, any]));
  for (const match of snapshot.matches) {
    for (const participant of match.participants) {
      const existingParticipant = participantById.get(participant.id);
      if (
        existingParticipant &&
        (existingParticipant.matchId !== participant.matchId ||
          existingParticipant.queuePlayerId !== participant.queuePlayerId ||
          existingParticipant.team !== participant.team ||
          existingParticipant.teamSlot !== participant.teamSlot)
      )
        throw conflict(
          "SYNC_IDENTITY_CONFLICT",
          "A match participant was remapped while offline. Download the current queue before syncing.",
          { entity: "matchParticipant", existingId: participant.id, snapshotId: participant.id },
        );
      const queuePlayerId = participantByQueuePlayer.get(
        `${match.id}:${participant.queuePlayerId}`,
      );
      if (
        queuePlayerId &&
        queuePlayerId !== participant.id &&
        snapshotParticipantIds.has(queuePlayerId)
      )
        throw conflict(
          "SYNC_IDENTITY_CONFLICT",
          "A match participant identity changed while offline. Download the current queue before syncing.",
          {
            entity: "matchParticipant",
            existingId: queuePlayerId,
            snapshotId: participant.id,
            matchId: match.id,
            queuePlayerId: participant.queuePlayerId,
          },
        );
      const slotId = participantBySlot.get(
        `${match.id}:${participant.team}:${participant.teamSlot}`,
      );
      if (slotId && slotId !== participant.id && snapshotParticipantIds.has(slotId))
        throw conflict(
          "SYNC_IDENTITY_CONFLICT",
          "A match participant slot changed while offline. Download the current queue before syncing.",
          {
            entity: "matchParticipant",
            existingId: slotId,
            snapshotId: participant.id,
            matchId: match.id,
            team: participant.team,
            teamSlot: participant.teamSlot,
          },
        );
    }
    for (const revision of match.scoreRevisions) {
      const existingRevision = revisionById.get(revision.id);
      if (
        existingRevision &&
        (existingRevision.matchId !== revision.matchId ||
          existingRevision.revisionNumber !== revision.revisionNumber)
      )
        throw conflict(
          "SYNC_IDENTITY_CONFLICT",
          "A score revision was remapped while offline. Download the current queue before syncing.",
          { entity: "scoreRevision", existingId: revision.id, snapshotId: revision.id },
        );
      const existingId = revisionByNumber.get(`${match.id}:${revision.revisionNumber}`);
      if (existingId && existingId !== revision.id && snapshotRevisionIds.has(existingId))
        throw conflict(
          "SYNC_IDENTITY_CONFLICT",
          "A score revision identity changed while offline. Review the current queue before syncing.",
          {
            entity: "scoreRevision",
            existingId,
            snapshotId: revision.id,
            matchId: match.id,
            revisionNumber: revision.revisionNumber,
          },
        );
      for (const game of revision.games) {
        const existingGame = gameById.get(game.id);
        if (
          existingGame &&
          (existingGame.scoreRevisionId !== game.scoreRevisionId ||
            existingGame.gameNumber !== game.gameNumber)
        )
          throw conflict(
            "SYNC_IDENTITY_CONFLICT",
            "A game was remapped while offline. Download the current queue before syncing.",
            { entity: "matchGame", existingId: game.id, snapshotId: game.id },
          );
        const gameId = gameByNumber.get(`${revision.id}:${game.gameNumber}`);
        if (gameId && gameId !== game.id && snapshotGameIds.has(gameId))
          throw conflict(
            "SYNC_IDENTITY_CONFLICT",
            "A game identity changed while offline. Review the current queue before syncing.",
            {
              entity: "matchGame",
              existingId: gameId,
              snapshotId: game.id,
              scoreRevisionId: revision.id,
              gameNumber: game.gameNumber,
            },
          );
      }
    }
  }
}

async function existingIds(tx: SyncDatabase, queueMasterId: string) {
  const [
    players,
    queuePlayers,
    courts,
    matches,
    participants,
    revisions,
    games,
    payments,
    synergyTeams,
  ] = await Promise.all([
    tx.player.findMany({ where: { queueMasterId }, select: { id: true } }),
    tx.queuePlayer.findMany({ where: { queueMasterId }, select: { id: true } }),
    tx.court.findMany({ where: { queueMasterId }, select: { id: true } }),
    tx.match.findMany({ where: { queueMasterId }, select: { id: true } }),
    tx.matchParticipant.findMany({ where: { match: { queueMasterId } }, select: { id: true } }),
    tx.matchScoreRevision.findMany({ where: { match: { queueMasterId } }, select: { id: true } }),
    tx.matchGame.findMany({
      where: { scoreRevision: { match: { queueMasterId } } },
      select: { id: true },
    }),
    tx.payment.findMany({ where: { queueMasterId }, select: { id: true } }),
    tx.synergyTeam?.findMany
      ? tx.synergyTeam.findMany({ where: { queueMasterId }, select: { id: true } })
      : Promise.resolve([]),
  ]);
  return Object.fromEntries(
    Object.entries({
      players,
      queuePlayers,
      courts,
      matches,
      participants,
      revisions,
      games,
      payments,
      synergyTeams,
    }).map(([key, rows]) => [key, new Set((rows as any[]).map((row) => row.id))]),
  );
}

const playerData = (player: CloudSnapshotV2["players"][number]) => ({
  displayName: player.displayName,
  normalizedName: normalizeName(player.displayName),
  gender: player.gender,
  skillLevel: player.skillLevel,
  skillWeight: skillWeight(player.skillLevel),
  status: player.status,
});
const queuePlayerData = (player: CloudSnapshotV2["queuePlayers"][number]) => ({
  playerId: player.playerId,
  displayNameSnapshot: player.displayName,
  normalizedNameSnapshot: normalizeName(player.displayName),
  genderSnapshot: player.gender,
  skillLevelSnapshot: player.skillLevel,
  skillWeightSnapshot: skillWeight(player.skillLevel as SkillLevel),
  status: player.status,
  queueEnteredAt: player.queueEnteredAt ? new Date(player.queueEnteredAt) : null,
  lastMatchEndedAt: player.lastMatchEndedAt ? new Date(player.lastMatchEndedAt) : null,
  matchesPlayed: player.matchesPlayed,
  wins: player.wins,
  losses: player.losses,
  pointsFor: player.pointsFor,
  pointsAgainst: player.pointsAgainst,
  amountDueMinor: player.amountDueMinor ?? 0,
  manualPriority: player.manualPriority ?? 0,
  priorityReason: player.priorityReason ?? null,
  latePenaltyState: player.latePenaltyState ?? null,
  latePenaltyAppliedAt: player.latePenaltyAppliedAt ? new Date(player.latePenaltyAppliedAt) : null,
  currentMatchId: player.currentMatchId ?? null,
  checkedInAt: player.checkedInAt ? new Date(player.checkedInAt) : null,
  checkedOutAt: player.checkedOutAt ? new Date(player.checkedOutAt) : null,
  restStartedAt: player.restStartedAt ? new Date(player.restStartedAt) : null,
  version: player.version,
});
const courtData = (court: CloudSnapshotV2["courts"][number]) => ({
  name: court.name,
  normalizedName: normalizeName(court.name),
  displayOrder: court.displayOrder,
  status: court.status,
  currentMatchId: court.currentMatchId ?? null,
  closedAt: court.closedAt ? new Date(court.closedAt) : null,
  version: court.version,
});
const matchData = (match: CloudSnapshotV2["matches"][number]) => ({
  courtId: match.courtId ?? null,
  courtIdSnapshot: match.courtIdSnapshot ?? match.courtId ?? null,
  courtNameSnapshot: match.courtNameSnapshot ?? null,
  status: match.status,
  source: match.source,
  matchmakingMode: match.matchmakingMode ?? null,
  algorithmVersion: match.algorithmVersion ?? null,
  suggestionKey: match.suggestionKey ?? null,
  suggestionExplanation: match.suggestionExplanation as any,
  pointsToWin: match.pointsToWin,
  winBy: match.winBy,
  scoreCap: match.scoreCap,
  bestOf: match.bestOf,
  queuedAt: new Date(match.queuedAt),
  startedAt: match.startedAt ? new Date(match.startedAt) : null,
  completedAt: match.completedAt ? new Date(match.completedAt) : null,
  cancelledAt: match.cancelledAt ? new Date(match.cancelledAt) : null,
  cancellationReason: match.cancellationReason ?? null,
  winnerTeam: match.winnerTeam ?? null,
  currentRevisionId: match.currentRevisionId ?? null,
  version: match.version,
});
const participantData = (
  participant: CloudSnapshotV2["matches"][number]["participants"][number],
) => ({
  matchId: participant.matchId,
  queuePlayerId: participant.queuePlayerId,
  team: participant.team,
  teamSlot: participant.teamSlot,
  priorQueueEnteredAt: participant.priorQueueEnteredAt
    ? new Date(participant.priorQueueEnteredAt)
    : null,
});
const revisionData = (
  revision: CloudSnapshotV2["matches"][number]["scoreRevisions"][number],
  queueMasterId: string,
) => ({
  matchId: revision.matchId,
  revisionNumber: revision.revisionNumber,
  winnerTeam: revision.winnerTeam,
  reason: revision.reason ?? null,
  createdByQueueMasterId: queueMasterId,
  supersedesRevisionId: revision.supersedesRevisionId ?? null,
  createdAt: revision.createdAt ? new Date(revision.createdAt) : undefined,
});
const gameData = (
  game: CloudSnapshotV2["matches"][number]["scoreRevisions"][number]["games"][number],
) => ({
  scoreRevisionId: game.scoreRevisionId,
  gameNumber: game.gameNumber,
  teamAScore: game.teamAScore,
  teamBScore: game.teamBScore,
  winnerTeam: game.winnerTeam,
});
const paymentData = (payment: CloudSnapshotV2["payments"][number]) => ({
  queuePlayerId: payment.queuePlayerId,
  kind: payment.kind,
  method: payment.method,
  amountMinor: payment.amountMinor,
  reference: payment.reference,
  note: payment.note,
  reversalOfPaymentId: payment.reversalOfPaymentId,
  recordedById: payment.recordedById,
  occurredAt: new Date(payment.occurredAt),
  createdAt: new Date(payment.createdAt),
});
const synergyTeamData = (team: NonNullable<CloudSnapshotV2["synergyTeams"]>[number]) => ({
  queuePlayerIds: team.queuePlayerIds,
  createdAt: new Date(team.createdAt),
  version: team.version,
});

const settingsData = (settings: NonNullable<CloudSnapshotV2["settings"]>) => ({
  pointsToWin: settings.pointsToWin,
  winBy: settings.winBy,
  scoreCap: settings.scoreCap,
  bestOf: settings.bestOf,
  minimumRestMinutes: settings.minimumRestMinutes,
  lateArrivalGraceMinutes: settings.lateArrivalGraceMinutes ?? DEFAULT_LATE_ARRIVAL_GRACE_MINUTES,
  defaultFeeMode: settings.defaultFeeMode,
  defaultFixedFeeMinor: settings.defaultFixedFeeMinor,
  noShowPenaltyMinor: settings.noShowPenaltyMinor ?? 0,
  currencyCode: settings.currencyCode,
  timeZone: settings.timeZone,
  defaultLateArrivalCutoffTime: settings.defaultLateArrivalCutoffTime,
});

const workspaceData = (workspace: CloudSnapshotV2["workspace"]) => ({
  scoringTarget: workspace.scoringTarget ?? null,
  startedAt: new Date(workspace.startedAt),
  endedAt: workspace.endedAt ? new Date(workspace.endedAt) : null,
  ...(workspace.endReason !== undefined ? { endReason: workspace.endReason } : {}),
  lateArrivalCutoffAt: workspace.lateArrivalCutoffAt
    ? new Date(workspace.lateArrivalCutoffAt)
    : null,
  matchmakingAlgorithm: workspace.matchmakingAlgorithm,
  matchmakingRevision: workspace.matchmakingRevision,
  version: workspace.version,
});

const feeConfigData = (feeConfig: NonNullable<CloudSnapshotV2["feeConfig"]>) => ({
  mode: feeConfig.mode,
  currencyCode: feeConfig.currencyCode,
  fixedAmountPerPlayerMinor: feeConfig.fixedAmountPerPlayerMinor,
  expectedQueueCostMinor: feeConfig.expectedQueueCostMinor,
  noShowPenaltyMinor: feeConfig.noShowPenaltyMinor ?? 0,
  participationRule: feeConfig.participationRule,
  frozenAt: feeConfig.frozenAt ? new Date(feeConfig.frozenAt) : null,
  version: feeConfig.version,
});

const sameIds = (existing: Set<string>, desired: string[]) =>
  existing.size === desired.length && desired.every((id) => existing.has(id));

const snapshotIds = (snapshot: CloudSnapshotV2) => ({
  players: new Set(snapshot.players.map((row) => row.id)),
  queuePlayers: new Set(snapshot.queuePlayers.map((row) => row.id)),
  courts: new Set(snapshot.courts.map((row) => row.id)),
  matches: new Set(snapshot.matches.map((row) => row.id)),
  participants: new Set(
    snapshot.matches.flatMap((match) => match.participants.map((row) => row.id)),
  ),
  revisions: new Set(
    snapshot.matches.flatMap((match) => match.scoreRevisions.map((row) => row.id)),
  ),
  games: new Set(
    snapshot.matches.flatMap((match) =>
      match.scoreRevisions.flatMap((revision) => revision.games.map((row) => row.id)),
    ),
  ),
  payments: new Set(snapshot.payments.map((row) => row.id)),
  synergyTeams: new Set((snapshot.synergyTeams ?? []).map((row) => row.id)),
});

export async function reconcileSyncSnapshot(
  tx: SyncDatabase,
  queueMasterId: string,
  snapshot: CloudSnapshotV2,
  auditEvents: Array<Record<string, unknown>>,
  operationId: string,
  currentSnapshot?: CloudSnapshotV2,
): Promise<CloudSnapshotV2["audits"]> {
  const insertedAuditRows: CloudSnapshotV2["audits"] = [];
  const knownIds = currentSnapshot ? snapshotIds(currentSnapshot) : undefined;
  const ownedModels = [
    ["player", snapshot.players],
    ["queuePlayer", snapshot.queuePlayers],
    ["court", snapshot.courts],
    ["match", snapshot.matches],
    ["payment", snapshot.payments],
    ["synergyTeam", snapshot.synergyTeams ?? []],
  ] as const;
  const ownedKnownIds = {
    player: knownIds?.players,
    queuePlayer: knownIds?.queuePlayers,
    court: knownIds?.courts,
    match: knownIds?.matches,
    payment: knownIds?.payments,
    synergyTeam: knownIds?.synergyTeams,
  };
  for (const [model, rows] of ownedModels) {
    if (!tx[model]?.findFirst || !rows.length) continue;
    const known = ownedKnownIds[model];
    const rowIds = rows.map((row: any) => row.id);
    const uncheckedIds = known ? rowIds.filter((id) => !known.has(id)) : rowIds;
    if (!uncheckedIds.length) continue;
    const foreign = await tx[model].findFirst({
      where: known
        ? { id: { in: uncheckedIds } }
        : { id: { in: uncheckedIds }, queueMasterId: { not: queueMasterId } },
      select: { id: true },
    });
    if (foreign)
      throw conflict(
        "SYNC_IDENTITY_CONFLICT",
        "An offline record identity cannot be used by this account.",
        { entity: model },
      );
  }
  for (const [model, rows, relation] of [
    [
      "matchParticipant",
      snapshot.matches.flatMap((match) => match.participants),
      { match: { queueMasterId: { not: queueMasterId } } },
    ],
    [
      "matchScoreRevision",
      snapshot.matches.flatMap((match) => match.scoreRevisions),
      { match: { queueMasterId: { not: queueMasterId } } },
    ],
    [
      "matchGame",
      snapshot.matches.flatMap((match) =>
        match.scoreRevisions.flatMap((revision) => revision.games),
      ),
      { scoreRevision: { match: { queueMasterId: { not: queueMasterId } } } },
    ],
  ] as const) {
    if (!tx[model]?.findFirst || !rows.length) continue;
    const known =
      knownIds?.[
        model === "matchParticipant"
          ? "participants"
          : model === "matchScoreRevision"
            ? "revisions"
            : "games"
      ];
    const rowIds = rows.map((row) => row.id);
    const uncheckedIds = known ? rowIds.filter((id) => !known.has(id)) : rowIds;
    if (!uncheckedIds.length) continue;
    const foreign = await tx[model].findFirst({
      where: known ? { id: { in: uncheckedIds } } : { id: { in: uncheckedIds }, ...relation },
      select: { id: true },
    });
    if (foreign)
      throw conflict(
        "SYNC_IDENTITY_CONFLICT",
        "An offline record identity cannot be used by this account.",
        { entity: model },
      );
  }
  const currentRows = currentSnapshot
    ? {
        players: new Map(currentSnapshot.players.map((row) => [row.id, playerData(row)])),
        queuePlayers: new Map(
          currentSnapshot.queuePlayers.map((row) => [row.id, queuePlayerData(row)]),
        ),
        courts: new Map(currentSnapshot.courts.map((row) => [row.id, courtData(row)])),
        matches: new Map(currentSnapshot.matches.map((row) => [row.id, matchData(row)])),
        participants: new Map(
          currentSnapshot.matches.flatMap((match) =>
            match.participants.map((row) => [row.id, participantData(row)] as const),
          ),
        ),
        revisions: new Map(
          currentSnapshot.matches.flatMap((match) =>
            match.scoreRevisions.map((row) => [row.id, revisionData(row, queueMasterId)] as const),
          ),
        ),
        games: new Map(
          currentSnapshot.matches.flatMap((match) =>
            match.scoreRevisions.flatMap((revision) =>
              revision.games.map((row) => [row.id, gameData(row)] as const),
            ),
          ),
        ),
        payments: new Map(currentSnapshot.payments.map((row) => [row.id, paymentData(row)])),
        synergyTeams: new Map(
          (currentSnapshot.synergyTeams ?? []).map((row) => [row.id, synergyTeamData(row)]),
        ),
      }
    : undefined;
  const ids = currentRows ? knownIds! : await existingIds(tx, queueMasterId);
  // Free changed natural keys before final writes, including name swaps.
  for (const [model, rows, field] of [
    ["player", snapshot.players, "displayName"],
    ["court", snapshot.courts, "name"],
  ] as const) {
    if (!tx[model]?.findFirst) continue;
    const stored = currentSnapshot
      ? (model === "player" ? currentSnapshot.players : currentSnapshot.courts).map((row: any) => ({
          id: row.id,
          normalizedName: normalizeName(row[field]),
        }))
      : await tx[model].findMany({
          where: { queueMasterId },
          select: { id: true, normalizedName: true },
        });
    const byId = new Map(stored.map((row: any) => [row.id, row.normalizedName]));
    for (const row of rows)
      if (byId.has(row.id) && byId.get(row.id) !== normalizeName((row as any)[field])) {
        await tx[model].update({
          where: { id: row.id },
          data: { normalizedName: `sync-reserved:${operationId}:${row.id}` },
        });
      }
  }
  const write = async (
    model: any,
    id: string,
    data: unknown,
    exists: Set<string>,
    currentData?: Map<string, unknown>,
    ownsQueueMaster = false,
  ) => {
    if (exists.has(id)) {
      if (currentData && isDeepStrictEqual(currentData.get(id), data)) return;
      await model.update({ where: { id }, data });
      return;
    }
    await model.create({
      data: { id, ...(ownsQueueMaster ? { queueMasterId } : {}), ...(data as object) },
    });
  };
  for (const player of snapshot.players)
    await write(tx.player, player.id, playerData(player), ids.players, currentRows?.players, true);
  for (const player of snapshot.queuePlayers)
    await write(
      tx.queuePlayer,
      player.id,
      queuePlayerData(player),
      ids.queuePlayers,
      currentRows?.queuePlayers,
      true,
    );
  for (const court of snapshot.courts)
    await write(tx.court, court.id, courtData(court), ids.courts, currentRows?.courts, true);
  for (const match of snapshot.matches)
    await write(tx.match, match.id, matchData(match), ids.matches, currentRows?.matches, true);
  const participantIds = snapshot.matches.flatMap((match) =>
    match.participants.map((participant) => participant.id),
  );
  if (!currentRows || !sameIds(ids.participants, participantIds))
    await tx.matchParticipant.deleteMany({
      where: {
        match: { queueMasterId },
        ...(participantIds.length ? { id: { notIn: participantIds } } : {}),
      },
    });
  const retainedRevisionIds = snapshot.matches.flatMap((match) =>
    match.scoreRevisions.map((revision) => revision.id),
  );
  const retainedGameIds = snapshot.matches.flatMap((match) =>
    match.scoreRevisions.flatMap((revision) => revision.games.map((game) => game.id)),
  );
  if (!currentRows || !sameIds(ids.games, retainedGameIds))
    await tx.matchGame.deleteMany({
      where: {
        scoreRevision: { match: { queueMasterId } },
        ...(retainedGameIds.length ? { id: { notIn: retainedGameIds } } : {}),
      },
    });
  if (!currentRows || !sameIds(ids.revisions, retainedRevisionIds))
    await tx.matchScoreRevision.deleteMany({
      where: {
        match: { queueMasterId },
        ...(retainedRevisionIds.length ? { id: { notIn: retainedRevisionIds } } : {}),
      },
    });
  for (const match of snapshot.matches) {
    for (const participant of match.participants)
      await write(
        tx.matchParticipant,
        participant.id,
        participantData(participant),
        ids.participants,
        currentRows?.participants,
      );
    for (const revision of match.scoreRevisions) {
      await write(
        tx.matchScoreRevision,
        revision.id,
        revisionData(revision, queueMasterId),
        ids.revisions,
        currentRows?.revisions,
      );
      for (const game of revision.games)
        await write(tx.matchGame, game.id, gameData(game), ids.games, currentRows?.games);
    }
  }
  for (const payment of snapshot.payments)
    await write(
      tx.payment,
      payment.id,
      paymentData(payment),
      ids.payments,
      currentRows?.payments,
      true,
    );
  if (tx.synergyTeam)
    for (const team of snapshot.synergyTeams ?? [])
      await write(
        tx.synergyTeam,
        team.id,
        synergyTeamData(team),
        ids.synergyTeams,
        currentRows?.synergyTeams,
        true,
      );

  const playerIds = snapshot.players.map((player) => player.id);
  const queuePlayerIds = snapshot.queuePlayers.map((player) => player.id);
  const courtIds = snapshot.courts.map((court) => court.id);
  const matchIds = snapshot.matches.map((match) => match.id);
  const revisionIds = snapshot.matches.flatMap((match) =>
    match.scoreRevisions.map((revision) => revision.id),
  );
  const gameIds = snapshot.matches.flatMap((match) =>
    match.scoreRevisions.flatMap((revision) => revision.games.map((game) => game.id)),
  );
  const paymentIds = snapshot.payments.map((payment) => payment.id);
  const synergyTeamIds = (snapshot.synergyTeams ?? []).map((team) => team.id);
  if (!currentRows || !sameIds(ids.games, gameIds))
    await tx.matchGame.deleteMany({
      where: {
        scoreRevision: { match: { queueMasterId } },
        ...(gameIds.length ? { id: { notIn: gameIds } } : {}),
      },
    });
  if (!currentRows || !sameIds(ids.revisions, revisionIds))
    await tx.matchScoreRevision.deleteMany({
      where: {
        match: { queueMasterId },
        ...(revisionIds.length ? { id: { notIn: revisionIds } } : {}),
      },
    });
  if (!currentRows || !sameIds(ids.matches, matchIds))
    await tx.match.deleteMany({
      where: { queueMasterId, ...(matchIds.length ? { id: { notIn: matchIds } } : {}) },
    });
  if (!currentRows || !sameIds(ids.payments, paymentIds))
    await tx.payment.deleteMany({
      where: { queueMasterId, ...(paymentIds.length ? { id: { notIn: paymentIds } } : {}) },
    });
  if (tx.synergyTeam)
    if (!currentRows || !sameIds(ids.synergyTeams, synergyTeamIds))
      await tx.synergyTeam.deleteMany({
        where: {
          queueMasterId,
          ...(synergyTeamIds.length ? { id: { notIn: synergyTeamIds } } : {}),
        },
      });
  if (!currentRows || !sameIds(ids.queuePlayers, queuePlayerIds))
    await tx.queuePlayer.deleteMany({
      where: { queueMasterId, ...(queuePlayerIds.length ? { id: { notIn: queuePlayerIds } } : {}) },
    });
  if (!currentRows || !sameIds(ids.courts, courtIds))
    await tx.court.deleteMany({
      where: { queueMasterId, ...(courtIds.length ? { id: { notIn: courtIds } } : {}) },
    });
  if (!currentRows || !sameIds(ids.players, playerIds))
    await tx.player.deleteMany({
      where: { queueMasterId, ...(playerIds.length ? { id: { notIn: playerIds } } : {}) },
    });

  if (
    snapshot.settings &&
    (!currentSnapshot ||
      !isDeepStrictEqual(
        currentSnapshot.settings && settingsData(currentSnapshot.settings),
        settingsData(snapshot.settings),
      ))
  )
    await tx.queueMasterSettings.update({
      where: { queueMasterId },
      data: settingsData(snapshot.settings),
    });
  if (
    !currentSnapshot ||
    !isDeepStrictEqual(workspaceData(currentSnapshot.workspace), workspaceData(snapshot.workspace))
  )
    await tx.queueWorkspace.update({
      where: { queueMasterId },
      data: workspaceData(snapshot.workspace),
    });
  if (
    snapshot.feeConfig &&
    (!currentSnapshot ||
      !isDeepStrictEqual(
        currentSnapshot.feeConfig ? feeConfigData(currentSnapshot.feeConfig) : null,
        feeConfigData(snapshot.feeConfig),
      ))
  )
    await tx.queueFeeConfig.upsert({
      where: { queueMasterId },
      create: { queueMasterId, ...feeConfigData(snapshot.feeConfig) },
      update: feeConfigData(snapshot.feeConfig),
    });
  else if (!snapshot.feeConfig && (!currentSnapshot || currentSnapshot.feeConfig))
    await tx.queueFeeConfig.deleteMany({ where: { queueMasterId } });
  for (const event of auditEvents) {
    const created = await tx.auditLog.create({
      data: {
        queueMasterId,
        action: typeof event.action === "string" ? event.action : "OFFLINE_EVENT",
        entityType: typeof event.entityType === "string" ? event.entityType : "ACCOUNT",
        entityId: typeof event.entityId === "string" ? event.entityId : queueMasterId,
        reason: typeof event.reason === "string" ? event.reason : "Recorded offline",
        beforeJson: event.beforeJson,
        afterJson: event.afterJson,
        requestId: `offline:${operationId}`,
      },
    });
    if (created?.id && created?.createdAt)
      insertedAuditRows.push({
        id: created.id,
        action: created.action,
        entityType: created.entityType,
        entityId: created.entityId,
        reason: created.reason,
        beforeJson: created.beforeJson,
        afterJson: created.afterJson,
        requestId: created.requestId,
        createdAt: new Date(created.createdAt).toISOString(),
      });
  }
  return insertedAuditRows;
}

export async function persistSyncSnapshot(
  tx: SyncDatabase,
  upload: SyncUpload,
  queueMasterId: string,
  readCurrent?: (
    tx: SyncDatabase,
  ) => Promise<{ snapshot: CloudSnapshotV2; metadata?: SyncMetadata }>,
  recoverScore?: (tx: SyncDatabase, recovery: ScoreRecovery) => Promise<void>,
) {
  const state = await tx.accountSyncState.upsert({
    where: { queueMasterId },
    create: { queueMasterId, schemaVersion: 2 },
    update: {},
  });
  if (upload.schemaVersion === 2 && state.schemaVersion >= 3)
    throw conflict(
      "SYNC_CLIENT_UPGRADE_REQUIRED",
      "This account uses reviewed sync. Refresh the application before syncing. Pending work is preserved.",
    );
  const receipts = tx.syncOperationReceipt;
  const priorReceipt = receipts?.findUnique
    ? await receipts.findUnique({
        where: { queueMasterId_operationId: { queueMasterId, operationId: upload.operationId } },
      })
    : null;
  if (priorReceipt) {
    const current = readCurrent ? await readCurrent(tx) : undefined;
    return {
      state,
      alreadyApplied: true,
      snapshot: current ? { ...current.snapshot, schemaVersion: upload.schemaVersion } : undefined,
      metadata: current?.metadata ?? (state.mergeMetadata as SyncMetadata | undefined),
    };
  }
  if (upload.schemaVersion === 3) {
    validateSyncSnapshot(upload.snapshot);
    const current = readCurrent
      ? await readCurrent(tx)
      : { snapshot: upload.snapshot, metadata: state.mergeMetadata as SyncMetadata | undefined };
    if (upload.baseSnapshot && upload.baseSnapshot.queueMasterId !== queueMasterId)
      throw conflict("SYNC_IDENTITY_CONFLICT", "The sync baseline belongs to a different account.");
    if (
      upload.resolutions &&
      Object.keys(upload.resolutions).length &&
      upload.reviewedCloudRevision !== state.cloudRevision
    )
      throw conflict(
        "SYNC_REVIEW_STALE",
        "Cloud data changed during review. Sync again to review the latest changes.",
      );
    const recoveryPlans: ScoreRecovery[] = [];
    for (const [key, value] of Object.entries(upload.resolutions ?? {})) {
      if (value.choice !== "local") continue;
      const match = /^matches\/([^/]+)\/\$record$/.exec(key);
      if (!match) continue;
      const localMatch = upload.snapshot.matches.find((item) => item.id === match[1]);
      const cloudMatch = current.snapshot.matches.find((item) => item.id === match[1]);
      if (
        localMatch?.status === "COMPLETED" &&
        cloudMatch?.status === "CANCELLED" &&
        cloudMatch.cancellationReason === "Session ended after inactivity"
      )
        throw conflict(
          "SCORE_RECOVERY_REQUIRES_REVIEW",
          "Choose Recover score to apply this offline result to final rankings.",
        );
      if (
        localMatch &&
        cloudMatch?.status === "CANCELLED" &&
        cloudMatch.cancellationReason === "Session ended after inactivity"
      )
        throw conflict(
          "SESSION_ENDED_MATCH_CANNOT_REOPEN",
          "This match was cancelled when the session ended and cannot be reopened through Keep local.",
        );
    }
    const recoveryChoices = Object.entries(upload.resolutions ?? {}).filter(
      ([, value]) => value.choice === "recover-score",
    );
    if (recoveryChoices.length) {
      if (
        upload.sessionReset ||
        upload.snapshot.workspace.startedAt !== current.snapshot.workspace.startedAt ||
        !recoverScore
      )
        throw conflict(
          "SCORE_RECOVERY_NOT_ALLOWED",
          "This offline score belongs to a different queue session and cannot be recovered.",
        );
      for (const [key] of recoveryChoices) {
        const match = /^matches\/([^/]+)\/\$record$/.exec(key);
        if (!match)
          throw conflict(
            "SCORE_RECOVERY_NOT_ALLOWED",
            "Choose Recover score only for an offline match result.",
          );
        const matchId = match[1]!;
        const localMatch = upload.snapshot.matches.find((item) => item.id === matchId);
        const cloudMatch = current.snapshot.matches.find((item) => item.id === matchId);
        const eligibility = inactivityScoreRecovery(
          current.snapshot.workspace,
          localMatch,
          cloudMatch,
          upload.snapshot.workspace.startedAt === current.snapshot.workspace.startedAt,
        );
        if (!eligibility.available || !localMatch || !cloudMatch)
          throw conflict("SCORE_RECOVERY_NOT_ALLOWED", eligibility.reason);
        recoveryPlans.push({ matchId, localMatch, cloudMatch });
      }
    }
    const review = readCurrent
      ? upload.sessionReset
        ? reviewSessionResetSnapshots(
            upload.snapshot,
            current.snapshot,
            upload.baseSnapshot,
            upload.sessionReset,
            state.cloudRevision,
            upload.resolutions,
          )
        : reviewSyncSnapshots(
            upload.snapshot,
            current.snapshot,
            upload.baseSnapshot,
            upload.resolutions,
          )
      : { snapshot: upload.snapshot, conflicts: [] };
    if (
      current.snapshot.workspace.endedAt &&
      current.snapshot.workspace.startedAt === upload.snapshot.workspace.startedAt
    ) {
      for (const localMatch of upload.snapshot.matches) {
        if (
          localMatch.status !== "COMPLETED" ||
          current.snapshot.matches.some((match) => match.id === localMatch.id) ||
          review.conflicts.some(
            (item) => item.collection === "matches" && item.id === localMatch.id,
          )
        )
          continue;
        const key = `matches/${localMatch.id}/$record`;
        if (upload.resolutions?.[key]?.choice === "local")
          throw conflict(
            "SCORE_RECOVERY_NOT_ALLOWED",
            "This match exists only on this device and cannot be added to an ended session.",
          );
        if (upload.resolutions?.[key]?.choice !== "cloud")
          review.conflicts.push({
            key,
            collection: "matches",
            id: localMatch.id,
            field: "$record",
            local: localMatch,
            cloud: null,
            kind: "edit",
            scoreRecovery: inactivityScoreRecovery(
              current.snapshot.workspace,
              localMatch,
              undefined,
              true,
            ),
          });
      }
    }
    for (const item of review.conflicts) {
      if (item.collection !== "matches" || item.field !== "$record") continue;
      const localMatch = upload.snapshot.matches.find((match) => match.id === item.id);
      if (localMatch?.status !== "COMPLETED") continue;
      const cloudMatch = current.snapshot.matches.find((match) => match.id === item.id);
      item.scoreRecovery = inactivityScoreRecovery(
        current.snapshot.workspace,
        localMatch,
        cloudMatch,
        upload.snapshot.workspace.startedAt === current.snapshot.workspace.startedAt,
      );
    }
    if (review.conflicts.length)
      throw conflict(
        "SYNC_REVIEW_REQUIRED",
        "Some offline changes need your review. Pending work is preserved on this device.",
        { cloudRevision: state.cloudRevision, conflicts: review.conflicts },
      );
    const metadata = stampSnapshotChanges(
      current.snapshot,
      review.snapshot,
      mergeSyncMetadata(
        upload.sessionReset
          ? (current.metadata ??
              seedSyncMetadata(current.snapshot, upload.deviceId, new Date().toISOString()))
          : upload.metadata,
        current.metadata ?? (state.mergeMetadata as SyncMetadata | undefined),
      ),
      upload.deviceId,
      new Date().toISOString(),
      state.cloudRevision + 1,
    );
    const merged = mergeSyncSnapshots(review.snapshot, review.snapshot, metadata, metadata);
    if (recoveryPlans.length) {
      merged.snapshot.workspace = current.snapshot.workspace;
      const currentQueuePlayers = new Map(
        current.snapshot.queuePlayers.map((player) => [player.id, player]),
      );
      merged.snapshot.queuePlayers = merged.snapshot.queuePlayers.map((player) => {
        const currentPlayer = currentQueuePlayers.get(player.id);
        return currentPlayer
          ? {
              ...player,
              status: currentPlayer.status,
              checkedInAt: currentPlayer.checkedInAt,
              checkedOutAt: currentPlayer.checkedOutAt,
              queueEnteredAt: currentPlayer.queueEnteredAt,
              currentMatchId: currentPlayer.currentMatchId,
            }
          : player;
      });
      const currentCourts = new Map(current.snapshot.courts.map((court) => [court.id, court]));
      merged.snapshot.courts = merged.snapshot.courts.map((court) => {
        const currentCourt = currentCourts.get(court.id);
        return currentCourt
          ? {
              ...court,
              status: currentCourt.status,
              currentMatchId: currentCourt.currentMatchId,
            }
          : court;
      });
      merged.snapshot.feeConfig = current.snapshot.feeConfig;
    }
    protectSessionScoring(merged.snapshot, current.snapshot);
    validateSyncSnapshot(merged.snapshot);
    await assertStableNaturalKeys(tx, queueMasterId, merged.snapshot, current.snapshot);
    const claimed = await tx.accountSyncState.updateMany({
      where: { id: state.id, version: state.version },
      data: {
        cloudRevision: { increment: 1 },
        schemaVersion: 3,
        mergeMetadata: merged.metadata as any,
        lastDeviceId: upload.deviceId,
        lastOperationId: upload.operationId,
        lastSyncedAt: new Date(),
        version: { increment: 1 },
      },
    });
    if (claimed.count !== 1)
      throw conflict(
        "SYNC_CLOUD_CHANGED",
        "The sync state changed while the offline changes were being merged.",
        { cloudRevision: state.cloudRevision },
      );
    const currentStartedAt = current.snapshot.workspace.startedAt;
    const mergedStartedAt = merged.snapshot.workspace.startedAt;
    const sessionChanged = currentStartedAt !== mergedStartedAt;
    const sessionEnded =
      !current.snapshot.workspace.endedAt && Boolean(merged.snapshot.workspace.endedAt);
    if (sessionChanged || sessionEnded) {
      const finalSnapshot = sessionChanged ? current.snapshot : merged.snapshot;
      const endedAt = sessionChanged
        ? new Date(mergedStartedAt)
        : new Date(merged.snapshot.workspace.endedAt!);
      await finalizePublicRankingFromSnapshot(
        tx,
        queueMasterId,
        currentStartedAt,
        endedAt,
        finalSnapshot,
      );
    }
    if (upload.sessionReset && sessionChanged)
      await tx.auditLog.deleteMany({
        where: {
          queueMasterId,
          entityType: {
            in: [
              "MATCH",
              "QUEUE_PLAYER",
              "COURT",
              "WORKSPACE",
              "PAYMENT",
              "FEE_CONFIG",
              "SYNERGY_TEAM",
            ],
          },
        },
      });
    const insertedAuditRows = await reconcileSyncSnapshot(
      tx,
      queueMasterId,
      merged.snapshot,
      upload.auditEvents,
      upload.operationId,
      readCurrent ? current.snapshot : undefined,
    );
    for (const recovery of recoveryPlans) {
      if (!recoverScore)
        throw conflict("SCORE_RECOVERY_NOT_ALLOWED", "Score recovery is unavailable.");
      await recoverScore(tx, recovery);
    }
    await markQueueActivity(tx, current.snapshot, merged.snapshot);
    if (sessionChanged)
      await tx.queueWorkspace.updateMany({
        where: { queueMasterId, startedAt: new Date(mergedStartedAt) },
        data: { endReason: null },
      });
    const persisted =
      readCurrent &&
      (sessionChanged || Boolean(merged.snapshot.workspace.endedAt) || recoveryPlans.length > 0)
        ? await readCurrent(tx)
        : {
            snapshot: {
              ...merged.snapshot,
              audits: [...merged.snapshot.audits, ...insertedAuditRows],
            },
          };
    if (!sessionChanged && merged.snapshot.workspace.endedAt && recoveryPlans.length === 0)
      await refreshFinalizedPublicRankingFromSnapshot(
        tx,
        queueMasterId,
        mergedStartedAt,
        persisted.snapshot,
      );
    const persistedMetadata = stampSnapshotChanges(
      merged.snapshot,
      persisted.snapshot,
      merged.metadata,
      upload.deviceId,
      new Date().toISOString(),
      state.cloudRevision + 1,
    );
    if (tx.accountSyncState.update)
      await tx.accountSyncState.update({
        where: { id: state.id },
        data: { mergeMetadata: persistedMetadata as any },
      });
    const updated = await tx.accountSyncState.findUnique({ where: { id: state.id } });
    if (!updated)
      throw conflict(
        "SYNC_CLOUD_CHANGED",
        "The sync state changed while the snapshot was being saved.",
      );
    if (receipts?.create)
      await receipts.create({
        data: {
          queueMasterId,
          operationId: upload.operationId,
          deviceId: upload.deviceId,
          cloudRevision: updated.cloudRevision,
        },
      });
    return {
      state: updated,
      alreadyApplied: false,
      snapshot: { ...persisted.snapshot, schemaVersion: 3 as const },
      metadata: persistedMetadata,
    };
  }
  if (state.lastDeviceId === upload.deviceId && state.lastOperationId === upload.operationId)
    return { state, alreadyApplied: true };
  if (!upload.force && state.cloudRevision !== upload.baseCloudRevision)
    throw conflict("SYNC_CLOUD_CHANGED", "Cloud data changed on another device.", {
      cloudRevision: state.cloudRevision,
    });
  validateSyncSnapshot(upload.snapshot);
  await assertStableNaturalKeys(tx, queueMasterId, upload.snapshot);
  const claimed = await tx.accountSyncState.updateMany({
    where: {
      id: state.id,
      version: state.version,
      ...(upload.force ? {} : { cloudRevision: upload.baseCloudRevision }),
    },
    data: {
      cloudRevision: { increment: 1 },
      schemaVersion: 2,
      lastDeviceId: upload.deviceId,
      lastOperationId: upload.operationId,
      lastSyncedAt: new Date(),
      version: { increment: 1 },
    },
  });
  if (claimed.count !== 1)
    throw conflict("SYNC_CLOUD_CHANGED", "Cloud data changed on another device.", {
      cloudRevision: state.cloudRevision,
    });
  const current = readCurrent ? await readCurrent(tx) : { snapshot: upload.snapshot };
  protectSessionScoring(upload.snapshot, current.snapshot);
  const sessionChanged =
    current.snapshot.workspace.startedAt !== upload.snapshot.workspace.startedAt;
  const sessionEnded =
    !current.snapshot.workspace.endedAt && Boolean(upload.snapshot.workspace.endedAt);
  if (sessionChanged || sessionEnded) {
    const finalSnapshot = sessionChanged ? current.snapshot : upload.snapshot;
    const endedAt = sessionChanged
      ? new Date(upload.snapshot.workspace.startedAt)
      : new Date(upload.snapshot.workspace.endedAt!);
    await finalizePublicRankingFromSnapshot(
      tx,
      queueMasterId,
      current.snapshot.workspace.startedAt,
      endedAt,
      finalSnapshot,
    );
  }
  await reconcileSyncSnapshot(
    tx,
    queueMasterId,
    upload.snapshot,
    upload.auditEvents,
    upload.operationId,
    readCurrent ? current.snapshot : undefined,
  );
  await markQueueActivity(tx, current.snapshot, upload.snapshot);
  if (sessionChanged)
    await tx.queueWorkspace.updateMany({
      where: { queueMasterId, startedAt: new Date(upload.snapshot.workspace.startedAt) },
      data: { endReason: null },
    });
  if (!sessionChanged && upload.snapshot.workspace.endedAt)
    await refreshFinalizedPublicRankingFromSnapshot(
      tx,
      queueMasterId,
      upload.snapshot.workspace.startedAt,
      upload.snapshot,
    );
  const updated = await tx.accountSyncState.findUnique({ where: { id: state.id } });
  if (!updated)
    throw conflict(
      "SYNC_CLOUD_CHANGED",
      "The sync state changed while the snapshot was being saved.",
    );
  if (receipts?.create)
    await receipts.create({
      data: {
        queueMasterId,
        operationId: upload.operationId,
        deviceId: upload.deviceId,
        cloudRevision: updated.cloudRevision,
      },
    });
  return { state: updated, alreadyApplied: false };
}
