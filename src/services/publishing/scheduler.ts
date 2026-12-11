import type { Types } from "mongoose";
import type { Platform } from "../social/types.js";
import { PublishingJob } from "../../models/PublishingJob.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import { PublishingSettings, loadPublishingSettings } from "../../models/PublishingSettings.js";
import { readyPlatforms } from "../social/accounts.js";
import { blockReason } from "./jobs.js";

/** True when this job may be handed to the worker now. Records why not when it is blocked. */
async function releasable(job: any, ready: Platform[]) {
  const waiting = await PlatformPost.exists({ job: job._id, status: "pending", platform: { $in: ready } });
  if (!waiting) return false;
  const reason = await blockReason(job.participant, job.videoPublicId);
  if (reason !== job.blockedReason) await PublishingJob.updateOne({ _id: job._id }, { blockedReason: reason });
  return !reason;
}

async function release(jobId: Types.ObjectId, now: Date) {
  const result = await PublishingJob.updateOne(
    { _id: jobId, releasedAt: null, removedAt: null, paused: false },
    { releasedAt: now },
  );
  if (result.modifiedCount) {
    await PlatformPost.updateMany({ job: jobId, status: "pending" }, { status: "queued", nextAttemptAt: now });
  }
}

/**
 * Hands due jobs to the worker: every scheduled job whose time has come, and at most ONE queued job
 * per interval. Nothing is released while no selected platform is connected, so videos simply wait.
 */
export async function releaseDue(now = new Date()) {
  const settings = await loadPublishingSettings();
  if (settings.paused) return;
  const ready = [...(await readyPlatforms())];
  if (!ready.length) return;

  const waiting = { releasedAt: null, removedAt: null, paused: false };

  for (const job of await PublishingJob.find({ ...waiting, mode: "scheduled", scheduledFor: { $lte: now } })) {
    if (await releasable(job, ready)) await release(job._id, now);
  }

  const cutoff = new Date(now.getTime() - settings.intervalMinutes * 60_000);
  if (settings.lastReleaseAt && settings.lastReleaseAt > cutoff) return;

  const queue = PublishingJob.find({ ...waiting, mode: "queue", notBefore: { $lte: now } })
    .sort({ queuedAt: 1, _id: 1 })
    .cursor();
  for await (const job of queue) {
    if (!(await releasable(job, ready))) continue;
    // Only one server process can win the slot for this interval.
    const won = await PublishingSettings.updateOne(
      { key: "main", $or: [{ lastReleaseAt: null }, { lastReleaseAt: { $lte: cutoff } }] },
      { lastReleaseAt: now },
    );
    if (won.modifiedCount) await release(job._id, now);
    break;
  }
}
