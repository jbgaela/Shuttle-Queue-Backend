import { sessionScoring, scoringState } from "@shuttle-queue/domain";
import { createHash, randomUUID } from "node:crypto";
import { gzip } from "node:zlib";
import express, {
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import {
  assertRankingLocation,
  createRankingTrackingRouter,
} from "./lib/ranking-tracking-routes.js";
import { ensureTrackingLink, trackingHash } from "./lib/ranking-tracking.js";
import {
  publicRankingBody,
  publicRankingEdge,
  publicRankingLimiter,
  rankingVisitorKey,
} from "./lib/ranking-tracking-http.js";
import pino from "pino";
import pinoHttpModule from "pino-http";
import {
  Prisma,
  AccountRole,
  Gender,
  LatePenaltyState,
  MatchStatus,
  MatchSource,
  MatchmakingMode,
  PaymentKind,
  PaymentMethod,
  PlayerStatus,
  QueueMasterStatus,
  QueuePlayerStatus,
  TeamSide,
  CourtStatus,
  FeeMode,
  SkillLevel,
} from "@prisma/client";
import { z } from "zod";
import { database, withTransactionRetry } from "./lib/db.js";
import { historyMatchView, matchSourceAfterLineupEdit, playerHistoryStats } from "./lib/history.js";
import { config } from "./lib/config.js";
import { AppError, badRequest, conflict, forbidden, notFound, unauthorized } from "./lib/errors.js";
import { normalizeName, normalizeText, normalizeUsername } from "./lib/normalize.js";
import { skillWeight } from "./lib/skills.js";
import { allocateEqualSplit, collectionTotalsByPlayer } from "./lib/fees.js";
import { allowedQueueStatuses, queueActionData } from "./lib/queue-actions.js";
import {
  buildGuidedExplanation,
  evaluateGuidedAvailability,
  isProhibitedGeneratedGenderMatch,
  isProhibitedGeneratedNewbieMatch,
  loneFemalePolicy,
  lowSkillLoneFemaleAdvisory,
  MATCHMAKING_ALGORITHM,
  suggestMatch,
  suggestAutoCreate,
  undefeatedChallengePlayers,
  UNDEFEATED_CHALLENGE_MINIMUM_MATCHES,
  UNDEFEATED_CHALLENGE_RANK_LIMIT,
  validateBalancedLineup,
  validateAutoCreateLineup,
  validateGuidedLineup,
  validateMatchmakingConstraints,
  validateMixedDoublesLineup,
  validateSynergyLineup,
  type MatchHistory,
  type MatchPlayer,
  type MatchmakingOptions,
} from "./lib/matchmaking.js";
import { validateScores, type ScoreInput } from "./lib/score.js";
import { normalizeQueuePlayerSnapshotFields, snapshotQueueSummaries } from "./lib/sync-snapshot.js";
import { markQueueActivity, persistSyncSnapshot, type SyncUpload } from "./lib/sync-persistence.js";
import {
  clearLoginFailures,
  clearSessionCookie,
  currentCsrfToken,
  issueSession,
  passwordHash,
  recordLoginFailure,
  requireAuth,
  requireMutationOrigin,
  requireSuperAdmin,
  rotateSession,
  throttleLogin,
  verifyPassword,
  type AuthenticatedRequest,
} from "./lib/auth.js";
import { auditLogData, type AuditValues } from "./lib/audit.js";
import { datePartsForInstant, inclusiveMinuteCutoff } from "./lib/timezone.js";
import { allocateFinalFeeAmounts, stampSnapshotChanges } from "@shuttle-queue/domain";
import {
  activePublicRankingWhere,
  isPublicRankingSnapshot,
  publicHistoryFromMatches,
  publicHistoryFromSnapshot,
  publicMatchFromRecord,
  publicPlayerKey,
  publicRankingSnapshotFromRecords,
  recalculatePublicRankingRows,
  PUBLIC_RANKING_MATCH_LIMIT,
} from "./lib/public-rankings.js";
import { PRIZE_RANKING_METHOD, rankRecords, rankingStats } from "./lib/prize-ranking.js";
import { parseIfMatchVersion, resolveProxySafeVersion } from "./lib/version.js";
import type { CloudSnapshotV2 } from "@shuttle-queue/domain";
import { parseAndVerifySuggestionToken, signSuggestionToken } from "./lib/suggestion-token.js";
import {
  createSyncUploadAdmission,
  markSyncUploadBodyParsed,
  releaseSyncUploadAdmission,
} from "./lib/sync-upload-admission.js";
import { idleQueueCutoff, isQueueIdle } from "./lib/idle-session-expiry.js";

const logger = pino({
  level: config.logLevel,
  redact: [
    "req.headers.cookie",
    "req.headers.authorization",
    'req.headers["x-csrf-token"]',
    'res.headers["set-cookie"]',
    "req.headers.x-ranking-visit-key",
    "req.headers.x-ranking-edge-metadata",
    "req.headers.x-ranking-edge-signature",
    "password",
    "passwordHash",
  ],
});
const pinoHttp = pinoHttpModule as unknown as (options: unknown) => RequestHandler;
const DEFAULT_LATE_ARRIVAL_GRACE_MINUTES = 10;
const db: any = database;
const api = express.Router();
const idSchema = z.string().uuid();
const skillValues = Object.values(SkillLevel) as [string, ...string[]];
const genderValues = Object.values(Gender) as [string, ...string[]];
const modeValues = Object.values(MatchmakingMode) as [string, ...string[]];
const accountPasswordSchema = z.string().min(8).max(128);
const suggestionRequestSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal(MatchmakingMode.OPEN),
    strategy: z.literal("AUTO_CREATE").optional(),
    excludeKeys: z.array(z.string()).max(50).default([]),
  }),
  z.strictObject({
    mode: z.literal(MatchmakingMode.GUIDED),
    excludeKeys: z.array(z.string()).max(50).default([]),
  }),
  z.strictObject({
    mode: z.literal(MatchmakingMode.BALANCED),
    strengthGap: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    excludeKeys: z.array(z.string()).max(50).default([]),
  }),
  z.strictObject({
    mode: z.enum([
      MatchmakingMode.SAME_SKILL,
      MatchmakingMode.SAME_GENDER,
      MatchmakingMode.MIXED_DOUBLES,
      MatchmakingMode.UNDEFEATED_CHALLENGE,
    ]),
    excludeKeys: z.array(z.string()).max(50).default([]),
  }),
]);
const clockTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const courtNameSchema = z
  .string()
  .transform((value) => normalizeText(value))
  .pipe(z.string().min(1).max(60));
const playerNameSchema = z
  .string()
  .transform((value) => normalizeText(value))
  .pipe(z.string().min(1).max(80));
const PLAYER_NAME_CONFLICT_MESSAGE =
  "A player with this name has already been created or is already in the current queue.";
const SESSION_PLAYER_NOT_REMOVABLE_MESSAGE =
  "Only inactive or checked-out players without match or payment history can be removed from this session.";
const requireSyncAuth: RequestHandler = (request, response, next) => {
  if ((request as AuthenticatedRequest).auth) {
    next();
    return;
  }
  requireAuth(request, response, next);
};
const noShowPenaltySnapshotSchema = z
  .number()
  .int()
  .min(0)
  .max(2_000_000_000)
  .nullish()
  .transform((value) => value ?? 0);
const syncClockSchema = z.object({
  at: z.string().datetime(),
  deviceId: z.string().min(1).max(200),
  sequence: z.number().int().min(0),
});
const cloudSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(2),
  queueMasterId: z.string().min(1),
  settings: z
    .strictObject({
      id: z.string(),
      pointsToWin: z.number().int(),
      winBy: z.number().int(),
      scoreCap: z.number().int().nullable(),
      bestOf: z.union([z.literal(1), z.literal(3)]),
      minimumRestMinutes: z.number().int(),
      lateArrivalGraceMinutes: z
        .number()
        .int()
        .min(1)
        .max(60)
        .default(DEFAULT_LATE_ARRIVAL_GRACE_MINUTES),
      defaultFeeMode: z.nativeEnum(FeeMode),
      defaultFixedFeeMinor: z.number().int().nullable(),
      noShowPenaltyMinor: noShowPenaltySnapshotSchema,
      currencyCode: z.string(),
      timeZone: z.string(),
      defaultLateArrivalCutoffTime: z.string().nullable(),
      version: z.number().int(),
    })
    .nullable(),
  workspace: z.strictObject({
    scoringTarget: z.number().int().min(1).max(99).nullable().optional(),
    startedAt: z.string().datetime(),
    endedAt: z.string().datetime().nullable().optional(),
    endReason: z.enum(["IDLE", "MANUAL"]).nullable().optional(),
    lateArrivalCutoffAt: z.string().datetime().nullable(),
    matchmakingAlgorithm: z.string(),
    matchmakingRevision: z.number().int(),
    version: z.number().int(),
  }),
  players: z.array(
    z.strictObject({
      id: z.string(),
      displayName: z.string(),
      gender: z.nativeEnum(Gender),
      skillLevel: z.nativeEnum(SkillLevel),
      skillWeight: z.number(),
      status: z.nativeEnum(PlayerStatus),
    }),
  ),
  queuePlayers: z.array(
    z.strictObject({
      id: z.string(),
      playerId: z.string(),
      displayName: z.string(),
      gender: z.nativeEnum(Gender),
      skillLevel: z.nativeEnum(SkillLevel),
      skillWeight: z.number(),
      status: z.nativeEnum(QueuePlayerStatus),
      queueEnteredAt: z.string().datetime().nullable(),
      lastMatchEndedAt: z.string().datetime().nullable(),
      matchesPlayed: z.number().int(),
      wins: z.number().int(),
      losses: z.number().int(),
      pointsFor: z.number().int(),
      pointsAgainst: z.number().int(),
      amountDueMinor: z.number().int(),
      manualPriority: z.number().int(),
      priorityReason: z.string().nullable(),
      latePenaltyState: z.nativeEnum(LatePenaltyState).nullable(),
      latePenaltyAppliedAt: z.string().datetime().nullable(),
      currentMatchId: z.string().nullable(),
      checkedInAt: z.string().datetime().nullable(),
      checkedOutAt: z.string().datetime().nullable(),
      restStartedAt: z.string().datetime().nullable(),
      version: z.number().int(),
    }),
  ),
  synergyTeams: z
    .array(
      z.strictObject({
        id: z.string(),
        queuePlayerIds: z.tuple([z.string(), z.string()]),
        createdAt: z.string().datetime(),
        version: z.number().int(),
      }),
    )
    .default([]),
  courts: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      normalizedName: z.string(),
      displayOrder: z.number().int(),
      status: z.nativeEnum(CourtStatus),
      currentMatchId: z.string().nullable(),
      closedAt: z.string().datetime().nullable(),
      version: z.number().int(),
    }),
  ),
  matches: z.array(
    z.strictObject({
      id: z.string(),
      courtId: z.string().nullable(),
      courtIdSnapshot: z.string().nullable().optional(),
      courtNameSnapshot: z.string().nullable().optional(),
      status: z.nativeEnum(MatchStatus),
      source: z.nativeEnum(MatchSource),
      matchmakingMode: z.nativeEnum(MatchmakingMode).nullable(),
      algorithmVersion: z.string().nullable(),
      suggestionKey: z.string().nullable(),
      suggestionExplanation: z.unknown(),
      pointsToWin: z.number().int(),
      winBy: z.number().int(),
      scoreCap: z.number().int().nullable(),
      bestOf: z.union([z.literal(1), z.literal(3)]),
      queuedAt: z.string().datetime(),
      startedAt: z.string().datetime().nullable(),
      completedAt: z.string().datetime().nullable(),
      cancelledAt: z.string().datetime().nullable(),
      cancellationReason: z.string().nullable(),
      winnerTeam: z.nativeEnum(TeamSide).nullable(),
      currentRevisionId: z.string().nullable(),
      version: z.number().int(),
      participants: z.array(
        z.strictObject({
          id: z.string(),
          matchId: z.string(),
          queuePlayerId: z.string(),
          team: z.nativeEnum(TeamSide),
          teamSlot: z.number().int(),
          priorQueueEnteredAt: z.string().datetime().nullable(),
        }),
      ),
      scoreRevisions: z.array(
        z.strictObject({
          id: z.string(),
          matchId: z.string(),
          revisionNumber: z.number().int(),
          winnerTeam: z.nativeEnum(TeamSide),
          reason: z.string().nullable(),
          supersedesRevisionId: z.string().nullable(),
          createdAt: z.string().datetime(),
          games: z.array(
            z.strictObject({
              id: z.string(),
              scoreRevisionId: z.string(),
              gameNumber: z.number().int(),
              teamAScore: z.number().int(),
              teamBScore: z.number().int(),
              winnerTeam: z.nativeEnum(TeamSide),
            }),
          ),
        }),
      ),
    }),
  ),
  feeConfig: z
    .strictObject({
      id: z.string(),
      mode: z.nativeEnum(FeeMode),
      currencyCode: z.string(),
      fixedAmountPerPlayerMinor: z.number().int().nullable(),
      expectedQueueCostMinor: z.number().int().nullable(),
      noShowPenaltyMinor: noShowPenaltySnapshotSchema,
      participationRule: z.string(),
      frozenAt: z.string().datetime().nullable(),
      version: z.number().int(),
    })
    .nullable(),
  payments: z.array(
    z.strictObject({
      id: z.string(),
      queuePlayerId: z.string(),
      kind: z.nativeEnum(PaymentKind),
      method: z.nativeEnum(PaymentMethod).nullable(),
      amountMinor: z.number().int(),
      reference: z.string().nullable(),
      note: z.string().nullable(),
      reversalOfPaymentId: z.string().nullable(),
      recordedById: z.string(),
      occurredAt: z.string().datetime(),
      createdAt: z.string().datetime(),
    }),
  ),
  audits: z.array(
    z.strictObject({
      id: z.string(),
      action: z.string(),
      entityType: z.string(),
      entityId: z.string(),
      reason: z.string().nullable(),
      beforeJson: z.unknown(),
      afterJson: z.unknown(),
      requestId: z.string(),
      createdAt: z.string().datetime(),
    }),
  ),
});

const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
  releaseSyncUploadAdmission(_request);
  if (response.headersSent) {
    next(error);
    return;
  }
  const trackingRequest =
    _request.originalUrl.includes("/public/rankings/") ||
    _request.originalUrl.includes("/tracking-links");
  if (error?.type === "entity.too.large")
    error = new AppError(
      413,
      "PAYLOAD_TOO_LARGE",
      trackingRequest
        ? "Tracking requests must be at most 4 KB."
        : "The request body exceeds the allowed size.",
    );
  if (trackingRequest && error?.type === "encoding.unsupported")
    error = new AppError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Compressed tracking requests are not supported.",
    );
  if (
    _request.path.includes("/sync/") &&
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  ) {
    const entity = typeof error.meta?.modelName === "string" ? error.meta.modelName : undefined;
    const fields = Array.isArray(error.meta?.target)
      ? error.meta.target.filter((field): field is string => typeof field === "string")
      : undefined;
    logger.warn(
      {
        requestId: response.locals.requestId,
        schemaVersion: _request.body?.schemaVersion,
        operationId: _request.body?.operationId,
        entity,
        fields,
      },
      "offline sync unique constraint",
    );
    error = conflict(
      "SYNC_UNIQUE_CONFLICT",
      "An offline record conflicts with an existing identity. Pending work is preserved. Review the affected record before retrying.",
      { entity, fields },
    );
  }
  const err =
    error instanceof AppError
      ? error
      : error instanceof z.ZodError
        ? new AppError(422, "VALIDATION_ERROR", "The request is invalid.", error.flatten())
        : error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
          ? new AppError(409, "CONFLICT", "The requested value is already in use.")
          : error instanceof Prisma.PrismaClientKnownRequestError &&
              ["P2021", "P2022"].includes(error.code)
            ? new AppError(
                503,
                "DATABASE_SCHEMA_NOT_READY",
                "The backend database schema is not up to date. Run Prisma db push before using this deployment.",
              )
            : error;
  const status = err instanceof AppError ? err.status : 500;
  if (status >= 500) {
    const prismaError = error instanceof Prisma.PrismaClientKnownRequestError ? error : null;
    if (trackingRequest)
      logger.error(
        {
          requestId: response.locals.requestId,
          event: "ranking_tracking_request_failed",
          errorCode: prismaError?.code,
        },
        "Ranking tracking request failed",
      );
    else
      logger.error(
        {
          requestId: response.locals.requestId,
          errorName: error instanceof Error ? error.name : typeof error,
          errorCode: prismaError?.code,
          errorMessage: error instanceof Error ? error.message : String(error),
          errorStack: error instanceof Error ? error.stack : undefined,
          err: error,
        },
        "request failed",
      );
  }
  response.status(status).json({
    error: {
      code: err instanceof AppError ? err.code : "INTERNAL_ERROR",
      message: status >= 500 ? "An unexpected server error occurred." : err.message,
      ...(err instanceof AppError && err.details !== undefined ? { details: err.details } : {}),
    },
    requestId: response.locals.requestId,
  });
};

const route =
  (handler: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => {
    const apiPath = new URL(request.originalUrl, "http://localhost").pathname
      .replace(/^\/api\/v2(?=\/|$)/, "")
      .replace(/^$/, "/");
    const mutation =
      !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
      /^\/(players|queue|courts|matches|settings|workspace|fees|payments)(?:\/|$)/.test(apiPath) &&
      Boolean((request as AuthenticatedRequest).auth);
    const requiresActiveQueue =
      /^\/(queue|courts|fees)(?:\/|$)/.test(apiPath) ||
      (/^\/matches(?:\/|$)/.test(apiPath) &&
        !/^\/matches\/[^/]+\/(?:correct|correct-participants)$/.test(apiPath)) ||
      (/^\/workspace(?:\/|$)/.test(apiPath) &&
        !["/workspace/end", "/workspace/start-fresh", "/workspace/public-rankings"].includes(
          apiPath,
        ));
    const execute = async () => {
      const syncRead =
        request.method === "GET" && /^\/sync\/(snapshot|status|snapshot-legacy)$/.test(apiPath);
      if (!mutation && !syncRead) {
        await handler(request, response);
        return;
      }
      response.locals.deferSyncResponse = true;
      try {
        await withTransactionRetry(
          async (tx) => {
            response.locals.syncResponse = undefined;
            if (syncRead) {
              await handler(request, response);
              return;
            }
            const queueMasterId = authUser(request).id;
            const before = await snapshotWithSynergyTeams(
              await snapshotWithMatchSnapshots(await buildSnapshot(queueMasterId, tx)),
              tx,
            );
            const state = await tx.accountSyncState.upsert({
              where: { queueMasterId },
              create: { queueMasterId },
              update: {},
            });
            if (requiresActiveQueue) {
              const workspace = await tx.queueWorkspace.findUnique({
                where: { queueMasterId },
                select: { endedAt: true },
              });
              if (workspace?.endedAt)
                throw conflict("SESSION_ENDED", "This queue session has already ended.");
            }
            await handler(request, response);
            const after = await snapshotWithSynergyTeams(
              await snapshotWithMatchSnapshots(await buildSnapshot(queueMasterId, tx)),
              tx,
            );
            if (snapshotChecksum(before) !== snapshotChecksum(after)) {
              const queueChange =
                /^\/(players|queue|courts|matches|workspace|fees|settings)(?:\/|$)/.test(apiPath) &&
                apiPath !== "/workspace/end";
              if (queueChange) await markQueueActivity(tx, before, after);
              await tx.accountSyncState.update({
                where: { id: state.id },
                data: {
                  cloudRevision: { increment: 1 },
                  version: { increment: 1 },
                  lastSyncedAt: new Date(),
                  mergeMetadata: stampSnapshotChanges(
                    before,
                    after,
                    state.mergeMetadata as any,
                    "cloud",
                    new Date().toISOString(),
                    state.cloudRevision + 1,
                  ) as any,
                },
              });
            }
          },
          { maxWait: 10_000, timeout: 30_000 },
        );
        const pending = response.locals.syncResponse;
        if (pending?.status === 204) response.status(204).end();
        else if (pending)
          await sendSyncSnapshotResponse(request, response, pending.status, pending.body);
      } finally {
        response.locals.deferSyncResponse = false;
        delete response.locals.syncResponse;
      }
    };
    execute().catch(next);
  };
const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
  if (value && typeof value === "object" && (value as Record<string, unknown>).schemaVersion === 1)
    throw new AppError(
      426,
      "UPGRADE_REQUIRED",
      "This offline client must download the current queue format.",
    );
  const parsed = schema.parse(value) as T;
  if (
    parsed &&
    typeof parsed === "object" &&
    "snapshot" in parsed &&
    (parsed as Record<string, unknown>).schemaVersion === 2
  ) {
    const snapshot = cloudSnapshotSchema.parse((parsed as Record<string, unknown>).snapshot);
    const playerIds = new Set(snapshot.players.map((player) => player.id));
    const queuePlayerIds = new Set(snapshot.queuePlayers.map((player) => player.id));
    if (
      snapshot.queuePlayers.some((player) => !playerIds.has(player.playerId)) ||
      snapshot.matches.some((match) =>
        match.participants.some((participant) => !queuePlayerIds.has(participant.queuePlayerId)),
      )
    )
      throw new AppError(
        422,
        "VALIDATION_ERROR",
        "The snapshot contains an invalid queue reference.",
      );
    const synergyMembers = new Set<string>();
    for (const team of snapshot.synergyTeams ?? []) {
      if (
        team.queuePlayerIds[0] === team.queuePlayerIds[1] ||
        team.queuePlayerIds.some((id) => !queuePlayerIds.has(id)) ||
        team.queuePlayerIds.some((id) => synergyMembers.has(id))
      )
        throw new AppError(
          422,
          "VALIDATION_ERROR",
          "The snapshot contains an invalid Synergy Team reference.",
        );
      team.queuePlayerIds.forEach((id) => synergyMembers.add(id));
    }
    const activeCounts = new Map<string, number>();
    for (const match of snapshot.matches)
      if (match.status === "IN_PROGRESS")
        for (const participant of match.participants)
          activeCounts.set(
            participant.queuePlayerId,
            (activeCounts.get(participant.queuePlayerId) ?? 0) + 1,
          );
    if ([...activeCounts.values()].some((count) => count > 1))
      throw new AppError(
        422,
        "VALIDATION_ERROR",
        "A player cannot be in more than one active match.",
      );
  }
  return parsed;
};

const playerNameConflict = () => conflict("PLAYER_NAME_TAKEN", PLAYER_NAME_CONFLICT_MESSAGE);
const isUniqueConstraintError = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
async function assertPlayerNameAvailable(
  queueMasterId: string,
  displayName: string,
  excludedPlayerId?: string,
) {
  const existing = await db.player.findFirst({
    where: {
      queueMasterId,
      normalizedName: normalizeName(displayName),
      ...(excludedPlayerId ? { id: { not: excludedPlayerId } } : {}),
    },
    select: { id: true },
  });
  if (existing) throw playerNameConflict();
}
const responseData = (response: Response, data: unknown, status = 200, meta?: unknown) => {
  const value = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const suggestion =
    value?.suggestion && typeof value.suggestion === "object"
      ? (value.suggestion as Record<string, unknown>)
      : null;
  const teamA = suggestion?.teamA;
  const teamB = suggestion?.teamB;
  const autoCreate = suggestion?.strategy === "AUTO_CREATE";
  const advisory =
    !autoCreate && suggestion && Array.isArray(teamA) && Array.isArray(teamB)
      ? lowSkillLoneFemaleAdvisory(
          teamA as Array<{ id: string; displayName: string; gender: string; skillLevel: string }>,
          teamB as Array<{ id: string; displayName: string; gender: string; skillLevel: string }>,
        )
      : null;
  const noMatch =
    value?.noMatch && typeof value.noMatch === "object"
      ? (value.noMatch as Record<string, unknown>)
      : null;
  const challengeNoMatch =
    noMatch?.message ===
    "No valid Undefeated Challenge lineup is available under the challenge rules."
      ? {
          ...noMatch,
          message:
            "No legal +1, +2, or equal-strength Undefeated Challenge lineup is available under the current queue constraints.",
        }
      : noMatch;
  const hasSuggestionField = Boolean(
    value && Object.prototype.hasOwnProperty.call(value, "suggestion"),
  );
  const enriched = hasSuggestionField
    ? {
        ...value,
        matchupAdvisory: advisory,
        ...(challengeNoMatch ? { noMatch: challengeNoMatch } : {}),
        ...(suggestion ? { suggestion: { ...suggestion, matchupAdvisory: advisory } } : {}),
      }
    : data;
  const body = {
    data: enriched,
    ...(meta === undefined ? {} : { meta }),
    requestId: response.locals.requestId,
  };
  if (response.locals.deferSyncResponse) {
    response.locals.syncResponse = { status, body };
    return response;
  }
  return response.status(status).json(body);
};
const sendSyncSnapshotResponse = async (
  request: Request,
  response: Response,
  status: number,
  body: unknown,
) => {
  if (
    !["/sync/snapshot", "/sync/snapshot-legacy"].includes(request.path) ||
    !request.acceptsEncodings("gzip")
  ) {
    response.status(status).json(body);
    return;
  }
  const serialized = JSON.stringify(body);
  const compressed = await new Promise<Buffer>((resolve, reject) => {
    gzip(serialized, { level: 1 }, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
  response.vary("Accept-Encoding");
  response.setHeader("Content-Encoding", "gzip");
  response.type("json").status(status).send(compressed);
};
const noContent = (response: Response) => {
  if (response.locals.deferSyncResponse) {
    response.locals.syncResponse = { status: 204 };
    return response;
  }
  return response.status(204).end();
};
const authUser = (request: Request) => {
  const auth = (request as AuthenticatedRequest).auth;
  if (!auth) throw unauthorized();
  return auth.queueMaster;
};
const versionFrom = (request: Request) => parseIfMatchVersion(request.get("if-match"));
const proxySafeVersionFrom = (request: Request, action: "publish" | "revoke") => {
  const headerValue = request.get("if-match");
  const bodyValue =
    request.body && typeof request.body === "object"
      ? (request.body as Record<string, unknown>).version
      : undefined;
  const resolved = resolveProxySafeVersion(headerValue, bodyValue);
  if (resolved.mismatch) {
    logger.warn(
      {
        requestId: request.id,
        action,
        headerPresent: resolved.headerPresent,
        bodyPresent: resolved.bodyPresent,
      },
      "public rankings versions do not match",
    );
    throw conflict("VERSION_CONFLICT", "The data changed on another device.");
  }
  const version = resolved.version;
  if (version === undefined) {
    logger.warn(
      {
        requestId: request.id,
        action,
        headerPresent: resolved.headerPresent,
        bodyPresent: resolved.bodyPresent,
      },
      "public rankings version missing or invalid",
    );
  }
  return version;
};
const assertVersion = (
  actual: number,
  expected?: number,
  requiredMessage = "The current workspace version is required.",
) => {
  if (expected === undefined || !Number.isInteger(expected))
    throw conflict("VERSION_REQUIRED", requiredMessage);
  if (actual !== expected)
    throw conflict("VERSION_CONFLICT", "The data changed on another device.");
};
const owner = (request: Request, id: string | string[]) => ({
  id: String(id),
  queueMasterId: authUser(request).id,
});

api.use("/sync/snapshot", requireSyncAuth, (request, _response, next) => {
  ensureWorkspace(authUser(request).id)
    .then(() => next())
    .catch(next);
});
api.use("/sync/snapshot", (request, _response, next) => {
  if (
    request.method === "PUT" &&
    request.body?.snapshot &&
    typeof request.body.snapshot === "object"
  ) {
    const normalizedSnapshot = normalizeQueuePlayerSnapshotFields(request.body.snapshot);
    request.body.snapshot = normalizedSnapshot;
    if (request.body.schemaVersion !== 3) {
      const checked = cloudSnapshotSchema.safeParse({
        ...(normalizedSnapshot as object),
        schemaVersion: 2,
      });
      if (!checked.success) {
        next(checked.error);
        return;
      }
    }
    const snapshot = normalizedSnapshot as CloudSnapshotV2;
    const readyForQueueSummary =
      Array.isArray(snapshot.queuePlayers) &&
      snapshot.queuePlayers.every((player) => player && typeof player.id === "string") &&
      Array.isArray(snapshot.matches) &&
      snapshot.matches.every(
        (match) =>
          match &&
          typeof match.id === "string" &&
          typeof match.status === "string" &&
          typeof match.queuedAt === "string" &&
          Array.isArray(match.participants) &&
          match.participants.every(
            (participant) => participant && typeof participant.queuePlayerId === "string",
          ),
      );
    if (readyForQueueSummary) {
      const summaries = snapshotQueueSummaries(snapshot);
      for (const player of snapshot.queuePlayers) {
        const summary = summaries.get(player.id) ?? {
          status: QueuePlayerStatus.WAITING,
          currentMatchId: null,
        };
        if (
          summary.status !== QueuePlayerStatus.WAITING ||
          (
            [
              QueuePlayerStatus.WAITING,
              QueuePlayerStatus.QUEUED,
              QueuePlayerStatus.PLAYING,
            ] as QueuePlayerStatus[]
          ).includes(player.status)
        ) {
          player.status = summary.status;
          player.currentMatchId = summary.currentMatchId;
          if (summary.status !== QueuePlayerStatus.WAITING) player.queueEnteredAt = null;
        }
      }
    }
  }
  next();
});

// v3 merges a device snapshot with the current cloud state. The legacy route below
// remains available for accounts that have not yet upgraded their first device.
api.put("/sync/snapshot", requireSyncAuth, requireMutationOrigin, (request, response, next) => {
  if (request.body?.schemaVersion !== 3) {
    next();
    return;
  }
  route(async (request, response) => {
    const body = parse(
      z.object({
        schemaVersion: z.literal(3),
        deviceId: z.string().min(1).max(200),
        operationId: z.string().min(1).max(200),
        baseCloudRevision: z.number().int().min(0),
        force: z.boolean().default(false),
        snapshot: z.record(z.string(), z.unknown()),
        baseSnapshot: z.record(z.string(), z.unknown()).optional(),
        sessionReset: z
          .object({
            resetId: z.string().min(1).max(200),
            previousStartedAt: z.iso.datetime(),
            baseCloudRevision: z.number().int().min(0),
          })
          .optional(),
        resolutions: z
          .record(
            z.string(),
            z.object({
              choice: z.enum(["local", "cloud", "rename", "recover-score"]),
              name: z.string().trim().min(1).max(80).optional(),
            }),
          )
          .optional(),
        reviewedCloudRevision: z.number().int().min(0).optional(),
        metadata: z
          .object({
            version: z.literal(3),
            records: z.record(
              z.string(),
              z.object({
                clock: syncClockSchema.optional(),
                tombstone: syncClockSchema.optional(),
                fields: z.record(z.string(), syncClockSchema).optional(),
              }),
            ),
          })
          .optional(),
        auditEvents: z.array(z.record(z.string(), z.unknown())).max(2000).default([]),
      }),
      request.body,
    );
    if (body.snapshot.schemaVersion !== 2 && body.snapshot.schemaVersion !== 3)
      throw badRequest("The snapshot format is not supported.");
    const snapshot = cloudSnapshotSchema.parse({
      ...body.snapshot,
      schemaVersion: 2,
    }) as CloudSnapshotV2;
    const baseSnapshot = body.baseSnapshot
      ? (cloudSnapshotSchema.parse({ ...body.baseSnapshot, schemaVersion: 2 }) as CloudSnapshotV2)
      : undefined;
    if (baseSnapshot && baseSnapshot.queueMasterId !== authUser(request).id)
      throw badRequest("The sync baseline is not valid for this account.");
    if (
      snapshot.queueMasterId !== authUser(request).id ||
      (snapshot.schemaVersion !== 2 && snapshot.schemaVersion !== 3)
    )
      throw badRequest("The snapshot is not valid for this account.");
    const queueMasterId = authUser(request).id;
    const result = await withTransactionRetry(
      (tx) =>
        persistSyncSnapshot(
          tx,
          { ...body, snapshot, baseSnapshot, schemaVersion: 3 } as SyncUpload,
          queueMasterId,
          async () => {
            const currentState = await tx.accountSyncState.findUnique({ where: { queueMasterId } });
            const currentSnapshot = await snapshotWithSynergyTeams(
              await snapshotWithMatchSnapshots(await buildSnapshot(queueMasterId, tx)),
              tx,
            );
            return {
              snapshot: currentSnapshot,
              metadata: currentState?.mergeMetadata as any,
            };
          },
          async (tx, recovery) => {
            const revision =
              recovery.localMatch.scoreRevisions.find(
                (item) => item.id === recovery.localMatch.currentRevisionId,
              ) ??
              [...recovery.localMatch.scoreRevisions].sort(
                (left, right) => right.revisionNumber - left.revisionNumber,
              )[0];
            if (!revision || !recovery.localMatch.completedAt)
              throw conflict(
                "SCORE_RECOVERY_NOT_ALLOWED",
                "The offline score is incomplete and cannot be recovered.",
              );
            const currentMatch = await tx.match.findFirst({
              where: { id: recovery.matchId, queueMasterId },
            });
            if (!currentMatch)
              throw notFound("The cancelled match no longer exists in this queue.");
            const validated = validateScores(
              revision.games.map((game) => ({
                teamAScore: game.teamAScore,
                teamBScore: game.teamBScore,
              })),
              scoreSettings(currentMatch),
            );
            const winnerTeam =
              validated.filter((game) => game.winnerTeam === TeamSide.A).length >
              validated.length / 2
                ? TeamSide.A
                : TeamSide.B;
            if (winnerTeam !== revision.winnerTeam)
              throw conflict(
                "SCORE_RECOVERY_NOT_ALLOWED",
                "The offline score does not match its saved result.",
              );
            await tx.match.update({
              where: { id: recovery.matchId },
              data: {
                courtId: recovery.cloudMatch.courtId ?? null,
                courtIdSnapshot: recovery.cloudMatch.courtIdSnapshot ?? null,
                courtNameSnapshot: recovery.cloudMatch.courtNameSnapshot ?? null,
                status: MatchStatus.COMPLETED,
                source: recovery.cloudMatch.source,
                matchmakingMode: recovery.cloudMatch.matchmakingMode ?? null,
                algorithmVersion: recovery.cloudMatch.algorithmVersion ?? null,
                suggestionKey: recovery.cloudMatch.suggestionKey ?? null,
                suggestionExplanation: recovery.cloudMatch.suggestionExplanation as any,
                pointsToWin: recovery.cloudMatch.pointsToWin,
                winBy: recovery.cloudMatch.winBy,
                scoreCap: recovery.cloudMatch.scoreCap,
                bestOf: recovery.cloudMatch.bestOf,
                queuedAt: new Date(recovery.cloudMatch.queuedAt),
                startedAt: recovery.cloudMatch.startedAt
                  ? new Date(recovery.cloudMatch.startedAt)
                  : null,
                completedAt: new Date(recovery.localMatch.completedAt),
                cancelledAt: null,
                cancellationReason: null,
                winnerTeam,
                currentRevisionId: revision.id,
                version: { increment: 1 },
              },
            });
            await rebuildCompletedMatchStats(tx, queueMasterId);
            await tx.auditLog.create({
              data: auditLogData(queueMasterId, `offline:${body.operationId}:score-recovery`, {
                action: "MATCH_SCORE_RECOVERED_AFTER_IDLE_END",
                entityType: "MATCH",
                entityId: recovery.matchId,
                reason: "Queue Master recovered a score recorded offline after inactivity ending",
                after: { winnerTeam, scoreRevisionId: revision.id, games: validated },
              }),
            });
          },
        ),
      { maxWait: 10_000, timeout: 30_000 },
    );
    const responseSnapshot =
      result.snapshot ??
      (await snapshotWithSynergyTeams(
        await snapshotWithMatchSnapshots(await buildSnapshot(queueMasterId)),
      ));
    await sendSyncSnapshotResponse(request, response, 200, {
      data: {
        cloudRevision: result.state.cloudRevision,
        lastSyncedAt: result.state.lastSyncedAt,
        schemaVersion: 3,
        alreadyApplied: result.alreadyApplied,
        snapshot: responseSnapshot,
        metadata: result.metadata,
      },
      requestId: response.locals.requestId,
    });
    releaseSyncUploadAdmission(request);
  })(request, response, next);
});
api.get(
  "/sync/snapshot",
  requireAuth,
  route(async (request, response) => {
    const snapshot = await snapshotWithSynergyTeams(
      await snapshotWithMatchSnapshots(await buildSnapshot(authUser(request).id)),
    );
    const state = await db.accountSyncState.upsert({
      where: { queueMasterId: authUser(request).id },
      create: { queueMasterId: authUser(request).id, schemaVersion: 2 },
      update: {},
    });
    const upgraded = state.schemaVersion >= 3;
    const responseSnapshot = upgraded ? { ...snapshot, schemaVersion: 3 as const } : snapshot;
    responseData(response, {
      snapshot: responseSnapshot,
      checksum: snapshotChecksum(responseSnapshot),
      cloudRevision: state.cloudRevision,
      schemaVersion: upgraded ? 3 : 2,
      ...(upgraded ? { metadata: state.mergeMetadata } : {}),
    });
  }),
);
api.get(
  "/sync/snapshot-legacy",
  requireAuth,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const snapshot = await snapshotWithMatchSnapshots(await buildSnapshot(queueMasterId));
    const state = await db.accountSyncState.upsert({
      where: { queueMasterId },
      create: { queueMasterId, schemaVersion: 2 },
      update: {},
    });
    const upgraded = state.schemaVersion >= 3;
    const responseSnapshot = upgraded ? { ...snapshot, schemaVersion: 3 as const } : snapshot;
    responseData(response, {
      snapshot: responseSnapshot,
      checksum: snapshotChecksum(responseSnapshot),
      cloudRevision: state.cloudRevision,
      schemaVersion: upgraded ? 3 : 2,
      ...(upgraded ? { metadata: state.mergeMetadata } : {}),
    });
  }),
);
api.get(
  "/sync/status",
  requireAuth,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const state = await db.accountSyncState.upsert({
      where: { queueMasterId },
      create: { queueMasterId, schemaVersion: 2 },
      update: {},
    });
    responseData(response, {
      cloudRevision: state.cloudRevision,
      lastSyncedAt: state.lastSyncedAt,
      lastDeviceId: state.lastDeviceId,
      schemaVersion: state.schemaVersion >= 3 ? 3 : 2,
    });
  }),
);
api.put("/sync/snapshot", (request, _response, next) => {
  if (request.body?.schemaVersion !== 2) {
    next();
    return;
  }
  const queueMasterId = authUser(request).id;
  db.accountSyncState
    .findUnique({ where: { queueMasterId }, select: { schemaVersion: true } })
    .then((state: any) => {
      if ((state?.schemaVersion ?? 2) >= 3) {
        next(
          conflict(
            "SYNC_CLIENT_UPGRADE_REQUIRED",
            "This account now uses conflict-free sync. Refresh the application before syncing.",
          ),
        );
        return;
      }
      next();
    })
    .catch(next);
});

