import assert from "node:assert/strict";
import test from "node:test";
import { Gender, MatchmakingMode, QueuePlayerStatus, TeamSide } from "@prisma/client";
import { allocateEqualSplit, collectionTotalsByPlayer } from "../../src/lib/fees.js";
import { allowedQueueStatuses, queueActionData } from "../../src/lib/queue-actions.js";
import {
  chooseFrequentParticipant,
  historyDurationSeconds,
  historyMatchView,
  matchProvenance,
  matchSourceAfterLineupEdit,
  playerHistoryStats,
} from "../../src/lib/history.js";
import {
  isGuidedMatchAvailable,
  isProhibitedGeneratedGenderMatch,
  isProhibitedGeneratedNewbieMatch,
  suggestMatch,
  undefeatedChallengePlayers,
  validateBalancedLineup,
  validateGuidedLineup,
  validateMixedDoublesLineup,
  validateMatchmakingConstraints,
  type MatchPlayer,
} from "../../src/lib/matchmaking.js";
import { validateScores } from "../../src/lib/score.js";
import {
  datePartsForInstant,
  inclusiveMinuteCutoff,
  instantForLocalDateTime,
} from "../../src/lib/timezone.js";

const history = { partners: new Map(), opponents: new Map(), quartets: new Map() };
const player = (
  id: string,
  gender: Gender,
  skillWeight: number,
  queueEnteredAt = new Date("2026-01-01T00:00:00Z"),
): MatchPlayer => ({
  id,
  displayName: id,
  gender,
  skillWeight,
  skillLevel: "BEGINNER",
  status: QueuePlayerStatus.WAITING,
  gamesPlayed: 0,
  queueEnteredAt,
  lastMatchEndedAt: null,
  manualPriority: 0,
});
const pairMap = (...pairs: [string, string, number][]) =>
  new Map(pairs.map(([left, right, value]) => [left, new Map([[right, value]])]));

test("race-to-31 scores require a valid winner", () => {
  const result = validateScores([{ teamAScore: 31, teamBScore: 29 }], {
    pointsToWin: 31,
    winBy: 1,
    scoreCap: 31,
    bestOf: 1,
  });
  assert.equal(result[0]?.winnerTeam, TeamSide.A);
  assert.equal(
    validateScores([{ teamAScore: 31, teamBScore: 29 }], {
      pointsToWin: 31,
      winBy: 1,
      scoreCap: null,
      bestOf: 1,
    })[0]?.winnerTeam,
    TeamSide.A,
  );
  assert.throws(() =>
    validateScores([{ teamAScore: 30, teamBScore: 29 }], {
      pointsToWin: 31,
      winBy: 1,
      scoreCap: 31,
      bestOf: 1,
    }),
  );
});

test("score validation rejects ties and caps, and completes best-of-3", () => {
  const settings = { pointsToWin: 31, winBy: 1, scoreCap: 31, bestOf: 3 };
  const result = validateScores(
    [
      { teamAScore: 31, teamBScore: 24 },
      { teamAScore: 25, teamBScore: 31 },
      { teamAScore: 31, teamBScore: 29 },
    ],
    settings,
  );
  assert.equal(result.length, 3);
  assert.equal(result[2]?.winnerTeam, TeamSide.A);
  assert.throws(() =>
    validateScores([{ teamAScore: 31, teamBScore: 31 }], { ...settings, bestOf: 1 }),
  );
  assert.throws(() =>
    validateScores([{ teamAScore: 32, teamBScore: 30 }], { ...settings, bestOf: 1 }),
  );
  assert.throws(() =>
    validateScores([{ teamAScore: 32, teamBScore: 30 }], { ...settings, scoreCap: null }),
  );
});

test("equal split allocates the remainder deterministically", () => {
  assert.deepEqual(
    [...allocateEqualSplit(101, ["b", "a", "c"]).entries()],
    [
      ["a", 34],
      ["b", 34],
      ["c", 33],
    ],
  );
});

