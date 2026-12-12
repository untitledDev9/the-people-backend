import type { Types } from "mongoose";
import type { Platform } from "../social/types.js";
import { PublishingJob } from "../../models/PublishingJob.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import { PublishingSettings, loadPublishingSettings } from "../../models/PublishingSettings.js";
import { readyPlatforms } from "../social/accounts.js";
import { blockReason } from "./jobs.js";

/** Posts of videos that already went out that a connected platform has still not published. */
const IN_FLIGHT = ["pending", "queued", "processing", "publishing"];

/**
 * Which connected platforms are behind, and on which videos. A platform is behind while a video that was already
 * released is still on its way to it (for example Instagram, just connected, catching up on videos YouTube has).
 */
export async function platformsBehind(ready: Platform[]): Promise<Partial<Record<Platform, number[]>>> {
  if (!ready.length) return {};
  const released = await PublishingJob.find({ releasedAt: { $ne: null }, removedAt: null }).select("_id participantNumber").lean();
  if (!released.length) return {};
  const filter: Record<string, unknown> = { job: { $in: released.map((j) => j._id) }, platform: { $in: ready }, status: { $in: IN_FLIGHT } };
  const posts = (await PlatformPost.find(filter).select("job platform").lean()) as unknown as { job: unknown; platform: string }[];
  const number = new Map(released.map((j) => [String(j._id), j.participantNumber as number]));
  const behind: Partial<Record<Platform, number[]>> = {};
  for (const p of posts) (behind[p.platform as Platform] ??= []).push(number.get(String(p.job))!);
  for (const list of Object.values(behind)) list.sort((a, b) => a - b);
  return behind;
}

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

/** The settings that decide whether a platform that is behind holds the queue back. */
export interface StepRules {
  keepInStep: boolean;
  maxBehind: number;
  stepIgnore: Platform[];
}

/** The platforms that are far enough behind to hold new videos back, with how many videos each still owes. */
export function blocking(behind: Partial<Record<Platform, number[]>>, rules: StepRules): Platform[] {
  if (!rules.keepInStep) return [];
  return (Object.keys(behind) as Platform[]).filter((p) => !rules.stepIgnore.includes(p) && behind[p]!.length > rules.maxBehind);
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
  // Keep every connected platform at the same video: nothing new starts while one is still catching up.
  if (blocking(await platformsBehind(ready), settings).length) return;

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