api.use((request, _response, next) => {
  if (request.method === "GET" || !(request as AuthenticatedRequest).auth) {
    next();
    return;
  }
  const allowedAfterEnd = [
    "/workspace/end",
    "/workspace/start-fresh",
    "/workspace/public-rankings",
    "/payments",
    "/players",
    "/settings",
    "/auth/",
    "/admin/",
    "/sync/",
  ];
  const completedCorrection = /^\/matches\/[^/]+\/(?:correct|correct-participants)$/.test(
    request.path,
  );
  if (
    completedCorrection ||
    allowedAfterEnd.some((prefix) => request.path === prefix || request.path.startsWith(prefix))
  ) {
    next();
    return;
  }
  activeWorkspaceFor(request)
    .then(() => next())
    .catch(next);
});

async function ensureWorkspace(queueMasterId: string, database = db) {
  const settings = await database.queueMasterSettings.upsert({
    where: { queueMasterId },
    create: { queueMasterId },
    update: {},
  });
  const workspace = await database.queueWorkspace.upsert({
    where: { queueMasterId },
    create: { queueMasterId, matchmakingAlgorithm: MATCHMAKING_ALGORITHM },
    update: { matchmakingAlgorithm: MATCHMAKING_ALGORITHM },
  });
  await database.queueFeeConfig.upsert({
    where: { queueMasterId },
    create: {
      queueMasterId,
      mode: settings.defaultFeeMode,
      currencyCode: settings.currencyCode,
      fixedAmountPerPlayerMinor: settings.defaultFixedFeeMinor,
      expectedQueueCostMinor: 0,
      noShowPenaltyMinor: settings.noShowPenaltyMinor ?? 0,
    },
    update: {},
  });
  return { settings, workspace };
}

function accountView(account: any) {
  return {
    id: account.id,
    username: account.username,
    role: account.role,
    status: account.status,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    lastLoginAt: account.lastLoginAt,
    passwordChangedAt: account.passwordChangedAt,
    version: account.version,
    playerCount: account._count?.players ?? 0,
    queuePlayerCount: account._count?.queuePlayers ?? 0,
    courtCount: account._count?.courts ?? 0,
    matchCount: account._count?.matches ?? 0,
  };
}
function settingsView(settings: any) {
  return settings
    ? {
        id: settings.id,
        pointsToWin: settings.pointsToWin,
        winBy: settings.winBy,
        scoreCap: settings.scoreCap,
        bestOf: settings.bestOf,
        minimumRestMinutes: settings.minimumRestMinutes,
        lateArrivalGraceMinutes:
          settings.lateArrivalGraceMinutes ?? DEFAULT_LATE_ARRIVAL_GRACE_MINUTES,
        defaultFeeMode: settings.defaultFeeMode,
        defaultFixedFeeMinor: settings.defaultFixedFeeMinor,
        noShowPenaltyMinor: settings.noShowPenaltyMinor ?? 0,
        currencyCode: settings.currencyCode,
        timeZone: settings.timeZone,
        defaultLateArrivalCutoffTime: settings.defaultLateArrivalCutoffTime,
        version: settings.version,
      }
    : null;
}
function playerView(player: any) {
  return {
    id: player.id,
    displayName: player.displayName,
    gender: player.gender,
    skillLevel: player.skillLevel,
    skillWeight: skillWeight(player.skillLevel as SkillLevel),
    status: player.status,
    version: player.version,
  };
}
function restEligibleAt(
  lastMatchEndedAt: Date | null | undefined,
  minimumRestMinutes: number,
  now = Date.now(),
) {
  return !lastMatchEndedAt || minimumRestMinutes <= 0
    ? new Date(now)
    : new Date(lastMatchEndedAt.getTime() + minimumRestMinutes * 60_000);
}
function assertPlayersRestEligible(players: any[], minimumRestMinutes: number, now = Date.now()) {
  const blocked = players
    .map((player) => ({
      player,
      eligibleAt: restEligibleAt(player.lastMatchEndedAt, minimumRestMinutes, now),
    }))
    .filter((entry) => entry.eligibleAt.getTime() > now);
  if (blocked.length)
    throw conflict(
      "REST_REQUIRED",
      `${blocked.map(({ player }) => player.displayNameSnapshot).join(", ")} must complete the configured rest period before playing again.`,
      {
        blockedPlayers: blocked.map(({ player, eligibleAt }) => ({
          queuePlayerId: player.id,
          displayName: player.displayNameSnapshot,
          eligibleAt,
        })),
        nextEligibleAt: new Date(
          Math.min(...blocked.map(({ eligibleAt }) => eligibleAt.getTime())),
        ),
      },
    );
}
type SynergyTeamRecord = {
  id: string;
  queueMasterId?: string;
  queuePlayerIds: string[];
  createdAt: Date;
  updatedAt?: Date;
  version: number;
};
function validSynergyTeam(team: any): team is SynergyTeamRecord {
  return Boolean(
    team?.id &&
    Array.isArray(team.queuePlayerIds) &&
    team.queuePlayerIds.length === 2 &&
    typeof team.queuePlayerIds[0] === "string" &&
    typeof team.queuePlayerIds[1] === "string" &&
    team.queuePlayerIds[0] !== team.queuePlayerIds[1],
  );
}
function synergyTeamMap(teams: SynergyTeamRecord[]) {
  const map = new Map<string, SynergyTeamRecord>();
  for (const team of teams)
    if (
      validSynergyTeam(team) &&
      !map.has(team.queuePlayerIds[0]) &&
      !map.has(team.queuePlayerIds[1])
    ) {
      map.set(team.queuePlayerIds[0], team);
      map.set(team.queuePlayerIds[1], team);
    }
  return map;
}
function effectiveSkillLevel(weight: number, fallback: SkillLevel): SkillLevel {
  return (Object.entries({
    NEWBIE: 1,
    BEGINNER: 2,
    UPPER_BEGINNER: 3,
    INTERMEDIATE: 4,
    UPPER_INTERMEDIATE: 5,
    ADVANCED: 6,
  }).find(([, value]) => value === weight)?.[0] ?? fallback) as SkillLevel;
}
function matchmakingPlayerFromQueuePlayer(
  player: any,
  byId: Map<string, any>,
  synergyTeams: SynergyTeamRecord[],
): MatchPlayer {
  const rawWeight = skillWeight(player.skillLevelSnapshot as SkillLevel);
  const synergyTeam = synergyTeams.find((team) => team.queuePlayerIds.includes(player.id));
  const partnerId = synergyTeam?.queuePlayerIds.find((id) => id !== player.id);
  const partner = partnerId ? byId.get(partnerId) : undefined;
  const effectiveWeight =
    synergyTeam && partner
      ? Math.max(rawWeight, skillWeight(partner.skillLevelSnapshot as SkillLevel))
      : rawWeight;
  return {
    id: player.id,
    displayName: player.displayNameSnapshot,
    gender: player.genderSnapshot,
    skillWeight: rawWeight,
    skillLevel: player.skillLevelSnapshot,
    effectiveSkillWeight: effectiveWeight,
    effectiveSkillLevel: effectiveSkillLevel(
      effectiveWeight,
      player.skillLevelSnapshot as SkillLevel,
    ),
    synergyTeamId: synergyTeam?.id,
    status: player.status,
    gamesPlayed: player.matchesPlayed,
    wins: player.wins,
    losses: player.losses,
    queueEnteredAt: player.queueEnteredAt,
    lastMatchEndedAt: player.lastMatchEndedAt,
    manualPriority: player.manualPriority,
    latePenaltyState: player.latePenaltyState,
    latePenaltyAppliedAt: player.latePenaltyAppliedAt,
  };
}
function queuePlayerView(
  player: any,
  minimumRestMinutes = 0,
  teamsByPlayer = new Map<string, SynergyTeamRecord>(),
  queuePlayersById = new Map<string, any>(),
  reference = Date.now(),
) {
  const team = teamsByPlayer.get(player.id);
  const partnerId = team?.queuePlayerIds.find((id) => id !== player.id);
  const partner = partnerId ? queuePlayersById.get(partnerId) : undefined;
  const originalWeight = skillWeight(player.skillLevelSnapshot as SkillLevel);
  const partnerWeight = partner
    ? skillWeight(partner.skillLevelSnapshot as SkillLevel)
    : originalWeight;
  const effectiveWeight = team
    ? Math.max(originalWeight, partnerWeight ?? originalWeight)
    : originalWeight;
  return {
    id: player.id,
    playerId: player.playerId,
    displayName: player.displayNameSnapshot,
    gender: player.genderSnapshot,
    skillLevel: player.skillLevelSnapshot,
    skillWeight: originalWeight,
    effectiveSkillLevel: effectiveSkillLevel(
      effectiveWeight,
      player.skillLevelSnapshot as SkillLevel,
    ),
    effectiveSkillWeight: effectiveWeight,
    synergyTeamId: team?.id ?? null,
    synergyPartnerName: partner?.displayNameSnapshot ?? null,
    status: player.status,
    queueEnteredAt: player.queueEnteredAt,
    lastMatchEndedAt: player.lastMatchEndedAt,
    restEligibleAt: restEligibleAt(player.lastMatchEndedAt, minimumRestMinutes, reference),
    matchesPlayed: player.matchesPlayed,
    wins: player.wins,
    losses: player.losses,
    pointsFor: player.pointsFor,
    pointsAgainst: player.pointsAgainst,
    amountDueMinor: player.amountDueMinor,
    manualPriority: player.manualPriority,
    currentMatchId: player.currentMatchId,
    latePenaltyState: player.latePenaltyState,
    latePenaltyAppliedAt: player.latePenaltyAppliedAt,
    checkedInAt: player.checkedInAt,
    checkedOutAt: player.checkedOutAt,
    restStartedAt: player.restStartedAt,
    version: player.version,
  };
}
async function loadSynergyTeams(
  queueMasterId: string,
  database = db,
): Promise<SynergyTeamRecord[]> {
  const rows = await database.synergyTeam.findMany({
    where: { queueMasterId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.filter(validSynergyTeam);
}
function synergyTeamView(team: SynergyTeamRecord, queuePlayersById: Map<string, any>) {
  const [firstId, secondId] = team.queuePlayerIds;
  const first = queuePlayersById.get(firstId);
  const second = queuePlayersById.get(secondId);
  const firstWeight = first ? skillWeight(first.skillLevelSnapshot as SkillLevel) : 0;
  const secondWeight = second ? skillWeight(second.skillLevelSnapshot as SkillLevel) : 0;
  const effectiveWeight = Math.max(firstWeight, secondWeight);
  return {
    id: team.id,
    queuePlayerIds: [firstId, secondId] as [string, string],
    effectiveSkillWeight: effectiveWeight,
    effectiveSkillLevel: effectiveSkillLevel(
      effectiveWeight,
      (first?.skillLevelSnapshot ??
        second?.skillLevelSnapshot ??
        SkillLevel.BEGINNER) as SkillLevel,
    ),
    version: team.version,
    createdAt: team.createdAt,
    updatedAt: team.updatedAt ?? team.createdAt,
  };
}
async function snapshotWithSynergyTeams(
  snapshot: CloudSnapshotV2,
  database = db,
): Promise<CloudSnapshotV2> {
  const teams = await loadSynergyTeams(snapshot.queueMasterId, database);
  return {
    ...snapshot,
    synergyTeams: teams.map((team) => ({
      id: team.id,
      queuePlayerIds: team.queuePlayerIds as [string, string],
      createdAt: team.createdAt.toISOString(),
      version: team.version,
    })),
  };
}
function challengeInput(
  player: any,
  teamsByPlayer = new Map<string, SynergyTeamRecord>(),
  queuePlayersById = new Map<string, any>(),
): MatchPlayer {
  const view = queuePlayerView(player, 0, teamsByPlayer, queuePlayersById);
  return {
    id: view.id,
    displayName: view.displayName,
    gender: view.gender,
    skillWeight: view.skillWeight,
    skillLevel: view.skillLevel,
    status: view.status,
    gamesPlayed: view.matchesPlayed,
    wins: view.wins,
    losses: view.losses,
    queueEnteredAt: view.queueEnteredAt,
    lastMatchEndedAt: view.lastMatchEndedAt,
    manualPriority: view.manualPriority,
    latePenaltyState: view.latePenaltyState,
    latePenaltyAppliedAt: view.latePenaltyAppliedAt,
    synergyTeamId: view.synergyTeamId ?? undefined,
    effectiveSkillWeight: view.effectiveSkillWeight,
    effectiveSkillLevel: view.effectiveSkillLevel,
  };
}
function undefeatedChallengeStatus(
  players: any[],
  minimumRestMinutes: number,
  teamsByPlayer = new Map<string, SynergyTeamRecord>(),
  reference = Date.now(),
) {
  const queuePlayersById = new Map<string, any>(
    players.map((player: any) => [player.id, player] as [string, any]),
  );
  const ranked = undefeatedChallengePlayers(
    players.map((player) => challengeInput(player, teamsByPlayer, queuePlayersById)),
  );
  const now = reference;
  return {
    minimumMatches: UNDEFEATED_CHALLENGE_MINIMUM_MATCHES,
    rankLimit: UNDEFEATED_CHALLENGE_RANK_LIMIT,
    players: ranked.map(({ player, rank }) => {
      const source = players.find((item) => item.id === player.id);
      const eligibleAt = restEligibleAt(source?.lastMatchEndedAt, minimumRestMinutes, now);
      return {
        queuePlayerId: player.id,
        displayName: player.displayName,
        rank,
        matchesPlayed: player.gamesPlayed,
        wins: player.wins ?? 0,
        losses: player.losses ?? 0,
        status: source?.status ?? player.status,
        ready: source?.status === QueuePlayerStatus.WAITING && eligibleAt.getTime() <= now,
        restEligibleAt: eligibleAt,
      };
    }),
  };
}
function guidedAvailabilityStatus(
  players: MatchPlayer[],
  minimumRestMinutes: number,
  synergyTeams: SynergyTeamRecord[] = [],
  reference = Date.now(),
) {
  return evaluateGuidedAvailability(players, {
    minimumRestMinutes,
    now: new Date(reference),
    synergyTeams: synergyTeams.map((team) => ({
      id: team.id,
      queuePlayerIds: team.queuePlayerIds as [string, string],
      createdAt: team.createdAt.toISOString(),
      version: team.version,
    })),
  });
}
function undefeatedChallengeNotificationEvents(before: MatchPlayer[], after: MatchPlayer[]) {
  const previous = new Set(undefeatedChallengePlayers(before).map(({ player }) => player.id));
  return undefeatedChallengePlayers(after)
    .filter(({ player }) => !previous.has(player.id))
    .map(({ player, rank }) => ({
      type: "UNDEFEATED_CHALLENGE_ELIGIBLE" as const,
      queuePlayerId: player.id,
      displayName: player.displayName,
      rank,
      matchesPlayed: player.gamesPlayed,
      wins: player.wins ?? 0,
      losses: player.losses ?? 0,
    }));
}
function challengeNoMatchDetails(
  players: MatchPlayer[],
  minimumRestMinutes: number,
  excludedKeys: string[] = [],
) {
  const ranked = undefeatedChallengePlayers(players);
  const now = Date.now();
  const waiting = players.filter((player) => player.status === QueuePlayerStatus.WAITING);
  const ready = waiting.filter(
    (player) => restEligibleAt(player.lastMatchEndedAt, minimumRestMinutes, now).getTime() <= now,
  );
  const readyQualifierCount = ranked.filter(
    ({ player }) =>
      player.status === QueuePlayerStatus.WAITING &&
      restEligibleAt(player.lastMatchEndedAt, minimumRestMinutes, now).getTime() <= now,
  ).length;
  const reason =
    ranked.length === 0
      ? ("NO_QUALIFIER" as const)
      : readyQualifierCount === 0
        ? ("QUALIFIERS_UNAVAILABLE" as const)
        : ready.length < 4
          ? ("INSUFFICIENT_READY_PLAYERS" as const)
          : excludedKeys.length > 0
            ? ("ALTERNATIVES_EXHAUSTED" as const)
            : ("INCOMPATIBLE_LINEUP_CONSTRAINTS" as const);
  return {
    qualifierCount: ranked.length,
    readyQualifierCount,
    readyPlayerCount: ready.length,
    reason,
  };
}
function validateUndefeatedChallengeStart(match: any, currentPlayers: any[]) {
  if (match.source !== MatchSource.AUTOMATIC) return;
  const explanation =
    match.suggestionExplanation && typeof match.suggestionExplanation === "object"
      ? (match.suggestionExplanation as Record<string, unknown>)
      : null;
  const challenge =
    explanation?.challenge && typeof explanation.challenge === "object"
      ? (explanation.challenge as Record<string, unknown>)
      : null;
  const selectedIds = Array.isArray(challenge?.selectedPlayerIds)
    ? challenge.selectedPlayerIds.filter((value): value is string => typeof value === "string")
    : [];
  if (!selectedIds.length) return;
  const qualifiedIds = new Set(
    undefeatedChallengePlayers(currentPlayers.map((player: any) => challengeInput(player))).map(
      ({ player }) => player.id,
    ),
  );
  if (!selectedIds.every((id) => qualifiedIds.has(id)))
    throw conflict(
      "UNDEFEATED_CHALLENGE_CONSTRAINT",
      "One or more undefeated players no longer qualify for this challenge. Continue as Manual Adjusted or generate a new challenge.",
      { canConvertToManual: true, originalMode: MatchmakingMode.UNDEFEATED_CHALLENGE },
    );
}
function courtView(court: any) {
  return {
    id: court.id,
    name: court.name,
    normalizedName: court.normalizedName,
    displayOrder: court.displayOrder,
    status: court.status,
    currentMatchId: court.currentMatchId,
    closedAt: court.closedAt,
    version: court.version,
  };
}
function scoreSettings(value: any) {
  return {
    pointsToWin: value.pointsToWin,
    winBy: value.winBy,
    scoreCap: value.scoreCap,
    bestOf: value.bestOf as 1 | 3,
  };
}
function matchView(match: any) {
  const participants = (match.participants ?? []).map((participant: any) => ({
    id: participant.id,
    queuePlayerId: participant.queuePlayerId,
    displayName: participant.queuePlayer?.displayNameSnapshot,
    gender: participant.queuePlayer?.genderSnapshot,
    skillLevel: participant.queuePlayer?.skillLevelSnapshot,
    playerStatus: participant.queuePlayer?.status,
    lastMatchEndedAt: participant.queuePlayer?.lastMatchEndedAt,
    team: participant.team,
    teamSlot: participant.teamSlot,
  }));
  const toAdvisoryPlayer = (participant: any) => ({
    id: participant.queuePlayerId,
    displayName: participant.displayName ?? "Player",
    gender: participant.gender,
    skillLevel: participant.skillLevel,
  });
  const autoCreate =
    match.suggestionExplanation &&
    typeof match.suggestionExplanation === "object" &&
    Boolean((match.suggestionExplanation as Record<string, unknown>).autoCreate) &&
    !(match.suggestionExplanation as Record<string, unknown>).overrideToManual;
  const matchupAdvisory =
    autoCreate || match.source === MatchSource.MANUAL
      ? null
      : lowSkillLoneFemaleAdvisory(
          participants
            .filter((participant: any) => participant.team === TeamSide.A)
            .map(toAdvisoryPlayer),
          participants
            .filter((participant: any) => participant.team === TeamSide.B)
            .map(toAdvisoryPlayer),
        );
  return {
    id: match.id,
    status: match.status,
    source: match.source,
    courtId: match.courtId,
    matchmakingMode: match.matchmakingMode,
    algorithmVersion: match.algorithmVersion,
    suggestionKey: match.suggestionKey,
    suggestionExplanation: match.suggestionExplanation,
    matchupAdvisory,
    queuedAt: match.queuedAt,
    startedAt: match.startedAt,
    completedAt: match.completedAt,
    cancelledAt: match.cancelledAt,
    cancellationReason: match.cancellationReason,
    winnerTeam: match.winnerTeam,
    currentRevisionId: match.currentRevisionId,
    scoring: scoreSettings(match),
    version: match.version,
    participants,
  };
}
function workspaceView(workspace: any, settings: any, counts: any, feeConfig?: any) {
  return {
    startedAt: workspace.startedAt,
    endedAt: workspace.endedAt,
    endReason: workspace.endReason ?? null,
    status: workspace.endedAt ? "ENDED" : "ACTIVE",
    lateArrivalCutoffAt: workspace.lateArrivalCutoffAt,
    matchmakingAlgorithm: workspace.matchmakingAlgorithm,
    matchmakingRevision: workspace.matchmakingRevision,
    version: workspace.version,
    playerCount: counts?.queuePlayers ?? 0,
    courtCount: counts?.courts ?? 0,
    ...scoringState(workspace.scoringTarget, counts?.matches ?? 0, Boolean(workspace.endedAt)),
    scoring: sessionScoring(workspace.scoringTarget, scoreSettings(settings)),
    feeConfig: feeConfig
      ? {
          id: feeConfig.id,
          mode: feeConfig.mode,
          currencyCode: feeConfig.currencyCode,
          fixedAmountPerPlayerMinor: feeConfig.fixedAmountPerPlayerMinor,
          expectedQueueCostMinor: feeConfig.expectedQueueCostMinor,
          noShowPenaltyMinor: feeConfig.noShowPenaltyMinor ?? 0,
          participationRule: feeConfig.participationRule,
          frozenAt: feeConfig.frozenAt,
          version: feeConfig.version,
        }
      : null,
  };
}
const historyQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(15),
  search: z.string().max(100).default(""),
});
function pageResult<T>(items: T[], page: number, pageSize: number) {
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  return {
    items: items.slice((page - 1) * pageSize, page * pageSize),
    pagination: { page, pageSize, total, totalPages },
  };
}
function signSuggestion(payload: Record<string, unknown>) {
  return signSuggestionToken(payload, config.suggestionSigningSecret, MATCHMAKING_ALGORITHM);
}
function verifySuggestion(value: string) {
  try {
    return parseAndVerifySuggestionToken(value, config.suggestionSigningSecret);
  } catch {
    throw conflict("SUGGESTION_STALE", "Generate a new suggestion.");
  }
}
function validateGuidedMutation(
  teamA: MatchPlayer[],
  teamB: MatchPlayer[],
  synergyError?: string | null,
) {
  const compositionError = validateGuidedLineup(teamA, teamB);
  if (compositionError)
    throw conflict("GUIDED_COMPOSITION", compositionError, {
      canConvertToManual: true,
      originalMode: MatchmakingMode.GUIDED,
    });
  if (synergyError)
    throw conflict("SYNERGY_TEAM_LINEUP", synergyError, {
      canConvertToManual: true,
      originalMode: MatchmakingMode.GUIDED,
    });
  if (isProhibitedGeneratedGenderMatch(teamA, teamB))
    throw conflict(
      "GENERATED_GENDER_RULE",
      "Generated matchups cannot place two female players against two male players.",
      { canConvertToManual: true, originalMode: MatchmakingMode.GUIDED },
    );
}
function validateModeGuarantee(
  mode: MatchmakingMode,
  teamA: MatchPlayer[],
  teamB: MatchPlayer[],
  strengthGap = 1,
) {
  const result = validateMatchmakingConstraints(mode, teamA, teamB, strengthGap);
  return result.valid ? null : result.message;
}
async function validateSuggestionRequest(
  request: Request,
  tokenValue: string,
  teamA: string[],
  teamB: string[],
  adjusted: boolean,
  overrideToManual = false,
) {
  const token = verifySuggestion(tokenValue);
  const workspace = await workspaceFor(request);
  const validMode =
    typeof token.mode === "string" && modeValues.includes(token.mode as MatchmakingMode);
  const validStrength =
    token.mode !== MatchmakingMode.BALANCED
      ? token.strengthGap === undefined
      : [1, 2, 3].includes(Number(token.strengthGap));
  const expiresAt =
    typeof token.expiresAt === "number" || typeof token.expiresAt === "string"
      ? Number(token.expiresAt)
      : Number.NaN;
  const validExpiry = Number.isFinite(expiresAt) && expiresAt >= Date.now();
  const validTeams =
    Array.isArray(token.teamA) &&
    Array.isArray(token.teamB) &&
    token.teamA.length === 2 &&
    token.teamB.length === 2 &&
    token.teamA.every((id) => typeof id === "string") &&
    token.teamB.every((id) => typeof id === "string") &&
    new Set([...token.teamA, ...token.teamB]).size === 4;
  const validKey =
    validTeams &&
    typeof token.key === "string" &&
    token.key ===
      `${[...(token.teamA as string[])].sort().join(",")}|${[...(token.teamB as string[])].sort().join(",")}`;
  const lineupChanged =
    JSON.stringify(token.teamA) !== JSON.stringify(teamA) ||
    JSON.stringify(token.teamB) !== JSON.stringify(teamB);
  if (
    token.algorithmVersion !== MATCHMAKING_ALGORITHM ||
    token.queueMasterId !== authUser(request).id ||
    token.revision !== workspace.matchmakingRevision ||
    !validExpiry ||
    !validMode ||
    !validStrength ||
    !validTeams ||
    !validKey ||
    (!adjusted && lineupChanged) ||
    (overrideToManual && !lineupChanged)
  )
    throw conflict(
      overrideToManual && !lineupChanged ? "VALIDATION_ERROR" : "SUGGESTION_STALE",
      overrideToManual && !lineupChanged
        ? "Manual conversion requires an edited suggestion."
        : "Generate a new suggestion.",
    );
  return token;
}
async function rebuildQueueStats(tx: any, queueMasterId: string) {
  await tx.queuePlayer.updateMany({
    where: { queueMasterId },
    data: { matchesPlayed: 0, wins: 0, losses: 0, pointsFor: 0, pointsAgainst: 0 },
  });
  const completed = await tx.match.findMany({
    where: { queueMasterId, status: MatchStatus.COMPLETED },
    include: { participants: true, scoreRevisions: { include: { games: true } } },
  });
  for (const match of completed) {
    const revision = match.scoreRevisions.find((item: any) => item.id === match.currentRevisionId);
    if (!revision) continue;
    const points = revision.games.reduce(
      (sum: { a: number; b: number }, game: any) => ({
        a: sum.a + game.teamAScore,
        b: sum.b + game.teamBScore,
      }),
      { a: 0, b: 0 },
    );
    for (const participant of match.participants) {
      const won = participant.team === revision.winnerTeam;
      await tx.queuePlayer.update({
        where: { id: participant.queuePlayerId },
        data: {
          matchesPlayed: { increment: 1 },
          wins: { increment: won ? 1 : 0 },
          losses: { increment: won ? 0 : 1 },
          pointsFor: { increment: participant.team === TeamSide.A ? points.a : points.b },
          pointsAgainst: { increment: participant.team === TeamSide.A ? points.b : points.a },
        },
      });
    }
  }
}
async function audit(tx: any, request: Request, values: AuditValues) {
  await tx.auditLog.create({
    data: auditLogData(authUser(request).id, String(request.id ?? randomUUID()), values),
  });
  if (values.action === "PLAYERS_DELETED") await rebuildQueueStats(tx, authUser(request).id);
}

async function workspaceFor(request: Request) {
  await ensureWorkspace(authUser(request).id);
  return db.queueWorkspace.findUnique({ where: { queueMasterId: authUser(request).id } });
}
async function bumpMatchmakingRevision(queueMasterId: string, tx: any = db) {
  await tx.queueWorkspace.update({
    where: { queueMasterId },
    data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
  });
}
async function activeWorkspaceFor(request: Request) {
  const workspace = await workspaceFor(request);
  if (workspace?.endedAt)
    throw conflict(
      "SESSION_ENDED",
      "This queue session has ended. Start a fresh queue before continuing operations.",
    );
  return workspace;
}
async function ownedQueuePlayer(request: Request, id: string | string[]) {
  const player = await db.queuePlayer.findFirst({
    where: { id: String(id), queueMasterId: authUser(request).id },
  });
  if (!player) throw notFound("Queue player not found.");
  return player;
}
async function ownedMatch(request: Request, id: string | string[], includeScore = false) {
  const match = await db.match.findFirst({
    where: owner(request, id),
    include: {
      participants: { include: { queuePlayer: true } },
      court: true,
      ...(includeScore
        ? { scoreRevisions: { include: { games: true }, orderBy: { revisionNumber: "desc" } } }
        : {}),
    },
  });
  if (!match) throw notFound("Match not found.");
  return match;
}
type QueuePlayerExtra = Record<string, unknown>;

async function reconcileQueuePlayers(
  tx: any,
  queueMasterId: string,
  queuePlayerIds: string[],
  releaseAt = new Date(),
  extras = new Map<string, QueuePlayerExtra>(),
) {
  const ids = [...new Set(queuePlayerIds)];
  if (!ids.length) return;
  const [activeMatches, queuedMatches] = await Promise.all([
    tx.match.findMany({
      where: {
        queueMasterId,
        status: MatchStatus.IN_PROGRESS,
        participants: { some: { queuePlayerId: { in: ids } } },
      },
      select: { id: true, queuedAt: true, participants: { select: { queuePlayerId: true } } },
      orderBy: [{ queuedAt: "asc" }, { id: "asc" }],
    }),
    tx.match.findMany({
      where: {
        queueMasterId,
        status: MatchStatus.QUEUED,
        participants: { some: { queuePlayerId: { in: ids } } },
      },
      select: { id: true, queuedAt: true, participants: { select: { queuePlayerId: true } } },
      orderBy: [{ queuedAt: "asc" }, { id: "asc" }],
    }),
  ]);
  const activeByPlayer = new Map<string, string>();
  const queuedByPlayer = new Map<string, string>();
  for (const match of activeMatches)
    for (const participant of match.participants) {
      if (activeByPlayer.has(participant.queuePlayerId))
        throw conflict(
          "PLAYER_ACTIVE_CONFLICT",
          "A player cannot be in more than one active match.",
        );
      activeByPlayer.set(participant.queuePlayerId, match.id);
    }
  for (const match of queuedMatches)
    for (const participant of match.participants)
      if (!queuedByPlayer.has(participant.queuePlayerId))
        queuedByPlayer.set(participant.queuePlayerId, match.id);
  for (const id of ids) {
    const activeMatchId = activeByPlayer.get(id);
    const queuedMatchId = queuedByPlayer.get(id);
    const state = activeMatchId
      ? QueuePlayerStatus.PLAYING
      : queuedMatchId
        ? QueuePlayerStatus.QUEUED
        : QueuePlayerStatus.WAITING;
    await tx.queuePlayer.update({
      where: { id },
      data: {
        status: state,
        currentMatchId: activeMatchId ?? queuedMatchId ?? null,
        queueEnteredAt: state === QueuePlayerStatus.WAITING ? releaseAt : null,
        ...extras.get(id),
        version: { increment: 1 },
      },
    });
  }
}

async function serveLatePenalties(tx: any, queueMasterId: string, queuePlayerIds: string[]) {
  const ids = [...new Set(queuePlayerIds)];
  if (!ids.length) return;
  await tx.queuePlayer.updateMany({
    where: { queueMasterId, id: { in: ids }, latePenaltyState: LatePenaltyState.PENDING },
    data: { latePenaltyState: LatePenaltyState.SERVED, version: { increment: 1 } },
  });
}

async function matchHistoryFor(queueMasterId: string) {
  const matches = await db.match.findMany({
    where: { queueMasterId, status: MatchStatus.COMPLETED },
    include: {
      participants: { include: { queuePlayer: true } },
      court: true,
      scoreRevisions: { include: { games: true } },
    },
    orderBy: { completedAt: "desc" },
    take: 1000,
  });
  return matches;
}
async function matchmakingHistoryFor(queueMasterId: string) {
  return db.match.findMany({
    where: { queueMasterId, status: MatchStatus.COMPLETED },
    select: {
      completedAt: true,
      participants: { select: { id: true, queuePlayerId: true, team: true } },
    },
    orderBy: { completedAt: "desc" },
    take: 1000,
  });
}
async function historyMaps(queueMasterId: string): Promise<MatchHistory> {
  const history = await matchmakingHistoryFor(queueMasterId);
  const partners = new Map<string, Map<string, number>>();
  const opponents = new Map<string, Map<string, number>>();
  const quartets = new Map<string, number>();
  const recentPartners = new Map<string, Map<string, number>>();
  const recentOpponents = new Map<string, Map<string, number>>();
  const recentQuartets = new Map<string, number>();
  const recentCounts = new Map<string, number>();
  const increment = (map: Map<string, Map<string, number>>, a: string, b: string) => {
    const row = map.get(a) ?? new Map<string, number>();
    row.set(b, (row.get(b) ?? 0) + 1);
    map.set(a, row);
  };
  for (const match of history) {
    const participants = match.participants;
    const ids = participants.map((item: any) => item.queuePlayerId);
    const key = ids.slice().sort().join(":");
    quartets.set(key, (quartets.get(key) ?? 0) + 1);
    const recentForAll =
      participants.length === 4 &&
      participants.every(
        (participant: any) => (recentCounts.get(participant.queuePlayerId) ?? 0) < 3,
      );
    for (const first of participants) {
      for (const second of participants) {
        if (first.id === second.id) continue;
        const partner = first.team === second.team;
        increment(partner ? partners : opponents, first.queuePlayerId, second.queuePlayerId);
        if ((recentCounts.get(first.queuePlayerId) ?? 0) < 3)
          increment(
            partner ? recentPartners : recentOpponents,
            first.queuePlayerId,
            second.queuePlayerId,
          );
      }
    }
    if (recentForAll) recentQuartets.set(key, (recentQuartets.get(key) ?? 0) + 1);
    for (const participant of participants)
      if ((recentCounts.get(participant.queuePlayerId) ?? 0) < 3)
        recentCounts.set(
          participant.queuePlayerId,
          (recentCounts.get(participant.queuePlayerId) ?? 0) + 1,
        );
  }
  return { partners, opponents, quartets, recentPartners, recentOpponents, recentQuartets };
}
function feePlayerStatus(due: number, collected: number, waived: number) {
  const outstanding = Math.max(0, due - collected - waived);
  const credit = Math.max(0, collected - Math.max(0, due - waived));
  return credit > 0
    ? "CREDIT"
    : outstanding === 0 && waived > 0
      ? "WAIVED"
      : outstanding === 0
        ? "PAID"
        : collected > 0
          ? "PARTIAL"
          : "UNPAID";
}
async function feeSummary(queueMasterId: string) {
  const [configRecord, workspace, players, payments] = await Promise.all([
    db.queueFeeConfig.findUnique({ where: { queueMasterId } }),
    db.queueWorkspace.findUnique({ where: { queueMasterId }, select: { endedAt: true } }),
    db.queuePlayer.findMany({ where: { queueMasterId }, orderBy: { displayNameSnapshot: "asc" } }),
    db.payment.findMany({ where: { queueMasterId }, orderBy: { occurredAt: "desc" } }),
  ]);
  const totals = collectionTotalsByPlayer(payments);
  const byPlayer = players.map((player: any) => {
    const collected = payments
      .filter(
        (payment: any) =>
          payment.queuePlayerId === player.id && payment.kind === PaymentKind.COLLECTION,
      )
      .reduce((sum: number, payment: any) => sum + payment.amountMinor, 0);
    const waived = payments
      .filter(
        (payment: any) =>
          payment.queuePlayerId === player.id && payment.kind === PaymentKind.WAIVER,
      )
      .reduce((sum: number, payment: any) => sum + payment.amountMinor, 0);
    const due = player.amountDueMinor ?? 0;
    const outstanding = Math.max(0, due - collected - waived);
    const credit = Math.max(0, collected - Math.max(0, due - waived));
    const methodTotals = totals.get(player.id) ?? { CASH: 0, EWALLET: 0, OTHER: 0 };
    return {
      queuePlayerId: player.id,
      displayName: player.displayNameSnapshot,
      dueMinor: due,
      collectedMinor: collected,
      waivedMinor: waived,
      outstandingMinor: outstanding,
      creditMinor: credit,
      isNoShow: Boolean(workspace?.endedAt && player.matchesPlayed === 0),
      status: feePlayerStatus(due, collected, waived),
      collectionByMethodMinor: methodTotals,
    };
  });
  return {
    config: configRecord,
    expectedMinor: byPlayer.reduce((sum: number, row: any) => sum + row.dueMinor, 0),
    collectedMinor: byPlayer.reduce((sum: number, row: any) => sum + row.collectedMinor, 0),
    outstandingMinor: byPlayer.reduce((sum: number, row: any) => sum + row.outstandingMinor, 0),
    creditMinor: byPlayer.reduce((sum: number, row: any) => sum + row.creditMinor, 0),
    noShowCount: byPlayer.filter((row: any) => row.isNoShow).length,
    paymentCount: payments.length,
    players: byPlayer,
  };
}

api.post(
  "/auth/login",
  route(async (request, response) => {
    const body = parse(
      z.object({ username: z.string().min(1).max(80), password: z.string().min(1).max(128) }),
      request.body,
    );
    const key = `${request.ip}:${normalizeUsername(body.username)}`;
    if (!(await throttleLogin(key)))
      throw conflict("LOGIN_THROTTLED", "Too many failed login attempts. Try again later.");
    const account = await db.queueMaster.findUnique({
      where: { normalizedUsername: normalizeUsername(body.username) },
    });
    if (
      !account ||
      account.status !== QueueMasterStatus.ACTIVE ||
      !(await verifyPassword(account.passwordHash, body.password).catch(() => false))
    ) {
      await recordLoginFailure(key);
      throw unauthorized("Invalid username or password.");
    }
    await clearLoginFailures(key);
    await db.queueMaster.update({ where: { id: account.id }, data: { lastLoginAt: new Date() } });
    await ensureWorkspace(account.id);
    const issued = await issueSession(account.id, request, response);
    responseData(
      response,
      {
        user: { id: account.id, username: account.username, role: account.role },
        csrfToken: issued.csrfToken,
        expiresAt: issued.expiresAt,
      },
      200,
    );
  }),
);
api.get(
  "/auth/me",
  requireAuth,
  route(async (request, response) => {
    const user = authUser(request);
    const csrfToken = await currentCsrfToken(request as AuthenticatedRequest, response);
    responseData(response, {
      user: { id: user.id, username: user.username, role: user.role },
      csrfToken,
    });
  }),
);
api.post(
  "/auth/renew",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const renewed = await rotateSession(request as AuthenticatedRequest, response);
    responseData(response, renewed);
  }),
);
api.post(
  "/auth/logout",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const auth = (request as AuthenticatedRequest).auth!;
    await db.authSession.update({
      where: { id: auth.sessionId },
      data: { revokedAt: new Date(), revokeReason: "logout" },
    });
    clearSessionCookie(response);
    noContent(response);
  }),
);
api.post(
  "/auth/change-password",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({ currentPassword: z.string(), newPassword: accountPasswordSchema }),
      request.body,
    );
    const user = authUser(request);
    if (!(await verifyPassword(user.passwordHash, body.currentPassword).catch(() => false)))
      throw unauthorized("The current password is incorrect.");
    const updated = await db.queueMaster.update({
      where: { id: user.id },
      data: {
        passwordHash: await passwordHash(body.newPassword),
        passwordChangedAt: new Date(),
        version: { increment: 1 },
      },
    });
    responseData(response, {
      user: { id: updated.id, username: updated.username, role: updated.role },
    });
  }),
);

