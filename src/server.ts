import { createApp, sweepIdleQueueSessions } from "./app.js";
import { config } from "./lib/config.js";
import { prisma } from "./lib/db.js";
import { IDLE_QUEUE_SWEEP_INTERVAL_MS } from "./lib/idle-session-expiry.js";

const app = createApp();
const server = app.listen(config.port, () => {
  console.log(`Badminton Queue API listening on ${config.port}`);
});

let idleSweepRunning = false;
const idleSweepTimer = setInterval(() => {
  if (idleSweepRunning || !config.autoEndIdleSessions) return;
  idleSweepRunning = true;
  void sweepIdleQueueSessions()
    .then((count) => {
      if (count) console.log(`Automatically ended ${count} idle queue session(s).`);
    })
    .catch((error) => console.error("Idle queue sweep failed.", error))
    .finally(() => {
      idleSweepRunning = false;
    });
}, IDLE_QUEUE_SWEEP_INTERVAL_MS);

const shutdown = async (signal: string) => {
  console.log(`${signal} received; shutting down.`);
  clearInterval(idleSweepTimer);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