test("bulk queue actions preserve first check-in and apply one batch timestamp", () => {
  const changedAt = new Date("2026-02-01T10:00:00Z");
  const inclusiveCutoff = new Date("2026-02-01T10:00:59.999Z");
  assert.deepEqual(allowedQueueStatuses("CHECK_IN"), ["INACTIVE", "CHECKED_OUT"]);
  assert.deepEqual(
    queueActionData(
      { checkedInAt: null, latePenaltyState: null },
      "CHECK_IN",
      changedAt,
      new Date("2026-01-01T09:00:00Z"),
    ),
    {
      status: "WAITING",
      checkedInAt: changedAt,
      checkedOutAt: null,
      queueEnteredAt: changedAt,
      latePenaltyState: "PENDING",
      latePenaltyAppliedAt: changedAt,
    },
  );
  assert.deepEqual(
    queueActionData(
      { checkedInAt: new Date("2026-01-01T08:00:00Z"), latePenaltyState: null },
      "CHECK_IN",
      changedAt,
      new Date("2026-01-01T09:00:00Z"),
    ),
    {
      status: "WAITING",
      checkedInAt: new Date("2026-01-01T08:00:00Z"),
      checkedOutAt: null,
      queueEnteredAt: changedAt,
    },
  );
  assert.deepEqual(
    queueActionData(
      { checkedInAt: null, latePenaltyState: null },
      "CHECK_IN",
      changedAt,
      changedAt,
    ),
    { status: "WAITING", checkedInAt: changedAt, checkedOutAt: null, queueEnteredAt: changedAt },
  );
  assert.deepEqual(
    queueActionData(
      { checkedInAt: null, latePenaltyState: "WAIVED" },
      "CHECK_IN",
      changedAt,
      new Date("2026-01-01T09:00:00Z"),
    ),
    { status: "WAITING", checkedInAt: changedAt, checkedOutAt: null, queueEnteredAt: changedAt },
  );
  assert.equal(
    queueActionData(
      { checkedInAt: null, latePenaltyState: null },
      "CHECK_IN",
      inclusiveCutoff,
      inclusiveCutoff,
    ).latePenaltyState,
    undefined,
  );
  assert.equal(
    queueActionData(
      { checkedInAt: null, latePenaltyState: null },
      "CHECK_IN",
      new Date(inclusiveCutoff.getTime() + 1),
      inclusiveCutoff,
    ).latePenaltyState,
    "PENDING",
  );
  assert.deepEqual(queueActionData({}, "REST", changedAt), {
    status: "RESTING",
    restStartedAt: changedAt,
  });
  assert.deepEqual(queueActionData({}, "CHECK_OUT", changedAt), {
    status: "CHECKED_OUT",
    checkedOutAt: changedAt,
    queueEnteredAt: null,
  });
});

test("late-arrival wall clocks use the account timezone across UTC date boundaries", () => {
  assert.equal(
    datePartsForInstant(new Date("2026-08-14T17:00:00.000Z"), "Asia/Manila"),
    "2026-08-15",
  );
  assert.equal(
    instantForLocalDateTime("2026-08-15T22:00", "Asia/Manila").toISOString(),
    "2026-08-15T14:00:00.000Z",
  );
  assert.equal(
    instantForLocalDateTime("2026-08-15T00:00", "Asia/Manila").toISOString(),
    "2026-08-14T16:00:00.000Z",
  );
  assert.equal(
    inclusiveMinuteCutoff("2026-08-15T22:00", "Asia/Manila").toISOString(),
    "2026-08-15T14:00:59.999Z",
  );
});

test("collection totals group valid methods and ignore non-collections", () => {
  const totals = collectionTotalsByPlayer([
    { queuePlayerId: "alice", kind: "COLLECTION", method: "CASH", amountMinor: 500 },
    { queuePlayerId: "alice", kind: "COLLECTION", method: "EWALLET", amountMinor: 250 },
    { queuePlayerId: "alice", kind: "COLLECTION", method: "OTHER", amountMinor: 100 },
    { queuePlayerId: "alice", kind: "WAIVER", method: null, amountMinor: 999 },
    { queuePlayerId: "bob", kind: "COLLECTION", method: "EWALLET", amountMinor: 700 },
  ]);
  assert.deepEqual(totals.get("alice"), { CASH: 500, EWALLET: 250, OTHER: 100 });
  assert.deepEqual(totals.get("bob"), { CASH: 0, EWALLET: 700, OTHER: 0 });
  assert.equal(totals.has("missing"), false);
});

test("mixed doubles suggestion returns two players per gendered team", () => {
  const result = suggestMatch(
    [
      player("a", Gender.MALE, 2),
      player("b", Gender.MALE, 3),
      player("c", Gender.FEMALE, 2),
      player("d", Gender.FEMALE, 3),
    ],
    MatchmakingMode.MIXED_DOUBLES,
    history,
  );
  assert.ok(result);
  assert.equal(result.teamA.length, 2);
  assert.equal(new Set(result.teamA.map((item) => item.gender)).size, 2);
  assert.equal(new Set(result.teamB.map((item) => item.gender)).size, 2);
});

test("mixed doubles rejects a lone-female group regardless of skill", () => {
  const qualifiedFemale = { ...player("f", Gender.FEMALE, 4), skillLevel: "INTERMEDIATE" };
  assert.equal(
    suggestMatch(
      [
        qualifiedFemale,
        player("m1", Gender.MALE, 1),
        player("m2", Gender.MALE, 2),
        player("m3", Gender.MALE, 3),
      ],
      MatchmakingMode.MIXED_DOUBLES,
      history,
    ),
    null,
  );
  assert.equal(
    suggestMatch(
      [
        { ...qualifiedFemale, skillLevel: "ADVANCED" },
        player("m1", Gender.MALE, 1),
        player("m2", Gender.MALE, 2),
        player("m3", Gender.MALE, 3),
      ],
      MatchmakingMode.MIXED_DOUBLES,
      history,
    ),
    null,
  );
  assert.equal(
    suggestMatch(
      [
        player("u", Gender.FEMALE, 3),
        player("m1", Gender.MALE, 1),
        player("m2", Gender.MALE, 2),
        player("m3", Gender.MALE, 3),
      ],
      MatchmakingMode.MIXED_DOUBLES,
      history,
    ),
    null,
  );
  const standard = suggestMatch(
    [
      { ...player("f1", Gender.FEMALE, 4), skillLevel: "INTERMEDIATE" },
      { ...player("f2", Gender.FEMALE, 4), skillLevel: "INTERMEDIATE" },
      player("m1", Gender.MALE, 1),
      player("m2", Gender.MALE, 2),
      player("m3", Gender.MALE, 3),
    ],
    MatchmakingMode.MIXED_DOUBLES,
    history,
  );
  assert.ok(standard);
  assert.equal(
    [...standard.teamA, ...standard.teamB].filter((item) => item.gender === Gender.FEMALE).length,
    2,
  );
});