api.get(
  "/settings",
  requireAuth,
  route(async (request, response) => {
    const { settings } = await ensureWorkspace(authUser(request).id);
    responseData(response, settingsView(settings));
  }),
);
api.patch(
  "/settings",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const { settings: current } = await ensureWorkspace(queueMasterId);
    assertVersion(current.version, versionFrom(request));
    const body = parse(
      z.object({
        pointsToWin: z.number().int().min(1).max(99).optional(),
        winBy: z.number().int().min(1).max(10).optional(),
        scoreCap: z.number().int().min(1).max(99).nullable().optional(),
        bestOf: z.union([z.literal(1), z.literal(3)]).optional(),
        minimumRestMinutes: z.number().int().min(0).max(60).optional(),
        lateArrivalGraceMinutes: z.number().int().min(1).max(60).optional(),
        defaultFeeMode: z.enum([FeeMode.FIXED_PER_PLAYER, FeeMode.EQUAL_SPLIT]).optional(),
        defaultFixedFeeMinor: z.number().int().min(0).max(2_000_000_000).nullable().optional(),
        noShowPenaltyMinor: z.number().int().min(0).max(2_000_000_000).optional(),
        defaultLateArrivalCutoffTime: clockTimeSchema.nullable().optional(),
      }),
      request.body,
    );
    const points = body.pointsToWin ?? current.pointsToWin;
    const scoreCap = body.scoreCap === undefined ? current.scoreCap : body.scoreCap;
    if (scoreCap !== null && scoreCap < points)
      throw badRequest("The score cap cannot be lower than points to win.");
    const updated = await db.$transaction(async (tx: any) => {
      const next = await tx.queueMasterSettings.update({
        where: { id: current.id },
        data: { ...body, pointsToWin: points, scoreCap, version: { increment: 1 } },
      });
      const liveWorkspace = await tx.queueWorkspace.findUnique({
        where: { queueMasterId },
        select: { endedAt: true },
      });
      if (!liveWorkspace?.endedAt && body.noShowPenaltyMinor !== undefined)
        await tx.queueFeeConfig.update({
          where: { queueMasterId },
          data: { noShowPenaltyMinor: body.noShowPenaltyMinor, version: { increment: 1 } },
        });
      return next;
    });
    if (
      body.minimumRestMinutes !== undefined &&
      body.minimumRestMinutes !== current.minimumRestMinutes
    )
      await bumpMatchmakingRevision(queueMasterId);
    responseData(response, settingsView(updated));
  }),
);

api.get(
  "/workspace",
  requireAuth,
  route(async (request, response) => {
    const { settings, workspace } = await ensureWorkspace(authUser(request).id);
    const counts = await db.queueMaster.findUnique({
      where: { id: authUser(request).id },
      select: { _count: { select: { queuePlayers: true, courts: true, matches: true } } },
    });
    const fee = await db.queueFeeConfig.findUnique({
      where: { queueMasterId: authUser(request).id },
    });
    responseData(response, workspaceView(workspace, settings, counts?._count, fee));
  }),
);
api.patch(
  "/workspace/scoring",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const body = parse(z.object({ pointsToWin: z.number().int().min(1).max(99) }), request.body);
    await ensureWorkspace(queueMasterId);
    const updated = await withTransactionRetry(async (tx) => {
      const workspace = await tx.queueWorkspace.findUniqueOrThrow({ where: { queueMasterId } });
      assertVersion(workspace.version, versionFrom(request));
      if (workspace.endedAt)
        throw conflict("SESSION_ENDED", "Ended sessions cannot change scoring.");
      if (await tx.match.count({ where: { queueMasterId } }))
        throw conflict(
          "SCORING_LOCKED",
          "Scoring is locked after the first match. Start a fresh queue to change it.",
        );
      return tx.queueWorkspace.update({
        where: { queueMasterId, version: workspace.version },
        data: {
          scoringTarget: body.pointsToWin,
          version: { increment: 1 },
          matchmakingRevision: { increment: 1 },
        },
      });
    });
    const settings = await db.queueMasterSettings.findUnique({ where: { queueMasterId } });
    const counts = await db.queueMaster.findUnique({
      where: { id: queueMasterId },
      select: { _count: { select: { queuePlayers: true, courts: true, matches: true } } },
    });
    responseData(
      response,
      workspaceView(
        updated,
        settings,
        counts?._count,
        await db.queueFeeConfig.findUnique({ where: { queueMasterId } }),
      ),
    );
  }),
);
api.post(
  "/workspace/start-fresh",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const body = parse(
      z.object({ pointsToWin: z.number().int().min(1).max(99).optional() }),
      request.body ?? {},
    );
    const current = await db.queueWorkspace.findUnique({ where: { queueMasterId } });
    if (!current) {
      await ensureWorkspace(queueMasterId);
    }
    const expected = versionFrom(request);
    assertVersion(current?.version ?? 1, expected);
    const settings = await db.queueMasterSettings.findUnique({ where: { queueMasterId } });
    const result = await withTransactionRetry(async (tx) => {
      const resetAt = new Date();
      const workspaceBeforeReset = await tx.queueWorkspace.findUnique({ where: { queueMasterId } });
      if (workspaceBeforeReset)
        await finalizePublicRankingPublication(tx, queueMasterId, workspaceBeforeReset, resetAt);
      await tx.matchGame.deleteMany({ where: { scoreRevision: { match: { queueMasterId } } } });
      await tx.matchScoreRevision.deleteMany({ where: { match: { queueMasterId } } });
      await tx.matchParticipant.deleteMany({ where: { match: { queueMasterId } } });
      await tx.match.deleteMany({ where: { queueMasterId } });
      await tx.payment.deleteMany({ where: { queueMasterId } });
      await tx.synergyTeam.deleteMany({ where: { queueMasterId } });
      await tx.queuePlayer.deleteMany({ where: { queueMasterId } });
      await tx.court.deleteMany({ where: { queueMasterId } });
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
      await tx.idempotencyRecord.deleteMany({
        where: { queueMasterId, operation: "PAYMENT_CREATE" },
      });
      const workspace = await tx.queueWorkspace.update({
        where: { queueMasterId, version: expected },
        data: {
          startedAt: resetAt,
          scoringTarget: body.pointsToWin ?? null,
          endedAt: null,
          endReason: null,
          lateArrivalCutoffAt: null,
          matchmakingRevision: { increment: 1 },
          version: { increment: 1 },
        },
      });
      await tx.queueFeeConfig.upsert({
        where: { queueMasterId },
        create: {
          queueMasterId,
          mode: settings?.defaultFeeMode ?? FeeMode.FIXED_PER_PLAYER,
          currencyCode: settings?.currencyCode ?? "PHP",
          fixedAmountPerPlayerMinor: settings?.defaultFixedFeeMinor ?? null,
          expectedQueueCostMinor: 0,
          noShowPenaltyMinor: settings?.noShowPenaltyMinor ?? 0,
        },
        update: {
          mode: settings?.defaultFeeMode ?? FeeMode.FIXED_PER_PLAYER,
          currencyCode: settings?.currencyCode ?? "PHP",
          fixedAmountPerPlayerMinor: settings?.defaultFixedFeeMinor ?? null,
          expectedQueueCostMinor: 0,
          noShowPenaltyMinor: settings?.noShowPenaltyMinor ?? 0,
          frozenAt: null,
          version: { increment: 1 },
        },
      });
      return workspace;
    });
    responseData(
      response,
      workspaceView(
        result,
        settings,
        { queuePlayers: 0, courts: 0 },
        await db.queueFeeConfig.findUnique({ where: { queueMasterId } }),
      ),
    );
  }),
);
api.patch(
  "/workspace/late-arrival-policy",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const workspace = await workspaceFor(request);
    assertVersion(workspace.version, versionFrom(request));
    const settings = (await ensureWorkspace(authUser(request).id)).settings;
    const body = parse(
      z.discriminatedUnion("mode", [
        z.object({ mode: z.literal("SET_NOW") }),
        z.object({
          mode: z.literal("START_GRACE"),
          graceMinutes: z.number().int().min(1).max(60).optional(),
          settingsVersion: z.number().int().min(1).optional(),
        }),
        z.object({ mode: z.literal("APPLY_ACCOUNT_DEFAULT") }),
        z.object({
          mode: z.literal("SET_CUSTOM"),
          localDateTime: z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/),
        }),
        z.object({ mode: z.literal("DISABLED") }),
      ]),
      request.body,
    );
    const graceMinutes =
      body.mode === "START_GRACE"
        ? (body.graceMinutes ??
          settings.lateArrivalGraceMinutes ??
          DEFAULT_LATE_ARRIVAL_GRACE_MINUTES)
        : null;
    let cutoff: Date | null = null;
    try {
      if (body.mode === "SET_NOW") cutoff = new Date();
      else if (body.mode === "START_GRACE") cutoff = new Date(Date.now() + graceMinutes * 60_000);
      else if (body.mode === "APPLY_ACCOUNT_DEFAULT" && settings.defaultLateArrivalCutoffTime)
        cutoff = inclusiveMinuteCutoff(
          `${datePartsForInstant(new Date(), settings.timeZone)}T${settings.defaultLateArrivalCutoffTime}`,
          settings.timeZone,
        );
      else if (body.mode === "SET_CUSTOM")
        cutoff = inclusiveMinuteCutoff(body.localDateTime, settings.timeZone);
    } catch {
      throw badRequest("The cutoff time is invalid for the account timezone.");
    }
    const queueMasterId = authUser(request).id;
    let reclassifiedPlayerCount = 0;
    const updated = await withTransactionRetry(async (tx) => {
      if (body.mode === "START_GRACE" && body.graceMinutes !== undefined) {
        if (body.settingsVersion === undefined)
          await tx.queueMasterSettings.update({
            where: { queueMasterId },
            data: { lateArrivalGraceMinutes: body.graceMinutes, version: { increment: 1 } },
          });
        else {
          const saved = await tx.queueMasterSettings.updateMany({
            where: { queueMasterId, version: body.settingsVersion },
            data: { lateArrivalGraceMinutes: body.graceMinutes, version: { increment: 1 } },
          });
          if (!saved.count)
            throw conflict("VERSION_CONFLICT", "The account settings changed on another device.");
        }
      }
      const next = await tx.queueWorkspace.update({
        where: { queueMasterId, version: workspace.version },
        data: {
          lateArrivalCutoffAt: cutoff,
          matchmakingRevision: { increment: 1 },
          version: { increment: 1 },
        },
      });
      const pendingWhere =
        body.mode === "DISABLED"
          ? { queueMasterId, latePenaltyState: LatePenaltyState.PENDING }
          : cutoff
            ? {
                queueMasterId,
                latePenaltyState: LatePenaltyState.PENDING,
                OR: [
                  { checkedInAt: { lte: cutoff } },
                  { checkedInAt: null, latePenaltyAppliedAt: { lte: cutoff } },
                ],
              }
            : null;
      if (pendingWhere) {
        const repaired = await tx.queuePlayer.updateMany({
          where: pendingWhere,
          data: { latePenaltyState: null, latePenaltyAppliedAt: null, version: { increment: 1 } },
        });
        reclassifiedPlayerCount = repaired.count;
      }
      await audit(tx, request, {
        action: "LATE_ARRIVAL_POLICY_UPDATED",
        entityType: "WORKSPACE",
        entityId: queueMasterId,
        reason: `Arrival cutoff updated (${body.mode}); ${reclassifiedPlayerCount} pending player(s) reclassified as on time.`,
        before: { lateArrivalCutoffAt: workspace.lateArrivalCutoffAt?.toISOString() ?? null },
        after: { lateArrivalCutoffAt: cutoff?.toISOString() ?? null, reclassifiedPlayerCount },
      });
      return next;
    });
    const account = await db.queueMaster.findUnique({
      where: { id: queueMasterId },
      select: { _count: { select: { queuePlayers: true, courts: true, matches: true } } },
    });
    responseData(response, {
      ...workspaceView(
        updated,
        settings,
        account?._count,
        await db.queueFeeConfig.findUnique({ where: { queueMasterId } }),
      ),
      reclassifiedPlayerCount,
    });
  }),
);

api.get(
  "/players",
  requireAuth,
  route(async (request, response) => {
    const status = request.query.status === "ALL" ? undefined : PlayerStatus.ACTIVE;
    const rows = await db.player.findMany({
      where: { queueMasterId: authUser(request).id, ...(status ? { status } : {}) },
      orderBy: { normalizedName: "asc" },
    });
    responseData(response, rows.map(playerView));
  }),
);
api.post(
  "/players",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        displayName: playerNameSchema,
        gender: z.enum(genderValues),
        skillLevel: z.enum(skillValues),
      }),
      request.body,
    );
    const queueMasterId = authUser(request).id;
    await assertPlayerNameAvailable(queueMasterId, body.displayName);
    try {
      const player = await db.player.create({
        data: {
          queueMasterId,
          displayName: body.displayName,
          normalizedName: normalizeName(body.displayName),
          gender: body.gender,
          skillLevel: body.skillLevel,
          skillWeight: skillWeight(body.skillLevel as SkillLevel),
        },
      });
      responseData(response, playerView(player), 201);
    } catch (error) {
      if (isUniqueConstraintError(error)) throw playerNameConflict();
      throw error;
    }
  }),
);
api.patch(
  "/players/:id",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const current = await db.player.findFirst({ where: owner(request, request.params.id) });
    if (!current) throw notFound("Player not found.");
    assertVersion(current.version, versionFrom(request));
    const body = parse(
      z.object({
        displayName: playerNameSchema.optional(),
        gender: z.enum(genderValues).optional(),
        skillLevel: z.enum(skillValues).optional(),
        status: z.enum([PlayerStatus.ACTIVE, PlayerStatus.INACTIVE]).optional(),
      }),
      request.body,
    );
    const displayName = body.displayName ?? current.displayName;
    const gender = body.gender ?? current.gender;
    const level = body.skillLevel ?? current.skillLevel;
    const weight = skillWeight(level as SkillLevel);
    const profileChanged =
      displayName !== current.displayName ||
      gender !== current.gender ||
      level !== current.skillLevel;
    if (body.displayName !== undefined)
      await assertPlayerNameAvailable(queueMasterId, displayName, current.id);
    try {
      const player = await withTransactionRetry(async (tx) => {
        const updated = await tx.player.update({
          where: { id: current.id },
          data: {
            displayName,
            normalizedName: normalizeName(displayName),
            gender,
            skillLevel: level,
            skillWeight: weight,
            status: body.status,
            version: { increment: 1 },
          },
        });
        if (profileChanged) {
          const queuePlayers = await tx.queuePlayer.updateMany({
            where: { queueMasterId, playerId: current.id },
            data: {
              displayNameSnapshot: displayName,
              normalizedNameSnapshot: normalizeName(displayName),
              genderSnapshot: gender,
              skillLevelSnapshot: level,
              skillWeightSnapshot: weight,
              version: { increment: 1 },
            },
          });
          if (queuePlayers.count)
            await tx.queueWorkspace.update({
              where: { queueMasterId },
              data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
            });
        }
        await audit(tx, request, {
          action: "PLAYER_UPDATED",
          entityType: "PLAYER",
          entityId: current.id,
          before: playerView(current),
          after: playerView(updated),
        });
        return updated;
      });
      responseData(response, playerView(player));
    } catch (error) {
      if (isUniqueConstraintError(error)) throw playerNameConflict();
      throw error;
    }
  }),
);
api.post(
  "/players/:id/archive",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const current = await db.player.findFirst({ where: owner(request, request.params.id) });
    if (!current) throw notFound("Player not found.");
    assertVersion(current.version, versionFrom(request));
    responseData(
      response,
      playerView(
        await db.player.update({
          where: { id: current.id },
          data: {
            status: PlayerStatus.ARCHIVED,
            archivedAt: new Date(),
            version: { increment: 1 },
          },
        }),
      ),
    );
  }),
);
api.post(
  "/players/:id/restore",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const current = await db.player.findFirst({ where: owner(request, request.params.id) });
    if (!current) throw notFound("Player not found.");
    assertVersion(current.version, versionFrom(request));
    responseData(
      response,
      playerView(
        await db.player.update({
          where: { id: current.id },
          data: { status: PlayerStatus.ACTIVE, archivedAt: null, version: { increment: 1 } },
        }),
      ),
    );
  }),
);

async function deletionImpact(queueMasterId: string, playerIds: string[]) {
  const ids = [...new Set(playerIds)];
  const players = await db.player.findMany({ where: { id: { in: ids }, queueMasterId } });
  if (players.length !== ids.length)
    throw conflict("PLAYER_NOT_FOUND", "One or more players were not found.");
  const queuePlayers = await db.queuePlayer.findMany({
    where: { queueMasterId, playerId: { in: ids } },
  });
  const qpIds = queuePlayers.map((p: any) => p.id);
  const matches = await db.match.findMany({
    where: { queueMasterId, participants: { some: { queuePlayerId: { in: qpIds } } } },
    select: { id: true, participants: { select: { queuePlayerId: true } } },
  });
  const otherQpIds = [
    ...new Set(
      matches
        .flatMap((m: any) => m.participants.map((p: any) => p.queuePlayerId))
        .filter((id: string) => !qpIds.includes(id)),
    ),
  ];
  const others = await db.queuePlayer.findMany({
    where: { id: { in: otherQpIds } },
    select: { playerId: true },
  });
  return {
    playerIds: ids,
    playerNames: players.map((p: any) => p.displayName),
    busyPlayers: queuePlayers
      .filter(
        (p: any) => p.status === QueuePlayerStatus.QUEUED || p.status === QueuePlayerStatus.PLAYING,
      )
      .map((p: any) => ({
        playerId: p.playerId,
        queuePlayerId: p.id,
        displayName: p.displayNameSnapshot,
        status: p.status,
      })),
    affectedMatchIds: matches.map((m: any) => m.id),
    affectedPaymentIds: (
      await db.payment.findMany({
        where: { queueMasterId, queuePlayerId: { in: qpIds } },
        select: { id: true },
      })
    ).map((p: any) => p.id),
    otherParticipantPlayerIds: [...new Set(others.map((p: any) => p.playerId))],
    otherParticipantQueuePlayerIds: otherQpIds,
  };
}
api.post(
  "/players/deletion-preview",
  requireAuth,
  route(async (request, response) => {
    const body = parse(z.object({ playerIds: z.array(idSchema).min(1).max(100) }), request.body);
    responseData(response, await deletionImpact(authUser(request).id, body.playerIds));
  }),
);
api.post(
  "/players/delete",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(z.object({ playerIds: z.array(idSchema).min(1).max(100) }), request.body);
    const impact = await deletionImpact(authUser(request).id, body.playerIds);
    if (impact.busyPlayers.length)
      throw conflict("PLAYER_BUSY", "Busy players must finish or be discarded before deletion.");
    const result = await withTransactionRetry(async (tx) => {
      await tx.matchGame.deleteMany({
        where: { scoreRevision: { match: { id: { in: impact.affectedMatchIds } } } },
      });
      await tx.matchScoreRevision.deleteMany({
        where: { matchId: { in: impact.affectedMatchIds } },
      });
      await tx.matchParticipant.deleteMany({ where: { matchId: { in: impact.affectedMatchIds } } });
      await tx.match.deleteMany({ where: { id: { in: impact.affectedMatchIds } } });
      await tx.payment.deleteMany({
        where: { queueMasterId: authUser(request).id, id: { in: impact.affectedPaymentIds } },
      });
      const queuePlayers = await tx.queuePlayer.findMany({
        where: { queueMasterId: authUser(request).id, playerId: { in: body.playerIds } },
        select: { id: true },
      });
      await tx.synergyTeam.deleteMany({
        where: {
          queueMasterId: authUser(request).id,
          queuePlayerIds: { hasSome: queuePlayers.map((player: any) => player.id) },
        },
      });
      await tx.queuePlayer.deleteMany({
        where: { queueMasterId: authUser(request).id, playerId: { in: body.playerIds } },
      });
      await tx.player.deleteMany({
        where: { id: { in: body.playerIds }, queueMasterId: authUser(request).id },
      });
      await tx.queueWorkspace.update({
        where: { queueMasterId: authUser(request).id },
        data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
      });
      await audit(tx, request, {
        action: "PLAYERS_DELETED",
        entityType: "ACCOUNT",
        entityId: authUser(request).id,
        reason: "Permanent player deletion",
        before: impact,
      });
      return impact;
    });
    responseData(response, {
      deletedPlayerIds: result.playerIds,
      affectedMatchCount: result.affectedMatchIds.length,
      affectedPaymentCount: result.affectedPaymentIds.length,
      otherParticipantPlayerIds: result.otherParticipantPlayerIds,
    });
  }),
);

