import { prisma } from "../src/lib/db.js";

const database = prisma as any;

try {
  const pending = await database.queueWorkspace.findMany({
    where: {
      endedAt: null,
      OR: [{ lastQueueActivityAt: null }, { lastQueueActivityAt: { isSet: false } }],
    },
    select: { queueMasterId: true, startedAt: true },
  });
  const rolloutAt = new Date();
  for (const workspace of pending) {
    const [queuePlayers, courts, matches, publication] = await Promise.all([
      database.queuePlayer.count({ where: { queueMasterId: workspace.queueMasterId } }),
      database.court.count({ where: { queueMasterId: workspace.queueMasterId } }),
      database.match.count({ where: { queueMasterId: workspace.queueMasterId } }),
      database.publicRankingPublication.findFirst({
        where: {
          queueMasterId: workspace.queueMasterId,
          sessionStartedAt: workspace.startedAt,
          finalizedAt: null,
          revokedAt: null,
        },
        select: { id: true },
      }),
    ]);
    if (queuePlayers || courts || matches || publication)
      await database.queueWorkspace.updateMany({
        where: {
          queueMasterId: workspace.queueMasterId,
          startedAt: workspace.startedAt,
          endedAt: null,
          OR: [{ lastQueueActivityAt: null }, { lastQueueActivityAt: { isSet: false } }],
        },
        data: { lastQueueActivityAt: rolloutAt },
      });
  }
  console.log(`Initialized idle-session activity for ${pending.length} open workspaces.`);
} finally {
  await prisma.$disconnect();
}
