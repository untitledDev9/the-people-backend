import { env } from "../../config/env.js";
import "../social/index.js"; // registers the platform integrations
import { releaseDue } from "./scheduler.js";
import { refreshStats } from "./stats.js";
import { processDue } from "./worker.js";

const EVERY_MS = 30_000;
const STATS_EVERY_MS = 30 * 60_000;
let running = false;
let lastStats = 0;

/** One round of work. All state is in MongoDB, so a restart just carries on where it stopped. */
export async function tick() {
  if (!env.publishWorkerEnabled || running) return;
  running = true;
  try {
    await releaseDue();
    await processDue();
    // Reading numbers must never get in the way of posting, so it comes last and has its own pace.
    if (Date.now() - lastStats > STATS_EVERY_MS) {
      lastStats = Date.now();
      await refreshStats().catch((err) => console.error("Statistics refresh failed:", err));
    }
  } catch (err) {
    console.error("Publishing worker error:", err);
  } finally {
    running = false;
  }
}

export function startPublishingWorker() {
  if (!env.publishWorkerEnabled) {
    console.warn("Publishing worker is OFF (set PUBLISH_WORKER_ENABLED=true to run it outside production).");
    return;
  }
  void tick();
  setInterval(() => void tick(), EVERY_MS);
}