api.get(
  "/queue/players",
  requireAuth,
  route(async (request, response) => {
    await ensureWorkspace(authUser(request).id);
    const rows = await db.queuePlayer.findMany({
      where: { queueMasterId: authUser(request).id },
      orderBy: [{ status: "asc" }, { queueEnteredAt: "asc" }],
    });
    const teams = await loadSynergyTeams(authUser(request).id);
    const teamMap = synergyTeamMap(teams);
    const byId = new Map<string, any>(rows.map((row: any) => [row.id, row] as [string, any]));
    responseData(
      response,
      rows.map((row: any) => queuePlayerView(row, 0, teamMap, byId)),
    );
  }),
);
api.post(
  "/queue/players",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(z.object({ playerIds: z.array(idSchema).min(1).max(100) }), request.body);
    const ids = [...new Set(body.playerIds)];
    const roster = await db.player.findMany({
      where: { id: { in: ids }, queueMasterId: authUser(request).id, status: PlayerStatus.ACTIVE },
    });
    if (roster.length !== ids.length)
      throw conflict("PLAYER_INELIGIBLE", "Every selected player must be active and owned by you.");
    const existing = await db.queuePlayer.findMany({
      where: { queueMasterId: authUser(request).id, playerId: { in: ids } },
    });
    if (existing.length)
      throw conflict("PLAYER_ALREADY_IN_QUEUE", "One or more players are already in the queue.");
    const rows = await db.$transaction((tx: any) =>
      Promise.all(
        roster.map((player: any) =>
          tx.queuePlayer.create({
            data: {
              queueMasterId: authUser(request).id,
              playerId: player.id,
              displayNameSnapshot: player.displayName,
              normalizedNameSnapshot: player.normalizedName,
              genderSnapshot: player.gender,
              skillLevelSnapshot: player.skillLevel,
              skillWeightSnapshot: skillWeight(player.skillLevel as SkillLevel),
            },
          }),
        ),
      ),
    );
    responseData(
      response,
      rows.map((row: any) => queuePlayerView(row)),
      201,
    );
  }),
);
async function assertSynergyTeamMembersAvailable(
  tx: any,
  queueMasterId: string,
  ids: string[],
  excludeTeamId?: string,
) {
  if (ids.length !== 2 || ids[0] === ids[1])
    throw conflict("INVALID_SYNERGY_TEAM", "Choose exactly two distinct queue players.");
  const players = await tx.queuePlayer.findMany({ where: { queueMasterId, id: { in: ids } } });
  if (players.length !== 2)
    throw conflict("PLAYER_NOT_FOUND", "Both Synergy Team members must belong to this session.");
  const busy = players.filter((player: any) =>
    [QueuePlayerStatus.QUEUED, QueuePlayerStatus.PLAYING].includes(player.status),
  );
  if (busy.length)
    throw conflict(
      "PLAYER_BUSY",
      "Synergy Teams can only be changed while both players are free.",
      { queuePlayerIds: busy.map((player: any) => player.id) },
    );
  const overlaps = await tx.synergyTeam.findMany({
    where: { queueMasterId, ...(excludeTeamId ? { id: { not: excludeTeamId } } : {}) },
  });
  if (overlaps.some((team: any) => team.queuePlayerIds.some((id: string) => ids.includes(id))))
    throw conflict(
      "SYNERGY_TEAM_CONFLICT",
      "Each queue player can belong to only one Synergy Team.",
    );
  return players;
}
api.post(
  "/queue/synergy-teams",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    await activeWorkspaceFor(request);
    const body = parse(z.object({ queuePlayerIds: z.array(idSchema).length(2) }), request.body);
    const team = await withTransactionRetry(async (tx: any) => {
      const players = await assertSynergyTeamMembersAvailable(
        tx,
        queueMasterId,
        body.queuePlayerIds,
      );
      const created = await tx.synergyTeam.create({
        data: { queueMasterId, queuePlayerIds: body.queuePlayerIds, version: 1 },
      });
      await tx.queueWorkspace.update({
        where: { queueMasterId },
        data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
      });
      await audit(tx, request, {
        action: "SYNERGY_TEAM_CREATED",
        entityType: "SYNERGY_TEAM",
        entityId: created.id,
        reason: "Locked two queue players together for this session",
        after: {
          ...created,
          queuePlayerIds: body.queuePlayerIds,
          memberNames: players.map((player: any) => player.displayNameSnapshot),
        },
      });
      return created;
    });
    const players = await db.queuePlayer.findMany({ where: { queueMasterId } });
    responseData(
      response,
      synergyTeamView(
        team,
        new Map<string, any>(players.map((player: any) => [player.id, player] as [string, any])),
      ),
      201,
    );
  }),
);
api.patch(
  "/queue/synergy-teams/:id",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    await activeWorkspaceFor(request);
    const body = parse(z.object({ queuePlayerIds: z.array(idSchema).length(2) }), request.body);
    const current = await db.synergyTeam.findFirst({
      where: { id: String(request.params.id), queueMasterId },
    });
    if (!current) throw notFound("Synergy Team not found.");
    assertVersion(current.version, versionFrom(request));
    const team = await withTransactionRetry(async (tx: any) => {
      const latest = await tx.synergyTeam.findFirst({ where: { id: current.id, queueMasterId } });
      if (!latest) throw notFound("Synergy Team not found.");
      assertVersion(latest.version, versionFrom(request));
      await assertSynergyTeamMembersAvailable(tx, queueMasterId, latest.queuePlayerIds, latest.id);
      await assertSynergyTeamMembersAvailable(tx, queueMasterId, body.queuePlayerIds, latest.id);
      const updated = await tx.synergyTeam.update({
        where: { id: latest.id },
        data: { queuePlayerIds: body.queuePlayerIds, version: { increment: 1 } },
      });
      await tx.queueWorkspace.update({
        where: { queueMasterId },
        data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
      });
      await audit(tx, request, {
        action: "SYNERGY_TEAM_UPDATED",
        entityType: "SYNERGY_TEAM",
        entityId: updated.id,
        reason: "Updated locked queue-player members",
        before: latest,
        after: updated,
      });
      return updated;
    });
    const players = await db.queuePlayer.findMany({ where: { queueMasterId } });
    responseData(
      response,
      synergyTeamView(
        team,
        new Map<string, any>(players.map((player: any) => [player.id, player] as [string, any])),
      ),
    );
  }),
);
api.delete(
  "/queue/synergy-teams/:id",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    await activeWorkspaceFor(request);
    const current = await db.synergyTeam.findFirst({
      where: { id: String(request.params.id), queueMasterId },
    });
    if (!current) throw notFound("Synergy Team not found.");
    assertVersion(current.version, versionFrom(request));
    await withTransactionRetry(async (tx: any) => {
      const latest = await tx.synergyTeam.findFirst({ where: { id: current.id, queueMasterId } });
      if (!latest) throw notFound("Synergy Team not found.");
      assertVersion(latest.version, versionFrom(request));
      await assertSynergyTeamMembersAvailable(tx, queueMasterId, latest.queuePlayerIds, latest.id);
      await tx.synergyTeam.delete({ where: { id: latest.id } });
      await tx.queueWorkspace.update({
        where: { queueMasterId },
        data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
      });
      await audit(tx, request, {
        action: "SYNERGY_TEAM_DISSOLVED",
        entityType: "SYNERGY_TEAM",
        entityId: latest.id,
        reason: "Dissolved locked queue-player members",
        before: latest,
      });
    });
    noContent(response);
  }),
);
api.delete(
  "/queue/players/:id",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    await activeWorkspaceFor(request);
    await withTransactionRetry(async (tx: any) => {
      const player = await tx.queuePlayer.findFirst({
        where: { id: String(request.params.id), queueMasterId },
      });
      if (!player) throw notFound("Queue player not found.");
      if (![QueuePlayerStatus.INACTIVE, QueuePlayerStatus.CHECKED_OUT].includes(player.status))
        throw conflict("SESSION_PLAYER_NOT_REMOVABLE", SESSION_PLAYER_NOT_REMOVABLE_MESSAGE);
      const [participantCount, paymentCount] = await Promise.all([
        tx.matchParticipant.count({ where: { queuePlayerId: player.id } }),
        tx.payment.count({ where: { queuePlayerId: player.id } }),
      ]);
      if (participantCount > 0 || paymentCount > 0)
        throw conflict("SESSION_PLAYER_NOT_REMOVABLE", SESSION_PLAYER_NOT_REMOVABLE_MESSAGE);
      await tx.synergyTeam.deleteMany({
        where: { queueMasterId, queuePlayerIds: { has: player.id } },
      });
      await tx.queuePlayer.delete({ where: { id: player.id } });
      const configRecord = await tx.queueFeeConfig.findUnique({ where: { queueMasterId } });
      if (configRecord?.mode === FeeMode.EQUAL_SPLIT) {
        const checkedIn = await tx.queuePlayer.findMany({
          where: { queueMasterId, checkedInAt: { not: null } },
          select: { id: true },
        });
        const allocations = allocateEqualSplit(
          configRecord.expectedQueueCostMinor ?? 0,
          checkedIn.map((item: any) => item.id),
        );
        await Promise.all(
          checkedIn.map((item: any) =>
            tx.queuePlayer.update({
              where: { id: item.id },
              data: { amountDueMinor: allocations.get(item.id) ?? 0, version: { increment: 1 } },
            }),
          ),
        );
      }
      await tx.queueWorkspace.update({
        where: { queueMasterId },
        data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
      });
      await audit(tx, request, {
        action: "SESSION_PLAYER_REMOVED",
        entityType: "QUEUE_PLAYER",
        entityId: player.id,
        reason: "Removed from active session",
        before: player,
      });
    });
    noContent(response);
  }),
);
api.post(
  "/queue/players/bulk-action",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        playerIds: z.array(idSchema).min(1).max(100),
        action: z.enum(["CHECK_IN", "REST", "CHECK_OUT"]),
      }),
      request.body,
    );
    const ids = [...new Set(body.playerIds)];
    if (ids.length !== body.playerIds.length)
      throw conflict("INVALID_PLAYER_SELECTION", "Each player can only be selected once.");
    const workspace = await activeWorkspaceFor(request);
    const queueMasterId = authUser(request).id;
    const updated = await withTransactionRetry(async (tx) => {
      const players = await tx.queuePlayer.findMany({ where: { id: { in: ids }, queueMasterId } });
      if (players.length !== ids.length)
        throw conflict("PLAYER_NOT_FOUND", "One or more selected players could not be found.");
      const allowed: string[] = allowedQueueStatuses(body.action);
      const invalid = players.filter((player: any) => !allowed.includes(player.status));
      if (invalid.length)
        throw conflict(
          "INVALID_PLAYER_TRANSITION",
          "One or more selected players are no longer eligible for this action.",
          { playerIds: invalid.map((player: any) => player.id) },
        );
      const changedAt = new Date();
      await Promise.all(
        players.map((player: any) => {
          const data = queueActionData(
            player,
            body.action,
            changedAt,
            workspace?.lateArrivalCutoffAt,
          ) as any;
          return tx.queuePlayer.update({
            where: { id: player.id },
            data: { ...data, version: { increment: 1 } },
          });
        }),
      );
      await bumpMatchmakingRevision(queueMasterId, tx);
      return tx.queuePlayer.findMany({ where: { id: { in: ids }, queueMasterId } });
    });
    responseData(
      response,
      updated.map((player: any) => queuePlayerView(player)),
    );
  }),
);
api.post(
  "/queue/players/:id/check-in",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const player = await ownedQueuePlayer(request, request.params.id);
    if (![QueuePlayerStatus.INACTIVE, QueuePlayerStatus.CHECKED_OUT].includes(player.status))
      throw conflict(
        "INVALID_PLAYER_TRANSITION",
        "The player cannot be checked in from the current state.",
      );
    const workspace = await workspaceFor(request);
    const checkedInAt = new Date();
    const data = queueActionData(
      player,
      "CHECK_IN",
      checkedInAt,
      workspace?.lateArrivalCutoffAt,
    ) as any;
    const updated = await db.queuePlayer.update({
      where: { id: player.id },
      data: { ...data, version: { increment: 1 } },
    });
    await bumpMatchmakingRevision(authUser(request).id);
    responseData(response, queuePlayerView(updated));
  }),
);
api.post(
  "/queue/players/:id/rest",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const player = await ownedQueuePlayer(request, request.params.id);
    if (player.status !== QueuePlayerStatus.WAITING)
      throw conflict("INVALID_PLAYER_TRANSITION", "Only waiting players can rest.");
    const updated = await db.queuePlayer.update({
      where: { id: player.id },
      data: {
        status: QueuePlayerStatus.RESTING,
        restStartedAt: new Date(),
        version: { increment: 1 },
      },
    });
    await bumpMatchmakingRevision(authUser(request).id);
    responseData(response, queuePlayerView(updated));
  }),
);
api.post(
  "/queue/players/:id/resume",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const player = await ownedQueuePlayer(request, request.params.id);
    if (player.status !== QueuePlayerStatus.RESTING)
      throw conflict("INVALID_PLAYER_TRANSITION", "Only resting players can resume.");
    const updated = await db.queuePlayer.update({
      where: { id: player.id },
      data: {
        status: QueuePlayerStatus.WAITING,
        restStartedAt: null,
        queueEnteredAt: new Date(),
        version: { increment: 1 },
      },
    });
    await bumpMatchmakingRevision(authUser(request).id);
    responseData(response, queuePlayerView(updated));
  }),
);
api.post(
  "/queue/players/:id/check-out",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const player = await ownedQueuePlayer(request, request.params.id);
    if (
      ![QueuePlayerStatus.INACTIVE, QueuePlayerStatus.WAITING, QueuePlayerStatus.RESTING].includes(
        player.status,
      )
    )
      throw conflict("PLAYER_BUSY", "Busy players cannot be checked out.");
    const updated = await db.queuePlayer.update({
      where: { id: player.id },
      data: {
        status: QueuePlayerStatus.CHECKED_OUT,
        checkedOutAt: new Date(),
        queueEnteredAt: null,
        version: { increment: 1 },
      },
    });
    await bumpMatchmakingRevision(authUser(request).id);
    responseData(response, queuePlayerView(updated));
  }),
);
api.post(
  "/queue/players/:id/late-penalty/waive",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const player = await ownedQueuePlayer(request, request.params.id);
    assertVersion(player.version, versionFrom(request));
    if (player.latePenaltyState !== LatePenaltyState.PENDING) {
      responseData(response, queuePlayerView(player));
      return;
    }
    const updated = await db.$transaction(async (tx: any) => {
      const next = await tx.queuePlayer.update({
        where: { id: player.id },
        data: { latePenaltyState: LatePenaltyState.WAIVED, version: { increment: 1 } },
      });
      await tx.queueWorkspace.update({
        where: { queueMasterId: authUser(request).id },
        data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
      });
      await audit(tx, request, {
        action: "LATE_PENALTY_WAIVED",
        entityType: "QUEUE_PLAYER",
        entityId: player.id,
        reason: "Late-arrival penalty waived",
      });
      return next;
    });
    responseData(response, queuePlayerView(updated));
  }),
);
api.get(
  "/queue",
  requireAuth,
  route(async (request, response) => {
    const workspace = await workspaceFor(request);
    const settings = (await ensureWorkspace(authUser(request).id)).settings;
    const players = await db.queuePlayer.findMany({
      where: { queueMasterId: authUser(request).id },
      orderBy: [{ status: "asc" }, { queueEnteredAt: "asc" }],
    });
    const teams = await loadSynergyTeams(authUser(request).id);
    const teamMap = synergyTeamMap(teams);
    const byId = new Map<string, any>(
      players.map((player: any) => [player.id, player] as [string, any]),
    );
    const reference = Date.now();
    const view = (player: any) =>
      queuePlayerView(player, settings.minimumRestMinutes, teamMap, byId, reference);
    const matchmakingPlayers = players.map((player: any) => challengeInput(player, teamMap, byId));
    responseData(response, {
      serverTime: new Date(reference),
      minimumRestMinutes: settings.minimumRestMinutes,
      lateArrivalCutoffAt: workspace.lateArrivalCutoffAt,
      synergyTeams: teams.map((team) => synergyTeamView(team, byId)),
      undefeatedChallenge: undefeatedChallengeStatus(
        players,
        settings.minimumRestMinutes,
        teamMap,
        reference,
      ),
      guided: guidedAvailabilityStatus(
        matchmakingPlayers,
        settings.minimumRestMinutes,
        teams,
        reference,
      ),
      inactive: players
        .filter(
          (p: any) =>
            p.status === QueuePlayerStatus.INACTIVE || p.status === QueuePlayerStatus.CHECKED_OUT,
        )
        .map(view),
      waiting: players.filter((p: any) => p.status === QueuePlayerStatus.WAITING).map(view),
      queued: players.filter((p: any) => p.status === QueuePlayerStatus.QUEUED).map(view),
      playing: players.filter((p: any) => p.status === QueuePlayerStatus.PLAYING).map(view),
      resting: players.filter((p: any) => p.status === QueuePlayerStatus.RESTING).map(view),
    });
  }),
);

api.get(
  "/courts",
  requireAuth,
  route(async (request, response) => {
    responseData(
      response,
      (
        await db.court.findMany({
          where: { queueMasterId: authUser(request).id },
          orderBy: { displayOrder: "asc" },
        })
      ).map(courtView),
    );
  }),
);
api.post(
  "/courts",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(z.object({ name: courtNameSchema }), request.body);
    const last = await db.court.findFirst({
      where: { queueMasterId: authUser(request).id },
      orderBy: { displayOrder: "desc" },
      select: { displayOrder: true },
    });
    const name = body.name;
    const court = await db.court.create({
      data: {
        queueMasterId: authUser(request).id,
        name,
        normalizedName: normalizeName(name),
        displayOrder: (last?.displayOrder ?? -1) + 1,
      },
    });
    responseData(response, courtView(court), 201);
  }),
);
api.patch(
  "/courts/:id",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const current = await db.court.findFirst({ where: owner(request, request.params.id) });
    if (!current) throw notFound("Court not found.");
    assertVersion(current.version, versionFrom(request));
    const body = parse(
      z.object({
        name: courtNameSchema.optional(),
        status: z.enum([CourtStatus.AVAILABLE, CourtStatus.CLOSED]).optional(),
      }),
      request.body,
    );
    if (
      current.status === CourtStatus.OCCUPIED &&
      (body.name !== undefined || body.status !== undefined)
    )
      throw conflict(
        "COURT_OCCUPIED",
        "Occupied courts cannot be changed while a match is playing.",
      );
    const updated = await withTransactionRetry(async (tx) => {
      if (body.name !== undefined)
        await tx.match.updateMany({
          where: {
            queueMasterId: authUser(request).id,
            courtId: current.id,
            courtNameSnapshot: null,
          },
          data: { courtIdSnapshot: current.id, courtNameSnapshot: current.name },
        });
      return tx.court.update({
        where: { id: current.id },
        data: {
          ...(body.name !== undefined
            ? { name: body.name, normalizedName: normalizeName(body.name) }
            : {}),
          ...(body.status !== undefined
            ? {
                status: body.status,
                closedAt: body.status === CourtStatus.CLOSED ? new Date() : null,
              }
            : {}),
          version: { increment: 1 },
        },
      });
    });
    responseData(response, courtView(updated));
  }),
);
api.delete(
  "/courts/:id",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const current = await db.court.findFirst({ where: owner(request, request.params.id) });
    if (!current) throw notFound("Court not found.");
    assertVersion(current.version, versionFrom(request));
    if (current.status === CourtStatus.OCCUPIED || current.currentMatchId)
      throw conflict(
        "COURT_OCCUPIED",
        "Occupied courts cannot be deleted while a match is playing.",
      );
    const result = await withTransactionRetry(async (tx) => {
      const matches = await tx.match.findMany({
        where: { queueMasterId: authUser(request).id, courtId: current.id },
        select: { id: true },
      });
      if (matches.length)
        await tx.match.updateMany({
          where: { id: { in: matches.map((match: any) => match.id) } },
          data: { courtId: null, courtIdSnapshot: current.id, courtNameSnapshot: current.name },
        });
      await tx.court.delete({ where: { id: current.id } });
      await audit(tx, request, {
        action: "COURT_DELETED",
        entityType: "COURT",
        entityId: current.id,
        before: current,
        after: {
          courtId: current.id,
          name: current.name,
          preservedHistoryMatchCount: matches.length,
        },
      });
      return {
        deletedCourtIds: [current.id],
        deletedCount: 1,
        preservedHistoryMatchCount: matches.length,
      };
    });
    responseData(response, result);
  }),
);
api.post(
  "/courts/delete",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        statuses: z
          .array(z.enum([CourtStatus.AVAILABLE, CourtStatus.CLOSED]))
          .min(1)
          .max(2),
      }),
      request.body,
    );
    const statuses = [...new Set(body.statuses)];
    const result = await withTransactionRetry(async (tx) => {
      const courts = await tx.court.findMany({
        where: {
          queueMasterId: authUser(request).id,
          status: { in: statuses },
          OR: [{ currentMatchId: null }, { currentMatchId: { isSet: false } }],
        },
        select: { id: true, name: true },
      });
      const deletedCourtIds = courts.map((court: any) => court.id);
      let preservedHistoryMatchCount = 0;
      for (const court of courts) {
        const matches = await tx.match.findMany({
          where: { queueMasterId: authUser(request).id, courtId: court.id },
          select: { id: true },
        });
        if (matches.length) {
          preservedHistoryMatchCount += matches.length;
          await tx.match.updateMany({
            where: { id: { in: matches.map((match: any) => match.id) } },
            data: { courtId: null, courtIdSnapshot: court.id, courtNameSnapshot: court.name },
          });
        }
      }
      if (deletedCourtIds.length)
        await tx.court.deleteMany({
          where: {
            queueMasterId: authUser(request).id,
            id: { in: deletedCourtIds },
            status: { in: statuses },
            OR: [{ currentMatchId: null }, { currentMatchId: { isSet: false } }],
          },
        });
      if (deletedCourtIds.length)
        await audit(tx, request, {
          action: "COURTS_DELETED",
          entityType: "COURT",
          entityId: authUser(request).id,
          before: courts,
          after: { deletedCourtIds, statuses, preservedHistoryMatchCount },
        });
      return { deletedCourtIds, deletedCount: deletedCourtIds.length, preservedHistoryMatchCount };
    });
    responseData(response, result);
  }),
);

api.post(
  "/suggestions",
  requireAuth,
  route(async (request, response) => {
    const parsed = parse(suggestionRequestSchema, request.body);
    if (parsed.mode === MatchmakingMode.GUIDED) {
      await guidedSuggestions(request, response);
      return;
    }
    const body = parsed;
    const isAutoCreate =
      body.mode === MatchmakingMode.OPEN && "strategy" in body && body.strategy === "AUTO_CREATE";
    const matchmakingStartedAt = Date.now();
    const workspace = await workspaceFor(request);
    const settings = (await ensureWorkspace(authUser(request).id)).settings;
    const [players, history, synergyTeams] = await Promise.all([
      db.queuePlayer.findMany({
        where: { queueMasterId: authUser(request).id },
        select: {
          id: true,
          displayNameSnapshot: true,
          genderSnapshot: true,
          skillLevelSnapshot: true,
          status: true,
          matchesPlayed: true,
          wins: true,
          losses: true,
          queueEnteredAt: true,
          lastMatchEndedAt: true,
          manualPriority: true,
          latePenaltyState: true,
          latePenaltyAppliedAt: true,
        },
      }),
      historyMaps(authUser(request).id),
      loadSynergyTeams(authUser(request).id),
    ]);
    const strengthGap =
      body.mode === MatchmakingMode.BALANCED ? (body.strengthGap ?? 1) : undefined;
    const options: MatchmakingOptions = {
      strengthGap,
      minimumRestMinutes: settings.minimumRestMinutes,
      now: new Date(),
      synergyTeams: synergyTeams.map((team) => ({
        id: team.id,
        queuePlayerIds: team.queuePlayerIds as [string, string],
        createdAt: team.createdAt.toISOString(),
        version: team.version,
      })),
    };
    const input: MatchPlayer[] = players.map((p: any) => ({
      id: p.id,
      displayName: p.displayNameSnapshot,
      gender: p.genderSnapshot,
      skillWeight: skillWeight(p.skillLevelSnapshot as SkillLevel),
      skillLevel: p.skillLevelSnapshot,
      status: p.status,
      gamesPlayed: p.matchesPlayed,
      wins: p.wins,
      losses: p.losses,
      queueEnteredAt: p.queueEnteredAt,
      lastMatchEndedAt: p.lastMatchEndedAt,
      manualPriority: p.manualPriority,
      latePenaltyState: p.latePenaltyState,
      latePenaltyAppliedAt: p.latePenaltyAppliedAt,
    }));
    const eligibleCount = input.filter(
      (player) =>
        player.status === QueuePlayerStatus.WAITING &&
        restEligibleAt(player.lastMatchEndedAt, settings.minimumRestMinutes).getTime() <=
          Date.now(),
    ).length;
    const generateSuggestion = () =>
      isAutoCreate
        ? suggestAutoCreate(input, history, body.excludeKeys, options)
        : suggestMatch(input, body.mode as MatchmakingMode, history, body.excludeKeys, options);
    let suggestion = generateSuggestion();
    let cycleRestarted = false;
    if (
      !suggestion &&
      body.excludeKeys.length &&
      body.mode !== MatchmakingMode.UNDEFEATED_CHALLENGE
    ) {
      suggestion = isAutoCreate
        ? suggestAutoCreate(input, history, [], options)
        : suggestMatch(input, body.mode as MatchmakingMode, history, [], options);
      cycleRestarted = Boolean(suggestion);
    }
    if (!suggestion) {
      const now = Date.now();
      const challengeRanked = undefeatedChallengePlayers(input);
      const challengeReady = challengeRanked.filter(
        ({ player }) =>
          player.status === QueuePlayerStatus.WAITING &&
          restEligibleAt(player.lastMatchEndedAt, settings.minimumRestMinutes, now).getTime() <=
            now,
      );
      const waiting = players.filter((player: any) => player.status === QueuePlayerStatus.WAITING);
      const ready = waiting.filter(
        (player: any) =>
          restEligibleAt(player.lastMatchEndedAt, settings.minimumRestMinutes, now).getTime() <=
          now,
      );
      const nextEligibleAt = waiting
        .map((player: any) =>
          restEligibleAt(player.lastMatchEndedAt, settings.minimumRestMinutes, now).getTime(),
        )
        .filter((value: number) => value > now)
        .sort((a: number, b: number) => a - b)[0];
      const waitingMaleCount = waiting.filter(
        (player: any) => player.genderSnapshot === Gender.MALE,
      ).length;
      const waitingFemaleCount = waiting.filter(
        (player: any) => player.genderSnapshot === Gender.FEMALE,
      ).length;
      const readyMaleCount = ready.filter(
        (player: any) => player.genderSnapshot === Gender.MALE,
      ).length;
      const readyFemaleCount = ready.filter(
        (player: any) => player.genderSnapshot === Gender.FEMALE,
      ).length;
      const compositionPool = players.filter(
        (player: any) =>
          player.status === QueuePlayerStatus.WAITING ||
          player.status === QueuePlayerStatus.RESTING,
      );
      const compositionMaleCount = compositionPool.filter(
        (player: any) => player.genderSnapshot === Gender.MALE,
      ).length;
      const compositionFemaleCount = compositionPool.filter(
        (player: any) => player.genderSnapshot === Gender.FEMALE,
      ).length;
      const mixedCompositionBlocked =
        body.mode === MatchmakingMode.MIXED_DOUBLES &&
        (compositionMaleCount < 2 || compositionFemaleCount < 2);
      const restBlocked =
        !mixedCompositionBlocked &&
        ((body.mode === MatchmakingMode.MIXED_DOUBLES &&
          (readyMaleCount < 2 || readyFemaleCount < 2)) ||
          (body.mode !== MatchmakingMode.MIXED_DOUBLES &&
            waiting.length >= 4 &&
            ready.length < 4)) &&
        settings.minimumRestMinutes > 0;
      const challengeNoMatch = body.mode === MatchmakingMode.UNDEFEATED_CHALLENGE;
      const challengeRestBlocked = challengeNoMatch && restBlocked;
      const noChallengeAlternate = challengeNoMatch && body.excludeKeys.length > 0;
      const message = challengeNoMatch
        ? challengeRanked.length === 0
          ? `No top-three player has reached ${UNDEFEATED_CHALLENGE_MINIMUM_MATCHES} wins without a loss yet.`
          : challengeReady.length === 0
            ? "Qualified players are not ready for an Undefeated Challenge match."
            : challengeRestBlocked
              ? "Some waiting players are still completing their required rest period."
              : noChallengeAlternate
                ? "No other valid Undefeated Challenge lineup keeps the undefeated player at a disadvantage."
                : "No valid Undefeated Challenge lineup is available under the challenge rules."
        : mixedCompositionBlocked
          ? "Mixed doubles requires exactly two ready male and two ready female players."
          : restBlocked
            ? "Some players are still completing their required rest period."
            : body.mode === MatchmakingMode.BALANCED
              ? `No exact Handicap +${strengthGap} strength lineup is available. Choose a tighter mode and generate again.`
              : isAutoCreate
                ? "No fair Auto Create lineup is available. Check player rest, Synergy Team locks, and Newbie partner rules."
                : body.mode === MatchmakingMode.SAME_SKILL
                  ? "No equal-strength lineup is available with the ready players. Wait for resting players or add more players."
                  : "No eligible group satisfies this mode.";
      logger.info(
        {
          eligibleCount: eligibleCount,
          evaluatedCount: Math.min(eligibleCount, 40),
          boundedSearch: eligibleCount > 40,
          mode: body.mode,
          resultCode: challengeNoMatch
            ? challengeRanked.length === 0
              ? "NO_UNDEFEATED_QUALIFIER"
              : challengeReady.length === 0 || challengeRestBlocked
                ? "REST_REQUIRED"
                : "NO_VALID_GROUP"
            : mixedCompositionBlocked
              ? "NO_MIXED_DOUBLES_COMPOSITION"
              : restBlocked
                ? "REST_REQUIRED"
                : body.mode === MatchmakingMode.BALANCED
                  ? "NO_EXACT_STRENGTH_GAP"
                  : "NO_VALID_GROUP",
          durationMs: Date.now() - matchmakingStartedAt,
        },
        "matchmaking suggestion",
      );
      responseData(response, {
        suggestion: null,
        cycleRestarted: false,
        noMatch: {
          code: challengeNoMatch
            ? challengeRanked.length === 0
              ? "NO_UNDEFEATED_QUALIFIER"
              : challengeReady.length === 0 || challengeRestBlocked
                ? "REST_REQUIRED"
                : "NO_VALID_GROUP"
            : mixedCompositionBlocked
              ? "NO_MIXED_DOUBLES_COMPOSITION"
              : restBlocked
                ? "REST_REQUIRED"
                : body.mode === MatchmakingMode.BALANCED
                  ? "NO_EXACT_STRENGTH_GAP"
                  : "NO_VALID_GROUP",
          message,
          nextEligibleAt: nextEligibleAt ? new Date(nextEligibleAt) : null,
          readyMaleCount,
          readyFemaleCount,
          waitingMaleCount,
          waitingFemaleCount,
          ...(challengeNoMatch
            ? {
                challenge: challengeNoMatchDetails(
                  input,
                  settings.minimumRestMinutes,
                  body.excludeKeys,
                ),
              }
            : {}),
        },
      });
      return;
    }
    const expiresAt = Date.now() + 300_000;
    const token = signSuggestion({
      queueMasterId: authUser(request).id,
      revision: workspace.matchmakingRevision,
      mode: body.mode,
      ...(isAutoCreate
        ? {
            strategy: "AUTO_CREATE",
            priorityPlayerId: (suggestion.explanation as any).autoCreate.priorityPlayerId,
            skillRange: (suggestion.explanation as any).autoCreate.skillRange,
          }
        : {}),
      strengthGap,
      key: suggestion.key,
      teamA: suggestion.teamA.map((p) => p.id),
      teamB: suggestion.teamB.map((p) => p.id),
      expiresAt,
    });
    const viewPlayer = (p: MatchPlayer) => ({
      id: p.id,
      displayName: p.displayName,
      gender: p.gender,
      skillLevel: p.skillLevel,
      skillWeight: p.skillWeight,
      synergyTeamId: p.synergyTeamId ?? null,
      effectiveSkillLevel: p.effectiveSkillLevel ?? p.skillLevel,
      effectiveSkillWeight: p.effectiveSkillWeight ?? p.skillWeight,
      gamesPlayed: p.gamesPlayed,
      wins: p.wins,
      losses: p.losses,
      queueEnteredAt: p.queueEnteredAt,
      lastMatchEndedAt: p.lastMatchEndedAt,
      manualPriority: p.manualPriority,
      latePenaltyState: p.latePenaltyState,
      latePenaltyAppliedAt: p.latePenaltyAppliedAt,
    });
    logger.info(
      {
        eligibleCount: eligibleCount,
        evaluatedCount: Number(
          (suggestion.explanation as any).searchStats?.evaluatedCount ?? input.length,
        ),
        boundedSearch: Boolean((suggestion.explanation as any).searchStats?.bounded),
        mode: body.mode,
        resultCode: "MATCH_FOUND",
        durationMs: Date.now() - matchmakingStartedAt,
      },
      "matchmaking suggestion",
    );
    responseData(response, {
      cycleRestarted,
      suggestion: {
        token,
        expiresAt,
        lateArrivalCutoffAt: workspace.lateArrivalCutoffAt,
        strengthGap,
        ...(isAutoCreate ? { strategy: "AUTO_CREATE" as const } : {}),
        ...suggestion,
        teamA: suggestion.teamA.map(viewPlayer),
        teamB: suggestion.teamB.map(viewPlayer),
        explanation: {
          ...suggestion.explanation,
          algorithmVersion: MATCHMAKING_ALGORITHM,
          ...(isAutoCreate ? {} : { generatedGenderRule: "NO_TWO_FEMALE_VS_TWO_MALE" }),
          cycleRestarted,
        },
      },
    });
  }),
);

