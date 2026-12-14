import { Participant } from "../../models/Participant.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import { PublishingJob } from "../../models/PublishingJob.js";
import { PublishingSettings, loadPublishingSettings } from "../../models/PublishingSettings.js";
import { readyPlatforms } from "../social/accounts.js";
import type { Platform } from "../social/types.js";
import { captionFor } from "./captions.js";
import { varsOf } from "./jobs.js";

/**
 * Videos that were queued before a platform was added have no post for it. This finds them, and gives each
 * one a post, oldest first, spaced out so a newly connected platform catches up gently instead of all at once.
 */

/** Jobs with no post (not even a cancelled one, which means "chosen not to") for the platform, whose person may still be posted. */
async function missingFor(platform: Platform) {
  const [jobs, have] = await Promise.all([
    PublishingJob.find({ removedAt: null }).sort({ participantNumber: 1 }).lean(),
    PlatformPost.distinct("job", { platform }),
  ]);
  const skip = new Set(have.map(String));
  const candidates = jobs.filter((j) => !skip.has(String(j._id)));
  if (!candidates.length) return [];
  // Only people who may still be posted. A video that can never go out must not hold the queue back.
  const people = await Participant.find({
    _id: { $in: candidates.map((j) => j.participant) },
    isPublished: true,
    consentConfirmed: true,
  }).lean();
  const byId = new Map(people.map((p) => [String(p._id), p]));
  return candidates.flatMap((job) => {
    const participant = byId.get(String(job.participant));
    const sameVideo = (participant?.video as { publicId?: string } | null)?.publicId === job.videoPublicId;
    return participant && sameVideo ? [{ job, participant }] : [];
  });
}

/** How many earlier videos each connected platform does not have yet. */
export async function missingCounts(): Promise<Partial<Record<Platform, number>>> {
  const out: Partial<Record<Platform, number>> = {};
  for (const platform of await readyPlatforms()) {
    const count = (await missingFor(platform)).length;
    if (count) out[platform] = count;
  }
  return out;
}

/**
 * Adds the platform to every earlier video that lacks it. Videos already sent elsewhere go out one every
 * `everyMinutes`, oldest first. Videos still waiting in the queue simply gain the platform.
 */
export async function catchUp(platform: Platform, everyMinutes?: number) {
  const settings = await loadPublishingSettings();
  const gap = Math.max(5, everyMinutes ?? settings.intervalMinutes) * 60_000;
  // From now on new videos include it too.
  await PublishingSettings.updateOne({ key: "main" }, { $addToSet: { defaultPlatforms: platform } });

  const start = Date.now();
  let slot = 0;
  let added = 0;
  for (const { job, participant } of await missingFor(platform)) {
    const released = Boolean(job.releasedAt);
    try {
      await PlatformPost.create({
        job: job._id,
        participant: job.participant,
        videoPublicId: job.videoPublicId,
        platform,
        status: released ? "queued" : "pending",
        nextAttemptAt: new Date(released ? start + slot++ * gap : start),
        caption: captionFor(platform, settings.captionTemplates![platform], varsOf(participant)),
      });
      added++;
    } catch (err) {
      // Another request created it first: the unique index keeps one post per platform.
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  return { added, spreadOverMinutes: Math.round((Math.max(slot - 1, 0) * gap) / 60_000) };
}

/** Posts stuck waiting for a platform that is not connected, per platform. */
export async function waitingForConnection(): Promise<Partial<Record<Platform, number>>> {
  const ready = await readyPlatforms();
  const rows = await PlatformPost.aggregate<{ _id: Platform; n: number }>([
    { $match: { status: "requires_reconnection" } },
    { $group: { _id: "$platform", n: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.filter((r) => !ready.has(r._id)).map((r) => [r._id, r.n]));
}

/**
 * Stops sending to a platform: every post for it that has not gone out is taken off, and new videos no longer
 * include it. Posts already published stay up. The posts are deleted, not cancelled, so that "add earlier
 * videos" can send them later if the platform is wanted again.
 */
export async function skipPlatform(platform: Platform) {
  const filter: Record<string, unknown> = { platform, status: { $in: ["pending", "queued", "requires_reconnection", "failed"] } };
  const result = await PlatformPost.deleteMany(filter);
  await PublishingSettings.updateOne({ key: "main" }, { $pull: { defaultPlatforms: platform } });
  return { removed: result.deletedCount };
}