test("generated doubles reject a female-only team against a male-only team", () => {
  const female = [player("f1", Gender.FEMALE, 2), player("f2", Gender.FEMALE, 2)];
  const male = [player("m1", Gender.MALE, 2), player("m2", Gender.MALE, 2)];
  assert.equal(isProhibitedGeneratedGenderMatch(female, male), true);
  assert.equal(
    isProhibitedGeneratedGenderMatch([female[0]!, male[0]!], [female[1]!, male[1]!]),
    false,
  );
  assert.equal(validateBalancedLineup(female, male, 0), null);
  const result = suggestMatch([...female, ...male], MatchmakingMode.OPEN, history);
  assert.ok(result);
  assert.equal(isProhibitedGeneratedGenderMatch(result.teamA, result.teamB), false);
});

test("generated matches require Newbies to partner with Beginner or Upper Beginner", () => {
  const make = (
    id: string,
    skillLevel: MatchPlayer["skillLevel"],
    skillWeight: number,
  ): MatchPlayer => ({ ...player(id, Gender.MALE, skillWeight), skillLevel });
  assert.equal(
    suggestMatch(
      [
        make("n1", "NEWBIE", 1),
        make("n2", "NEWBIE", 1),
        make("n3", "NEWBIE", 1),
        make("n4", "NEWBIE", 1),
      ],
      MatchmakingMode.OPEN,
      history,
    ),
    null,
  );
  assert.equal(
    suggestMatch(
      [
        make("n1", "NEWBIE", 1),
        make("n2", "NEWBIE", 1),
        make("n3", "NEWBIE", 1),
        make("n4", "NEWBIE", 1),
      ],
      MatchmakingMode.SAME_SKILL,
      history,
    ),
    null,
  );
  assert.equal(
    suggestMatch(
      [
        make("n1", "NEWBIE", 1),
        make("n2", "NEWBIE", 1),
        make("n3", "NEWBIE", 1),
        make("b1", "BEGINNER", 2),
      ],
      MatchmakingMode.OPEN,
      history,
    ),
    null,
  );
  const valid = suggestMatch(
    [
      make("n1", "NEWBIE", 1),
      make("n2", "NEWBIE", 1),
      make("b1", "BEGINNER", 2),
      make("u1", "UPPER_BEGINNER", 3),
    ],
    MatchmakingMode.OPEN,
    history,
  );
  assert.ok(valid);
  assert.equal(isProhibitedGeneratedNewbieMatch(valid.teamA, valid.teamB), false);
  assert.equal(
    suggestMatch(
      [
        make("n1", "NEWBIE", 1),
        make("i1", "INTERMEDIATE", 4),
        make("i2", "INTERMEDIATE", 4),
        make("i3", "INTERMEDIATE", 4),
      ],
      MatchmakingMode.OPEN,
      history,
    ),
    null,
  );
  const undefeated = ["n1", "n2", "n3", "n4"].map((id) => ({
    ...make(id, "NEWBIE", 1),
    gamesPlayed: 4,
    wins: 4,
  }));
  assert.equal(suggestMatch(undefeated, MatchmakingMode.UNDEFEATED_CHALLENGE, history), null);
});

test("backend matchmaking accepts the Guided learner-guide composition", () => {
  const make = (
    id: string,
    skillLevel: MatchPlayer["skillLevel"],
    skillWeight: number,
  ): MatchPlayer => ({ ...player(id, Gender.MALE, skillWeight), skillLevel });
  const players = [
    make("n1", "NEWBIE", 1),
    make("b1", "BEGINNER", 2),
    make("i1", "INTERMEDIATE", 4),
    make("i2", "INTERMEDIATE", 4),
  ];
  const suggestion = suggestMatch(players, MatchmakingMode.GUIDED, history);
  assert.ok(suggestion);
  assert.equal(validateGuidedLineup(suggestion.teamA, suggestion.teamB), null);
  assert.equal(isGuidedMatchAvailable(players), true);
  assert.equal(
    suggestMatch(
      [
        make("n1", "NEWBIE", 1),
        make("i1", "INTERMEDIATE", 4),
        make("i2", "INTERMEDIATE", 4),
        make("i3", "INTERMEDIATE", 4),
      ],
      MatchmakingMode.GUIDED,
      history,
    ),
    null,
  );
});