async function guidedSuggestions(request: Request, response: Response) {
  const body = parse(
    z.strictObject({
      mode: z.literal(MatchmakingMode.GUIDED),
      excludeKeys: z.array(z.string()).max(50).default([]),
    }),
    request.body,
  );
  const matchmakingStartedAt = Date.now();
  const workspace = await workspaceFor(request);
  const settings = (await ensureWorkspace(authUser(request).id)).settings;
  const [players, history, synergyTeams] = await Promise.all([
    db.queuePlayer.findMany({
      where: { queueMasterId: authUser(request).id },
      select: {
        id: true,
        displayNameSnapshot: true,
        genderSnapshot: true,
        skillLevelSnapshot: true,
        status: true,
        matchesPlayed: true,
        wins: true,
        losses: true,
        queueEnteredAt: true,
        lastMatchEndedAt: true,
        manualPriority: true,
        latePenaltyState: true,
        latePenaltyAppliedAt: true,
      },
    }),
    historyMaps(authUser(request).id),
    loadSynergyTeams(authUser(request).id),
  ]);
  const options: MatchmakingOptions = {
    minimumRestMinutes: settings.minimumRestMinutes,
    now: new Date(),
    synergyTeams: synergyTeams.map((team) => ({
      id: team.id,
      queuePlayerIds: team.queuePlayerIds as [string, string],
      createdAt: team.createdAt.toISOString(),
      version: team.version,
    })),
  };
  const input: MatchPlayer[] = players.map((player: any) => ({
    id: player.id,
    displayName: player.displayNameSnapshot,
    gender: player.genderSnapshot,
    skillWeight: skillWeight(player.skillLevelSnapshot as SkillLevel),
    skillLevel: player.skillLevelSnapshot,
    status: player.status,
    gamesPlayed: player.matchesPlayed,
    wins: player.wins,
    losses: player.losses,
    queueEnteredAt: player.queueEnteredAt,
    lastMatchEndedAt: player.lastMatchEndedAt,
    manualPriority: player.manualPriority,
    latePenaltyState: player.latePenaltyState,
    latePenaltyAppliedAt: player.latePenaltyAppliedAt,
  }));
  let suggestion = suggestMatch(input, MatchmakingMode.GUIDED, history, body.excludeKeys, options);
  let cycleRestarted = false;
  if (!suggestion && body.excludeKeys.length) {
    suggestion = suggestMatch(input, MatchmakingMode.GUIDED, history, [], options);
    cycleRestarted = Boolean(suggestion);
  }
  if (!suggestion) {
    const status = guidedAvailabilityStatus(input, settings.minimumRestMinutes, synergyTeams);
    if (status.available && body.excludeKeys.length === 0)
      logger.warn(
        {
          mode: MatchmakingMode.GUIDED,
          waitingLearnerCount: status.waitingLearnerCount,
          waitingGuideCount: status.waitingGuideCount,
          readyLearnerCount: status.readyLearnerCount,
          readyGuideCount: status.readyGuideCount,
          durationMs: Date.now() - matchmakingStartedAt,
        },
        "guided availability invariant violated",
      );
    const code = status.reason ?? "NO_VALID_GROUP";
    const message =
      code === "NO_GUIDED_COMPOSITION"
        ? `Guided requires two waiting Newbie/Beginner learners and two waiting Intermediate guides (${status.readyLearnerCount}/${status.waitingLearnerCount} learners ready, ${status.readyGuideCount}/${status.waitingGuideCount} guides ready).`
        : code === "REST_REQUIRED"
          ? `Guided has enough learners and guides, but some are still resting (${status.readyLearnerCount}/${status.waitingLearnerCount} learners ready, ${status.readyGuideCount}/${status.waitingGuideCount} guides ready).`
          : "No valid Guided partition satisfies the gender or Synergy Team constraints.";
    responseData(response, {
      suggestion: null,
      cycleRestarted: false,
      noMatch: {
        code,
        message,
        nextEligibleAt: status.nextEligibleAt,
        waitingLearnerCount: status.waitingLearnerCount,
        waitingGuideCount: status.waitingGuideCount,
        readyLearnerCount: status.readyLearnerCount,
        readyGuideCount: status.readyGuideCount,
      },
    });
    logger.info(
      {
        mode: MatchmakingMode.GUIDED,
        resultCode: code,
        waitingLearnerCount: status.waitingLearnerCount,
        waitingGuideCount: status.waitingGuideCount,
        readyLearnerCount: status.readyLearnerCount,
        readyGuideCount: status.readyGuideCount,
        durationMs: Date.now() - matchmakingStartedAt,
      },
      "matchmaking suggestion",
    );
    return;
  }
  const expiresAt = Date.now() + 300_000;
  const token = signSuggestion({
    queueMasterId: authUser(request).id,
    revision: workspace?.matchmakingRevision,
    mode: MatchmakingMode.GUIDED,
    key: suggestion.key,
    teamA: suggestion.teamA.map((player) => player.id),
    teamB: suggestion.teamB.map((player) => player.id),
    expiresAt,
  });
  const viewPlayer = (player: MatchPlayer) => ({
    id: player.id,
    displayName: player.displayName,
    gender: player.gender,
    skillLevel: player.skillLevel,
    skillWeight: player.skillWeight,
    synergyTeamId: player.synergyTeamId ?? null,
    effectiveSkillLevel: player.effectiveSkillLevel ?? player.skillLevel,
    effectiveSkillWeight: player.effectiveSkillWeight ?? player.skillWeight,
    gamesPlayed: player.gamesPlayed,
    wins: player.wins,
    losses: player.losses,
    queueEnteredAt: player.queueEnteredAt,
    lastMatchEndedAt: player.lastMatchEndedAt,
    manualPriority: player.manualPriority,
    latePenaltyState: player.latePenaltyState,
    latePenaltyAppliedAt: player.latePenaltyAppliedAt,
  });
  responseData(response, {
    cycleRestarted,
    suggestion: {
      token,
      expiresAt,
      lateArrivalCutoffAt: workspace?.lateArrivalCutoffAt ?? null,
      strengthGap: undefined,
      ...suggestion,
      teamA: suggestion.teamA.map(viewPlayer),
      teamB: suggestion.teamB.map(viewPlayer),
      explanation: {
        ...suggestion.explanation,
        algorithmVersion: MATCHMAKING_ALGORITHM,
        generatedGenderRule: "NO_TWO_FEMALE_VS_TWO_MALE",
        cycleRestarted,
      },
    },
  });
  logger.info(
    {
      mode: MatchmakingMode.GUIDED,
      resultCode: "MATCH_FOUND",
      evaluatedCount: Number((suggestion.explanation as any).searchStats?.evaluatedCount ?? 0),
      boundedSearch: Boolean((suggestion.explanation as any).searchStats?.bounded),
      waitingLearnerCount: input.filter(
        (player) =>
          ["NEWBIE", "BEGINNER"].includes(player.skillLevel) &&
          player.status === QueuePlayerStatus.WAITING,
      ).length,
      waitingGuideCount: input.filter(
        (player) =>
          player.skillLevel === "INTERMEDIATE" && player.status === QueuePlayerStatus.WAITING,
      ).length,
      durationMs: Date.now() - matchmakingStartedAt,
    },
    "matchmaking suggestion",
  );
}

async function createMatch(
  request: Request,
  body: {
    teamA: string[];
    teamB: string[];
    courtId?: string;
    suggestionToken?: string;
    suggestionAdjusted?: boolean;
    overrideToManual?: boolean;
    playerPreferenceConfirmed?: boolean;
    suggestionPayload?: Record<string, unknown>;
  },
) {
  const all = [...body.teamA, ...body.teamB];
  if (
    ![1, 2].includes(body.teamA.length) ||
    body.teamA.length !== body.teamB.length ||
    new Set(all).size !== all.length
  )
    throw badRequest("Choose one player per team for singles or doubles.");
  const queueMasterId = authUser(request).id;
  const manualQueue = !body.suggestionToken && !body.courtId;
  const manualMatch = !body.suggestionToken && !body.suggestionPayload;
  const settings = (await ensureWorkspace(queueMasterId)).settings;
  const matchId = await withTransactionRetry(async (tx) => {
    const scoringWorkspace = await tx.queueWorkspace.findUniqueOrThrow({
      where: { queueMasterId },
    });
    if (scoringWorkspace.endedAt)
      throw conflict("SESSION_ENDED", "Start a fresh queue before creating matches.");
    const matchCount = await tx.match.count({ where: { queueMasterId } });
    if (scoringState(scoringWorkspace.scoringTarget, matchCount).scoringSetupRequired)
      throw conflict("SCORING_SETUP_REQUIRED", "Choose scoring before creating a match.");
    const matchScoring = sessionScoring(scoringWorkspace.scoringTarget, scoreSettings(settings));
    const autoCreateMatch =
      !body.overrideToManual && body.suggestionPayload?.strategy === "AUTO_CREATE";
    let generatedLoneFemalePolicy: ReturnType<typeof loneFemalePolicy> | null = null;
    let generatedMatchupAdvisory: ReturnType<typeof lowSkillLoneFemaleAdvisory> = null;
    if (body.suggestionPayload && !body.overrideToManual) {
      const workspace = await tx.queueWorkspace.findUnique({
        where: { queueMasterId },
        select: { matchmakingRevision: true },
      });
      if (!workspace || workspace.matchmakingRevision !== Number(body.suggestionPayload.revision))
        throw conflict("SUGGESTION_STALE", "Generate a new suggestion.");
    }
    const players = await tx.queuePlayer.findMany({ where: { id: { in: all }, queueMasterId } });
    const allowed = manualQueue
      ? [
          QueuePlayerStatus.WAITING,
          QueuePlayerStatus.QUEUED,
          QueuePlayerStatus.PLAYING,
          QueuePlayerStatus.RESTING,
        ]
      : manualMatch
        ? [QueuePlayerStatus.WAITING, QueuePlayerStatus.RESTING]
        : [QueuePlayerStatus.WAITING];
    if (
      players.length !== all.length ||
      players.some((player: any) => !allowed.includes(player.status))
    )
      throw conflict(
        "PLAYER_BUSY",
        manualQueue
          ? "Selected players must be waiting, queued, or playing."
          : "One or more selected players are no longer waiting.",
      );
    const synergyTeams = (await tx.synergyTeam.findMany({ where: { queueMasterId } })).filter(
      validSynergyTeam,
    );
    const byId = new Map<string, any>(
      players.map((player: any) => [player.id, player] as [string, any]),
    );
    const toMatchPlayer = (id: string): MatchPlayer =>
      matchmakingPlayerFromQueuePlayer(byId.get(id), byId, synergyTeams);
    const teamAPlayers = body.teamA.map(toMatchPlayer);
    const teamBPlayers = body.teamB.map(toMatchPlayer);
    const challengeSource =
      body.suggestionPayload?.mode === MatchmakingMode.UNDEFEATED_CHALLENGE
        ? await tx.queuePlayer.findMany({ where: { queueMasterId } })
        : players;
    const challengeQualifiedIds =
      body.suggestionPayload?.mode === MatchmakingMode.UNDEFEATED_CHALLENGE
        ? new Set(
            undefeatedChallengePlayers(
              challengeSource.map((player: any) => challengeInput(player)),
            ).map(({ player }) => player.id),
          )
        : new Set<string>();
    const challengeSelectedPlayerIds = all.filter((id) => challengeQualifiedIds.has(id));
    const synergyError = validateSynergyLineup(teamAPlayers, teamBPlayers, synergyTeams as any);
    if (body.suggestionPayload?.mode === MatchmakingMode.GUIDED && !body.overrideToManual)
      validateGuidedMutation(teamAPlayers, teamBPlayers, synergyError);
    else if (!manualMatch && synergyError) throw conflict("SYNERGY_TEAM_LINEUP", synergyError);
    generatedMatchupAdvisory =
      manualMatch || autoCreateMatch
        ? null
        : lowSkillLoneFemaleAdvisory(teamAPlayers, teamBPlayers);
    if (body.suggestionPayload && !body.overrideToManual) {
      const suggestionSynergyError = validateSynergyLineup(
        teamAPlayers,
        teamBPlayers,
        synergyTeams as any,
      );
      if (body.suggestionPayload.mode !== MatchmakingMode.GUIDED && suggestionSynergyError)
        throw conflict("SYNERGY_TEAM_LINEUP", suggestionSynergyError);
      generatedLoneFemalePolicy = autoCreateMatch
        ? null
        : loneFemalePolicy(
            teamAPlayers,
            teamBPlayers,
            body.suggestionPayload.mode === MatchmakingMode.MIXED_DOUBLES,
          );
      generatedMatchupAdvisory = autoCreateMatch
        ? null
        : lowSkillLoneFemaleAdvisory(teamAPlayers, teamBPlayers);
      if (body.suggestionPayload.mode === MatchmakingMode.MIXED_DOUBLES) {
        const mixedError = validateMixedDoublesLineup(teamAPlayers, teamBPlayers);
        if (mixedError)
          throw conflict("MIXED_DOUBLES_COMPOSITION", mixedError, {
            canConvertToManual: true,
            originalMode: MatchmakingMode.MIXED_DOUBLES,
          });
      }
      if (
        body.suggestionPayload.strategy !== "AUTO_CREATE" &&
        isProhibitedGeneratedGenderMatch(teamAPlayers, teamBPlayers)
      )
        throw conflict(
          "GENERATED_GENDER_RULE",
          "Generated matchups cannot place two female players against two male players.",
          { canConvertToManual: true, originalMode: body.suggestionPayload.mode },
        );
      if (body.suggestionPayload.mode === MatchmakingMode.BALANCED) {
        const strengthGap = Number(body.suggestionPayload.strengthGap ?? 1);
        const balanceError = validateBalancedLineup(teamAPlayers, teamBPlayers, strengthGap);
        if (balanceError)
          throw conflict("BALANCE_CONSTRAINT_VIOLATION", balanceError, {
            strengthGap,
            canConvertToManual: true,
            originalMode: MatchmakingMode.BALANCED,
          });
      }
      if (
        body.suggestionPayload.mode === MatchmakingMode.SAME_SKILL ||
        body.suggestionPayload.mode === MatchmakingMode.SAME_GENDER ||
        (body.suggestionPayload.mode === MatchmakingMode.OPEN &&
          body.suggestionPayload.strategy !== "AUTO_CREATE")
      ) {
        const guaranteeError = validateModeGuarantee(
          body.suggestionPayload.mode as MatchmakingMode,
          teamAPlayers,
          teamBPlayers,
          Number(body.suggestionPayload.strengthGap ?? 1),
        );
        if (guaranteeError)
          throw conflict("MODE_CONSTRAINT_VIOLATION", guaranteeError, {
            canConvertToManual: true,
            originalMode: body.suggestionPayload.mode,
          });
      }
      if (body.suggestionPayload.strategy === "AUTO_CREATE") {
        const autoCreateError = validateAutoCreateLineup(
          teamAPlayers,
          teamBPlayers,
          String(body.suggestionPayload.priorityPlayerId),
          Number(body.suggestionPayload.skillRange),
          synergyTeams as any,
        );
        if (autoCreateError)
          throw conflict("AUTO_CREATE_CONSTRAINT_VIOLATION", autoCreateError, {
            canConvertToManual: true,
            originalMode: body.suggestionPayload.mode,
          });
      }
      if (
        body.suggestionPayload.mode === MatchmakingMode.UNDEFEATED_CHALLENGE &&
        body.suggestionAdjusted
      )
        throw conflict(
          "UNDEFEATED_CHALLENGE_CONSTRAINT",
          "Edited Undefeated Challenge lineups must continue as Manual Adjusted.",
          { canConvertToManual: true, originalMode: MatchmakingMode.UNDEFEATED_CHALLENGE },
        );
    }
    if (
      body.suggestionPayload &&
      !body.overrideToManual &&
      body.suggestionPayload.mode !== MatchmakingMode.GUIDED &&
      isProhibitedGeneratedNewbieMatch(teamAPlayers, teamBPlayers)
    ) {
      throw conflict(
        "MODE_CONSTRAINT_VIOLATION",
        "Generated matchups cannot pair a Newbie with an incompatible partner.",
        { canConvertToManual: true, originalMode: body.suggestionPayload.mode },
      );
    }
    if (!manualMatch && (body.courtId || body.suggestionToken))
      assertPlayersRestEligible(players, settings.minimumRestMinutes);
    const court = body.courtId
      ? await tx.court.findFirst({ where: owner(request, body.courtId) })
      : null;
    if (body.courtId && (!court || court.status !== CourtStatus.AVAILABLE || court.currentMatchId))
      throw conflict("COURT_NOT_AVAILABLE", "The selected court is not available.");
    if (manualMatch && court) {
      const playerIds = { in: all };
      const activeMatch = await tx.match.findFirst({
        where: {
          queueMasterId,
          status: MatchStatus.IN_PROGRESS,
          participants: { some: { queuePlayerId: playerIds } },
        },
        select: { id: true },
      });
      if (activeMatch)
        throw conflict("PLAYER_BUSY", "One or more players are already playing another match.");
      const queuedReservation = await tx.match.findFirst({
        where: {
          queueMasterId,
          status: MatchStatus.QUEUED,
          participants: { some: { queuePlayerId: playerIds } },
        },
        select: { id: true },
      });
      if (queuedReservation)
        throw conflict(
          "PLAYER_RESERVED",
          "One or more players are reserved by another queued matchup.",
        );
    }
    if (court && generatedMatchupAdvisory && body.playerPreferenceConfirmed !== true)
      throw conflict(
        "PLAYER_PREFERENCE_CONFIRMATION_REQUIRED",
        "Confirm that the affected player accepts this matchup before starting.",
        generatedMatchupAdvisory,
      );
    const status = court ? MatchStatus.IN_PROGRESS : MatchStatus.QUEUED;
    const source = body.suggestionToken
      ? body.suggestionAdjusted
        ? MatchSource.MANUAL_ADJUSTED
        : MatchSource.AUTOMATIC
      : MatchSource.MANUAL;
    const challengeAdjusted =
      body.suggestionPayload?.mode === MatchmakingMode.UNDEFEATED_CHALLENGE &&
      Boolean(body.suggestionAdjusted);
    const convertedToManual = Boolean(body.overrideToManual);
    const persistedMode =
      convertedToManual || challengeAdjusted
        ? null
        : ((body.suggestionPayload?.mode as MatchmakingMode | undefined) ?? null);
    const persistedAlgorithm =
      body.suggestionToken && !convertedToManual && !challengeAdjusted
        ? MATCHMAKING_ALGORITHM
        : null;
    const suggestionExplanation = body.suggestionPayload
      ? {
          algorithmVersion: persistedAlgorithm,
          strengthGap: body.suggestionPayload.strengthGap ?? null,
          mode: persistedMode,
          originalMode: body.suggestionPayload.mode ?? null,
          challengeRelabeled: challengeAdjusted,
          adjusted: Boolean(body.suggestionAdjusted),
          generatedOrigin: "SUGGESTION",
          ...(body.suggestionPayload.strategy === "AUTO_CREATE"
            ? {}
            : { generatedGenderRule: "NO_TWO_FEMALE_VS_TWO_MALE" }),
          ...(autoCreateMatch
            ? {
                autoCreate: {
                  strategy: "AUTO_CREATE",
                  priorityPlayerId: String(body.suggestionPayload.priorityPlayerId),
                  skillRange: Number(body.suggestionPayload.skillRange),
                },
              }
            : {}),
          loneFemalePolicy: generatedLoneFemalePolicy,
          matchupAdvisory: generatedMatchupAdvisory,
          rest: { minimumRestMinutes: settings.minimumRestMinutes },
          ...(body.suggestionPayload.mode === MatchmakingMode.GUIDED
            ? {
                guided: buildGuidedExplanation(
                  all.map((id) => {
                    const player = toMatchPlayer(id);
                    return { id: player.id, skillLevel: player.skillLevel };
                  }),
                ),
              }
            : {}),
        }
      : generatedMatchupAdvisory
        ? { matchupAdvisory: generatedMatchupAdvisory }
        : null;
    if (
      body.suggestionPayload?.mode === MatchmakingMode.UNDEFEATED_CHALLENGE &&
      !convertedToManual &&
      !challengeAdjusted &&
      suggestionExplanation &&
      typeof suggestionExplanation === "object"
    ) {
      const selectedQualifierIds = new Set(challengeSelectedPlayerIds);
      const qualifierTeam = teamAPlayers.some((player) => selectedQualifierIds.has(player.id))
        ? teamAPlayers
        : teamBPlayers;
      const opponentTeam = qualifierTeam === teamAPlayers ? teamBPlayers : teamAPlayers;
      const qualifierCount = selectedQualifierIds.size;
      const appliedDisadvantage =
        qualifierCount === 1
          ? opponentTeam.reduce(
              (sum, player) => sum + (player.effectiveSkillWeight ?? player.skillWeight),
              0,
            ) -
            qualifierTeam.reduce(
              (sum, player) => sum + (player.effectiveSkillWeight ?? player.skillWeight),
              0,
            )
          : null;
      if (
        !qualifierCount ||
        (appliedDisadvantage !== null && ![0, 1, 2].includes(appliedDisadvantage))
      )
        throw conflict(
          "UNDEFEATED_CHALLENGE_CONSTRAINT",
          "The undefeated player no longer has a legal Challenge lineup. Generate a new challenge or continue as Manual Adjusted.",
          { canConvertToManual: true, originalMode: MatchmakingMode.UNDEFEATED_CHALLENGE },
        );
      Object.assign(suggestionExplanation, {
        challenge: {
          minimumMatches: UNDEFEATED_CHALLENGE_MINIMUM_MATCHES,
          rankLimit: UNDEFEATED_CHALLENGE_RANK_LIMIT,
          selectedPlayerIds: challengeSelectedPlayerIds,
          opposingPlayerIds: qualifierCount > 1 ? challengeSelectedPlayerIds : [],
          difficultyPolicy:
            qualifierCount === 1
              ? "TEAM_TOTAL_PLUS_ONE_THEN_PLUS_TWO_THEN_EQUAL"
              : "QUALIFIED_PLAYERS_OPPOSED",
          appliedDisadvantage,
          equalStrengthFallback: qualifierCount === 1 && appliedDisadvantage === 0,
        },
      });
    }
    if (convertedToManual && suggestionExplanation && typeof suggestionExplanation === "object")
      Object.assign(suggestionExplanation, {
        originalAlgorithmVersion: body.suggestionPayload?.algorithmVersion ?? MATCHMAKING_ALGORITHM,
        originalSuggestionKey: body.suggestionPayload?.key ?? null,
        overrideToManual: true,
        adjusted: true,
      });
    const created = await tx.match.create({
      data: {
        queueMasterId,
        courtId: court?.id ?? null,
        courtIdSnapshot: court?.id ?? null,
        courtNameSnapshot: court?.name ?? null,
        status,
        source: convertedToManual ? MatchSource.MANUAL_ADJUSTED : source,
        matchmakingMode: persistedMode,
        algorithmVersion: persistedAlgorithm,
        suggestionKey:
          convertedToManual || challengeAdjusted
            ? null
            : typeof body.suggestionPayload?.key === "string"
              ? body.suggestionPayload.key
              : null,
        suggestionExplanation,
        ...matchScoring,
        startedAt: court ? new Date() : null,
        participants: {
          create: all.map((id) => ({
            queuePlayerId: id,
            priorQueueEnteredAt:
              players.find((player: any) => player.id === id)?.queueEnteredAt ?? null,
            team: body.teamA.includes(id) ? TeamSide.A : TeamSide.B,
            teamSlot: body.teamA.includes(id)
              ? body.teamA.indexOf(id) + 1
              : body.teamB.indexOf(id) + 1,
          })),
        },
      },
    });
    if (court) {
      const claimedCourt = await tx.court.updateMany({
        where: {
          id: court.id,
          status: CourtStatus.AVAILABLE,
          OR: [{ currentMatchId: null }, { currentMatchId: { isSet: false } }],
        },
        data: {
          status: CourtStatus.OCCUPIED,
          currentMatchId: created.id,
          version: { increment: 1 },
        },
      });
      if (claimedCourt.count !== 1)
        throw conflict("COURT_NOT_AVAILABLE", "The selected court is no longer available.");
    }
    await reconcileQueuePlayers(
      tx,
      queueMasterId,
      all,
      new Date(),
      new Map(
        all.map((id) => [
          id,
          {
            manualPriority: 0,
            priorityReason: null,
            ...(manualMatch && court ? { restStartedAt: null } : {}),
          },
        ]),
      ),
    );
    if (court) await serveLatePenalties(tx, queueMasterId, all);
    await tx.queueWorkspace.update({
      where: { queueMasterId },
      data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
    });
    return created.id;
  });
  return db.match.findUnique({
    where: { id: matchId },
    include: { participants: { include: { queuePlayer: true } }, court: true },
  });
}

api.post(
  "/matches/:id/start",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({ courtId: idSchema, playerPreferenceConfirmed: z.boolean().optional() }),
      request.body,
    );
    const queueMasterId = authUser(request).id;
    const settings = (await ensureWorkspace(queueMasterId)).settings;
    const startedId = await withTransactionRetry(async (tx) => {
      const match = await tx.match.findFirst({
        where: { id: String(request.params.id), queueMasterId },
        include: { participants: true },
      });
      if (!match) throw notFound("Match not found.");
      if (match.status !== MatchStatus.QUEUED)
        throw conflict("MATCH_NOT_QUEUED", "Only queued matches can start.");
      const manualMatch = match.source === MatchSource.MANUAL;
      const playerIds = match.participants.map((participant: any) => participant.queuePlayerId);
      const activeOverlap = await tx.match.findFirst({
        where: {
          queueMasterId,
          status: MatchStatus.IN_PROGRESS,
          participants: { some: { queuePlayerId: { in: playerIds } } },
        },
        select: { id: true },
      });
      if (activeOverlap)
        throw conflict("MATCH_NOT_READY", "One or more players are still playing another match.");
      if (manualMatch) {
        const reservations = await tx.match.findMany({
          where: {
            queueMasterId,
            status: MatchStatus.QUEUED,
            participants: { some: { queuePlayerId: { in: playerIds } } },
          },
          select: { id: true, participants: { select: { queuePlayerId: true } } },
          orderBy: [{ queuedAt: "asc" }, { id: "asc" }],
        });
        const firstReservationByPlayer = new Map<string, string>();
        for (const reservation of reservations)
          for (const participant of reservation.participants)
            if (!firstReservationByPlayer.has(participant.queuePlayerId))
              firstReservationByPlayer.set(participant.queuePlayerId, reservation.id);
        if (
          playerIds.some((playerId: string) => firstReservationByPlayer.get(playerId) !== match.id)
        )
          throw conflict(
            "PLAYER_RESERVED",
            "One or more players are reserved by an earlier queued matchup.",
          );
      }
      const players = await tx.queuePlayer.findMany({
        where: { queueMasterId, id: { in: playerIds } },
      });
      const startById = new Map<string, any>(
        players.map((player: any) => [player.id, player] as [string, any]),
      );
      const currentSynergyTeams = (
        await tx.synergyTeam.findMany({ where: { queueMasterId } })
      ).filter(validSynergyTeam);
      const startToMatchPlayer = (id: string): MatchPlayer =>
        matchmakingPlayerFromQueuePlayer(startById.get(id), startById, currentSynergyTeams);
      const startTeamA = match.participants
        .filter((participant: any) => participant.team === TeamSide.A)
        .sort((a: any, b: any) => a.teamSlot - b.teamSlot)
        .map((participant: any) => startToMatchPlayer(participant.queuePlayerId));
      const startTeamB = match.participants
        .filter((participant: any) => participant.team === TeamSide.B)
        .sort((a: any, b: any) => a.teamSlot - b.teamSlot)
        .map((participant: any) => startToMatchPlayer(participant.queuePlayerId));
      const startExplanation =
        match.suggestionExplanation && typeof match.suggestionExplanation === "object"
          ? (match.suggestionExplanation as Record<string, unknown>)
          : null;
      if (match.matchmakingMode === MatchmakingMode.UNDEFEATED_CHALLENGE) {
        const currentQueuePlayers = await tx.queuePlayer.findMany({ where: { queueMasterId } });
        validateUndefeatedChallengeStart(match, currentQueuePlayers);
      }

      const startSynergyError = validateSynergyLineup(
        startTeamA,
        startTeamB,
        currentSynergyTeams as any,
      );
      if (!manualMatch && match.matchmakingMode === MatchmakingMode.GUIDED)
        validateGuidedMutation(startTeamA, startTeamB, startSynergyError);
      else if (!manualMatch && startSynergyError)
        throw conflict("SYNERGY_TEAM_LINEUP", startSynergyError);
      const autoCreateStart =
        Boolean(startExplanation?.autoCreate) && !startExplanation?.overrideToManual;
      const startAdvisory =
        manualMatch || autoCreateStart ? null : lowSkillLoneFemaleAdvisory(startTeamA, startTeamB);
      if (startAdvisory && body.playerPreferenceConfirmed !== true)
        throw conflict(
          "PLAYER_PREFERENCE_CONFIRMATION_REQUIRED",
          "Confirm that the affected player accepts this matchup before starting.",
          startAdvisory,
        );
      if (
        match.matchmakingMode === MatchmakingMode.BALANCED ||
        match.matchmakingMode === MatchmakingMode.MIXED_DOUBLES ||
        match.matchmakingMode === MatchmakingMode.GUIDED ||
        match.matchmakingMode === MatchmakingMode.SAME_SKILL ||
        match.matchmakingMode === MatchmakingMode.SAME_GENDER ||
        match.matchmakingMode === MatchmakingMode.OPEN ||
        match.matchmakingMode === MatchmakingMode.UNDEFEATED_CHALLENGE
      ) {
        const autoCreate =
          startExplanation?.autoCreate && typeof startExplanation.autoCreate === "object"
            ? (startExplanation.autoCreate as { priorityPlayerId?: unknown; skillRange?: unknown })
            : null;
        const byId = new Map(players.map((player: any) => [player.id, player]));
        const toMatchPlayer = (id: string): MatchPlayer =>
          matchmakingPlayerFromQueuePlayer(byId.get(id), byId, currentSynergyTeams);
        const teamA = match.participants
          .filter((participant: any) => participant.team === TeamSide.A)
          .sort((a: any, b: any) => a.teamSlot - b.teamSlot)
          .map((participant: any) => toMatchPlayer(participant.queuePlayerId));
        const teamB = match.participants
          .filter((participant: any) => participant.team === TeamSide.B)
          .sort((a: any, b: any) => a.teamSlot - b.teamSlot)
          .map((participant: any) => toMatchPlayer(participant.queuePlayerId));
        const lineupSynergyError = validateSynergyLineup(teamA, teamB, currentSynergyTeams as any);
        if (lineupSynergyError && match.matchmakingMode !== MatchmakingMode.GUIDED)
          throw conflict("SYNERGY_TEAM_LINEUP", lineupSynergyError);
        if (autoCreate) {
          const autoCreateError = validateAutoCreateLineup(
            teamA,
            teamB,
            String(autoCreate.priorityPlayerId),
            Number(autoCreate.skillRange),
            currentSynergyTeams as any,
          );
          if (autoCreateError) throw conflict("AUTO_CREATE_CONSTRAINT_VIOLATION", autoCreateError);
        } else if (match.matchmakingMode === MatchmakingMode.MIXED_DOUBLES) {
          const mixedError = validateMixedDoublesLineup(teamA, teamB);
          if (mixedError) throw conflict("MIXED_DOUBLES_COMPOSITION", mixedError);
        } else if (
          match.matchmakingMode !== MatchmakingMode.GUIDED &&
          match.matchmakingMode !== MatchmakingMode.UNDEFEATED_CHALLENGE
        ) {
          const guaranteeError = validateModeGuarantee(
            match.matchmakingMode as MatchmakingMode,
            teamA,
            teamB,
            Number((match.suggestionExplanation as any)?.strengthGap ?? 1),
          );
          if (guaranteeError)
            throw conflict(
              match.matchmakingMode === MatchmakingMode.BALANCED
                ? "BALANCE_CONSTRAINT_VIOLATION"
                : "MODE_CONSTRAINT_VIOLATION",
              guaranteeError,
              { canConvertToManual: true, originalMode: match.matchmakingMode },
            );
        } else if (
          match.matchmakingMode === MatchmakingMode.UNDEFEATED_CHALLENGE &&
          match.source === MatchSource.AUTOMATIC
        ) {
          if (isProhibitedGeneratedGenderMatch(teamA, teamB))
            throw conflict(
              "GENERATED_GENDER_RULE",
              "Generated matchups cannot place two female players against two male players.",
              { canConvertToManual: true, originalMode: match.matchmakingMode },
            );
          if (isProhibitedGeneratedNewbieMatch(teamA, teamB))
            throw conflict(
              "MODE_CONSTRAINT_VIOLATION",
              "Generated matchups cannot pair a Newbie with an incompatible partner.",
              { canConvertToManual: true, originalMode: match.matchmakingMode },
            );
        }
      }
      if (!manualMatch) assertPlayersRestEligible(players, settings.minimumRestMinutes);
      const court = await tx.court.findFirst({
        where: {
          id: body.courtId,
          queueMasterId,
          status: CourtStatus.AVAILABLE,
          OR: [{ currentMatchId: null }, { currentMatchId: { isSet: false } }],
        },
      });
      if (!court)
        throw conflict("COURT_NOT_AVAILABLE", "The selected court is no longer available.");
      const claimedCourt = await tx.court.updateMany({
        where: {
          id: court.id,
          status: CourtStatus.AVAILABLE,
          OR: [{ currentMatchId: null }, { currentMatchId: { isSet: false } }],
        },
        data: { status: CourtStatus.OCCUPIED, currentMatchId: match.id, version: { increment: 1 } },
      });
      if (claimedCourt.count !== 1)
        throw conflict("COURT_NOT_AVAILABLE", "The selected court is no longer available.");
      const claimedPlayers = await tx.queuePlayer.updateMany({
        where: {
          id: { in: playerIds },
          queueMasterId,
          status: {
            in: manualMatch
              ? [QueuePlayerStatus.WAITING, QueuePlayerStatus.QUEUED, QueuePlayerStatus.RESTING]
              : [QueuePlayerStatus.WAITING, QueuePlayerStatus.QUEUED],
          },
        },
        data: {
          status: QueuePlayerStatus.PLAYING,
          ...(manualMatch ? { restStartedAt: null } : {}),
          currentMatchId: match.id,
          queueEnteredAt: null,
          version: { increment: 1 },
        },
      });
      if (claimedPlayers.count !== playerIds.length)
        throw conflict(
          "PLAYER_LOCK_CONFLICT",
          "One or more players changed before the queued match could start.",
        );
      await serveLatePenalties(tx, queueMasterId, playerIds);
      const updated = await tx.match.updateMany({
        where: { id: match.id, status: MatchStatus.QUEUED },
        data: {
          courtId: court.id,
          courtIdSnapshot: court.id,
          courtNameSnapshot: court.name,
          ...(startExplanation || startAdvisory
            ? {
                suggestionExplanation: {
                  ...(startExplanation ?? {}),
                  matchupAdvisory: startAdvisory,
                },
              }
            : {}),
          status: MatchStatus.IN_PROGRESS,
          startedAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1)
        throw conflict("MATCH_NOT_QUEUED", "The queued match changed before it could start.");
      await bumpMatchmakingRevision(queueMasterId, tx);
      return match.id;
    });
    responseData(
      response,
      matchView(
        await db.match.findUnique({
          where: { id: startedId },
          include: { participants: { include: { queuePlayer: true } }, court: true },
        }),
      ),
    );
  }),
);

