import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { seedSyncMetadata, stampSnapshotChanges } from "@shuttle-queue/domain";
import { createApp, sweepIdleQueueSessions } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";
import { passwordHash } from "../../src/lib/auth.js";
import { persistSyncSnapshot } from "../../src/lib/sync-persistence.js";
import { withTransactionRetry } from "../../src/lib/db.js";
import { trackingHash } from "../../src/lib/ranking-tracking.js";

if (!process.env.DATABASE_URL?.startsWith("mongodb://mongo:27017/offline_sync?"))
  throw new Error("Integration tests require disposable Docker MongoDB.");
const server = createApp().listen(0);
let url: string;
const clients: Array<{ id: string; cookie: string; csrf: string }> = [];
async function call(
  client: (typeof clients)[number],
  path: string,
  body?: unknown,
  method = "PUT",
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${url}/api/v2${path}`, {
    method: body === undefined ? "GET" : method,
    headers: {
      cookie: client.cookie,
      origin: "http://localhost:3100",
      "content-type": "application/json",
      "x-csrf-token": client.csrf,
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, ...((await response.json()) as any) };
}
const upload = (client: (typeof clients)[number], remote: any, snapshot: any, extra: any = {}) =>
  call(client, "/sync/snapshot", {
    schemaVersion: 3,
    deviceId: "integration-device",
    operationId: randomUUID(),
    baseCloudRevision: remote.cloudRevision,
    force: false,
    snapshot: { ...snapshot, schemaVersion: 3 },
    baseSnapshot: remote.snapshot,
    auditEvents: [],
    ...extra,
  });
const metadataForLocalChanges = (remote: any, snapshot: any) => {
  const at = new Date().toISOString();
  return stampSnapshotChanges(
    remote.snapshot,
    snapshot,
    remote.metadata ?? seedSyncMetadata(remote.snapshot, "integration-device", at),
    "integration-device",
    at,
    remote.cloudRevision + 1,
  );
};
before(async () => {
  if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (let index = 0; index < 5; index += 1) {
    const username = `docker-sync-${index}`;
    const account = await prisma.queueMaster.create({
      data: {
        username,
        normalizedUsername: username,
        passwordHash: await passwordHash(process.env.SYNC_TEST_PASSWORD!),
        settings: { create: {} },
      },
    });
    const response = await fetch(`${url}/api/v2/auth/login`, {
      method: "POST",
      headers: { origin: "http://localhost:3100", "content-type": "application/json" },
      body: JSON.stringify({ username, password: process.env.SYNC_TEST_PASSWORD }),
    });
    const payload: any = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    clients.push({
      id: account.id,
      cookie: response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; "),
      csrf: payload.data.csrfToken,
    });
  }
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
});

test("real MongoDB: session scoring validates targets, versions, locks, and atomic fresh queues", async () => {
  const client = clients[2];
  let workspace = (await call(client, "/workspace")).data;
  assert.equal(workspace.scoringSetupRequired, true);
  const blocked = await call(
    client,
    "/matches",
    { teamA: [randomUUID()], teamB: [randomUUID()] },
    "POST",
  );
  assert.equal(blocked.status, 409);
  assert.equal(blocked.error.code, "SCORING_SETUP_REQUIRED");
  for (const pointsToWin of [0, 100, 2.5, "21", null]) {
    const invalid = await call(client, "/workspace/scoring", { pointsToWin }, "PATCH", {
      "if-match": String(workspace.version),
    });
    assert.equal(invalid.status, 422);
  }
  const configured = await call(client, "/workspace/scoring", { pointsToWin: 21 }, "PATCH", {
    "if-match": String(workspace.version),
  });
  assert.equal(configured.status, 200, JSON.stringify(configured));
  assert.deepEqual(configured.data.scoring, { pointsToWin: 21, winBy: 1, scoreCap: 21, bestOf: 1 });
  const stale = await call(client, "/workspace/scoring", { pointsToWin: 15 }, "PATCH", {
    "if-match": String(workspace.version),
  });
  assert.equal(stale.status, 409);
  workspace = configured.data;
  const match = await prisma.match.create({
    data: {
      queueMasterId: client.id,
      source: "MANUAL",
      status: "CANCELLED",
      pointsToWin: 21,
      winBy: 1,
      scoreCap: 21,
      bestOf: 1,
    },
  });
  const locked = await call(client, "/workspace/scoring", { pointsToWin: 15 }, "PATCH", {
    "if-match": String(workspace.version),
  });
  assert.equal(locked.status, 409);
  assert.equal(locked.error.code, "SCORING_LOCKED");
  assert.equal((await call(client, "/workspace")).data.scoringLocked, true);
  const invalidReset = await call(client, "/workspace/start-fresh", { pointsToWin: 0 }, "POST", {
    "if-match": String(workspace.version),
  });
  assert.equal(invalidReset.status, 422);
  assert.ok(await prisma.match.findUnique({ where: { id: match.id } }));
  const reset = await call(client, "/workspace/start-fresh", { pointsToWin: 15 }, "POST", {
    "if-match": String(workspace.version),
  });
  assert.equal(reset.status, 200, JSON.stringify(reset));
  assert.equal(reset.data.scoringTarget, 15);
  assert.equal(reset.data.scoringLocked, false);
  assert.equal(await prisma.match.count({ where: { queueMasterId: client.id } }), 0);
  const queueIds: string[] = [];
  for (const name of ["Scoring A", "Scoring B"]) {
    const player = await prisma.player.create({
      data: {
        queueMasterId: client.id,
        displayName: name,
        normalizedName: name.toLowerCase(),
        gender: "MALE",
        skillLevel: "BEGINNER",
        skillWeight: 2,
      },
    });
    const queued = await prisma.queuePlayer.create({
      data: {
        queueMasterId: client.id,
        playerId: player.id,
        displayNameSnapshot: name,
        normalizedNameSnapshot: name.toLowerCase(),
        genderSnapshot: "MALE",
        skillLevelSnapshot: "BEGINNER",
        skillWeightSnapshot: 2,
        status: "WAITING",
      },
    });
    queueIds.push(queued.id);
  }
  const [change, created] = await Promise.all([
    call(client, "/workspace/scoring", { pointsToWin: 21 }, "PATCH", {
      "if-match": String(reset.data.version),
    }),
    call(client, "/matches", { teamA: [queueIds[0]], teamB: [queueIds[1]] }, "POST"),
  ]);
  assert.ok([200, 409].includes(change.status), JSON.stringify(change));
  assert.equal(created.status, 201, JSON.stringify(created));
  workspace = (await call(client, "/workspace")).data;
  assert.equal(created.data.scoring.pointsToWin, workspace.scoringTarget);
  const ended = await call(client, "/workspace/end", {}, "POST", {
    "if-match": String(workspace.version),
  });
  assert.equal(ended.status, 200, JSON.stringify(ended));
  const endedChange = await call(client, "/workspace/scoring", { pointsToWin: 31 }, "PATCH", {
    "if-match": String(ended.data.version),
  });
  assert.equal(endedChange.status, 409);
  const unconfigured = await call(client, "/workspace/start-fresh", {}, "POST", {
    "if-match": String(ended.data.version),
  });
  assert.equal(unconfigured.data.scoringSetupRequired, true);
});

test("real MongoDB: only committed queue activity resets the idle clock", async () => {
  const client = clients[3];
  await call(client, "/workspace");
  const staleAt = new Date(Date.now() - 3 * 60 * 60_000);
  await prisma.queueWorkspace.update({
    where: { queueMasterId: client.id },
    data: { lastQueueActivityAt: staleAt },
  });
  const activityAt = () =>
    prisma.queueWorkspace.findUniqueOrThrow({
      where: { queueMasterId: client.id },
      select: { lastQueueActivityAt: true },
    });

  await call(client, "/workspace");
  await call(client, "/queue");
  assert.equal((await activityAt()).lastQueueActivityAt?.getTime(), staleAt.getTime());

  const settings = (await call(client, "/settings")).data;
  const noOpSettingsSave = await call(client, "/settings", {}, "PATCH", {
    "if-match": String(settings.version),
  });
  assert.equal(noOpSettingsSave.status, 200, JSON.stringify(noOpSettingsSave));
  assert.equal((await activityAt()).lastQueueActivityAt?.getTime(), staleAt.getTime());

  const failedRosterChange = await call(client, "/queue/players", { playerIds: [] }, "POST");
  assert.equal(failedRosterChange.status, 422);
  assert.equal((await activityAt()).lastQueueActivityAt?.getTime(), staleAt.getTime());

  const accountPlayer = await call(
    client,
    "/players",
    { displayName: "Idle Timer Player", gender: "MALE", skillLevel: "BEGINNER" },
    "POST",
  );
  assert.equal(accountPlayer.status, 201, JSON.stringify(accountPlayer));
  assert.equal((await activityAt()).lastQueueActivityAt?.getTime(), staleAt.getTime());

  const currentSettings = (await call(client, "/settings")).data;
  const sessionRuleChange = await call(
    client,
    "/settings",
    { minimumRestMinutes: currentSettings.minimumRestMinutes + 1 },
    "PATCH",
    { "if-match": String(currentSettings.version) },
  );
  assert.equal(sessionRuleChange.status, 200, JSON.stringify(sessionRuleChange));
  assert.ok((await activityAt()).lastQueueActivityAt!.getTime() > staleAt.getTime());

  await prisma.queueWorkspace.update({
    where: { queueMasterId: client.id },
    data: { lastQueueActivityAt: staleAt },
  });

  const added = await call(
    client,
    "/queue/players",
    { playerIds: [accountPlayer.data.id] },
    "POST",
  );
  assert.equal(added.status, 201, JSON.stringify(added));
  assert.ok((await activityAt()).lastQueueActivityAt!.getTime() > staleAt.getTime());

  const syncBefore = (await call(client, "/sync/snapshot")).data;
  const local = structuredClone(syncBefore.snapshot);
  local.queuePlayers[0].status = "WAITING";
  local.queuePlayers[0].checkedInAt = new Date().toISOString();
  local.queuePlayers[0].queueEnteredAt = new Date().toISOString();
  await prisma.queueWorkspace.update({
    where: { queueMasterId: client.id },
    data: { lastQueueActivityAt: staleAt },
  });
  const syncUpdated = await upload(client, syncBefore, local, {
    metadata: metadataForLocalChanges(syncBefore, local),
  });
  assert.equal(syncUpdated.status, 200, JSON.stringify(syncUpdated));
  assert.ok((await activityAt()).lastQueueActivityAt!.getTime() > staleAt.getTime());
});

test("real MongoDB: an idle sweep and a roster mutation cannot cross session closure", async () => {
  const client = clients[4];
  await call(client, "/workspace");
  const player = await prisma.player.create({
    data: {
      queueMasterId: client.id,
      displayName: "Idle Race Player",
      normalizedName: "idle race player",
      gender: "MALE",
      skillLevel: "BEGINNER",
      skillWeight: 2,
    },
  });
  const staleAt = new Date(Date.now() - 3 * 60 * 60_000);
  await prisma.queueWorkspace.update({
    where: { queueMasterId: client.id },
    data: { lastQueueActivityAt: staleAt },
  });
  const now = new Date();
  const [endedCount, added] = await Promise.all([
    sweepIdleQueueSessions(now, true),
    call(client, "/queue/players", { playerIds: [player.id] }, "POST"),
  ]);
  const workspace = await prisma.queueWorkspace.findUniqueOrThrow({
    where: { queueMasterId: client.id },
  });
  assert.ok(endedCount === 0 || endedCount === 1);
  if (added.status === 201) {
    assert.equal(endedCount, 0);
    assert.equal(workspace.endedAt, null);
    assert.ok(workspace.lastQueueActivityAt!.getTime() > staleAt.getTime());
    assert.equal(await prisma.queuePlayer.count({ where: { queueMasterId: client.id } }), 1);
  } else {
    assert.equal(added.status, 409, JSON.stringify(added));
    assert.ok(["SESSION_ENDED", "SESSION_CHANGED"].includes(added.error.code));
    assert.equal(endedCount, 1);
    assert.ok(workspace.endedAt);
    assert.equal(await prisma.queuePlayer.count({ where: { queueMasterId: client.id } }), 0);
  }
});

test("real MongoDB: idle sessions finalize once and an offline score recovers through reviewed sync", async () => {
  const client = clients[2];
  let workspace = (await call(client, "/workspace")).data;
  const configured = await call(client, "/workspace/scoring", { pointsToWin: 15 }, "PATCH", {
    "if-match": String(workspace.version),
  });
  assert.equal(configured.status, 200, JSON.stringify(configured));
  workspace = configured.data;

  const queuePlayerIds: string[] = [];
  for (const name of ["Idle A", "Idle B"]) {
    const player = await prisma.player.create({
      data: {
        queueMasterId: client.id,
        displayName: name,
        normalizedName: name.toLowerCase(),
        gender: "MALE",
        skillLevel: "BEGINNER",
        skillWeight: 2,
      },
    });
    const queued = await prisma.queuePlayer.create({
      data: {
        queueMasterId: client.id,
        playerId: player.id,
        displayNameSnapshot: name,
        normalizedNameSnapshot: name.toLowerCase(),
        genderSnapshot: "MALE",
        skillLevelSnapshot: "BEGINNER",
        skillWeightSnapshot: 2,
        status: "PLAYING",
        checkedInAt: new Date(),
        queueEnteredAt: new Date(),
      },
    });
    queuePlayerIds.push(queued.id);
  }
  const matchId = randomUUID();
  const court = await prisma.court.create({
    data: {
      queueMasterId: client.id,
      name: "Idle Court",
      normalizedName: "idle court",
      status: "OCCUPIED",
      currentMatchId: matchId,
    },
  });
  const startedAt = new Date();
  const match = await prisma.match.create({
    data: {
      id: matchId,
      queueMasterId: client.id,
      courtId: court.id,
      courtIdSnapshot: court.id,
      courtNameSnapshot: court.name,
      status: "IN_PROGRESS",
      source: "MANUAL",
      pointsToWin: 15,
      winBy: 1,
      scoreCap: 15,
      bestOf: 1,
      startedAt,
    },
  });
  await prisma.matchParticipant.createMany({
    data: queuePlayerIds.map((queuePlayerId, index) => ({
      matchId: match.id,
      queuePlayerId,
      team: index === 0 ? "A" : "B",
      teamSlot: 1,
    })),
  });
  await prisma.queuePlayer.updateMany({
    where: { id: { in: queuePlayerIds } },
    data: { currentMatchId: match.id },
  });
  await prisma.queueFeeConfig.upsert({
    where: { queueMasterId: client.id },
    create: {
      queueMasterId: client.id,
      mode: "EQUAL_SPLIT",
      fixedAmountPerPlayerMinor: null,
      expectedQueueCostMinor: 1000,
      noShowPenaltyMinor: 0,
    },
    update: {
      mode: "EQUAL_SPLIT",
      fixedAmountPerPlayerMinor: null,
      expectedQueueCostMinor: 1000,
      noShowPenaltyMinor: 0,
      frozenAt: null,
    },
  });
  const publicToken = randomUUID();
  const createdPublication = await prisma.publicRankingPublication.create({
    data: {
      queueMasterId: client.id,
      sessionStartedAt: workspace.startedAt,
      publicToken,
    },
  });
  const visitKey = randomBytes(32).toString("hex");
  const blockedPublicRead = await call(client, `/public/rankings/${publicToken}`);
  assert.equal(blockedPublicRead.status, 403);
  const visit = await call(client, `/public/rankings/${publicToken}/visits`, {}, "POST", {
    "x-ranking-visit-key": visitKey,
  });
  assert.equal(visit.status, 201, JSON.stringify(visit));
  const granted = await call(
    client,
    `/public/rankings/${publicToken}/visits/location`,
    { status: "GRANTED", latitude: 14.6, longitude: 121, accuracy: 10 },
    "PATCH",
    { "x-ranking-visit-key": visitKey },
  );
  assert.equal(granted.status, 200, JSON.stringify(granted));
  const livePublicRead = await call(client, `/public/rankings/${publicToken}`, undefined, "GET", {
    "x-ranking-visit-key": visitKey,
  });
  assert.equal(livePublicRead.data.state, "LIVE");
  const syncBeforeEnd = (await call(client, "/sync/snapshot")).data;
  const sweepAt = new Date();
  const idleActivity = new Date(sweepAt.getTime() - 2 * 60 * 60_000 + 60_000);
  await prisma.queueWorkspace.update({
    where: { queueMasterId: client.id },
    data: { lastQueueActivityAt: idleActivity },
  });

  assert.equal(await sweepIdleQueueSessions(sweepAt, false), 0);
  assert.equal(await sweepIdleQueueSessions(sweepAt, true), 0);
  const endAt = new Date(sweepAt.getTime() + 60_000);
  const simultaneousSweeps = await Promise.all([
    sweepIdleQueueSessions(endAt, true),
    sweepIdleQueueSessions(endAt, true),
  ]);
  assert.deepEqual(simultaneousSweeps.sort(), [0, 1]);

  const ended = await prisma.queueWorkspace.findUniqueOrThrow({
    where: { queueMasterId: client.id },
  });
  assert.equal(ended.endReason, "IDLE");
  assert.equal(ended.endedAt?.getTime(), endAt.getTime());
  const cancelled = await prisma.match.findUniqueOrThrow({ where: { id: match.id } });
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.cancellationReason, "Session ended after inactivity");
  const releasedCourt = await prisma.court.findUniqueOrThrow({ where: { id: court.id } });
  assert.equal(releasedCourt.status, "AVAILABLE");
  assert.equal(releasedCourt.currentMatchId, null);
  const checkedOut = await prisma.queuePlayer.findMany({ where: { id: { in: queuePlayerIds } } });
  assert.ok(checkedOut.every((player) => player.status === "CHECKED_OUT"));
  assert.ok(checkedOut.every((player) => player.checkedOutAt?.getTime() === endAt.getTime()));
  assert.ok(checkedOut.every((player) => player.amountDueMinor === 0));
  assert.ok(
    (await prisma.queueFeeConfig.findUniqueOrThrow({ where: { queueMasterId: client.id } }))
      .frozenAt,
  );
  const publication = await prisma.publicRankingPublication.findFirstOrThrow({
    where: { queueMasterId: client.id, finalizedAt: { not: null } },
  });
  assert.equal(publication.sessionEndedAt?.getTime(), endAt.getTime());
  assert.ok(publication.finalSnapshot);
  assert.ok(
    await prisma.auditLog.findFirst({
      where: { queueMasterId: client.id, action: "SESSION_AUTO_ENDED_IDLE" },
    }),
  );
  const finalPublicRead = await call(client, `/public/rankings/${publicToken}`, undefined, "GET", {
    "x-ranking-visit-key": visitKey,
  });
  assert.equal(finalPublicRead.data.state, "FINAL");

  const remoteAfterEnd = (await call(client, "/sync/snapshot")).data;
  const local = structuredClone(syncBeforeEnd.snapshot);
  const offlineEditedQueuePlayer = local.queuePlayers.find(
    (player: any) => player.id === queuePlayerIds[0],
  );
  assert.ok(offlineEditedQueuePlayer);
  const offlineEditedPlayer = local.players.find(
    (player: any) => player.id === offlineEditedQueuePlayer.playerId,
  );
  assert.ok(offlineEditedPlayer);
  offlineEditedPlayer.displayName = "Idle A Offline Edit";
  const localMatch = local.matches.find((item: any) => item.id === match.id);
  assert.ok(localMatch);
  const revisionId = randomUUID();
  const gameId = randomUUID();
  const completedAt = new Date(endAt.getTime() - 30_000).toISOString();
  localMatch.status = "COMPLETED";
  localMatch.completedAt = completedAt;
  localMatch.cancelledAt = null;
  localMatch.cancellationReason = null;
  localMatch.winnerTeam = "A";
  localMatch.currentRevisionId = revisionId;
  localMatch.scoreRevisions = [
    {
      id: revisionId,
      matchId: match.id,
      revisionNumber: 1,
      winnerTeam: "A",
      reason: null,
      supersedesRevisionId: null,
      createdAt: completedAt,
      games: [
        {
          id: gameId,
          scoreRevisionId: revisionId,
          gameNumber: 1,
          teamAScore: 15,
          teamBScore: 10,
          winnerTeam: "A",
        },
      ],
    },
  ];
  const localMetadata = metadataForLocalChanges(syncBeforeEnd, local);
  const review = await upload(client, syncBeforeEnd, local, { metadata: localMetadata });
  assert.equal(review.status, 409, JSON.stringify(review));
  assert.equal(review.error.code, "SYNC_REVIEW_REQUIRED");
  const scoreConflict = review.error.details.conflicts.find(
    (item: any) => item.key === `matches/${match.id}/$record`,
  );
  assert.equal(scoreConflict.scoreRecovery.available, true);
  const genericKeepLocal = await upload(client, syncBeforeEnd, local, {
    metadata: localMetadata,
    resolutions: { [scoreConflict.key]: { choice: "local" } },
    reviewedCloudRevision: remoteAfterEnd.cloudRevision,
  });
  assert.equal(genericKeepLocal.status, 409);
  assert.equal(genericKeepLocal.error.code, "SCORE_RECOVERY_REQUIRES_REVIEW");
  const choices = Object.fromEntries(
    review.error.details.conflicts.map((item: any) => [
      item.key,
      {
        choice:
          item.key === scoreConflict.key
            ? "recover-score"
            : item.key.startsWith("queuePlayers/")
              ? "local"
              : "cloud",
      },
    ]),
  );
  const operationId = randomUUID();
  const recoveryBody = {
    resolutions: choices,
    reviewedCloudRevision: remoteAfterEnd.cloudRevision,
    operationId,
  };
  const recovered = await upload(client, syncBeforeEnd, local, {
    ...recoveryBody,
    metadata: localMetadata,
  });
  assert.equal(recovered.status, 200, JSON.stringify(recovered));
  const completed = await prisma.match.findUniqueOrThrow({ where: { id: match.id } });
  assert.equal(completed.status, "COMPLETED");
  assert.equal(
    (await prisma.queuePlayer.findUniqueOrThrow({ where: { id: queuePlayerIds[0] } }))
      .displayNameSnapshot,
    "Idle A Offline Edit",
  );
  const stillEnded = await prisma.queueWorkspace.findUniqueOrThrow({
    where: { queueMasterId: client.id },
  });
  assert.equal(stillEnded.endedAt?.getTime(), endAt.getTime());
  assert.equal(stillEnded.endReason, "IDLE");
  const recoveredPlayers = await prisma.queuePlayer.findMany({
    where: { id: { in: queuePlayerIds } },
  });
  assert.ok(recoveredPlayers.every((player) => player.status === "CHECKED_OUT"));
  assert.equal(
    recoveredPlayers.find((player) => player.id === queuePlayerIds[0])?.matchesPlayed,
    1,
  );
  assert.ok(recoveredPlayers.every((player) => player.amountDueMinor === 500));
  const replay = await upload(client, syncBeforeEnd, local, {
    ...recoveryBody,
    metadata: localMetadata,
  });
  assert.equal(replay.status, 200, JSON.stringify(replay));
  assert.equal(replay.data.alreadyApplied, true);
  assert.equal(
    await prisma.auditLog.count({
      where: { queueMasterId: client.id, action: "MATCH_SCORE_RECOVERED_AFTER_IDLE_END" },
    }),
    1,
  );
  const finalPublication = await prisma.publicRankingPublication.findUniqueOrThrow({
    where: { id: createdPublication.id },
  });
  const finalSnapshot = finalPublication.finalSnapshot as any;
  assert.ok(finalSnapshot);
  assert.equal(finalSnapshot.matches.length, 1);
  assert.deepEqual(
    finalSnapshot.matches[0]?.games.map((game: any) => [game.teamAScore, game.teamBScore]),
    [[15, 10]],
  );
  const refreshedPublicRead = await call(
    client,
    `/public/rankings/${publicToken}`,
    undefined,
    "GET",
    { "x-ranking-visit-key": visitKey },
  );
  assert.equal(refreshedPublicRead.data.state, "FINAL");
  assert.equal(
    refreshedPublicRead.data.rankings.find((row: any) => row.player === "Idle A Offline Edit")
      ?.wins,
    1,
  );
  const publicPlayerKey = refreshedPublicRead.data.rankings.find(
    (row: any) => row.player === "Idle A Offline Edit",
  )?.playerKey;
  const recoveredPublicHistory = await call(
    client,
    `/public/rankings/${publicToken}/players/${publicPlayerKey}/history`,
    undefined,
    "GET",
    { "x-ranking-visit-key": visitKey },
  );
  assert.deepEqual(
    recoveredPublicHistory.data.matches[0]?.games.map((game: any) => [
      game.teamAScore,
      game.teamBScore,
    ]),
    [[15, 10]],
  );
});

test("real MongoDB: sync snapshots negotiate gzip without changing the envelope", async () => {
  const client = clients[0];
  const response = await fetch(`${url}/api/v2/sync/snapshot`, {
    headers: {
      cookie: client.cookie,
      origin: "http://localhost:3100",
      "accept-encoding": "gzip",
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-encoding"), "gzip");
  const payload: any = await response.json();
  assert.equal(payload.data.schemaVersion, 2);
  assert.equal(payload.data.snapshot.queueMasterId, client.id);
  assert.equal(typeof payload.requestId, "string");
});

test("real MongoDB: ten successive snapshots and accepted-operation replay", async () => {
  const client = clients[0];
  for (let cycle = 0; cycle < 10; cycle += 1) {
    const remote = (await call(client, "/sync/snapshot")).data;
    const snapshot = structuredClone(remote.snapshot);
    snapshot.players.push({
      id: randomUUID(),
      displayName: `Cycle ${cycle}`,
      gender: "MALE",
      skillLevel: "BEGINNER",
      skillWeight: 2,
      status: "ACTIVE",
    });
    const operationId = randomUUID();
    const result = await upload(client, remote, snapshot, { operationId });
    assert.equal(result.status, 200, JSON.stringify(result));
    const replay = await upload(client, remote, snapshot, { operationId });
    assert.equal(replay.status, 200, JSON.stringify(replay));
    assert.equal(replay.data.alreadyApplied, true);
    assert.equal(replay.data.cloudRevision, result.data.cloudRevision);
    assert.equal(await prisma.player.count({ where: { queueMasterId: client.id } }), cycle + 1);
  }
});
test("real MongoDB: valid player-name swaps preserve existing identities", async () => {
  const client = clients[0];
  const remote = (await call(client, "/sync/snapshot")).data;
  const snapshot = structuredClone(remote.snapshot);
  [snapshot.players[0].displayName, snapshot.players[1].displayName] = [
    snapshot.players[1].displayName,
    snapshot.players[0].displayName,
  ];
  const result = await upload(client, remote, snapshot);
  assert.equal(result.status, 200, JSON.stringify(result));
  for (const player of snapshot.players)
    assert.equal(
      (await prisma.player.findUniqueOrThrow({ where: { id: player.id } })).displayName,
      player.displayName,
    );
});
test("real MongoDB: online writes do not downgrade an upgraded account", async () => {
  const client = clients[0];
  const before = await prisma.accountSyncState.findUniqueOrThrow({
    where: { queueMasterId: client.id },
  });
  const result = await call(
    client,
    "/players",
    { displayName: "Online addition", gender: "FEMALE", skillLevel: "BEGINNER" },
    "POST",
  );
  assert.equal(result.status, 201, JSON.stringify(result));
  const deadline = Date.now() + 2000;
  let current = await prisma.accountSyncState.findUniqueOrThrow({
    where: { queueMasterId: client.id },
  });
  while (current.cloudRevision <= before.cloudRevision && Date.now() < deadline)
    current = await prisma.accountSyncState.findUniqueOrThrow({
      where: { queueMasterId: client.id },
    });
  assert.ok(current.cloudRevision > before.cloudRevision);
  assert.equal(current.schemaVersion, 3);
});
test("real MongoDB: legacy v2 colliding record IDs receive safe identity errors", async () => {
  const client = clients[1];
  const remote = (await call(client, "/sync/snapshot")).data;
  const foreign = await prisma.player.findFirstOrThrow({ where: { queueMasterId: clients[0].id } });
  const snapshot = structuredClone(remote.snapshot);
  snapshot.players.push({
    id: foreign.id,
    displayName: "Colliding identity",
    gender: "MALE",
    skillLevel: "BEGINNER",
    skillWeight: 2,
    status: "ACTIVE",
  });
  const result = await call(client, "/sync/snapshot", {
    schemaVersion: 2,
    deviceId: "legacy-device",
    operationId: randomUUID(),
    baseCloudRevision: remote.cloudRevision,
    force: false,
    snapshot,
    auditEvents: [],
  });
  assert.equal(result.status, 409, JSON.stringify(result));
  assert.equal(result.error.code, "SYNC_IDENTITY_CONFLICT", JSON.stringify(result));
});
test("real MongoDB: incompatible concurrent profile edits roll back with review details", async () => {
  const client = clients[0];
  const base = (await call(client, "/sync/snapshot")).data;
  const local = structuredClone(base.snapshot);
  const cloud = structuredClone(base.snapshot);
  local.players[0].displayName = "Local edit";
  cloud.players[0].displayName = "Cloud edit";
  assert.equal((await upload(client, base, cloud)).status, 200);
  const result = await upload(client, base, local);
  assert.equal(result.status, 409, JSON.stringify(result));
  assert.equal(result.error.code, "SYNC_REVIEW_REQUIRED");
  assert.ok(result.error.details.conflicts.some((item: any) => item.field === "displayName"));
  assert.equal(
    (await prisma.player.findUniqueOrThrow({ where: { id: local.players[0].id } })).displayName,
    "Cloud edit",
  );
});
test("real MongoDB: malformed v3 and foreign IDs are rejected atomically", async () => {
  const client = clients[1];
  const remote = (await call(client, "/sync/snapshot")).data;
  const malformed = await upload(client, remote, {
    ...remote.snapshot,
    matches: [{ id: "invalid" }],
  });
  assert.equal(malformed.status, 422, JSON.stringify(malformed));
  const foreign = await prisma.player.findFirstOrThrow({ where: { queueMasterId: clients[0].id } });
  const snapshot = structuredClone(remote.snapshot);
  snapshot.players.push({
    id: foreign.id,
    displayName: "Foreign ID",
    gender: "MALE",
    skillLevel: "BEGINNER",
    skillWeight: 2,
    status: "ACTIVE",
  });
  const denied = await upload(client, remote, snapshot);
  assert.equal(denied.status, 409, JSON.stringify(denied));
  assert.equal(await prisma.player.count({ where: { queueMasterId: client.id } }), 0);
});

test("real MongoDB: conflicting offline scores can be reviewed without revision-key collisions", async () => {
  const client = clients[0];
  const base = (await call(client, "/sync/snapshot")).data;
  const snapshot = structuredClone(base.snapshot);
  const matchId = randomUUID(),
    revisionId = randomUUID(),
    courtId = randomUUID();
  const at = new Date().toISOString();
  const players = snapshot.players.slice(0, 4);
  snapshot.queuePlayers = players.map((player: any) => ({
    id: randomUUID(),
    playerId: player.id,
    displayName: player.displayName,
    gender: player.gender,
    skillLevel: player.skillLevel,
    skillWeight: player.skillWeight,
    status: "WAITING",
    queueEnteredAt: at,
    checkedInAt: at,
    checkedOutAt: null,
    restStartedAt: null,
    lastMatchEndedAt: null,
    currentMatchId: null,
    matchesPlayed: 0,
    wins: 0,
    losses: 0,
    pointsFor: 0,
    pointsAgainst: 0,
    amountDueMinor: 0,
    manualPriority: 0,
    priorityReason: null,
    latePenaltyState: null,
    latePenaltyAppliedAt: null,
    version: 1,
  }));
  snapshot.courts = [
    {
      id: courtId,
      name: "Score court",
      normalizedName: "score court",
      displayOrder: 0,
      status: "AVAILABLE",
      currentMatchId: null,
      closedAt: null,
      version: 1,
    },
  ];
  snapshot.workspace.scoringTarget = 31;
  snapshot.matches = [
    {
      id: matchId,
      courtId,
      courtIdSnapshot: courtId,
      courtNameSnapshot: "Score court",
      status: "COMPLETED",
      source: "MANUAL",
      matchmakingMode: null,
      algorithmVersion: null,
      suggestionKey: null,
      suggestionExplanation: null,
      pointsToWin: 31,
      winBy: 1,
      scoreCap: 31,
      bestOf: 1,
      queuedAt: at,
      startedAt: at,
      completedAt: at,
      cancelledAt: null,
      cancellationReason: null,
      winnerTeam: "A",
      currentRevisionId: revisionId,
      version: 1,
      participants: snapshot.queuePlayers.map((row: any, index: number) => ({
        id: randomUUID(),
        matchId,
        queuePlayerId: row.id,
        team: index < 2 ? "A" : "B",
        teamSlot: (index % 2) + 1,
        priorQueueEnteredAt: at,
      })),
      scoreRevisions: [
        {
          id: revisionId,
          matchId,
          revisionNumber: 1,
          winnerTeam: "A",
          reason: null,
          supersedesRevisionId: null,
          createdAt: at,
          games: [
            {
              id: randomUUID(),
              scoreRevisionId: revisionId,
              gameNumber: 1,
              teamAScore: 31,
              teamBScore: 10,
              winnerTeam: "A",
            },
          ],
        },
      ],
    },
  ];
  const seeded = await upload(client, base, snapshot);
  assert.equal(seeded.status, 200, JSON.stringify(seeded));
  const baseline = (await call(client, "/sync/snapshot")).data;
  const corrected = (score: number) => {
    const next = structuredClone(baseline.snapshot);
    const id = randomUUID();
    next.matches[0].currentRevisionId = id;
    next.matches[0].scoreRevisions.push({
      id,
      matchId,
      revisionNumber: 2,
      winnerTeam: "A",
      reason: "Offline correction",
      supersedesRevisionId: revisionId,
      createdAt: at,
      games: [
        {
          id: randomUUID(),
          scoreRevisionId: id,
          gameNumber: 1,
          teamAScore: 31,
          teamBScore: score,
          winnerTeam: "A",
        },
      ],
    });
    return next;
  };
  const cloud = corrected(15),
    local = corrected(20);
  assert.equal((await upload(client, baseline, cloud)).status, 200);
  const review = await upload(client, baseline, local);
  assert.equal(review.status, 409, JSON.stringify(review));
  const stateBefore = await prisma.accountSyncState.findUniqueOrThrow({
    where: { queueMasterId: client.id },
  });
  const resolved = await upload(client, baseline, local, {
    resolutions: Object.fromEntries(
      review.error.details.conflicts.map((item: any) => [item.key, { choice: "local" }]),
    ),
    reviewedCloudRevision: review.error.details.cloudRevision,
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved));
  assert.equal(await prisma.matchScoreRevision.count({ where: { matchId } }), 2);
  assert.equal(
    (await prisma.accountSyncState.findUniqueOrThrow({ where: { queueMasterId: client.id } }))
      .cloudRevision,
    stateBefore.cloudRevision + 1,
  );
  assert.ok(
    resolved.data.snapshot.matches[0].scoreRevisions.some(
      (row: any) => row.id === local.matches[0].currentRevisionId,
    ),
  );
});

test("real MongoDB: a failure after reconciliation rolls back records, revision and receipt", async () => {
  const client = clients[0];
  const remote = (await call(client, "/sync/snapshot")).data;
  const snapshot = structuredClone(remote.snapshot);
  const playerId = randomUUID(),
    operationId = randomUUID();
  snapshot.players.push({
    id: playerId,
    displayName: "Rolled back",
    gender: "MALE",
    skillLevel: "BEGINNER",
    skillWeight: 2,
    status: "ACTIVE",
  });
  const before = await prisma.accountSyncState.findUniqueOrThrow({
    where: { queueMasterId: client.id },
  });
  await assert.rejects(
    () =>
      withTransactionRetry(async (tx) => {
        await persistSyncSnapshot(
          tx,
          {
            schemaVersion: 3,
            deviceId: "rollback",
            operationId,
            baseCloudRevision: remote.cloudRevision,
            snapshot,
            baseSnapshot: remote.snapshot,
            force: false,
            auditEvents: [{ action: "ROLLBACK_TEST" }],
          },
          client.id,
        );
        throw new Error("Injected failure after writes");
      }),
    /Injected failure/,
  );
  assert.equal(await prisma.player.findUnique({ where: { id: playerId } }), null);
  assert.equal(
    await prisma.syncOperationReceipt.findUnique({
      where: { queueMasterId_operationId: { queueMasterId: client.id, operationId } },
    }),
    null,
  );
  assert.equal(
    await prisma.auditLog.count({ where: { queueMasterId: client.id, action: "ROLLBACK_TEST" } }),
    0,
  );
  assert.equal(
    (await prisma.accountSyncState.findUniqueOrThrow({ where: { queueMasterId: client.id } }))
      .cloudRevision,
    before.cloudRevision,
  );
});

test("real MongoDB: stale conflict resolutions cannot overwrite intervening cloud work", async () => {
  const client = clients[0];
  const remote = (await call(client, "/sync/snapshot")).data;
  const snapshot = structuredClone(remote.snapshot);
  snapshot.players[0].displayName = "Stale resolution";
  const result = await upload(client, remote, snapshot, {
    resolutions: { "players/unused/displayName": { choice: "local" } },
    reviewedCloudRevision: remote.cloudRevision - 1,
  });
  assert.equal(result.status, 409);
  assert.equal(result.error.code, "SYNC_REVIEW_STALE");
});

test("real MongoDB: ten pairs of simultaneous uploads merge with one receipt and audit per upload", async () => {
  const client = clients[0];
  for (let round = 0; round < 10; round += 1) {
    const base = (await call(client, "/sync/snapshot")).data;
    const beforeReceipts = await prisma.syncOperationReceipt.count({
      where: { queueMasterId: client.id },
    });
    const left = structuredClone(base.snapshot),
      right = structuredClone(base.snapshot);
    const additions = ["A", "B"].map((side) => ({
      id: randomUUID(),
      displayName: "Concurrent " + round + " " + side,
      gender: "MALE",
      skillLevel: "BEGINNER",
      skillWeight: 2,
      status: "ACTIVE",
    }));
    left.players.push(additions[0]);
    right.players.push(additions[1]);
    const results = await Promise.all([
      upload(client, base, left, {
        deviceId: "left",
        auditEvents: [{ action: "PARALLEL_UPLOAD", entityId: additions[0].id }],
      }),
      upload(client, base, right, {
        deviceId: "right",
        auditEvents: [{ action: "PARALLEL_UPLOAD", entityId: additions[1].id }],
      }),
    ]);
    for (const result of results) assert.equal(result.status, 200, JSON.stringify(result));
    for (const result of results)
      assert.ok(
        result.data.snapshot.audits.some(
          (event: any) =>
            event.action === "PARALLEL_UPLOAD" &&
            additions.some((addition) => addition.id === event.entityId),
        ),
      );
    assert.equal(
      await prisma.player.count({
        where: { queueMasterId: client.id, id: { in: additions.map((row) => row.id) } },
      }),
      2,
    );
    assert.equal(
      await prisma.syncOperationReceipt.count({ where: { queueMasterId: client.id } }),
      beforeReceipts + 2,
    );
    assert.equal(
      await prisma.auditLog.count({
        where: {
          queueMasterId: client.id,
          action: "PARALLEL_UPLOAD",
          entityId: { in: additions.map((row) => row.id) },
        },
      }),
      2,
    );
    assert.equal(
      (await prisma.accountSyncState.findUniqueOrThrow({ where: { queueMasterId: client.id } }))
        .cloudRevision,
      base.cloudRevision + 2,
    );
  }
});

test("real MongoDB: a stale session cannot silently restore queue records after reset", async () => {
  const client = clients[0];
  const base = (await call(client, "/sync/snapshot")).data;
  const local = structuredClone(base.snapshot);
  local.matches[0].cancellationReason = "A pending edit from the previous session";
  const reset = await call(client, "/workspace/start-fresh", {}, "POST", {
    "if-match": String(base.snapshot.workspace.version),
  });
  assert.equal(reset.status, 200, JSON.stringify(reset));
  const stale = await upload(client, base, local);
  assert.equal(stale.status, 409, JSON.stringify(stale));
  assert.equal(stale.error.code, "SYNC_REVIEW_REQUIRED");
  assert.equal(await prisma.match.count({ where: { queueMasterId: client.id } }), 0);
});

test("real MongoDB: legacy receipts survive later operations and cannot downgrade v3", async () => {
  const client = clients[1];
  const remote = (await call(client, "/sync/snapshot")).data;
  const snapshot = structuredClone(remote.snapshot);
  const playerId = randomUUID(),
    operationId = randomUUID();
  snapshot.players.push({
    id: playerId,
    displayName: "Legacy original",
    gender: "MALE",
    skillLevel: "BEGINNER",
    skillWeight: 2,
    status: "ACTIVE",
  });
  const body = {
    schemaVersion: 2,
    deviceId: "legacy",
    operationId,
    baseCloudRevision: remote.cloudRevision,
    force: false,
    snapshot,
    auditEvents: [{ action: "LEGACY_ONCE" }],
  };
  const first = await call(client, "/sync/snapshot", body);
  assert.equal(first.status, 200, JSON.stringify(first));
  const next = structuredClone(snapshot);
  next.players[0].displayName = "Legacy latest";
  const later = await call(client, "/sync/snapshot", {
    ...body,
    operationId: randomUUID(),
    baseCloudRevision: first.data.cloudRevision,
    snapshot: next,
    auditEvents: [],
  });
  assert.equal(later.status, 200, JSON.stringify(later));
  const replay = await call(client, "/sync/snapshot", body);
  assert.equal(replay.status, 200, JSON.stringify(replay));
  assert.equal(replay.data.alreadyApplied, true);
  assert.equal(
    (await prisma.player.findUniqueOrThrow({ where: { id: playerId } })).displayName,
    "Legacy latest",
  );
  assert.equal(
    await prisma.auditLog.count({ where: { queueMasterId: client.id, action: "LEGACY_ONCE" } }),
    1,
  );
  const baseline = (await call(client, "/sync/snapshot")).data;
  assert.equal((await upload(client, baseline, baseline.snapshot)).status, 200);
  const denied = await call(client, "/sync/snapshot", body);
  assert.equal(denied.status, 409);
  assert.equal(denied.error.code, "SYNC_CLIENT_UPGRADE_REQUIRED");
});

test("real MongoDB: public ranking archives paginate, isolate owners, and clamp after revocation", async () => {
  const archiveClient = clients[4];
  const workspace = (await call(archiveClient, "/workspace")).data;
  const currentStartedAt = new Date(workspace.startedAt);
  await prisma.publicRankingVisit.deleteMany({
    where: { link: { queueMasterId: archiveClient.id } },
  });
  await prisma.publicRankingLink.deleteMany({ where: { queueMasterId: archiveClient.id } });
  await prisma.publicRankingPublication.deleteMany({
    where: { queueMasterId: archiveClient.id },
  });

  const createPublication = async (
    sessionStartedAt: Date,
    options: { enabled?: boolean; revokedAt?: Date; issuedAt?: Date } = {},
  ) => {
    const publicToken = randomUUID();
    const publication = await prisma.publicRankingPublication.create({
      data: {
        queueMasterId: archiveClient.id,
        sessionStartedAt,
        publicToken,
        enabled: options.enabled ?? true,
        revokedAt: options.revokedAt ?? null,
        publishedAt: sessionStartedAt,
      },
    });
    const link = await prisma.publicRankingLink.create({
      data: {
        publicationId: publication.id,
        queueMasterId: archiveClient.id,
        tokenHash: trackingHash(publicToken),
        ...(options.issuedAt ? { issuedAt: options.issuedAt } : {}),
        ...(options.revokedAt ? { revokedAt: options.revokedAt } : {}),
      },
    });
    return { publication, link };
  };

  const archives = [];
  for (let index = 0; index < 12; index += 1) {
    archives.push(
      await createPublication(new Date(currentStartedAt.getTime() - (index + 1) * 86_400_000)),
    );
  }
  const current = await createPublication(currentStartedAt);
  await createPublication(new Date(currentStartedAt.getTime() - 13 * 86_400_000), {
    enabled: false,
  });
  const revoked = await createPublication(new Date(currentStartedAt.getTime() - 14 * 86_400_000), {
    enabled: false,
    revokedAt: new Date(),
    issuedAt: new Date(Date.now() + 60_000),
  });
  const foreign = await prisma.publicRankingPublication.create({
    data: {
      queueMasterId: clients[0].id,
      sessionStartedAt: archives[0].publication.sessionStartedAt,
      publicToken: randomUUID(),
    },
  });

  const first = await call(archiveClient, "/workspace/public-rankings/archives?page=1");
  const second = await call(archiveClient, "/workspace/public-rankings/archives?page=2");
  const third = await call(archiveClient, "/workspace/public-rankings/archives?page=3");
  assert.equal(first.status, 200, JSON.stringify(first));
  assert.equal(second.status, 200, JSON.stringify(second));
  assert.equal(third.status, 200, JSON.stringify(third));
  assert.deepEqual(
    [first.data.items.length, second.data.items.length, third.data.items.length],
    [5, 5, 2],
  );
  assert.deepEqual(
    [...first.data.items, ...second.data.items, ...third.data.items].map(
      (publication: any) => publication.id,
    ),
    archives.map(({ publication }) => publication.id),
  );
  assert.deepEqual([first.data.pagination.total, first.data.pagination.totalPages], [12, 3]);
  assert.equal(first.data.items[0].trackingLinkId, archives[0].link.id);
  assert.equal("finalSnapshot" in first.data.items[0], false);
  assert.ok(!archives.some(({ publication }) => publication.id === foreign.id));

  const invalidPage = await call(archiveClient, "/workspace/public-rankings/archives?page=0");
  assert.equal(invalidPage.status, 422);
  const invalidNumber = await call(archiveClient, "/workspace/public-rankings/archives?page=1.5");
  assert.equal(invalidNumber.status, 422);

  const currentOnly = await call(archiveClient, "/workspace/public-rankings?view=current");
  assert.equal(currentOnly.status, 200, JSON.stringify(currentOnly));
  assert.deepEqual(Object.keys(currentOnly.data), ["current"]);
  assert.equal(currentOnly.data.current.id, current.publication.id);
  const legacy = await call(archiveClient, "/workspace/public-rankings");
  assert.equal(legacy.status, 200, JSON.stringify(legacy));
  assert.equal(legacy.data.current.id, current.publication.id);
  assert.equal(legacy.data.archives.length, 12);

  const tracking = await call(archiveClient, "/workspace/public-rankings/tracking-links?limit=5");
  assert.equal(tracking.status, 200, JSON.stringify(tracking));
  assert.equal(tracking.data.items.length, 5);
  assert.equal(tracking.data.totalCount, 15);
  assert.equal(tracking.data.items[0].id, revoked.link.id);
  assert.ok(tracking.data.items[0].revokedAt);

  for (const publication of third.data.items) {
    const revoke = await call(
      archiveClient,
      `/workspace/public-rankings/${publication.id}/revoke`,
      { version: publication.version },
      "POST",
      { "if-match": `"${publication.version}"` },
    );
    assert.equal(revoke.status, 200, JSON.stringify(revoke));
  }
  const clamped = await call(archiveClient, "/workspace/public-rankings/archives?page=3");
  assert.equal(clamped.status, 200, JSON.stringify(clamped));
  assert.equal(clamped.data.pagination.page, 2);
  assert.equal(clamped.data.pagination.total, 10);
  assert.equal(clamped.data.items.length, 5);

  await prisma.publicRankingPublication.updateMany({
    where: { id: { in: archives.map(({ publication }) => publication.id) } },
    data: { enabled: false, revokedAt: new Date() },
  });
  const empty = await call(archiveClient, "/workspace/public-rankings/archives?page=1");
  assert.equal(empty.status, 200, JSON.stringify(empty));
  assert.equal(empty.data.items.length, 0);
  assert.deepEqual(empty.data.pagination, { page: 1, pageSize: 5, total: 0, totalPages: 1 });
});

test("real MongoDB: manual matchups bypass advisories and rest while preserving reservations and court safety", async () => {
  const username = "manual-matchup-" + randomUUID();
  const account = await prisma.queueMaster.create({
    data: {
      username,
      normalizedUsername: username,
      passwordHash: await passwordHash(process.env.SYNC_TEST_PASSWORD!),
      settings: { create: {} },
    },
  });
  const loginResponse = await fetch(url + "/api/v2/auth/login", {
    method: "POST",
    headers: { origin: "http://localhost:3100", "content-type": "application/json" },
    body: JSON.stringify({ username, password: process.env.SYNC_TEST_PASSWORD }),
  });
  const loginPayload: any = await loginResponse.json();
  assert.equal(loginResponse.status, 200, JSON.stringify(loginPayload));
  const client = {
    id: account.id,
    cookie: loginResponse.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; "),
    csrf: loginPayload.data.csrfToken,
  };
  await prisma.queueMasterSettings.update({
    where: { queueMasterId: client.id },
    data: { minimumRestMinutes: 15 },
  });
  await call(client, "/workspace");

  const queuePlayers: any[] = [];
  for (let index = 0; index < 8; index += 1) {
    const name = "Manual " + (index + 1);
    const female = index === 0 || index === 4;
    const profile = await prisma.player.create({
      data: {
        queueMasterId: client.id,
        displayName: name,
        normalizedName: name.toLowerCase(),
        gender: female ? "FEMALE" : "MALE",
        skillLevel: "BEGINNER",
        skillWeight: 2,
      },
    });
    const restedAt = new Date(Date.now() - 60_000);
    const queued = await prisma.queuePlayer.create({
      data: {
        queueMasterId: client.id,
        playerId: profile.id,
        displayNameSnapshot: name,
        normalizedNameSnapshot: name.toLowerCase(),
        genderSnapshot: female ? "FEMALE" : "MALE",
        skillLevelSnapshot: "BEGINNER",
        skillWeightSnapshot: 2,
        status: index < 2 ? "RESTING" : "WAITING",
        checkedInAt: new Date(),
        queueEnteredAt: new Date(),
        ...(index < 2 ? { lastMatchEndedAt: restedAt, restStartedAt: new Date() } : {}),
      },
    });
    queuePlayers.push(queued);
  }
  await prisma.synergyTeam.create({
    data: {
      queueMasterId: client.id,
      queuePlayerIds: [queuePlayers[0].id, queuePlayers[1].id],
    },
  });
  const courts = [];
  for (let index = 0; index < 2; index += 1)
    courts.push(
      await prisma.court.create({
        data: {
          queueMasterId: client.id,
          name: "Manual court " + (index + 1),
          normalizedName: "manual court " + (index + 1),
        },
      }),
    );

  const firstLineup = {
    teamA: [queuePlayers[0].id, queuePlayers[2].id],
    teamB: [queuePlayers[1].id, queuePlayers[3].id],
    courtId: courts[0].id,
  };
  const unconfigured = await call(client, "/matches", firstLineup, "POST");
  assert.equal(unconfigured.status, 409);
  assert.equal(unconfigured.error.code, "SCORING_SETUP_REQUIRED");

  const workspace = (await call(client, "/workspace")).data;
  const scoring = await call(client, "/workspace/scoring", { pointsToWin: 21 }, "PATCH", {
    "if-match": String(workspace.version),
  });
  assert.equal(scoring.status, 200, JSON.stringify(scoring));

  const started = await call(client, "/matches", firstLineup, "POST");
  assert.equal(started.status, 201, JSON.stringify(started));
  assert.equal(started.data.status, "IN_PROGRESS");
  assert.equal(started.data.source, "MANUAL");
  assert.equal(started.data.matchupAdvisory, null);
  assert.equal(started.data.participants.length, 4);
  for (const id of [queuePlayers[0].id, queuePlayers[1].id])
    assert.equal(
      (await prisma.queuePlayer.findUniqueOrThrow({ where: { id } })).restStartedAt,
      null,
    );

  const queuedSingles = await call(
    client,
    "/matches",
    { teamA: [queuePlayers[0].id], teamB: [queuePlayers[1].id] },
    "POST",
  );
  assert.equal(queuedSingles.status, 201, JSON.stringify(queuedSingles));
  assert.equal(queuedSingles.data.status, "QUEUED");
  const blockedWhilePlaying = await call(
    client,
    "/matches/" + queuedSingles.data.id + "/start",
    { courtId: courts[1].id },
    "POST",
  );
  assert.equal(blockedWhilePlaying.status, 409);
  assert.equal(blockedWhilePlaying.error.code, "MATCH_NOT_READY");

  const completed = await call(
    client,
    "/matches/" + started.data.id + "/complete",
    { games: [{ teamAScore: 21, teamBScore: 10 }] },
    "POST",
  );
  assert.equal(completed.status, 200, JSON.stringify(completed));
  const startedSingles = await call(
    client,
    "/matches/" + queuedSingles.data.id + "/start",
    { courtId: courts[1].id },
    "POST",
  );
  assert.equal(startedSingles.status, 200, JSON.stringify(startedSingles));
  assert.equal(startedSingles.data.status, "IN_PROGRESS");
  assert.equal(startedSingles.data.matchupAdvisory, null);
  assert.equal(
    (await prisma.queuePlayer.findUniqueOrThrow({ where: { id: queuePlayers[0].id } }))
      .restStartedAt,
    null,
  );

  const firstReservation = await call(
    client,
    "/matches",
    { teamA: [queuePlayers[4].id], teamB: [queuePlayers[5].id] },
    "POST",
  );
  const secondReservation = await call(
    client,
    "/matches",
    { teamA: [queuePlayers[4].id], teamB: [queuePlayers[6].id] },
    "POST",
  );
  assert.equal(firstReservation.status, 201, JSON.stringify(firstReservation));
  assert.equal(secondReservation.status, 201, JSON.stringify(secondReservation));
  const reservedStart = await call(
    client,
    "/matches/" + secondReservation.data.id + "/start",
    { courtId: courts[0].id },
    "POST",
  );
  assert.equal(reservedStart.status, 409);
  assert.equal(reservedStart.error.code, "PLAYER_RESERVED");

  const startedFirstReservation = await call(
    client,
    "/matches/" + firstReservation.data.id + "/start",
    { courtId: courts[0].id },
    "POST",
  );
  assert.equal(startedFirstReservation.status, 200, JSON.stringify(startedFirstReservation));
  const blockedReservationWhilePlaying = await call(
    client,
    "/matches/" + secondReservation.data.id + "/start",
    { courtId: courts[0].id },
    "POST",
  );
  assert.equal(blockedReservationWhilePlaying.status, 409);
  assert.equal(blockedReservationWhilePlaying.error.code, "MATCH_NOT_READY");

  const completedReservation = await call(
    client,
    "/matches/" + firstReservation.data.id + "/complete",
    { games: [{ teamAScore: 21, teamBScore: 10 }] },
    "POST",
  );
  assert.equal(completedReservation.status, 200, JSON.stringify(completedReservation));
  const startedNextReservation = await call(
    client,
    "/matches/" + secondReservation.data.id + "/start",
    { courtId: courts[0].id },
    "POST",
  );
  assert.equal(startedNextReservation.status, 200, JSON.stringify(startedNextReservation));
  assert.equal(startedNextReservation.data.status, "IN_PROGRESS");
});