test("late penalties are minimized before existing fairness rules", () => {
  const players = ["a", "b", "c", "d", "e"].map((id) => player(id, Gender.MALE, 2));
  players[4]!.latePenaltyState = "PENDING";
  const preferred = suggestMatch(players, MatchmakingMode.OPEN, history);
  assert.ok(preferred);
  assert.equal(
    [...preferred.teamA, ...preferred.teamB].some((item) => item.id === "e"),
    false,
  );
  const required = suggestMatch(
    players.filter((item) => item.id !== "d"),
    MatchmakingMode.OPEN,
    history,
  );
  assert.ok(required);
  assert.equal(
    [...required.teamA, ...required.teamB].some((item) => item.id === "e"),
    true,
  );
});

test("games-played fairness outranks pending late preference", () => {
  const players = ["a", "b", "c", "d"].map((id) => ({
    ...player(id, Gender.MALE, 2),
    gamesPlayed: 1,
  }));
  players.push({ ...player("e", Gender.MALE, 2), gamesPlayed: 0, latePenaltyState: "PENDING" });
  const result = suggestMatch(players, MatchmakingMode.OPEN, history);
  assert.ok(result);
  assert.equal(
    [...result.teamA, ...result.teamB].some((item) => item.id === "e"),
    true,
  );
  assert.equal((result.explanation.fairness as { minimumGames: number }).minimumGames, 0);
});

test("rotation avoids an exact quartet that has already played together", () => {
  const players = ["a", "b", "c", "d", "e"].map((id) => player(id, Gender.MALE, 2));
  const result = suggestMatch(players, MatchmakingMode.OPEN, {
    partners: pairMap(["a", "b", 2]),
    opponents: new Map(),
    quartets: new Map([["a:b:c:d", 3]]),
  });
  assert.ok(result);
  assert.equal(new Set([...result.teamA, ...result.teamB].map((item) => item.id)).has("e"), true);
});

test("fairness includes the lowest-games players and avoids a player more than one game ahead", () => {
  const players = [
    { ...player("a", Gender.MALE, 2), gamesPlayed: 0 },
    { ...player("b", Gender.MALE, 2), gamesPlayed: 0 },
    { ...player("c", Gender.MALE, 2), gamesPlayed: 0 },
    { ...player("d", Gender.MALE, 2), gamesPlayed: 1 },
    { ...player("e", Gender.MALE, 2), gamesPlayed: 1 },
    { ...player("f", Gender.MALE, 2), gamesPlayed: 1 },
    { ...player("g", Gender.MALE, 2), gamesPlayed: 1 },
    { ...player("h", Gender.MALE, 2), gamesPlayed: 3 },
    { ...player("i", Gender.MALE, 2), gamesPlayed: 3 },
  ];
  const result = suggestMatch(players, MatchmakingMode.OPEN, history);
  assert.ok(result);
  assert.deepEqual([...result.teamA, ...result.teamB].map((item) => item.id).sort(), [
    "a",
    "b",
    "c",
    "d",
  ]);
});

test("recent partner repeats outrank older all-time repeats", () => {
  const players = ["a", "b", "c", "d"].map((id) => player(id, Gender.MALE, 2));
  const result = suggestMatch(players, MatchmakingMode.OPEN, {
    partners: pairMap(["a", "b", 1], ["a", "c", 5], ["b", "d", 5], ["a", "d", 5], ["b", "c", 5]),
    opponents: new Map(),
    quartets: new Map(),
    recentPartners: pairMap(["a", "b", 1]),
    recentOpponents: new Map(),
  });
  assert.ok(result);
  assert.equal(
    result.teamA.some((item) => item.id === "a") && result.teamA.some((item) => item.id === "b"),
    false,
  );
  assert.equal(
    result.teamB.some((item) => item.id === "a") && result.teamB.some((item) => item.id === "b"),
    false,
  );
});

test("handicap mode requires an exact team strength difference", () => {
  const result = suggestMatch(
    [
      player("a", Gender.MALE, 2),
      player("b", Gender.MALE, 2),
      player("c", Gender.MALE, 2),
      player("d", Gender.MALE, 3),
    ],
    MatchmakingMode.BALANCED,
    history,
  );
  assert.ok(result);
  assert.equal(result.difference, 1);
  assert.ok(
    Math.max(...[...result.teamA, ...result.teamB].map((item) => item.skillWeight)) -
      Math.min(...[...result.teamA, ...result.teamB].map((item) => item.skillWeight)) <=
      1,
  );

  const boundary = suggestMatch(
    [
      player("a", Gender.MALE, 2),
      player("b", Gender.MALE, 2),
      player("c", Gender.MALE, 2),
      player("d", Gender.MALE, 3),
    ],
    MatchmakingMode.BALANCED,
    history,
  );
  assert.ok(boundary);
  assert.equal(boundary.difference, 1);
});