api.post(
  "/matches/:id/cancel",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const discarded = await withTransactionRetry(async (tx) => {
      const match = await tx.match.findFirst({
        where: { id: String(request.params.id), queueMasterId },
        include: { participants: true },
      });
      if (!match) throw notFound("Match not found.");
      if (match.status !== MatchStatus.QUEUED && match.status !== MatchStatus.IN_PROGRESS)
        throw conflict("MATCH_NOT_OPEN", "Only queued or playing matches can be discarded.");
      if (match.courtId)
        await tx.court.updateMany({
          where: { id: match.courtId, currentMatchId: match.id },
          data: { currentMatchId: null, status: CourtStatus.AVAILABLE, version: { increment: 1 } },
        });
      const claimed = await tx.match.updateMany({
        where: { id: match.id, status: { in: [MatchStatus.QUEUED, MatchStatus.IN_PROGRESS] } },
        data: {
          status: MatchStatus.CANCELLED,
          cancelledAt: new Date(),
          cancellationReason: "Discarded by Queue Master",
          version: { increment: 1 },
        },
      });
      if (claimed.count !== 1)
        throw conflict("MATCH_NOT_OPEN", "The match changed before it could be discarded.");
      await reconcileQueuePlayers(
        tx,
        queueMasterId,
        match.participants.map((participant: any) => participant.queuePlayerId),
      );
      await bumpMatchmakingRevision(queueMasterId, tx);
      return tx.match.findUnique({
        where: { id: match.id },
        include: { participants: { include: { queuePlayer: true } }, court: true },
      });
    });
    responseData(response, matchView(discarded));
  }),
);

api.post(
  "/matches/:id/complete",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        games: z
          .array(z.object({ teamAScore: z.number().int(), teamBScore: z.number().int() }))
          .min(1)
          .max(3),
      }),
      request.body,
    );
    const queueMasterId = authUser(request).id;
    const match = await ownedMatch(request, request.params.id);
    if (match.status !== MatchStatus.IN_PROGRESS)
      throw conflict("MATCH_NOT_IN_PROGRESS", "Only active matches can be completed.");
    const beforeChallengePlayers = await db.queuePlayer.findMany({ where: { queueMasterId } });
    const validated = validateScores(body.games as ScoreInput[], scoreSettings(match));
    const winnerTeam =
      validated.filter((game) => game.winnerTeam === TeamSide.A).length >
      validated.filter((game) => game.winnerTeam === TeamSide.B).length
        ? TeamSide.A
        : TeamSide.B;
    const points = validated.reduce(
      (sum, game) => ({ a: sum.a + game.teamAScore, b: sum.b + game.teamBScore }),
      { a: 0, b: 0 },
    );
    const completed = await withTransactionRetry(async (tx) => {
      const claimed = await tx.match.updateMany({
        where: { id: match.id, queueMasterId, status: MatchStatus.IN_PROGRESS },
        data: { version: { increment: 1 } },
      });
      if (claimed.count !== 1)
        throw conflict(
          "MATCH_NOT_IN_PROGRESS",
          "This match changed before its result could be recorded.",
        );
      const completedAt = new Date();
      const revision = await tx.matchScoreRevision.create({
        data: {
          matchId: match.id,
          revisionNumber: 1,
          winnerTeam,
          createdByQueueMasterId: queueMasterId,
          games: {
            create: validated.map((game, index) => ({
              gameNumber: index + 1,
              teamAScore: game.teamAScore,
              teamBScore: game.teamBScore,
              winnerTeam: game.winnerTeam,
            })),
          },
        },
      });
      const updated = await tx.match.update({
        where: { id: match.id },
        data: {
          status: MatchStatus.COMPLETED,
          completedAt,
          winnerTeam,
          currentRevisionId: revision.id,
          version: { increment: 1 },
        },
      });
      if (match.courtId)
        await tx.court.updateMany({
          where: { id: match.courtId, currentMatchId: match.id },
          data: { status: CourtStatus.AVAILABLE, currentMatchId: null, version: { increment: 1 } },
        });
      const extras = new Map<string, QueuePlayerExtra>();
      for (const participant of match.participants) {
        const won = participant.team === winnerTeam;
        extras.set(participant.queuePlayerId, {
          lastMatchEndedAt: completedAt,
          matchesPlayed: { increment: 1 },
          wins: { increment: won ? 1 : 0 },
          losses: { increment: won ? 0 : 1 },
          pointsFor: { increment: participant.team === TeamSide.A ? points.a : points.b },
          pointsAgainst: { increment: participant.team === TeamSide.A ? points.b : points.a },
        });
      }
      await reconcileQueuePlayers(
        tx,
        queueMasterId,
        match.participants.map((participant: any) => participant.queuePlayerId),
        completedAt,
        extras,
      );
      await bumpMatchmakingRevision(queueMasterId, tx);
      return updated;
    });
    const completedView = matchView(
      await db.match.findUnique({
        where: { id: completed.id },
        include: { participants: { include: { queuePlayer: true } }, court: true },
      }),
    );
    const afterChallengePlayers = await db.queuePlayer.findMany({ where: { queueMasterId } });
    responseData(response, {
      ...completedView,
      notifications: undefeatedChallengeNotificationEvents(
        beforeChallengePlayers.map((player: any) => challengeInput(player)),
        afterChallengePlayers.map((player: any) => challengeInput(player)),
      ),
    });
  }),
);

api.post(
  "/matches",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        teamA: z.array(idSchema),
        teamB: z.array(idSchema),
        courtId: idSchema.optional(),
        suggestionToken: z.string().min(20).optional(),
        suggestionAdjusted: z.boolean().optional(),
        overrideToManual: z.boolean().optional(),
        playerPreferenceConfirmed: z.boolean().optional(),
      }),
      request.body,
    );
    if (body.overrideToManual && (!body.suggestionToken || !body.suggestionAdjusted))
      throw badRequest("Manual conversion requires an edited suggestion.");
    const suggestionPayload = body.suggestionToken
      ? await validateSuggestionRequest(
          request,
          body.suggestionToken,
          body.teamA,
          body.teamB,
          Boolean(body.suggestionAdjusted),
          Boolean(body.overrideToManual),
        )
      : undefined;
    responseData(
      response,
      matchView(await createMatch(request, { ...body, suggestionPayload })),
      201,
    );
  }),
);
api.get(
  "/matches",
  requireAuth,
  route(async (request, response) => {
    const matches = await db.match.findMany({
      where: {
        queueMasterId: authUser(request).id,
        status: { in: [MatchStatus.QUEUED, MatchStatus.IN_PROGRESS] },
      },
      orderBy: [{ queuedAt: "asc" }, { id: "asc" }],
      include: { participants: { include: { queuePlayer: true } }, court: true },
    });
    responseData(response, matches.map(matchView));
  }),
);
api.post(
  "/matches/start-suggestion",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        teamA: z.array(idSchema).length(2),
        teamB: z.array(idSchema).length(2),
        courtId: idSchema,
        suggestionToken: z.string().min(20),
        suggestionAdjusted: z.boolean().optional(),
        overrideToManual: z.boolean().optional(),
        playerPreferenceConfirmed: z.boolean().optional(),
      }),
      request.body,
    );
    if (body.overrideToManual && !body.suggestionAdjusted)
      throw badRequest("Manual conversion requires an edited suggestion.");
    const suggestionPayload = await validateSuggestionRequest(
      request,
      body.suggestionToken,
      body.teamA,
      body.teamB,
      Boolean(body.suggestionAdjusted),
      Boolean(body.overrideToManual),
    );
    responseData(
      response,
      matchView(
        await createMatch(request, {
          ...body,
          suggestionToken: body.suggestionToken,
          suggestionPayload,
        }),
      ),
      201,
    );
  }),
);
function rankingRow(row: any) {
  const stats = rankingStats(row);
  return {
    rank: row.rank ?? null,
    queuePlayerId: row.id,
    sessionPlayerId: row.id,
    player: row.displayNameSnapshot,
    playerId: row.playerId,
    gender: row.genderSnapshot,
    skillLevel: row.skillLevelSnapshot,
    matchesPlayed: row.matchesPlayed,
    wins: row.wins,
    losses: row.losses,
    ...stats,
    pointsFor: row.pointsFor,
    pointsAgainst: row.pointsAgainst,
    eligible: row.eligible ?? false,
    gamesNeeded: row.gamesNeeded ?? 0,
    rankingScoreBasisPoints: row.rankingScoreBasisPoints ?? null,
    pointPercentageBasisPoints: row.pointPercentageBasisPoints ?? null,
    isPrizePosition: row.isPrizePosition ?? false,
    seededDrawUsed: row.seededDrawUsed ?? false,
  };
}
async function rankingRows(queueMasterId: string, database = db) {
  const [rows, workspace] = await Promise.all([
    database.queuePlayer.findMany({ where: { queueMasterId } }),
    database.queueWorkspace.findUnique({ where: { queueMasterId }, select: { startedAt: true } }),
  ]);
  return rankRecords(
    rows.map((row: any) => ({ ...row, displayName: row.displayNameSnapshot })),
    workspace?.startedAt ?? new Date(0),
  );
}
async function publicRankingSnapshot(
  queueMasterId: string,
  publicationId: string,
  capturedAt = new Date(),
  database = db,
) {
  const [rows, matches, firstStartedMatch, workspace] = await Promise.all([
    rankingRows(queueMasterId, database),
    database.match.findMany({
      where: { queueMasterId, status: MatchStatus.COMPLETED },
      include: {
        participants: { include: { queuePlayer: true } },
        scoreRevisions: { include: { games: true } },
      },
      orderBy: { completedAt: "desc" },
      take: PUBLIC_RANKING_MATCH_LIMIT,
    }),
    database.match.findFirst({
      where: { queueMasterId, startedAt: { not: null } },
      orderBy: [{ startedAt: "asc" }, { id: "asc" }],
      select: { startedAt: true },
    }),
    database.queueWorkspace.findUnique({ where: { queueMasterId }, select: { startedAt: true } }),
  ]);
  return publicRankingSnapshotFromRecords({
    publicationId,
    capturedAt,
    rows,
    matches,
    firstMatchStartedAt: firstStartedMatch?.startedAt ?? null,
    sessionStartedAt: workspace?.startedAt ?? null,
  });
}
function publicPublicationState(publication: any) {
  return publication.revokedAt || !publication.enabled
    ? "REVOKED"
    : publication.finalizedAt
      ? "FINAL"
      : "LIVE";
}
function publicPublicationView(publication: any, includeToken = false) {
  return {
    id: publication.id,
    trackingLinkId: publication.trackingLinkId,
    sessionStartedAt: publication.sessionStartedAt,
    sessionEndedAt: publication.sessionEndedAt,
    state: publicPublicationState(publication),
    publishedAt: publication.publishedAt,
    finalizedAt: publication.finalizedAt,
    revokedAt: publication.revokedAt,
    version: publication.version,
    ...(includeToken && publication.enabled && !publication.revokedAt
      ? { token: publication.publicToken }
      : {}),
  };
}
async function finalizePublicRankingPublication(
  tx: any,
  queueMasterId: string,
  workspace: any,
  endedAt: Date,
) {
  const publication = await tx.publicRankingPublication.findFirst({
    where: { queueMasterId, sessionStartedAt: workspace.startedAt },
  });
  if (!publication || publication.finalizedAt) return publication;
  const finalSnapshot = await publicRankingSnapshot(queueMasterId, publication.id, endedAt, tx);
  const finalized = await tx.publicRankingPublication.update({
    where: { id: publication.id },
    data: {
      sessionEndedAt: endedAt,
      finalizedAt: endedAt,
      finalSnapshot,
      version: { increment: 1 },
    },
  });
  await tx.auditLog.create({
    data: {
      queueMasterId,
      action: "PUBLIC_RANKINGS_FINALIZED",
      entityType: "PUBLIC_RANKING",
      entityId: publication.id,
      reason: "Public rankings finalized with the session",
      afterJson: { sessionEndedAt: endedAt.toISOString() },
      requestId: `system:public-ranking:${endedAt.getTime()}`,
    },
  });
  return finalized;
}
api.use(createRankingTrackingRouter());
api.get(
  "/rankings",
  requireAuth,
  route(async (request, response) => {
    const rows = await rankingRows(authUser(request).id);
    responseData(response, { rankingMethod: PRIZE_RANKING_METHOD, rankings: rows.map(rankingRow) });
  }),
);
api.get(
  "/workspace/public-rankings",
  requireAuth,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const workspace = await workspaceFor(request);
    if (request.query.view === "current") {
      const publication = await db.publicRankingPublication.findFirst({
        where: {
          queueMasterId,
          sessionStartedAt: workspace.startedAt,
          ...activePublicRankingWhere(),
        },
      });
      if (!publication) {
        responseData(response, { current: null });
        return;
      }
      const trackingLink = await db.publicRankingLink.findFirst({
        where: { tokenHash: trackingHash(publication.publicToken) },
        select: { id: true },
      });
      responseData(response, {
        current: publicPublicationView({ ...publication, trackingLinkId: trackingLink?.id }, true),
      });
      return;
    }
    const publications = await db.publicRankingPublication.findMany({
      where: { queueMasterId, ...activePublicRankingWhere() },
      orderBy: { sessionStartedAt: "desc" },
    });
    const trackingLinks = await db.publicRankingLink.findMany({
      where: {
        tokenHash: {
          in: publications.map((publication: any) => trackingHash(publication.publicToken)),
        },
      },
      select: { id: true, tokenHash: true },
    });
    for (const publication of publications)
      publication.trackingLinkId = trackingLinks.find(
        (link: any) => link.tokenHash === trackingHash(publication.publicToken),
      )?.id;
    const current = publications.find(
      (publication: any) =>
        publication.sessionStartedAt.getTime() === workspace.startedAt.getTime(),
    );
    responseData(response, {
      current: current ? publicPublicationView(current, true) : null,
      archives: publications
        .filter((publication: any) => publication.id !== current?.id)
        .map((publication: any) => publicPublicationView(publication, true)),
    });
  }),
);
api.get(
  "/workspace/public-rankings/archives",
  requireAuth,
  route(async (request, response) => {
    const query = z
      .object({ page: z.coerce.number().int().min(1).default(1) })
      .safeParse(request.query);
    if (!query.success) throw badRequest("Invalid archive page.");
    const queueMasterId = authUser(request).id;
    const workspace = await workspaceFor(request);
    const where = {
      queueMasterId,
      ...activePublicRankingWhere(),
      sessionStartedAt: { not: workspace.startedAt },
    };
    const total = await db.publicRankingPublication.count({ where });
    const pageSize = 5;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(query.data.page, totalPages);
    const publications = await db.publicRankingPublication.findMany({
      where,
      orderBy: { sessionStartedAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        sessionStartedAt: true,
        sessionEndedAt: true,
        publicToken: true,
        enabled: true,
        publishedAt: true,
        finalizedAt: true,
        revokedAt: true,
        version: true,
      },
    });
    const trackingLinks = await db.publicRankingLink.findMany({
      where: {
        tokenHash: {
          in: publications.map((publication: any) => trackingHash(publication.publicToken)),
        },
      },
      select: { id: true, tokenHash: true },
    });
    const items = publications.map((publication: any) =>
      publicPublicationView(
        {
          ...publication,
          trackingLinkId: trackingLinks.find(
            (link: any) => link.tokenHash === trackingHash(publication.publicToken),
          )?.id,
        },
        true,
      ),
    );
    responseData(response, {
      items,
      pagination: { page, pageSize, total, totalPages },
    });
  }),
);
api.post(
  "/workspace/public-rankings/publish",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const workspace = await workspaceFor(request);
    assertVersion(workspace.version, proxySafeVersionFrom(request, "publish"));
    const result = await withTransactionRetry(async (tx) => {
      const existing = await tx.publicRankingPublication.findFirst({
        where: { queueMasterId, sessionStartedAt: workspace.startedAt },
      });
      if (existing?.enabled && !existing.revokedAt) {
        const link = await ensureTrackingLink(tx, existing);
        return { ...existing, trackingLinkId: link.id };
      }
      const now = new Date();
      const publication = existing
        ? await tx.publicRankingPublication.update({
            where: { id: existing.id },
            data: {
              publicToken: randomUUID(),
              enabled: true,
              publishedAt: now,
              revokedAt: null,
              version: { increment: 1 },
            },
          })
        : await tx.publicRankingPublication.create({
            data: {
              queueMasterId,
              sessionStartedAt: workspace.startedAt,
              publicToken: randomUUID(),
              enabled: true,
              publishedAt: now,
              revokedAt: null,
            },
          });
      const trackingLink = await ensureTrackingLink(tx, publication);
      if (workspace.endedAt && !publication.finalizedAt) {
        const finalSnapshot = await publicRankingSnapshot(
          queueMasterId,
          publication.id,
          workspace.endedAt,
          tx,
        );
        const finalized = await tx.publicRankingPublication.update({
          where: { id: publication.id },
          data: {
            sessionEndedAt: workspace.endedAt,
            finalizedAt: workspace.endedAt,
            finalSnapshot,
            version: { increment: 1 },
          },
        });
        await tx.auditLog.create({
          data: {
            queueMasterId,
            action: existing ? "PUBLIC_RANKINGS_REPUBLISHED" : "PUBLIC_RANKINGS_PUBLISHED",
            entityType: "PUBLIC_RANKING",
            entityId: publication.id,
            reason: "Queue Master published final session rankings",
            afterJson: {
              sessionStartedAt: workspace.startedAt.toISOString(),
              finalizedAt: workspace.endedAt.toISOString(),
            },
            requestId: String(request.id ?? randomUUID()),
          },
        });
        return { ...finalized, trackingLinkId: trackingLink.id };
      }
      await audit(tx, request, {
        action: existing ? "PUBLIC_RANKINGS_REPUBLISHED" : "PUBLIC_RANKINGS_PUBLISHED",
        entityType: "PUBLIC_RANKING",
        entityId: publication.id,
        reason: existing
          ? "Public rankings link rotated by Queue Master"
          : "Queue Master published rankings for this queue session",
        after: { sessionStartedAt: workspace.startedAt, publishedAt: publication.publishedAt },
      });
      return { ...publication, trackingLinkId: trackingLink.id };
    });
    responseData(response, publicPublicationView(result, true), 201);
  }),
);
api.post(
  "/workspace/public-rankings/:id/revoke",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const publication = await db.publicRankingPublication.findFirst({
      where: { id: String(request.params.id), queueMasterId },
    });
    if (!publication) throw notFound("Public rankings publication not found.");
    assertVersion(
      publication.version,
      proxySafeVersionFrom(request, "revoke"),
      "The current public rankings link version is required.",
    );
    const revokedAt = new Date();
    const updated = await withTransactionRetry(async (tx) => {
      const trackingLink = await ensureTrackingLink(tx, publication);
      await tx.publicRankingLink.update({ where: { id: trackingLink.id }, data: { revokedAt } });
      const claimed = await tx.publicRankingPublication.updateMany({
        where: { id: publication.id, queueMasterId, version: publication.version },
        data: { enabled: false, revokedAt, version: { increment: 1 } },
      });
      if (claimed.count !== 1)
        throw conflict("VERSION_CONFLICT", "The public rankings link changed on another device.");
      await audit(tx, request, {
        action: "PUBLIC_RANKINGS_REVOKED",
        entityType: "PUBLIC_RANKING",
        entityId: publication.id,
        reason: "Queue Master revoked the public rankings link",
        before: { enabled: publication.enabled, revokedAt: publication.revokedAt },
        after: { enabled: false, revokedAt },
      });
      return tx.publicRankingPublication.findUnique({ where: { id: publication.id } });
    });
    responseData(response, publicPublicationView(updated));
  }),
);
api.get(
  "/public/rankings/:token",
  publicRankingLimiter(120),
  route(async (request, response) => {
    const tokenValue = String(request.params.token);
    if (!idSchema.safeParse(tokenValue).success)
      throw notFound("Public rankings are not available.");
    const token = tokenValue;
    const publication = await db.publicRankingPublication.findFirst({
      where: { publicToken: token, ...activePublicRankingWhere() },
    });
    if (!publication) throw notFound("Public rankings are not available.");
    await assertRankingLocation(request, publication.id);
    response.setHeader("Cache-Control", "no-store");
    if (publication.finalizedAt) {
      if (!publication.finalSnapshot || typeof publication.finalSnapshot !== "object")
        throw notFound("Public rankings are not available.");
      const snapshot = publication.finalSnapshot as {
        capturedAt: string;
        firstMatchStartedAt?: string | null;
        rankings: unknown[];
        matches?: unknown[];
        schemaVersion?: number;
      };
      const historyAvailable = isPublicRankingSnapshot(snapshot);
      responseData(response, {
        sessionStartedAt: publication.sessionStartedAt,
        firstMatchStartedAt: historyAvailable ? (snapshot.firstMatchStartedAt ?? null) : null,
        sessionEndedAt: publication.sessionEndedAt,
        state: "FINAL",
        serverTime: new Date().toISOString(),
        lastUpdatedAt: snapshot.capturedAt,
        historyAvailable,
        rankingMethod: PRIZE_RANKING_METHOD,
        rankings: Array.isArray(snapshot.rankings)
          ? recalculatePublicRankingRows(
              snapshot.rankings as Array<Record<string, any>>,
              publication.sessionStartedAt,
            )
          : snapshot.rankings,
      });
      return;
    }
    const workspace = await db.queueWorkspace.findUnique({
      where: { queueMasterId: publication.queueMasterId },
    });
    if (!workspace || workspace.startedAt.getTime() !== publication.sessionStartedAt.getTime())
      throw notFound("Public rankings are not available.");
    const [rows, firstStartedMatch] = await Promise.all([
      rankingRows(publication.queueMasterId),
      db.match.findFirst({
        where: { queueMasterId: publication.queueMasterId, startedAt: { not: null } },
        orderBy: [{ startedAt: "asc" }, { id: "asc" }],
        select: { startedAt: true },
      }),
    ]);
    const updatedAt = rows.reduce(
      (latest: Date, row: any) => (row.updatedAt > latest ? row.updatedAt : latest),
      workspace.updatedAt,
    );
    responseData(response, {
      sessionStartedAt: publication.sessionStartedAt,
      firstMatchStartedAt: firstStartedMatch?.startedAt?.toISOString() ?? null,
      sessionEndedAt: workspace.endedAt,
      state: workspace.endedAt ? "FINAL" : "LIVE",
      serverTime: new Date().toISOString(),
      lastUpdatedAt: updatedAt,
      historyAvailable: true,
      rankingMethod: PRIZE_RANKING_METHOD,
      rankings: rows.map((row: any) => {
        const value = rankingRow(row);
        return {
          rank: value.rank,
          playerKey: publicPlayerKey(publication.id, row.id),
          player: value.player,
          matchesPlayed: value.matchesPlayed,
          wins: value.wins,
          losses: value.losses,
          winRateBasisPoints: value.winRateBasisPoints,
          pointsFor: value.pointsFor,
          pointsAgainst: value.pointsAgainst,
          pointDifferential: value.pointDifferential,
          eligible: value.eligible,
          gamesNeeded: value.gamesNeeded,
          rankingScoreBasisPoints: value.rankingScoreBasisPoints,
          pointPercentageBasisPoints: value.pointPercentageBasisPoints,
          isPrizePosition: value.isPrizePosition,
          seededDrawUsed: value.seededDrawUsed,
        };
      }),
    });
  }),
);
api.get(
  "/public/rankings/:token/players/:playerKey/history",
  publicRankingLimiter(120),
  route(async (request, response) => {
    const tokenValue = String(request.params.token);
    const playerKey = String(request.params.playerKey);
    if (!idSchema.safeParse(tokenValue).success || !playerKey)
      throw notFound("Public rankings are not available.");
    const publication = await db.publicRankingPublication.findFirst({
      where: { publicToken: tokenValue, ...activePublicRankingWhere() },
    });
    if (!publication) throw notFound("Public rankings are not available.");
    await assertRankingLocation(request, publication.id);
    response.setHeader("Cache-Control", "no-store");
    if (publication.finalizedAt) {
      if (!publication.finalSnapshot || typeof publication.finalSnapshot !== "object")
        throw notFound("Public rankings are not available.");
      const snapshot = publication.finalSnapshot;
      if (!isPublicRankingSnapshot(snapshot)) throw notFound("Public rankings are not available.");
      const history = publicHistoryFromSnapshot(snapshot, playerKey);
      if (!history) throw notFound("Public rankings are not available.");
      responseData(response, history);
      return;
    }
    const workspace = await db.queueWorkspace.findUnique({
      where: { queueMasterId: publication.queueMasterId },
    });
    if (!workspace || workspace.startedAt.getTime() !== publication.sessionStartedAt.getTime())
      throw notFound("Public rankings are not available.");
    const rows = await rankingRows(publication.queueMasterId);
    const player = rows.find((row: any) => publicPlayerKey(publication.id, row.id) === playerKey);
    if (!player) throw notFound("Public rankings are not available.");
    const matches = await db.match.findMany({
      where: {
        queueMasterId: publication.queueMasterId,
        status: MatchStatus.COMPLETED,
        participants: { some: { queuePlayerId: player.id } },
      },
      include: {
        participants: { include: { queuePlayer: true } },
        scoreRevisions: { include: { games: true } },
      },
      orderBy: { completedAt: "desc" },
      take: PUBLIC_RANKING_MATCH_LIMIT,
    });
    const publicMatches = matches
      .map((match: any) => publicMatchFromRecord(match, publication.id))
      .filter((match: any): match is NonNullable<typeof match> => Boolean(match));
    const history = publicHistoryFromMatches(
      { playerKey, player: String(player.displayNameSnapshot ?? player.displayName ?? "Player") },
      publicMatches,
    );
    responseData(response, history);
  }),
);
api.get(
  "/queue/players/:id/history",
  requireAuth,
  route(async (request, response) => {
    const player = await ownedQueuePlayer(request, request.params.id);
    const query = parse(historyQuerySchema, request.query);
    const matches = (await matchHistoryFor(authUser(request).id)).filter((match: any) =>
      match.participants.some((p: any) => p.queuePlayerId === player.id),
    );
    const rows = matches.map((match: any) => historyMatchView(match));
    let wins = 0;
    let pointsFor = 0;
    let pointsAgainst = 0;
    for (const match of matches) {
      const participant = match.participants.find((p: any) => p.queuePlayerId === player.id);
      const revision = match.scoreRevisions.find((r: any) => r.id === match.currentRevisionId);
      if (!participant || !revision) continue;
      const a = revision.games.reduce((sum: number, game: any) => sum + game.teamAScore, 0);
      const b = revision.games.reduce((sum: number, game: any) => sum + game.teamBScore, 0);
      pointsFor += participant.team === TeamSide.A ? a : b;
      pointsAgainst += participant.team === TeamSide.A ? b : a;
      if (participant.team === revision.winnerTeam) wins += 1;
    }
    const summary = playerHistoryStats(matches, player.id);
    const frequentPlayer = (value: typeof summary.mostPlayedPartner) =>
      value ? { ...value, sessionPlayerId: value.queuePlayerId } : null;
    responseData(response, {
      player: {
        queuePlayerId: player.id,
        sessionPlayerId: player.id,
        playerId: player.playerId,
        displayName: player.displayNameSnapshot,
        gender: player.genderSnapshot,
        skillLevel: player.skillLevelSnapshot,
      },
      stats: {
        matchesPlayed: matches.length,
        wins,
        losses: matches.length - wins,
        winRateBasisPoints: matches.length ? Math.floor((wins * 10000) / matches.length) : 0,
        pointsFor,
        pointsAgainst,
        pointDifferential: pointsFor - pointsAgainst,
        averageDurationSeconds: summary.averageDurationSeconds,
        mostPlayedPartner: frequentPlayer(summary.mostPlayedPartner),
        mostPlayedOpponent: frequentPlayer(summary.mostPlayedOpponent),
      },
      ...pageResult(rows, query.page, query.pageSize),
    });
  }),
);