test("handicap +2/+3 variants and rest boundary are enforced", () => {
  assert.equal(
    suggestMatch(
      [
        player("a", Gender.MALE, 1),
        player("b", Gender.MALE, 1),
        player("c", Gender.MALE, 3),
        player("d", Gender.MALE, 3),
      ],
      MatchmakingMode.BALANCED,
      history,
    ),
    null,
  );
  assert.equal(
    suggestMatch(
      [
        player("a", Gender.MALE, 1),
        player("b", Gender.MALE, 1),
        player("c", Gender.MALE, 3),
        player("d", Gender.MALE, 3),
      ],
      MatchmakingMode.BALANCED,
      history,
      [],
      { strengthGap: 2 },
    ),
    null,
  );
  assert.ok(
    suggestMatch(
      [
        player("a", Gender.MALE, 1),
        player("b", Gender.MALE, 1),
        player("c", Gender.MALE, 1),
        player("d", Gender.MALE, 3),
      ],
      MatchmakingMode.BALANCED,
      history,
      [],
      { strengthGap: 2 },
    ),
  );
  assert.equal(
    suggestMatch(
      [
        player("a", Gender.MALE, 1),
        player("b", Gender.MALE, 1),
        player("c", Gender.MALE, 3),
        player("d", Gender.MALE, 3),
      ],
      MatchmakingMode.BALANCED,
      history,
      [],
      { strengthGap: 3 },
    ),
    null,
  );
  assert.ok(
    suggestMatch(
      [
        player("a", Gender.MALE, 1),
        player("b", Gender.MALE, 1),
        player("c", Gender.MALE, 1),
        player("d", Gender.MALE, 4),
      ],
      MatchmakingMode.BALANCED,
      history,
      [],
      { strengthGap: 3 },
    ),
  );
  const rested = ["a", "b", "c", "d"].map((id) => player(id, Gender.MALE, 2));
  rested[0]!.lastMatchEndedAt = new Date("2026-01-01T09:30:00Z");
  assert.equal(
    suggestMatch(rested, MatchmakingMode.OPEN, history, [], {
      minimumRestMinutes: 30,
      now: new Date("2026-01-01T09:29:59Z"),
    }),
    null,
  );
  assert.ok(
    suggestMatch(rested, MatchmakingMode.OPEN, history, [], {
      minimumRestMinutes: 30,
      now: new Date("2026-01-01T10:00:00Z"),
    }),
  );
});

test("handicap lineups keep the exact team total before partner rotation", () => {
  const recentPartners = new Map<string, Map<string, number>>([
    ["a", new Map([["d", 1]])],
    ["b", new Map([["c", 1]])],
  ]);
  const result = suggestMatch(
    [
      player("a", Gender.MALE, 1),
      player("b", Gender.MALE, 2),
      player("c", Gender.MALE, 2),
      player("d", Gender.MALE, 3),
    ],
    MatchmakingMode.BALANCED,
    { partners: new Map(), opponents: new Map(), quartets: new Map(), recentPartners },
    [],
    { strengthGap: 2 },
  );
  assert.ok(result);
  assert.equal(result.difference, 2);
});

test("balanced suggestions prioritize players skipped by the previous lineup", () => {
  const players = ["a", "b", "c", "d", "e", "f"].map((id, index) =>
    player(id, Gender.MALE, index < 3 ? 1 : 2),
  );
  const first = suggestMatch(players, MatchmakingMode.BALANCED, history);
  assert.ok(first);
  const firstIds = new Set([...first.teamA, ...first.teamB].map((item) => item.id));
  const skippedIds = players.filter((item) => !firstIds.has(item.id)).map((item) => item.id);

  const next = suggestMatch(players, MatchmakingMode.BALANCED, history, [first.key]);
  assert.ok(next);
  const nextIds = new Set([...next.teamA, ...next.teamB].map((item) => item.id));
  assert.equal(
    skippedIds.every((id) => nextIds.has(id)),
    true,
  );
  assert.equal(
    (next.explanation.fairness as { previouslySkippedCount: number }).previouslySkippedCount,
    skippedIds.length,
  );
});

test("pending late penalties disable skipped-player priority for balanced suggestions", () => {
  const players = ["a", "b", "c", "d", "e", "f"].map((id, index) =>
    player(id, Gender.MALE, index < 3 ? 1 : 2),
  );
  players[5]!.latePenaltyState = "PENDING";
  const result = suggestMatch(players, MatchmakingMode.BALANCED, history, ["a,b|c,d"]);
  assert.ok(result);
  assert.deepEqual([...result.teamA, ...result.teamB].map((item) => item.id).sort(), [
    "a",
    "b",
    "c",
    "d",
  ]);
  assert.equal(
    (result.explanation.fairness as { previouslySkippedCount: number }).previouslySkippedCount,
    0,
  );
});

test("balanced mode rejects distant player levels even when team totals can tie", () => {
  assert.equal(
    suggestMatch(
      [
        player("a", Gender.MALE, 1),
        player("b", Gender.MALE, 1),
        player("c", Gender.MALE, 3),
        player("d", Gender.MALE, 3),
      ],
      MatchmakingMode.BALANCED,
      history,
    ),
    null,
  );
  assert.equal(
    suggestMatch(
      [
        player("a", Gender.MALE, 1),
        player("b", Gender.MALE, 1),
        player("c", Gender.MALE, 5),
        player("d", Gender.MALE, 5),
      ],
      MatchmakingMode.BALANCED,
      history,
    ),
    null,
  );
  assert.ok(
    suggestMatch(
      [
        player("a", Gender.MALE, 1),
        player("b", Gender.MALE, 1),
        player("c", Gender.MALE, 3),
        player("d", Gender.MALE, 3),
      ],
      MatchmakingMode.OPEN,
      history,
    ),
  );
});