api.get(
  "/fees",
  requireAuth,
  route(async (request, response) => {
    responseData(response, await feeSummary(authUser(request).id));
  }),
);
api.put(
  "/fees/config",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        mode: z.enum([FeeMode.FIXED_PER_PLAYER, FeeMode.EQUAL_SPLIT]),
        fixedAmountPerPlayerMinor: z.number().int().min(0).nullable().optional(),
        expectedQueueCostMinor: z.number().int().min(0).nullable().optional(),
      }),
      request.body,
    );
    const settings = (await ensureWorkspace(authUser(request).id)).settings;
    const expected = body.expectedQueueCostMinor ?? 0;
    const players = await db.queuePlayer.findMany({
      where: { queueMasterId: authUser(request).id, checkedInAt: { not: null } },
    });
    const allocations =
      body.mode === FeeMode.FIXED_PER_PLAYER
        ? new Map(players.map((p: any) => [p.id, body.fixedAmountPerPlayerMinor ?? 0]))
        : allocateEqualSplit(
            expected,
            players.map((p: any) => p.id),
          );
    const configRecord = await db.$transaction(async (tx: any) => {
      const next = await tx.queueFeeConfig.upsert({
        where: { queueMasterId: authUser(request).id },
        create: {
          queueMasterId: authUser(request).id,
          mode: body.mode,
          currencyCode: settings.currencyCode,
          fixedAmountPerPlayerMinor: body.fixedAmountPerPlayerMinor ?? null,
          expectedQueueCostMinor: expected,
          noShowPenaltyMinor: settings.noShowPenaltyMinor ?? 0,
        },
        update: {
          mode: body.mode,
          fixedAmountPerPlayerMinor: body.fixedAmountPerPlayerMinor ?? null,
          expectedQueueCostMinor: expected,
          version: { increment: 1 },
        },
      });
      await Promise.all(
        players.map((p: any) =>
          tx.queuePlayer.update({
            where: { id: p.id },
            data: { amountDueMinor: allocations.get(p.id) ?? 0, version: { increment: 1 } },
          }),
        ),
      );
      return next;
    });
    responseData(response, {
      config: configRecord,
      summary: await feeSummary(authUser(request).id),
    });
  }),
);
api.get(
  "/payments",
  requireAuth,
  route(async (request, response) => {
    responseData(
      response,
      await db.payment.findMany({
        where: { queueMasterId: authUser(request).id },
        orderBy: { occurredAt: "desc" },
        take: 200,
      }),
    );
  }),
);
api.post(
  "/payments",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const key = request.get("idempotency-key");
    if (!key) throw badRequest("Idempotency-Key is required.");
    const body = parse(
      z.object({
        queuePlayerId: idSchema,
        kind: z.enum([PaymentKind.COLLECTION, PaymentKind.WAIVER]),
        amountMinor: z.number().int().positive().max(2_000_000_000),
        method: z.enum([PaymentMethod.CASH, PaymentMethod.EWALLET, PaymentMethod.OTHER]).optional(),
        reference: z.string().max(120).optional(),
        note: z.string().max(500).optional(),
      }),
      request.body,
    );
    const queuePlayerId = body.queuePlayerId;
    const existing = await db.idempotencyRecord.findFirst({
      where: { queueMasterId: authUser(request).id, operation: "PAYMENT_CREATE", key },
    });
    if (existing) {
      const payment = await db.payment.findUnique({ where: { id: existing.resultId } });
      responseData(response, {
        payment,
        summary: await feeSummary(authUser(request).id),
        replayed: true,
      });
      return;
    }
    const player = await db.queuePlayer.findFirst({
      where: { id: queuePlayerId, queueMasterId: authUser(request).id },
    });
    if (!player) throw notFound("Queue player not found.");
    const result = await db.$transaction(async (tx: any) => {
      const payment = await tx.payment.create({
        data: {
          queueMasterId: authUser(request).id,
          queuePlayerId,
          kind: body.kind,
          amountMinor: body.amountMinor,
          method: body.method,
          reference: body.reference,
          note: body.note,
          recordedById: authUser(request).id,
        },
      });
      await tx.idempotencyRecord.create({
        data: {
          queueMasterId: authUser(request).id,
          operation: "PAYMENT_CREATE",
          key,
          requestHash: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
          resultType: "PAYMENT",
          resultId: payment.id,
          responseStatus: 201,
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      });
      return payment;
    });
    responseData(
      response,
      { payment: result, summary: await feeSummary(authUser(request).id), replayed: false },
      201,
    );
  }),
);

async function buildSnapshot(queueMasterId: string, database = db): Promise<CloudSnapshotV2> {
  const [settings, workspace, players, queuePlayers, courts, matches, feeConfig, payments, audits] =
    await Promise.all([
      database.queueMasterSettings.findUnique({ where: { queueMasterId } }),
      database.queueWorkspace.findUnique({ where: { queueMasterId } }),
      database.player.findMany({ where: { queueMasterId } }),
      database.queuePlayer.findMany({ where: { queueMasterId } }),
      database.court.findMany({ where: { queueMasterId } }),
      database.match.findMany({
        where: { queueMasterId },
        include: { participants: true, scoreRevisions: { include: { games: true } } },
      }),
      database.queueFeeConfig.findUnique({ where: { queueMasterId } }),
      database.payment.findMany({ where: { queueMasterId } }),
      database.auditLog.findMany({ where: { queueMasterId } }),
    ]);
  return {
    schemaVersion: 2,
    queueMasterId,
    settings: settings ? settingsView(settings) : null,
    workspace: {
      scoringTarget: workspace.scoringTarget ?? null,
      startedAt: workspace.startedAt.toISOString(),
      endedAt: workspace.endedAt?.toISOString() ?? null,
      endReason: workspace.endReason ?? null,
      lateArrivalCutoffAt: workspace.lateArrivalCutoffAt?.toISOString() ?? null,
      matchmakingAlgorithm: workspace.matchmakingAlgorithm,
      matchmakingRevision: workspace.matchmakingRevision,
      version: workspace.version,
    },
    players: players.map((p: any) => ({
      id: p.id,
      displayName: p.displayName,
      gender: p.gender,
      skillLevel: p.skillLevel,
      skillWeight: p.skillWeight,
      status: p.status,
    })),
    queuePlayers: queuePlayers.map((p: any) => ({
      id: p.id,
      playerId: p.playerId,
      displayName: p.displayNameSnapshot,
      gender: p.genderSnapshot,
      skillLevel: p.skillLevelSnapshot,
      skillWeight: p.skillWeightSnapshot,
      status: p.status,
      queueEnteredAt: p.queueEnteredAt?.toISOString() ?? null,
      lastMatchEndedAt: p.lastMatchEndedAt?.toISOString() ?? null,
      matchesPlayed: p.matchesPlayed,
      wins: p.wins,
      losses: p.losses,
      pointsFor: p.pointsFor,
      pointsAgainst: p.pointsAgainst,
      amountDueMinor: p.amountDueMinor,
      manualPriority: p.manualPriority,
      priorityReason: p.priorityReason,
      latePenaltyState: p.latePenaltyState,
      latePenaltyAppliedAt: p.latePenaltyAppliedAt?.toISOString() ?? null,
      currentMatchId: p.currentMatchId,
      checkedInAt: p.checkedInAt?.toISOString() ?? null,
      checkedOutAt: p.checkedOutAt?.toISOString() ?? null,
      restStartedAt: p.restStartedAt?.toISOString() ?? null,
      version: p.version,
    })),
    courts: courts.map((c: any) => ({
      id: c.id,
      name: c.name,
      normalizedName: c.normalizedName,
      displayOrder: c.displayOrder,
      status: c.status,
      currentMatchId: c.currentMatchId,
      closedAt: c.closedAt?.toISOString() ?? null,
      version: c.version,
    })),
    matches: matches.map((m: any) => {
      const stored =
        m.suggestionExplanation && typeof m.suggestionExplanation === "object"
          ? (m.suggestionExplanation as Record<string, unknown>).__courtSnapshot
          : null;
      const courtSnapshot =
        stored && typeof stored === "object" ? (stored as { id?: unknown; name?: unknown }) : null;
      return {
        id: m.id,
        courtId: m.courtId,
        courtIdSnapshot: m.courtIdSnapshot ?? (courtSnapshot?.id ? String(courtSnapshot.id) : null),
        courtNameSnapshot:
          m.courtNameSnapshot ?? (courtSnapshot?.name ? String(courtSnapshot.name) : null),
        status: m.status,
        source: m.source,
        matchmakingMode: m.matchmakingMode,
        algorithmVersion: m.algorithmVersion,
        suggestionKey: m.suggestionKey,
        suggestionExplanation: m.suggestionExplanation,
        pointsToWin: m.pointsToWin,
        winBy: m.winBy,
        scoreCap: m.scoreCap,
        bestOf: m.bestOf as 1 | 3,
        queuedAt: m.queuedAt.toISOString(),
        startedAt: m.startedAt?.toISOString() ?? null,
        completedAt: m.completedAt?.toISOString() ?? null,
        cancelledAt: m.cancelledAt?.toISOString() ?? null,
        cancellationReason: m.cancellationReason,
        winnerTeam: m.winnerTeam,
        currentRevisionId: m.currentRevisionId,
        version: m.version,
        participants: m.participants.map((p: any) => ({
          id: p.id,
          matchId: p.matchId,
          queuePlayerId: p.queuePlayerId,
          team: p.team,
          teamSlot: p.teamSlot,
          priorQueueEnteredAt: p.priorQueueEnteredAt?.toISOString() ?? null,
        })),
        scoreRevisions: m.scoreRevisions.map((r: any) => ({
          id: r.id,
          matchId: r.matchId,
          revisionNumber: r.revisionNumber,
          winnerTeam: r.winnerTeam,
          reason: r.reason,
          supersedesRevisionId: r.supersedesRevisionId,
          createdAt: r.createdAt.toISOString(),
          games: r.games.map((g: any) => ({
            id: g.id,
            scoreRevisionId: g.scoreRevisionId,
            gameNumber: g.gameNumber,
            teamAScore: g.teamAScore,
            teamBScore: g.teamBScore,
            winnerTeam: g.winnerTeam,
          })),
        })),
      };
    }),
    feeConfig: feeConfig
      ? {
          id: feeConfig.id,
          mode: feeConfig.mode,
          currencyCode: feeConfig.currencyCode,
          fixedAmountPerPlayerMinor: feeConfig.fixedAmountPerPlayerMinor,
          expectedQueueCostMinor: feeConfig.expectedQueueCostMinor,
          noShowPenaltyMinor: feeConfig.noShowPenaltyMinor ?? 0,
          participationRule: feeConfig.participationRule,
          frozenAt: feeConfig.frozenAt?.toISOString() ?? null,
          version: feeConfig.version,
        }
      : null,
    payments: payments.map((p: any) => ({
      id: p.id,
      queuePlayerId: p.queuePlayerId,
      kind: p.kind,
      method: p.method,
      amountMinor: p.amountMinor,
      reference: p.reference,
      note: p.note,
      reversalOfPaymentId: p.reversalOfPaymentId,
      recordedById: p.recordedById,
      occurredAt: p.occurredAt.toISOString(),
      createdAt: p.createdAt.toISOString(),
    })),
    audits: audits.map((a: any) => ({
      id: a.id,
      action: a.action,
      entityType: a.entityType,
      entityId: a.entityId,
      reason: a.reason,
      beforeJson: a.beforeJson,
      afterJson: a.afterJson,
      requestId: a.requestId,
      createdAt: a.createdAt.toISOString(),
    })),
  };
}
const snapshotChecksum = (snapshot: CloudSnapshotV2) =>
  createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
api.put(
  "/sync/snapshot",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        schemaVersion: z.literal(2),
        deviceId: z.string().min(1).max(200),
        operationId: z.string().min(1).max(200),
        baseCloudRevision: z.number().int().min(0),
        force: z.boolean().default(false),
        snapshot: z.record(z.string(), z.unknown()),
        auditEvents: z.array(z.record(z.string(), z.unknown())).max(2000).default([]),
      }),
      request.body,
    );
    const snapshot = body.snapshot as unknown as CloudSnapshotV2;
    if (snapshot.queueMasterId !== authUser(request).id || snapshot.schemaVersion !== 2)
      throw badRequest("The snapshot is not valid for this account.");
    try {
      const result = await withTransactionRetry(
        (tx) => persistSyncSnapshot(tx, { ...body, snapshot } as SyncUpload, authUser(request).id),
        { maxWait: 10_000, timeout: 30_000 },
      );
      responseData(response, {
        cloudRevision: result.state.cloudRevision,
        lastSyncedAt: result.state.lastSyncedAt,
        schemaVersion: 2,
        alreadyApplied: result.alreadyApplied,
      });
      releaseSyncUploadAdmission(request);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const target =
          error instanceof Prisma.PrismaClientKnownRequestError ? error.meta?.target : undefined;
        const fields = Array.isArray(target)
          ? target.filter((value): value is string => typeof value === "string")
          : typeof target === "string"
            ? [target]
            : undefined;
        const entity =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          typeof error.meta?.modelName === "string"
            ? error.meta.modelName
            : undefined;
        logger.warn(
          {
            requestId: response.locals.requestId,
            operationId: body.operationId,
            deviceId: body.deviceId,
            entity,
            fields,
          },
          "offline sync unique constraint",
        );
        throw conflict(
          "SYNC_UNIQUE_CONFLICT",
          "The offline snapshot conflicts with an existing record.",
          entity || fields?.length
            ? { ...(entity ? { entity } : {}), ...(fields?.length ? { fields } : {}) }
            : undefined,
        );
      }
      throw error;
    }
  }),
);
async function snapshotWithMatchSnapshots(snapshot: CloudSnapshotV2): Promise<CloudSnapshotV2> {
  const normalized = normalizeQueuePlayerSnapshotFields(snapshot) as CloudSnapshotV2;
  return {
    ...normalized,
    matches: normalized.matches.map((match) => {
      const stored =
        match.suggestionExplanation && typeof match.suggestionExplanation === "object"
          ? (match.suggestionExplanation as Record<string, unknown>).__courtSnapshot
          : null;
      const record =
        stored && typeof stored === "object" ? (stored as { id?: unknown; name?: unknown }) : null;
      return {
        ...match,
        courtIdSnapshot: match.courtIdSnapshot ?? (record?.id ? String(record.id) : null),
        courtNameSnapshot: match.courtNameSnapshot ?? (record?.name ? String(record.name) : null),
      };
    }),
  };
}
api.get(
  "/sync/status",
  requireAuth,
  route(async (request, response) => {
    const state = await db.accountSyncState.upsert({
      where: { queueMasterId: authUser(request).id },
      create: { queueMasterId: authUser(request).id, schemaVersion: 2 },
      update: {},
    });
    responseData(response, {
      cloudRevision: state.cloudRevision,
      lastSyncedAt: state.lastSyncedAt,
      lastDeviceId: state.lastDeviceId,
      schemaVersion: 2,
    });
  }),
);
api.get(
  "/sync/snapshot",
  requireAuth,
  route(async (request, response) => {
    const snapshot = await snapshotWithMatchSnapshots(await buildSnapshot(authUser(request).id));
    const state = await db.accountSyncState.upsert({
      where: { queueMasterId: authUser(request).id },
      create: { queueMasterId: authUser(request).id, schemaVersion: 2 },
      update: {},
    });
    responseData(response, {
      snapshot,
      checksum: snapshotChecksum(snapshot),
      cloudRevision: state.cloudRevision,
      schemaVersion: 2,
    });
  }),
);

api.get(
  "/admin/accounts",
  requireAuth,
  requireSuperAdmin,
  route(async (_request, response) => {
    const accounts = await db.queueMaster.findMany({
      orderBy: { normalizedUsername: "asc" },
      include: {
        _count: { select: { players: true, queuePlayers: true, courts: true, matches: true } },
      },
    });
    responseData(response, accounts.map(accountView));
  }),
);
api.post(
  "/admin/accounts",
  requireAuth,
  requireSuperAdmin,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        username: z.string().min(1).max(80),
        password: accountPasswordSchema,
        role: z.nativeEnum(AccountRole),
      }),
      request.body,
    );
    const username = normalizeText(body.username);
    const account = await db.queueMaster.create({
      data: {
        username,
        normalizedUsername: normalizeUsername(username),
        passwordHash: await passwordHash(body.password),
        role: body.role,
        settings: { create: {} },
        workspace: { create: {} },
      },
      include: {
        _count: { select: { players: true, queuePlayers: true, courts: true, matches: true } },
      },
    });
    await ensureWorkspace(account.id);
    responseData(response, accountView(account), 201);
  }),
);
api.patch(
  "/admin/accounts/:id",
  requireAuth,
  requireSuperAdmin,
  requireMutationOrigin,
  route(async (request, response) => {
    const current = await db.queueMaster.findUnique({ where: { id: request.params.id } });
    if (!current) throw notFound("Account not found.");
    assertVersion(current.version, versionFrom(request));
    const body = parse(
      z.object({
        role: z.nativeEnum(AccountRole).optional(),
        status: z.nativeEnum(QueueMasterStatus).optional(),
      }),
      request.body,
    );
    const updated = await db.queueMaster.update({
      where: { id: current.id },
      data: { role: body.role, status: body.status, version: { increment: 1 } },
      include: {
        _count: { select: { players: true, queuePlayers: true, courts: true, matches: true } },
      },
    });
    responseData(response, accountView(updated));
  }),
);
api.post(
  "/admin/accounts/:id/reset-password",
  requireAuth,
  requireSuperAdmin,
  requireMutationOrigin,
  route(async (request, response) => {
    const current = await db.queueMaster.findUnique({ where: { id: request.params.id } });
    if (!current) throw notFound("Account not found.");
    assertVersion(current.version, versionFrom(request));
    const body = parse(z.object({ password: accountPasswordSchema }), request.body);
    await db.queueMaster.update({
      where: { id: current.id },
      data: {
        passwordHash: await passwordHash(body.password),
        passwordChangedAt: new Date(),
        version: { increment: 1 },
      },
    });
    noContent(response);
  }),
);
api.get(
  "/admin/accounts/:id/deletion-preview",
  requireAuth,
  requireSuperAdmin,
  route(async (request, response) => {
    const account = await db.queueMaster.findUnique({
      where: { id: request.params.id },
      include: {
        _count: {
          select: {
            players: true,
            queuePlayers: true,
            courts: true,
            matches: true,
            payments: true,
            auditLogs: true,
            authSessions: true,
            idempotencyRecords: true,
          },
        },
      },
    });
    if (!account) throw notFound("Account not found.");
    const [participants, revisions, games, feeConfig] = await Promise.all([
      db.matchParticipant.count({ where: { match: { queueMasterId: account.id } } }),
      db.matchScoreRevision.count({ where: { match: { queueMasterId: account.id } } }),
      db.matchGame.count({ where: { scoreRevision: { match: { queueMasterId: account.id } } } }),
      db.queueFeeConfig.count({ where: { queueMasterId: account.id } }),
    ]);
    responseData(response, {
      account: accountView(account),
      deletion: {
        accountId: account.id,
        playerCount: account._count.players,
        queuePlayerCount: account._count.queuePlayers,
        courtCount: account._count.courts,
        matchCount: account._count.matches,
        participantCount: participants,
        scoreRevisionCount: revisions,
        gameCount: games,
        paymentCount: account._count.payments,
        feeConfigCount: feeConfig,
        auditCount: account._count.auditLogs,
        authSessionCount: account._count.authSessions,
        idempotencyRecordCount: account._count.idempotencyRecords,
      },
    });
  }),
);
api.delete(
  "/admin/accounts/:id",
  requireAuth,
  requireSuperAdmin,
  requireMutationOrigin,
  route(async (request, response) => {
    const current = await db.queueMaster.findUnique({ where: { id: request.params.id } });
    if (!current) throw notFound("Account not found.");
    assertVersion(current.version, versionFrom(request));
    const body = parse(
      z.object({ confirmationUsername: z.string(), currentPassword: z.string() }),
      request.body,
    );
    if (
      body.confirmationUsername !== current.username ||
      !(await verifyPassword(authUser(request).passwordHash, body.currentPassword).catch(
        () => false,
      ))
    )
      throw forbidden("The confirmation details are invalid.");
    await withTransactionRetry(async (tx) => {
      await tx.matchGame.deleteMany({
        where: { scoreRevision: { match: { queueMasterId: current.id } } },
      });
      await tx.matchScoreRevision.deleteMany({ where: { match: { queueMasterId: current.id } } });
      await tx.matchParticipant.deleteMany({ where: { match: { queueMasterId: current.id } } });
      await tx.match.deleteMany({ where: { queueMasterId: current.id } });
      await tx.payment.deleteMany({ where: { queueMasterId: current.id } });
      await tx.synergyTeam.deleteMany({ where: { queueMasterId: current.id } });
      await tx.queuePlayer.deleteMany({ where: { queueMasterId: current.id } });
      await tx.court.deleteMany({ where: { queueMasterId: current.id } });
      await tx.queueFeeConfig.deleteMany({ where: { queueMasterId: current.id } });
      await tx.publicRankingVisit.deleteMany({ where: { link: { queueMasterId: current.id } } });
      await tx.publicRankingLink.deleteMany({ where: { queueMasterId: current.id } });
      await tx.publicRankingPublication.deleteMany({ where: { queueMasterId: current.id } });
      await tx.queueWorkspace.deleteMany({ where: { queueMasterId: current.id } });
      await tx.queueMasterSettings.deleteMany({ where: { queueMasterId: current.id } });
      await tx.auditLog.deleteMany({ where: { queueMasterId: current.id } });
      await tx.idempotencyRecord.deleteMany({ where: { queueMasterId: current.id } });
      await tx.authSession.deleteMany({ where: { queueMasterId: current.id } });
      await tx.player.deleteMany({ where: { queueMasterId: current.id } });
      await tx.accountSyncState.deleteMany({ where: { queueMasterId: current.id } });
      await tx.queueMaster.delete({ where: { id: current.id } });
    });
    noContent(response);
  }),
);

export function createApp() {
  const app = express();
  app.set("trust proxy", config.trustProxyHops);
  app.use(helmet());
  app.use(
    cors({
      credentials: true,
      origin: (origin, callback) => {
        if (!origin || config.frontendOrigins.includes(origin)) callback(null, true);
        else callback(null, false);
      },
    }),
  );
  app.use(
    (pinoHttp as unknown as (options: unknown) => RequestHandler)({
      logger,
      genReqId: () => randomUUID(),
      serializers: {
        req: (request: { id: string; method: string; url: string }) =>
          request.url.includes("/public/rankings/")
            ? {
                id: request.id,
                method: request.method,
                url: request.url
                  .split("?")[0]
                  .replace(/(\/public\/rankings\/)[^/?]+/g, "$1[redacted]"),
              }
            : request,
      },
    }),
  );
  app.use((request, response, next) => {
    response.locals.requestId = request.id;
    next();
  });
  app.use("/api/v2/public/rankings", publicRankingBody, publicRankingEdge);
  app.use(
    "/api/v2/sync/snapshot",
    cookieParser(),
    (request, response, next) => {
      if (request.method !== "PUT") {
        next();
        return;
      }
      requireAuth(request, response, (error) => {
        if (error) {
          next(error);
          return;
        }
        requireMutationOrigin(request, response, next);
      });
    },
    createSyncUploadAdmission(),
  );
  app.use(express.json({ limit: "25mb" }));
  app.use((request, _response, next) => {
    markSyncUploadBodyParsed(request);
    next();
  });
  app.use(cookieParser());
  app.get("/health", (_request, response) => response.json({ ok: true }));
  app.use("/api/v1", (_request, response) =>
    response.status(426).json({
      error: {
        code: "UPGRADE_REQUIRED",
        message: "This client must be upgraded to the current queue API.",
      },
    }),
  );
  app.use(
    "/api/v2",
    rateLimit({
      windowMs: 60_000,
      limit: 300,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      keyGenerator: (request) =>
        request.originalUrl.startsWith("/api/v2/public/rankings/")
          ? rankingVisitorKey(request)
          : ipKeyGenerator(request.ip ?? "127.0.0.1"),
    }),
    api,
  );
  app.use((_request, _response, next) => next(notFound("Route not found.")));
  app.use(errorHandler);
  return app;
}
api.post(
  "/matches/:id/correct",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        games: z
          .array(z.object({ teamAScore: z.number().int(), teamBScore: z.number().int() }))
          .min(1)
          .max(3),
        reason: z.string().trim().min(1).max(500).optional(),
      }),
      request.body,
    );
    const match = await ownedMatch(request, request.params.id, true);
    const expected = versionFrom(request);
    if (request.get("if-match") !== undefined && expected === undefined)
      throw conflict("VERSION_REQUIRED", "The current match version is required.");
    if (expected !== undefined) assertVersion(match.version, expected);
    if (match.status !== MatchStatus.COMPLETED)
      throw conflict("MATCH_NOT_COMPLETED", "Only completed matches can be corrected.");
    const validated = validateScores(body.games as ScoreInput[], scoreSettings(match));
    const previous =
      match.scoreRevisions.find((revision: any) => revision.id === match.currentRevisionId) ??
      [...(match.scoreRevisions ?? [])].sort(
        (a: any, b: any) => b.revisionNumber - a.revisionNumber,
      )[0];
    if (
      previous &&
      previous.games.length === validated.length &&
      previous.games.every(
        (game: any, index: number) =>
          game.teamAScore === validated[index]?.teamAScore &&
          game.teamBScore === validated[index]?.teamBScore,
      )
    )
      throw badRequest("Enter a different score before saving a correction.");
    const winnerTeam =
      validated.filter((game) => game.winnerTeam === TeamSide.A).length > validated.length / 2
        ? TeamSide.A
        : TeamSide.B;
    const queueMasterId = authUser(request).id;
    const beforeChallengePlayers = await db.queuePlayer.findMany({ where: { queueMasterId } });
    const result = await withTransactionRetry(async (tx: any) => {
      const revision = await tx.matchScoreRevision.create({
        data: {
          matchId: match.id,
          revisionNumber: (previous?.revisionNumber ?? 0) + 1,
          winnerTeam,
          reason: body.reason ?? "Score correction",
          createdByQueueMasterId: queueMasterId,
          supersedesRevisionId: match.currentRevisionId,
          games: {
            create: validated.map((game, index) => ({
              gameNumber: index + 1,
              teamAScore: game.teamAScore,
              teamBScore: game.teamBScore,
              winnerTeam: game.winnerTeam,
            })),
          },
        },
        include: { games: true },
      });
      const claimed =
        expected === undefined
          ? await tx.match.updateMany({
              where: { id: match.id, queueMasterId, status: MatchStatus.COMPLETED },
              data: { winnerTeam, currentRevisionId: revision.id, version: { increment: 1 } },
            })
          : await tx.match.updateMany({
              where: {
                id: match.id,
                queueMasterId,
                status: MatchStatus.COMPLETED,
                version: expected,
              },
              data: { winnerTeam, currentRevisionId: revision.id, version: { increment: 1 } },
            });
      if (claimed.count !== 1)
        throw conflict("VERSION_CONFLICT", "The match changed on another device.");
      await rebuildCompletedMatchStats(tx, queueMasterId);
      await audit(tx, request, {
        action: "MATCH_SCORE_CORRECTED",
        entityType: "MATCH",
        entityId: match.id,
        reason: body.reason ?? "Score correction",
        before: {
          winnerTeam: match.winnerTeam,
          scoreRevisionId: match.currentRevisionId,
          games: previous?.games ?? [],
        },
        after: { winnerTeam, scoreRevisionId: revision.id, games: validated },
      });
      return tx.match.findUnique({
        where: { id: match.id },
        include: {
          participants: { include: { queuePlayer: true } },
          court: true,
          scoreRevisions: { include: { games: true }, orderBy: { revisionNumber: "desc" } },
        },
      });
    });
    const afterChallengePlayers = await db.queuePlayer.findMany({ where: { queueMasterId } });
    responseData(response, {
      ...matchView(result),
      notifications: undefeatedChallengeNotificationEvents(
        beforeChallengePlayers.map((player: any) => challengeInput(player)),
        afterChallengePlayers.map((player: any) => challengeInput(player)),
      ),
    });
  }),
);

api.post(
  "/matches/:id/correct-participants",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const body = parse(
      z.object({
        teamA: z.array(idSchema),
        teamB: z.array(idSchema),
        reason: z.string().trim().min(1).max(500).optional(),
      }),
      request.body,
    );
    const queueMasterId = authUser(request).id;
    const match = await ownedMatch(request, request.params.id, true);
    const expected = versionFrom(request);
    if (request.get("if-match") !== undefined && expected === undefined)
      throw conflict("VERSION_REQUIRED", "The current match version is required.");
    if (expected !== undefined) assertVersion(match.version, expected);
    if (match.status !== MatchStatus.COMPLETED)
      throw conflict("MATCH_NOT_COMPLETED", "Only completed matches can be corrected.");
    const originalA = match.participants
      .filter((item: any) => item.team === TeamSide.A)
      .sort((a: any, b: any) => a.teamSlot - b.teamSlot)
      .map((item: any) => item.queuePlayerId);
    const originalB = match.participants
      .filter((item: any) => item.team === TeamSide.B)
      .sort((a: any, b: any) => a.teamSlot - b.teamSlot)
      .map((item: any) => item.queuePlayerId);
    if (body.teamA.length !== originalA.length || body.teamB.length !== originalB.length)
      throw badRequest("The correction must preserve the original singles or doubles format.");
    const ids = [...body.teamA, ...body.teamB];
    if (new Set(ids).size !== ids.length) throw badRequest("Choose each player only once.");
    if (
      body.teamA.join(",") === originalA.join(",") &&
      body.teamB.join(",") === originalB.join(",")
    )
      throw badRequest("Choose a different lineup before saving a correction.");
    const beforeChallengePlayers = await db.queuePlayer.findMany({ where: { queueMasterId } });
    const result = await withTransactionRetry(async (tx: any) => {
      const players = await tx.queuePlayer.findMany({ where: { id: { in: ids }, queueMasterId } });
      if (players.length !== ids.length)
        throw notFound("One or more selected players were not found in this queue.");
      const claimed =
        expected === undefined
          ? await tx.match.updateMany({
              where: { id: match.id, queueMasterId, status: MatchStatus.COMPLETED },
              data: { version: { increment: 1 } },
            })
          : await tx.match.updateMany({
              where: {
                id: match.id,
                queueMasterId,
                status: MatchStatus.COMPLETED,
                version: expected,
              },
              data: { version: { increment: 1 } },
            });
      if (claimed.count !== 1)
        throw conflict("VERSION_CONFLICT", "The match changed on another device.");
      const priorQueueEnteredAt = new Map(
        match.participants.map((participant: any) => [
          participant.queuePlayerId,
          participant.priorQueueEnteredAt ?? null,
        ]),
      );
      await tx.matchParticipant.deleteMany({ where: { matchId: match.id } });
      await tx.matchParticipant.createMany({
        data: ids.map((queuePlayerId) => ({
          matchId: match.id,
          queuePlayerId,
          team: body.teamA.includes(queuePlayerId) ? TeamSide.A : TeamSide.B,
          teamSlot: body.teamA.includes(queuePlayerId)
            ? body.teamA.indexOf(queuePlayerId) + 1
            : body.teamB.indexOf(queuePlayerId) + 1,
          priorQueueEnteredAt: priorQueueEnteredAt.has(queuePlayerId)
            ? priorQueueEnteredAt.get(queuePlayerId)
            : (players.find((player: any) => player.id === queuePlayerId)?.queueEnteredAt ?? null),
        })),
      });
      await rebuildCompletedMatchStats(tx, queueMasterId);
      await audit(tx, request, {
        action: "MATCH_PARTICIPANTS_CORRECTED",
        entityType: "MATCH",
        entityId: match.id,
        reason: body.reason ?? "Participant correction",
        before: { teamA: originalA, teamB: originalB },
        after: { teamA: body.teamA, teamB: body.teamB },
      });
      return tx.match.findUnique({
        where: { id: match.id },
        include: {
          participants: { include: { queuePlayer: true } },
          court: true,
          scoreRevisions: { include: { games: true }, orderBy: { revisionNumber: "desc" } },
        },
      });
    });
    const afterChallengePlayers = await db.queuePlayer.findMany({ where: { queueMasterId } });
    responseData(response, {
      ...matchView(result),
      notifications: undefeatedChallengeNotificationEvents(
        beforeChallengePlayers.map((player: any) => challengeInput(player)),
        afterChallengePlayers.map((player: any) => challengeInput(player)),
      ),
    });
  }),
);
api.get(
  "/history",
  requireAuth,
  route(async (request, response) => {
    const query = parse(historyQuerySchema, request.query);
    const matches = await matchHistoryFor(authUser(request).id);
    const search = query.search.toLowerCase();
    const rows = matches
      .map((match: any) => historyMatchView(match))
      .filter(
        (match: any) =>
          !search ||
          match.participants.some((p: any) => String(p.displayName).toLowerCase().includes(search)),
      );
    responseData(response, pageResult(rows, query.page, query.pageSize));
  }),
);