test("balanced eligibility is evaluated before late penalties and exclusions", () => {
  const players = [
    player("a", Gender.MALE, 1),
    player("b", Gender.MALE, 1),
    player("c", Gender.MALE, 1),
    player("d", Gender.MALE, 4),
    player("e", Gender.MALE, 2),
  ];
  players[4]!.latePenaltyState = "PENDING";
  const result = suggestMatch(players, MatchmakingMode.BALANCED, history);
  assert.ok(result);
  assert.equal(
    [...result.teamA, ...result.teamB].some((item) => item.id === "e"),
    true,
  );
  assert.equal(result.difference, 1);
  assert.equal(
    suggestMatch(
      [
        player("a", Gender.MALE, 2),
        player("b", Gender.MALE, 2),
        player("c", Gender.MALE, 3),
        player("d", Gender.MALE, 3),
      ],
      MatchmakingMode.BALANCED,
      history,
      ["a,c|b,d", "a,d|b,c"],
    ),
    null,
  );
});

test("same-skill mode balances mixed skill levels and cycles through alternatives", () => {
  const make = (
    id: string,
    skillLevel: MatchPlayer["skillLevel"],
    skillWeight: number,
  ): MatchPlayer => ({ ...player(id, Gender.MALE, skillWeight), skillLevel });

  const newbieBeginnerPlayers = [
    make("newbie-1", "NEWBIE", 1),
    make("beginner-1", "BEGINNER", 2),
    make("newbie-2", "NEWBIE", 1),
    make("beginner-2", "BEGINNER", 2),
  ];
  const newbieBeginner = suggestMatch(newbieBeginnerPlayers, MatchmakingMode.SAME_SKILL, history);
  assert.ok(newbieBeginner);
  assert.equal(newbieBeginner.teamATotal, 3);
  assert.equal(newbieBeginner.teamBTotal, 3);
  assert.deepEqual(
    newbieBeginner.teamA.map((item) => item.skillLevel).sort(),
    newbieBeginner.teamB.map((item) => item.skillLevel).sort(),
  );
  assert.equal(
    validateMatchmakingConstraints(
      MatchmakingMode.SAME_SKILL,
      newbieBeginner.teamA,
      newbieBeginner.teamB,
    ).valid,
    true,
  );

  const advancedPlayers = [
    make("intermediate", "INTERMEDIATE", 4),
    make("advanced", "ADVANCED", 6),
    make("upper-intermediate-1", "UPPER_INTERMEDIATE", 5),
    make("upper-intermediate-2", "UPPER_INTERMEDIATE", 5),
  ];
  const advanced = suggestMatch(advancedPlayers, MatchmakingMode.SAME_SKILL, history);
  assert.ok(advanced);
  assert.equal(advanced.teamATotal, 10);
  assert.equal(advanced.teamBTotal, 10);
  const advancedProfiles = [
    advanced.teamA
      .map((item) => item.skillWeight)
      .sort((a, b) => a - b)
      .join("+"),
    advanced.teamB
      .map((item) => item.skillWeight)
      .sort((a, b) => a - b)
      .join("+"),
  ].sort();
  assert.deepEqual(advancedProfiles, ["4+6", "5+5"]);
  assert.equal(
    validateMatchmakingConstraints(MatchmakingMode.SAME_SKILL, advanced.teamA, advanced.teamB)
      .valid,
    true,
  );

  const differentMixPlayers = [
    make("beginner", "BEGINNER", 2),
    make("advanced-different", "ADVANCED", 6),
    make("upper-beginner", "UPPER_BEGINNER", 3),
    make("upper-intermediate", "UPPER_INTERMEDIATE", 5),
  ];
  const differentMix = suggestMatch(differentMixPlayers, MatchmakingMode.SAME_SKILL, history);
  assert.ok(differentMix);
  assert.equal(differentMix.teamATotal, 8);
  assert.equal(differentMix.teamBTotal, 8);

  const unequalPlayers = [
    make("unequal-1", "BEGINNER", 2),
    make("unequal-2", "BEGINNER", 2),
    make("unequal-3", "BEGINNER", 2),
    make("unequal-4", "UPPER_BEGINNER", 3),
  ];
  assert.equal(suggestMatch(unequalPlayers, MatchmakingMode.SAME_SKILL, history), null);

  const sameSkillPlayers = ["a", "b", "c", "d"].map((id) => make(id, "BEGINNER", 2));
  const first = suggestMatch(sameSkillPlayers, MatchmakingMode.SAME_SKILL, history);
  assert.ok(first);
  const next = suggestMatch(sameSkillPlayers, MatchmakingMode.SAME_SKILL, history, [first.key]);
  assert.ok(next);
  assert.notEqual(next.key, first.key);
});

test("history formatting uses the current score revision and calculates duration", () => {
  const startedAt = new Date("2026-01-01T00:00:00Z");
  const completedAt = new Date("2026-01-01T00:02:31Z");
  const result = historyMatchView({
    id: "match-1",
    queueMasterId: "account-1",
    source: "MANUAL",
    currentRevisionId: "revision-2",
    startedAt,
    completedAt,
    participants: [
      {
        queuePlayerId: "a",
        team: "A",
        teamSlot: 1,
        queuePlayer: {
          playerId: "player-a",
          displayNameSnapshot: "Alice",
          genderSnapshot: Gender.FEMALE,
          skillLevelSnapshot: "BEGINNER",
        },
      },
      {
        queuePlayerId: "b",
        team: "B",
        teamSlot: 1,
        queuePlayer: {
          playerId: "player-b",
          displayNameSnapshot: "Bob",
          genderSnapshot: Gender.MALE,
          skillLevelSnapshot: "INTERMEDIATE",
        },
      },
    ],
    scoreRevisions: [
      {
        id: "revision-1",
        revisionNumber: 1,
        winnerTeam: "A",
        games: [{ gameNumber: 1, teamAScore: 31, teamBScore: 20, winnerTeam: "A" }],
      },
      {
        id: "revision-2",
        revisionNumber: 2,
        winnerTeam: "B",
        games: [{ gameNumber: 1, teamAScore: 25, teamBScore: 31, winnerTeam: "B" }],
      },
    ],
    winnerTeam: "B",
    court: { id: "court-1", name: "Court 1" },
  });
  assert.equal(result.format, "SINGLES");
  assert.equal(result.durationSeconds, 151);
  assert.equal(result.winnerTeam, "B");
  assert.equal(result.score?.revisionNumber, 2);
  assert.equal(result.score?.games[0]?.teamBScore, 31);
  assert.equal(result.provenance.kind, "MANUAL");
  assert.equal(result.provenance.label, "Manual");
  assert.equal(historyDurationSeconds({ startedAt, completedAt: null }), null);
});

test("history provenance distinguishes adjusted generated suggestions", () => {
  const retained = matchProvenance(
    {
      source: "MANUAL_ADJUSTED",
      matchmakingMode: "OPEN",
      suggestionExplanation: { generatedOrigin: "SUGGESTION", originalMode: "OPEN" },
    },
    "Open",
  );
  assert.deepEqual(retained, {
    kind: "ADJUSTED_SUGGESTION",
    label: "Open · Adjusted",
    description: "Started as a Open suggestion. The lineup was edited and still meets Open rules.",
    originalMode: "OPEN",
    guaranteesRetained: true,
  });
  const converted = matchProvenance(
    {
      source: "MANUAL_ADJUSTED",
      matchmakingMode: null,
      suggestionExplanation: { generatedOrigin: "SUGGESTION", originalMode: "BALANCED" },
    },
    null,
  );
  assert.equal(converted.kind, "ADJUSTED_SUGGESTION");
  assert.equal(converted.label, "Adjusted suggestion");
  assert.equal(converted.guaranteesRetained, false);
  assert.match(converted.description, /original mode guarantees no longer apply/);
});

test("history provenance safely labels old adjusted records without suggestion metadata", () => {
  const result = matchProvenance(
    { source: "MANUAL_ADJUSTED", matchmakingMode: null, suggestionExplanation: null },
    null,
  );
  assert.equal(result.kind, "LEGACY_ADJUSTED");
  assert.equal(result.label, "Adjusted lineup");
});

test("lineup edits preserve manual origin and classify generated origin as adjusted", () => {
  assert.equal(matchSourceAfterLineupEdit("MANUAL", true), "MANUAL");
  assert.equal(matchSourceAfterLineupEdit("AUTOMATIC", true), "MANUAL_ADJUSTED");
  assert.equal(matchSourceAfterLineupEdit("MANUAL_ADJUSTED", true), "MANUAL_ADJUSTED");
  assert.equal(matchSourceAfterLineupEdit("AUTOMATIC", false), "AUTOMATIC");
});

test("history formatting preserves a deleted court snapshot", () => {
  const result = historyMatchView({
    id: "match-deleted-court",
    source: "MANUAL",
    court: null,
    courtIdSnapshot: "court-old",
    courtNameSnapshot: "Court North",
    startedAt: new Date("2026-01-01T00:00:00Z"),
    completedAt: new Date("2026-01-01T00:02:00Z"),
    participants: [],
    scoreRevisions: [],
  });
  assert.deepEqual(result.court, { id: "court-old", name: "Court North" });
});

test("history frequent-player ties resolve by display name", () => {
  const result = chooseFrequentParticipant(
    new Map([
      ["b", { queuePlayerId: "b", displayName: "Zoe", count: 2 }],
      ["a", { queuePlayerId: "a", displayName: "Amy", count: 2 }],
    ]),
  );
  assert.equal(result?.displayName, "Amy");
});