async function rebuildCompletedMatchStats(tx: any, queueMasterId: string) {
  const [completed, roster, workspace, currentConfig] = await Promise.all([
    tx.match.findMany({
      where: { queueMasterId, status: MatchStatus.COMPLETED },
      include: { participants: true, scoreRevisions: { include: { games: true } } },
    }),
    tx.queuePlayer.findMany({ where: { queueMasterId }, select: { id: true } }),
    tx.queueWorkspace.findUnique({ where: { queueMasterId } }),
    tx.queueFeeConfig.findUnique({ where: { queueMasterId } }),
  ]);
  const stats = new Map<
    string,
    {
      matchesPlayed: number;
      wins: number;
      losses: number;
      pointsFor: number;
      pointsAgainst: number;
      lastMatchEndedAt: Date | null;
    }
  >();
  for (const player of roster)
    stats.set(player.id, {
      matchesPlayed: 0,
      wins: 0,
      losses: 0,
      pointsFor: 0,
      pointsAgainst: 0,
      lastMatchEndedAt: null,
    });
  for (const match of completed) {
    const revision =
      match.scoreRevisions.find((item: any) => item.id === match.currentRevisionId) ??
      [...match.scoreRevisions].sort((a: any, b: any) => b.revisionNumber - a.revisionNumber)[0];
    if (!revision) continue;
    const points = revision.games.reduce(
      (sum: { a: number; b: number }, game: any) => ({
        a: sum.a + game.teamAScore,
        b: sum.b + game.teamBScore,
      }),
      { a: 0, b: 0 },
    );
    for (const participant of match.participants) {
      const stat = stats.get(participant.queuePlayerId);
      if (!stat) continue;
      const won = participant.team === revision.winnerTeam;
      stat.matchesPlayed += 1;
      stat.wins += won ? 1 : 0;
      stat.losses += won ? 0 : 1;
      stat.pointsFor += participant.team === TeamSide.A ? points.a : points.b;
      stat.pointsAgainst += participant.team === TeamSide.A ? points.b : points.a;
      if (
        match.completedAt &&
        (!stat.lastMatchEndedAt || match.completedAt > stat.lastMatchEndedAt)
      )
        stat.lastMatchEndedAt = match.completedAt;
    }
  }
  const feeUpdates = new Map<string, number>();
  if (workspace?.endedAt && currentConfig) {
    const allocations = allocateFinalFeeAmounts(
      currentConfig,
      roster.map((player: any) => ({
        id: player.id,
        matchesPlayed: stats.get(player.id)?.matchesPlayed ?? 0,
      })),
    );
    allocations.forEach((amount, id) => feeUpdates.set(id, amount));
  }
  await Promise.all(
    roster.map((player: any) => {
      const stat = stats.get(player.id)!;
      return tx.queuePlayer.update({
        where: { id: player.id },
        data: {
          ...stat,
          ...(feeUpdates.has(player.id) ? { amountDueMinor: feeUpdates.get(player.id) } : {}),
          version: { increment: 1 },
        },
      });
    }),
  );
  if (workspace?.endedAt && currentConfig)
    await tx.queueFeeConfig.update({
      where: { id: currentConfig.id },
      data: { version: { increment: 1 } },
    });
  await bumpMatchmakingRevision(queueMasterId, tx);
  if (workspace?.endedAt) {
    const publication = await tx.publicRankingPublication.findFirst({
      where: { queueMasterId, sessionStartedAt: workspace.startedAt, finalizedAt: { not: null } },
    });
    if (publication)
      await tx.publicRankingPublication.update({
        where: { id: publication.id },
        data: {
          finalSnapshot: await publicRankingSnapshot(
            queueMasterId,
            publication.id,
            publication.finalizedAt,
            tx,
          ),
          version: { increment: 1 },
        },
      });
  }
}
async function finishQueueSession(
  tx: any,
  queueMasterId: string,
  workspace: any,
  endedAt: Date,
  settings: any,
  reason: string,
  cancelPlayingMatches: boolean,
  request?: Request,
) {
  if (workspace.endedAt) throw conflict("SESSION_ENDED", "This queue session has already ended.");
  await finalizePublicRankingPublication(tx, queueMasterId, workspace, endedAt);
  const matches = await tx.match.findMany({
    where: {
      queueMasterId,
      status: {
        in: cancelPlayingMatches
          ? [MatchStatus.QUEUED, MatchStatus.IN_PROGRESS]
          : [MatchStatus.QUEUED],
      },
    },
    select: { id: true, courtId: true, participants: { select: { queuePlayerId: true } } },
  });
  if (matches.length) {
    await tx.match.updateMany({
      where: {
        queueMasterId,
        status: {
          in: cancelPlayingMatches
            ? [MatchStatus.QUEUED, MatchStatus.IN_PROGRESS]
            : [MatchStatus.QUEUED],
        },
      },
      data: {
        status: MatchStatus.CANCELLED,
        cancelledAt: endedAt,
        cancellationReason: cancelPlayingMatches ? "Session ended after inactivity" : reason,
        version: { increment: 1 },
      },
    });
    if (cancelPlayingMatches)
      await tx.court.updateMany({
        where: {
          queueMasterId,
          currentMatchId: { in: matches.map((match: any) => match.id) },
        },
        data: {
          status: CourtStatus.AVAILABLE,
          currentMatchId: null,
          version: { increment: 1 },
        },
      });
    const affected = Array.from(
      new Set<string>(
        matches.flatMap((match: any) =>
          match.participants.map((participant: any) => String(participant.queuePlayerId)),
        ),
      ),
    );
    await reconcileQueuePlayers(tx, queueMasterId, affected, endedAt);
  }
  const checkedInPlayers = await tx.queuePlayer.count({
    where: { queueMasterId, checkedInAt: { not: null } },
  });
  await tx.queuePlayer.updateMany({
    where: {
      queueMasterId,
      checkedInAt: { not: null },
      status: { not: QueuePlayerStatus.CHECKED_OUT },
    },
    data: {
      status: QueuePlayerStatus.CHECKED_OUT,
      checkedOutAt: endedAt,
      queueEnteredAt: null,
      currentMatchId: null,
      version: { increment: 1 },
    },
  });
  const roster = await tx.queuePlayer.findMany({
    where: { queueMasterId },
    select: { id: true, matchesPlayed: true },
  });
  const currentConfig = await tx.queueFeeConfig.findUnique({ where: { queueMasterId } });
  const mode = currentConfig?.mode ?? settings?.defaultFeeMode ?? FeeMode.FIXED_PER_PLAYER;
  const expectedCost = currentConfig?.expectedQueueCostMinor ?? 0;
  const noShowPenaltyMinor = currentConfig?.noShowPenaltyMinor ?? settings?.noShowPenaltyMinor ?? 0;
  const feeConfig = {
    mode,
    fixedAmountPerPlayerMinor:
      mode === FeeMode.FIXED_PER_PLAYER
        ? (currentConfig?.fixedAmountPerPlayerMinor ?? settings?.defaultFixedFeeMinor ?? 0)
        : null,
    expectedQueueCostMinor: expectedCost,
    noShowPenaltyMinor,
  };
  const allocations = allocateFinalFeeAmounts(feeConfig, roster);
  await Promise.all(
    roster.map((player: any) =>
      tx.queuePlayer.update({
        where: { id: player.id },
        data: { amountDueMinor: allocations.get(player.id) ?? 0, version: { increment: 1 } },
      }),
    ),
  );
  await tx.queueFeeConfig.upsert({
    where: { queueMasterId },
    create: {
      queueMasterId,
      mode,
      currencyCode: settings?.currencyCode ?? "PHP",
      fixedAmountPerPlayerMinor: feeConfig.fixedAmountPerPlayerMinor,
      expectedQueueCostMinor: expectedCost,
      noShowPenaltyMinor,
      frozenAt: endedAt,
    },
    update: { noShowPenaltyMinor, frozenAt: endedAt, version: { increment: 1 } },
  });
  const claim = await tx.queueWorkspace.updateMany({
    where: {
      queueMasterId,
      startedAt: workspace.startedAt,
      version: workspace.version,
    },
    data: {
      endedAt,
      endReason: cancelPlayingMatches ? "IDLE" : "MANUAL",
      matchmakingRevision: { increment: 1 },
      version: { increment: 1 },
    },
  });
  if (claim.count !== 1)
    throw conflict("SESSION_CHANGED", "The queue session changed before it could be ended.");
  const noShowCount = roster.filter((player: any) => player.matchesPlayed === 0).length;
  const auditValues = {
    action: cancelPlayingMatches ? "SESSION_AUTO_ENDED_IDLE" : "SESSION_ENDED",
    entityType: "WORKSPACE",
    entityId: queueMasterId,
    reason,
    after: {
      endedAt,
      cancelledMatches: matches.length,
      checkedInPlayers,
      rosteredPlayers: roster.length,
      noShowCount,
      noShowPenaltyMinor,
      noShowChargesMinor: noShowCount * noShowPenaltyMinor,
    },
  };
  if (request) await audit(tx, request, auditValues);
  else
    await tx.auditLog.create({
      data: auditLogData(
        queueMasterId,
        `system:idle-session:${workspace.startedAt.getTime()}`,
        auditValues,
      ),
    });
  return tx.queueWorkspace.findUnique({ where: { queueMasterId } });
}

export async function sweepIdleQueueSessions(
  now = new Date(),
  enabled = config.autoEndIdleSessions,
) {
  if (!enabled) return 0;
  const idleBefore = idleQueueCutoff(now);
  const candidates = await db.queueWorkspace.findMany({
    where: {
      lastQueueActivityAt: { lte: idleBefore },
      OR: [{ endedAt: null }, { endedAt: { isSet: false } }],
    },
    orderBy: { lastQueueActivityAt: "asc" },
    take: 50,
    select: { queueMasterId: true, startedAt: true, lastQueueActivityAt: true },
  });
  let endedCount = 0;
  for (const candidate of candidates) {
    const ended = await withTransactionRetry(async (tx) => {
      const workspace = await tx.queueWorkspace.findUnique({
        where: { queueMasterId: candidate.queueMasterId },
      });
      if (
        !workspace ||
        workspace.endedAt ||
        workspace.startedAt.getTime() !== candidate.startedAt.getTime() ||
        !isQueueIdle(workspace.lastQueueActivityAt, now)
      )
        return false;
      const before = await snapshotWithSynergyTeams(
        await snapshotWithMatchSnapshots(await buildSnapshot(candidate.queueMasterId, tx)),
        tx,
      );
      const settings = await tx.queueMasterSettings.findUnique({
        where: { queueMasterId: candidate.queueMasterId },
      });
      await finishQueueSession(
        tx,
        candidate.queueMasterId,
        workspace,
        now,
        settings,
        "Automatically ended after two hours without queue activity",
        true,
      );
      const state = await tx.accountSyncState.upsert({
        where: { queueMasterId: candidate.queueMasterId },
        create: { queueMasterId: candidate.queueMasterId, schemaVersion: 3 },
        update: {},
      });
      const after = await snapshotWithSynergyTeams(
        await snapshotWithMatchSnapshots(await buildSnapshot(candidate.queueMasterId, tx)),
        tx,
      );
      const syncClaim = await tx.accountSyncState.updateMany({
        where: { id: state.id, version: state.version },
        data: {
          cloudRevision: { increment: 1 },
          version: { increment: 1 },
          lastSyncedAt: now,
          mergeMetadata: stampSnapshotChanges(
            before,
            after,
            state.mergeMetadata as any,
            "cloud",
            now.toISOString(),
            state.cloudRevision + 1,
          ) as any,
        },
      });
      if (syncClaim.count !== 1)
        throw conflict("SYNC_CLOUD_CHANGED", "The queue changed while it was being ended.");
      return true;
    });
    if (ended) endedCount += 1;
  }
  return endedCount;
}

api.post(
  "/workspace/end",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    const expected = versionFrom(request);
    const settings = await db.queueMasterSettings.findUnique({ where: { queueMasterId } });
    const result = await withTransactionRetry(async (tx) => {
      const workspace = await tx.queueWorkspace.findUnique({ where: { queueMasterId } });
      if (!workspace) throw notFound("Queue workspace not found.");
      assertVersion(workspace.version, expected);
      const active = await tx.match.count({
        where: { queueMasterId, status: MatchStatus.IN_PROGRESS },
      });
      if (active)
        throw conflict(
          "MATCHES_IN_PROGRESS",
          "Finish or discard every playing match before ending the session.",
        );
      return finishQueueSession(
        tx,
        queueMasterId,
        workspace,
        new Date(),
        settings,
        "Queue Master ended the session",
        false,
        request,
      );
    });
    const account = await db.queueMaster.findUnique({
      where: { id: queueMasterId },
      select: { _count: { select: { queuePlayers: true, courts: true, matches: true } } },
    });
    responseData(
      response,
      workspaceView(
        result,
        settings,
        account?._count,
        await db.queueFeeConfig.findUnique({ where: { queueMasterId } }),
      ),
    );
  }),
);
api.patch(
  "/matches/:id",
  requireAuth,
  requireMutationOrigin,
  route(async (request, response) => {
    const queueMasterId = authUser(request).id;
    await activeWorkspaceFor(request);
    const body = parse(
      z.object({
        teamA: z.array(idSchema).min(1).max(2),
        teamB: z.array(idSchema).min(1).max(2),
        courtId: idSchema.optional(),
        swapWithMatchId: idSchema.optional(),
        overrideToManual: z.boolean().optional(),
      }),
      request.body,
    );
    if (
      body.teamA.length !== body.teamB.length ||
      new Set([...body.teamA, ...body.teamB]).size !== body.teamA.length + body.teamB.length
    )
      throw badRequest("Choose unique players with equal team sizes for singles or doubles.");
    const expected = versionFrom(request);
    const settings = (await ensureWorkspace(queueMasterId)).settings;
    const updatedId = await withTransactionRetry(async (tx) => {
      const match = await tx.match.findFirst({
        where: { id: String(request.params.id), queueMasterId },
        include: { participants: true },
      });
      if (!match) throw notFound("Match not found.");
      if (match.status !== MatchStatus.QUEUED && match.status !== MatchStatus.IN_PROGRESS)
        throw conflict("MATCH_NOT_OPEN", "Only queued or playing matches can be edited.");
      if (body.overrideToManual && (!match.matchmakingMode || match.source === MatchSource.MANUAL))
        throw badRequest("Manual conversion requires a suggested or generated matchup.");
      if (match.status === MatchStatus.QUEUED && body.courtId !== undefined)
        throw conflict(
          "COURT_TRANSFER_NOT_LIVE",
          "A court can only be changed while a match is playing.",
        );
      assertVersion(match.version, expected);
      const ids = [...body.teamA, ...body.teamB];
      const players = await tx.queuePlayer.findMany({ where: { id: { in: ids }, queueMasterId } });
      const originalIds = new Set(
        match.participants.map((participant: any) => participant.queuePlayerId),
      );
      const originalTeamA = match.participants
        .filter((participant: any) => participant.team === TeamSide.A)
        .sort((a: any, b: any) => a.teamSlot - b.teamSlot)
        .map((participant: any) => participant.queuePlayerId);
      const originalTeamB = match.participants
        .filter((participant: any) => participant.team === TeamSide.B)
        .sort((a: any, b: any) => a.teamSlot - b.teamSlot)
        .map((participant: any) => participant.queuePlayerId);
      const lineupChanged =
        originalTeamA.join(",") !== body.teamA.join(",") ||
        originalTeamB.join(",") !== body.teamB.join(",");
      if (body.overrideToManual && !lineupChanged)
        throw badRequest("Manual conversion requires an edited lineup.");
      const manualQueued =
        match.status === MatchStatus.QUEUED && match.source === MatchSource.MANUAL;
      if (
        players.length !== ids.length ||
        players.some((player: any) =>
          match.status === MatchStatus.QUEUED
            ? ![
                QueuePlayerStatus.WAITING,
                QueuePlayerStatus.QUEUED,
                QueuePlayerStatus.PLAYING,
                ...(manualQueued ? [QueuePlayerStatus.RESTING] : []),
              ].includes(player.status)
            : originalIds.has(player.id)
              ? player.status !== QueuePlayerStatus.PLAYING
              : player.status !== QueuePlayerStatus.WAITING,
        )
      ) {
        throw conflict(
          "PLAYER_BUSY",
          match.status === MatchStatus.IN_PROGRESS
            ? "New live-match participants must be waiting and cannot already be queued or playing another match."
            : "Every selected player must be waiting, queued, or playing.",
        );
      }
      const byId = new Map(players.map((player: any) => [player.id, player]));
      const toMatchPlayer = (id: string): MatchPlayer => {
        const player = byId.get(id);
        return {
          id,
          displayName: player.displayNameSnapshot,
          gender: player.genderSnapshot,
          skillWeight: skillWeight(player.skillLevelSnapshot as SkillLevel),
          skillLevel: player.skillLevelSnapshot,
          status: player.status,
          gamesPlayed: player.matchesPlayed,
          queueEnteredAt: player.queueEnteredAt,
          lastMatchEndedAt: player.lastMatchEndedAt,
          manualPriority: player.manualPriority,
          latePenaltyState: player.latePenaltyState,
          latePenaltyAppliedAt: player.latePenaltyAppliedAt,
        };
      };
      const addedPlayers = players.filter((player: any) => !originalIds.has(player.id));
      if (match.status === MatchStatus.IN_PROGRESS && addedPlayers.length)
        assertPlayersRestEligible(addedPlayers, settings.minimumRestMinutes);
      const teamAPlayers = body.teamA.map(toMatchPlayer);
      const teamBPlayers = body.teamB.map(toMatchPlayer);
      const currentExplanation =
        match.suggestionExplanation && typeof match.suggestionExplanation === "object"
          ? (match.suggestionExplanation as Record<string, unknown>)
          : null;
      const autoCreateMetadata =
        currentExplanation?.autoCreate && typeof currentExplanation.autoCreate === "object"
          ? (currentExplanation.autoCreate as { priorityPlayerId?: unknown; skillRange?: unknown })
          : null;
      const currentSynergyTeams = (
        await tx.synergyTeam.findMany({ where: { queueMasterId } })
      ).filter(validSynergyTeam);
      const synergyError = validateSynergyLineup(
        teamAPlayers,
        teamBPlayers,
        currentSynergyTeams as any,
      );
      if (match.matchmakingMode === MatchmakingMode.GUIDED && !body.overrideToManual)
        validateGuidedMutation(teamAPlayers, teamBPlayers, synergyError);
      else if (!manualQueued && synergyError) throw conflict("SYNERGY_TEAM_LINEUP", synergyError);
      else if (
        !body.overrideToManual &&
        match.source === MatchSource.AUTOMATIC &&
        !autoCreateMetadata &&
        isProhibitedGeneratedGenderMatch(teamAPlayers, teamBPlayers)
      )
        throw conflict(
          "GENERATED_GENDER_RULE",
          "Generated matchups cannot place two female players against two male players.",
          { canConvertToManual: true, originalMode: match.matchmakingMode },
        );
      if (
        !body.overrideToManual &&
        match.source === MatchSource.AUTOMATIC &&
        match.matchmakingMode !== MatchmakingMode.GUIDED &&
        isProhibitedGeneratedNewbieMatch(teamAPlayers, teamBPlayers)
      ) {
        throw conflict(
          "MODE_CONSTRAINT_VIOLATION",
          "Generated matchups cannot pair a Newbie with an incompatible partner.",
          { canConvertToManual: true, originalMode: match.matchmakingMode },
        );
      }
      if (!body.overrideToManual && autoCreateMetadata) {
        const autoCreateError = validateAutoCreateLineup(
          teamAPlayers,
          teamBPlayers,
          String(autoCreateMetadata.priorityPlayerId),
          Number(autoCreateMetadata.skillRange),
          currentSynergyTeams as any,
        );
        if (autoCreateError)
          throw conflict("AUTO_CREATE_CONSTRAINT_VIOLATION", autoCreateError, {
            canConvertToManual: true,
            originalMode: match.matchmakingMode,
          });
      }
      if (match.matchmakingMode === MatchmakingMode.BALANCED && !body.overrideToManual) {
        const balanceError = validateBalancedLineup(
          teamAPlayers,
          teamBPlayers,
          Number((match.suggestionExplanation as any)?.strengthGap ?? 1),
        );
        if (balanceError)
          throw conflict("BALANCE_CONSTRAINT_VIOLATION", balanceError, {
            strengthGap: Number((match.suggestionExplanation as any)?.strengthGap ?? 1),
            canConvertToManual: true,
            originalMode: MatchmakingMode.BALANCED,
          });
      }
      const editedMode = match.matchmakingMode as MatchmakingMode | null;
      if (
        !body.overrideToManual &&
        editedMode &&
        !autoCreateMetadata &&
        (
          [
            MatchmakingMode.SAME_SKILL,
            MatchmakingMode.SAME_GENDER,
            MatchmakingMode.OPEN,
            MatchmakingMode.MIXED_DOUBLES,
            MatchmakingMode.UNDEFEATED_CHALLENGE,
          ] as MatchmakingMode[]
        ).includes(editedMode)
      ) {
        const guaranteeError = validateModeGuarantee(
          editedMode,
          teamAPlayers,
          teamBPlayers,
          Number((match.suggestionExplanation as any)?.strengthGap ?? 1),
        );
        if (guaranteeError)
          throw conflict(
            editedMode === MatchmakingMode.UNDEFEATED_CHALLENGE
              ? "UNDEFEATED_CHALLENGE_CONSTRAINT"
              : editedMode === MatchmakingMode.MIXED_DOUBLES
                ? "MIXED_DOUBLES_COMPOSITION"
                : "MODE_CONSTRAINT_VIOLATION",
            guaranteeError,
            { canConvertToManual: true, originalMode: editedMode },
          );
      }
      if (body.swapWithMatchId !== undefined && body.courtId === undefined)
        throw badRequest("A target court is required for a court swap.");
      if (body.swapWithMatchId !== undefined && body.courtId === match.courtId)
        throw badRequest("Choose a different target court for a court swap.");
      let targetCourt: any = null;
      let swappedMatch: any = null;
      let currentCourt: any = null;
      if (
        match.status === MatchStatus.IN_PROGRESS &&
        body.courtId !== undefined &&
        body.courtId !== match.courtId
      ) {
        targetCourt = await tx.court.findFirst({ where: { id: body.courtId, queueMasterId } });
        if (!targetCourt)
          throw conflict("COURT_NOT_AVAILABLE", "The selected court is no longer available.");
        if (targetCourt.status === CourtStatus.AVAILABLE && !targetCourt.currentMatchId) {
          if (body.swapWithMatchId !== undefined)
            throw conflict(
              "COURT_SWAP_STALE",
              "The selected court is no longer occupied. Refresh the live courts and try again.",
            );
          const claimedCourt = await tx.court.updateMany({
            where: {
              id: targetCourt.id,
              queueMasterId,
              status: CourtStatus.AVAILABLE,
              OR: [{ currentMatchId: null }, { currentMatchId: { isSet: false } }],
            },
            data: {
              status: CourtStatus.OCCUPIED,
              currentMatchId: match.id,
              version: { increment: 1 },
            },
          });
          if (claimedCourt.count !== 1)
            throw conflict("COURT_NOT_AVAILABLE", "The selected court is no longer available.");
          if (match.courtId)
            await tx.court.updateMany({
              where: { id: match.courtId, currentMatchId: match.id },
              data: {
                status: CourtStatus.AVAILABLE,
                currentMatchId: null,
                version: { increment: 1 },
              },
            });
        } else {
          if (!body.swapWithMatchId)
            throw conflict(
              "COURT_SWAP_REQUIRED",
              "The selected court is occupied. Confirm a court swap to continue.",
            );
          currentCourt = match.courtId
            ? await tx.court.findFirst({ where: { id: match.courtId, queueMasterId } })
            : null;
          if (
            !currentCourt ||
            currentCourt.status !== CourtStatus.OCCUPIED ||
            currentCourt.currentMatchId !== match.id ||
            targetCourt.status !== CourtStatus.OCCUPIED ||
            targetCourt.currentMatchId !== body.swapWithMatchId
          )
            throw conflict(
              "COURT_SWAP_STALE",
              "The selected court assignments changed. Refresh the live courts and try again.",
            );
          swappedMatch = await tx.match.findFirst({
            where: {
              id: body.swapWithMatchId,
              queueMasterId,
              status: MatchStatus.IN_PROGRESS,
              courtId: targetCourt.id,
            },
          });
          if (!swappedMatch || swappedMatch.id === match.id)
            throw conflict(
              "COURT_SWAP_STALE",
              "The selected court assignments changed. Refresh the live courts and try again.",
            );
          const sourceCourtUpdated = await tx.court.updateMany({
            where: {
              id: currentCourt.id,
              queueMasterId,
              status: CourtStatus.OCCUPIED,
              currentMatchId: match.id,
            },
            data: { currentMatchId: swappedMatch.id, version: { increment: 1 } },
          });
          const targetCourtUpdated = await tx.court.updateMany({
            where: {
              id: targetCourt.id,
              queueMasterId,
              status: CourtStatus.OCCUPIED,
              currentMatchId: swappedMatch.id,
            },
            data: { currentMatchId: match.id, version: { increment: 1 } },
          });
          if (sourceCourtUpdated.count !== 1 || targetCourtUpdated.count !== 1)
            throw conflict(
              "COURT_SWAP_STALE",
              "The selected court assignments changed. Refresh the live courts and try again.",
            );
          const swappedMatchUpdated = await tx.match.updateMany({
            where: {
              id: swappedMatch.id,
              queueMasterId,
              status: MatchStatus.IN_PROGRESS,
              courtId: targetCourt.id,
              version: swappedMatch.version,
            },
            data: {
              courtId: currentCourt.id,
              courtIdSnapshot: currentCourt.id,
              courtNameSnapshot: currentCourt.name,
              version: { increment: 1 },
            },
          });
          if (swappedMatchUpdated.count !== 1)
            throw conflict(
              "COURT_SWAP_STALE",
              "The selected match changed. Refresh the live courts and try again.",
            );
        }
      }
      if (lineupChanged) {
        const priorById = new Map(
          match.participants.map((participant: any) => [
            participant.queuePlayerId,
            participant.priorQueueEnteredAt,
          ]),
        );
        await tx.matchParticipant.deleteMany({ where: { matchId: match.id } });
        await tx.matchParticipant.createMany({
          data: ids.map((queuePlayerId) => ({
            matchId: match.id,
            queuePlayerId,
            team: body.teamA.includes(queuePlayerId) ? TeamSide.A : TeamSide.B,
            teamSlot: body.teamA.includes(queuePlayerId)
              ? body.teamA.indexOf(queuePlayerId) + 1
              : body.teamB.indexOf(queuePlayerId) + 1,
            priorQueueEnteredAt:
              priorById.get(queuePlayerId) ??
              players.find((player: any) => player.id === queuePlayerId)?.queueEnteredAt ??
              null,
          })),
        });
        const affected = [
          ...new Set([
            ...match.participants.map((participant: any) => participant.queuePlayerId),
            ...ids,
          ]),
        ];
        await reconcileQueuePlayers(tx, queueMasterId, affected);
      }
      const previousExplanation =
        match.suggestionExplanation && typeof match.suggestionExplanation === "object"
          ? (match.suggestionExplanation as Record<string, unknown>)
          : null;
      const updatedAdvisory =
        autoCreateMetadata && !body.overrideToManual
          ? null
          : lowSkillLoneFemaleAdvisory(teamAPlayers, teamBPlayers);
      const preservedMode =
        !body.overrideToManual &&
        match.matchmakingMode !== null &&
        match.matchmakingMode !== MatchmakingMode.UNDEFEATED_CHALLENGE
          ? match.matchmakingMode
          : null;
      const preservedGuided = preservedMode === MatchmakingMode.GUIDED;
      const guidedExplanation = preservedGuided
        ? {
            guided: buildGuidedExplanation(
              [...teamAPlayers, ...teamBPlayers].map((player) => ({
                id: player.id,
                skillLevel: player.skillLevel,
              })),
            ),
          }
        : {};
      const courtData = targetCourt
        ? {
            courtId: targetCourt.id,
            courtIdSnapshot: targetCourt.id,
            courtNameSnapshot: targetCourt.name,
          }
        : {};
      const nextSource = matchSourceAfterLineupEdit(match.source, lineupChanged) as MatchSource;
      const generatedSuggestionOrigin =
        match.source === MatchSource.AUTOMATIC ||
        previousExplanation?.generatedOrigin === "SUGGESTION" ||
        typeof previousExplanation?.originalMode === "string";
      const nextExplanation = !lineupChanged
        ? previousExplanation
        : previousExplanation ||
            updatedAdvisory ||
            preservedMode ||
            body.overrideToManual ||
            generatedSuggestionOrigin
          ? {
              ...(previousExplanation ?? {}),
              ...(generatedSuggestionOrigin
                ? {
                    generatedOrigin: "SUGGESTION",
                    originalMode: previousExplanation?.originalMode ?? match.matchmakingMode,
                  }
                : {}),
              ...(lineupChanged && match.source !== MatchSource.MANUAL ? { adjusted: true } : {}),
              ...(body.overrideToManual
                ? {
                    originalMode: match.matchmakingMode,
                    originalAlgorithmVersion: match.algorithmVersion,
                    originalSuggestionKey: match.suggestionKey,
                    ...(generatedSuggestionOrigin ? { generatedOrigin: "SUGGESTION" } : {}),
                    overrideToManual: true,
                    adjusted: true,
                  }
                : {}),
              ...(preservedMode
                ? {
                    algorithmVersion: match.algorithmVersion ?? MATCHMAKING_ALGORITHM,
                    adjusted: true,
                  }
                : {}),
              ...(preservedGuided ? guidedExplanation : {}),
              ...(updatedAdvisory ? { matchupAdvisory: updatedAdvisory } : {}),
            }
          : null;
      await tx.match.update({
        where: { id: match.id, version: expected },
        data: {
          ...courtData,
          source: nextSource,
          matchmakingMode: lineupChanged ? preservedMode : match.matchmakingMode,
          algorithmVersion: lineupChanged
            ? preservedMode
              ? (match.algorithmVersion ?? MATCHMAKING_ALGORITHM)
              : null
            : match.algorithmVersion,
          suggestionKey: lineupChanged ? null : match.suggestionKey,
          suggestionExplanation: nextExplanation as Prisma.InputJsonValue | null,
          version: { increment: 1 },
        },
      });
      if (swappedMatch && currentCourt)
        await audit(tx, request, {
          action: "MATCH_UPDATED",
          entityType: "MATCH",
          entityId: swappedMatch.id,
          reason: "Live match court swapped by Queue Master",
          before: { courtId: swappedMatch.courtId },
          after: { courtId: currentCourt.id, swappedWithMatchId: match.id },
        });
      await tx.queueWorkspace.update({
        where: { queueMasterId },
        data: { matchmakingRevision: { increment: 1 }, version: { increment: 1 } },
      });
      await audit(tx, request, {
        action: "MATCH_UPDATED",
        entityType: "MATCH",
        entityId: match.id,
        reason:
          match.status === MatchStatus.IN_PROGRESS
            ? "Live match edited by Queue Master"
            : "Queued lineup edited by Queue Master",
        before: { participants: match.participants, courtId: match.courtId },
        after: {
          teamA: body.teamA,
          teamB: body.teamB,
          courtId: targetCourt?.id ?? match.courtId,
          swappedWithMatchId: swappedMatch?.id ?? null,
        },
      });
      return match.id;
    });
    responseData(
      response,
      matchView(
        await db.match.findUnique({
          where: { id: updatedId },
          include: { participants: { include: { queuePlayer: true } }, court: true },
        }),
      ),
    );
  }),
);