test("player history stats average valid durations and count partners and opponents", () => {
  const participant = (queuePlayerId: string, displayName: string, team: "A" | "B") => ({
    queuePlayerId,
    team,
    queuePlayer: { displayNameSnapshot: displayName },
  });
  const result = playerHistoryStats(
    [
      {
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:01:00.000Z",
        participants: [
          participant("p1", "Player", "A"),
          participant("p2", "Zoe", "A"),
          participant("p3", "Amy", "B"),
        ],
      },
      {
        startedAt: "2026-01-01T01:00:00.000Z",
        completedAt: "2026-01-01T01:03:00.000Z",
        participants: [
          participant("p1", "Player", "B"),
          participant("p2", "Zoe", "A"),
          participant("p3", "Amy", "B"),
        ],
      },
      {
        startedAt: null,
        completedAt: "2026-01-01T02:03:00.000Z",
        participants: [participant("p2", "Zoe", "A"), participant("p4", "Bea", "B")],
      },
    ],
    "p1",
  );
  assert.equal(result.averageDurationSeconds, 120);
  assert.deepEqual(result.mostPlayedPartner, { queuePlayerId: "p3", displayName: "Amy", count: 1 });
  assert.deepEqual(result.mostPlayedOpponent, {
    queuePlayerId: "p3",
    displayName: "Amy",
    count: 1,
  });
});

test("undefeated challenge qualification uses the wins-first top-three order", () => {
  const players = ["a", "b", "c", "d"].map((id, index) => ({
    ...player(id, Gender.MALE, 2),
    gamesPlayed: index === 0 ? 3 : 5,
    wins: index === 2 ? 4 : index === 0 ? 3 : 5,
    losses: index === 2 ? 1 : 0,
  }));
  assert.deepEqual(
    undefeatedChallengePlayers(players).map(({ player: value }) => value.id),
    ["b", "d"],
  );
  const suggestion = suggestMatch(
    players.map((value) => ({
      ...value,
      gamesPlayed: value.id === "a" ? 5 : value.gamesPlayed,
      wins: value.id === "a" ? 5 : value.wins,
    })),
    MatchmakingMode.UNDEFEATED_CHALLENGE,
    history,
  );
  assert.ok(suggestion);
});

test("undefeated challenge applies ordered +1, +2, then equal fallback", () => {
  const make = (id: string, skillWeight: number): MatchPlayer => ({
    ...player(id, Gender.MALE, skillWeight),
    skillLevel:
      skillWeight === 2 ? "BEGINNER" : skillWeight === 3 ? "UPPER_BEGINNER" : "INTERMEDIATE",
    gamesPlayed: id === "q" ? 5 : 0,
    wins: id === "q" ? 5 : 0,
    losses: 0,
  });
  const advantage = (result: NonNullable<ReturnType<typeof suggestMatch>>) => {
    const qualifierId = (result.explanation.challenge as { selectedPlayerIds: string[] })
      .selectedPlayerIds[0];
    const qualifierTeam = result.teamA.some((value) => value.id === qualifierId)
      ? result.teamA
      : result.teamB;
    const opponentTeam = qualifierTeam === result.teamA ? result.teamB : result.teamA;
    return (
      opponentTeam.reduce((sum, value) => sum + value.skillWeight, 0) -
      qualifierTeam.reduce((sum, value) => sum + value.skillWeight, 0)
    );
  };
  const plusOne = suggestMatch(
    [make("q", 2), make("p1", 2), make("p2", 3), make("p3", 4)],
    MatchmakingMode.UNDEFEATED_CHALLENGE,
    history,
  );
  assert.ok(plusOne);
  assert.equal(advantage(plusOne), 1);
  const plusTwo = suggestMatch(
    [make("q", 2), make("p1", 2), make("p2", 3), make("p3", 5)],
    MatchmakingMode.UNDEFEATED_CHALLENGE,
    history,
  );
  assert.ok(plusTwo);
  assert.equal(advantage(plusTwo), 2);
  const equal = suggestMatch(
    [make("q", 2), make("p1", 2), make("p2", 2), make("p3", 2)],
    MatchmakingMode.UNDEFEATED_CHALLENGE,
    history,
  );
  assert.ok(equal);
  assert.equal(advantage(equal), 0);
});

test("challenge keeps a five-win qualifier when a Synergy partner has more games", () => {
  const make = (id: string, gamesPlayed: number, wins: number): MatchPlayer => ({
    ...player(id, Gender.MALE, 2),
    gamesPlayed,
    wins,
    losses: 0,
  });
  const result = suggestMatch(
    [make("q", 5, 5), { ...make("partner", 6, 5), losses: 1 }, make("s1", 0, 0), make("s2", 0, 0)],
    MatchmakingMode.UNDEFEATED_CHALLENGE,
    history,
    [],
    { synergyTeams: [{ id: "q-pair", queuePlayerIds: ["q", "partner"] }] },
  );
  assert.ok(result);
  const challenge = result.explanation.challenge as {
    selectedPlayerIds: string[];
    qualifyingPlayers: Array<{ id: string; gamesPlayed: number }>;
  };
  assert.equal(challenge.selectedPlayerIds.includes("q"), true);
  assert.equal(
    challenge.qualifyingPlayers.some((value) => value.id === "q" && value.gamesPlayed === 5),
    true,
  );
});
