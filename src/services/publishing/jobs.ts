import { PublishingJob } from "../../models/PublishingJob.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import { Participant } from "../../models/Participant.js";
import { loadPublishingSettings } from "../../models/PublishingSettings.js";
import { AppError } from "../../utils/AppError.js";
import { formatName } from "../../utils/formatName.js";
import { aiConfigured, applyAiCaptions } from "./ai.js";
import { captionFor, captionProblem } from "./captions.js";
import { isParked } from "../social/parked.js";
import { PLATFORMS, type Platform, type PostStatus } from "../social/types.js";

/** Posts an admin action or a cancellation may still change. Never "publishing" or "published". */
const CHANGEABLE: PostStatus[] = ["pending", "queued", "processing", "failed", "requires_reconnection"];

/** Clearing the lock means a worker that is busy with the post can no longer write to it. */
const unlocked = { lockId: null, lockedUntil: null };
const fresh = { ...unlocked, attempts: 0, state: {}, lastError: "", processingSince: null };

export const varsOf = (p: any) => ({
  number: p.participantNumber as number,
  name: formatName(p.displayName),
  location: p.location as string,
  event: p.eventName as string,
});

async function findJob(id: string) {
  const job = await PublishingJob.findById(id);
  if (!job) throw new AppError(404, "Publishing job not found");
  return job;
}

export async function cancelPosts(filter: Record<string, unknown>) {
  await PlatformPost.updateMany({ ...filter, status: { $in: CHANGEABLE } }, { status: "cancelled", ...unlocked });
}

export interface EnqueueOptions {
  mode?: "queue" | "scheduled" | "now";
  scheduledFor?: Date | null;
  platforms?: Platform[];
}

/**
 * Creates the job for a participant's current video, or brings a removed one back. Calling it twice
 * is harmless, and platforms that already have the video are never added again.
 */
export async function enqueue(participantId: string, opts: EnqueueOptions = {}) {
  const participant = await Participant.findById(participantId).lean();
  if (!participant?.video) throw new AppError(400, "That participant has no video");
  const video = participant.video as { url: string; publicId: string };
  const settings = await loadPublishingSettings();
  const platforms = opts.platforms?.length ? opts.platforms : (settings.defaultPlatforms as Platform[]);

  const key = { participant: participant._id, videoPublicId: video.publicId };
  let job = await PublishingJob.findOne(key);
  const revived = Boolean(job?.removedAt);
  if (!job) {
    try {
      job = await PublishingJob.create({
        ...key,
        participantNumber: participant.participantNumber,
        participantName: formatName(participant.displayName),
        videoUrl: video.url,
        notBefore: new Date(Date.now() + settings.holdMinutes * 60_000),
      });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      job = (await PublishingJob.findOne(key))!; // another request created it first
    }
  }
  if (revived) {
    job.set({ removedAt: null, releasedAt: null, paused: false, queuedAt: new Date(), mode: "queue", scheduledFor: null });
    await job.save();
    await PlatformPost.updateMany({ job: job._id, status: "cancelled" }, { status: "pending", ...fresh });
  }

  for (const platform of platforms) {
    await PlatformPost.updateOne(
      { ...key, platform },
      {
        $setOnInsert: {
          job: job._id,
          status: job.releasedAt ? "queued" : "pending",
          caption: captionFor(platform, settings.captionTemplates![platform], varsOf(participant)),
        },
      },
      { upsert: true },
    );
  }

  // Captions start as the template, then the AI rewrites them when it is switched on. If it fails, the
  // template captions are used as they are.
  if (aiConfigured()) {
    const writing = applyAiCaptions(String(job._id)).catch((err) =>
      console.error("AI captions failed, the templates are used:", err instanceof Error ? err.message : err),
    );
    if (opts.mode === "now") await writing; // going out immediately, so wait for it
  }

  if (opts.mode === "now") await publishNow(String(job._id));
  else if (opts.mode === "scheduled") await schedule(String(job._id), opts.scheduledFor!);
  return String(job._id);
}

/* ---------- Admin actions ---------- */

async function assertEligible(participantId: unknown, videoPublicId: string) {
  const reason = await blockReason(participantId, videoPublicId);
  if (reason) throw new AppError(400, reason);
}

/** Why a video must not go out, or "" when it may. Consent is checked every time. */
export async function blockReason(participantId: unknown, videoPublicId: string): Promise<string> {
  const p = await Participant.findById(participantId as string).lean();
  if (!p) return "The participant was deleted.";
  if (!p.consentConfirmed) return "Consent is not confirmed.";
  if (!p.isPublished) return "The profile is not published on the website.";
  if ((p.video as { publicId?: string } | null)?.publicId !== videoPublicId) return "The participant's video has changed.";
  return "";
}

export async function publishNow(jobId: string) {
  const job = await findJob(jobId);
  if (job.removedAt) throw new AppError(409, "Add this video to the queue first");
  await assertEligible(job.participant, job.videoPublicId);
  const now = new Date();
  job.set({ mode: "now", scheduledFor: null, releasedAt: now, paused: false, blockedReason: "" });
  await job.save();
  await PlatformPost.updateMany(
    { job: job._id, status: { $in: ["pending", "queued"] } },
    { status: "queued", nextAttemptAt: now, ...unlocked },
  );
}

/** Puts a job back to waiting, either for its turn in the queue or for a date. */
async function hold(jobId: string, set: Record<string, unknown>) {
  const job = await findJob(jobId);
  if (job.removedAt) {
    await enqueue(String(job.participant));
  }
  await PublishingJob.updateOne({ _id: job._id }, { releasedAt: null, paused: false, blockedReason: "", ...set });
  await PlatformPost.updateMany(
    { job: job._id, status: { $in: ["queued", "processing"] } },
    { status: "pending", ...unlocked },
  );
}

export const addToQueue = (jobId: string) =>
  hold(jobId, { mode: "queue", scheduledFor: null, queuedAt: new Date(), notBefore: new Date() });

export async function schedule(jobId: string, scheduledFor: Date) {
  if (!scheduledFor || scheduledFor.getTime() <= Date.now()) throw new AppError(400, "Choose a time in the future");
  await hold(jobId, { mode: "scheduled", scheduledFor });
}

export async function setPaused(jobId: string, paused: boolean) {
  const job = await findJob(jobId);
  job.paused = paused;
  await job.save();
}

export async function removeFromQueue(jobId: string) {
  const job = await findJob(jobId);
  job.set({ removedAt: new Date(), releasedAt: null, blockedReason: "" });
  await job.save();
  await cancelPosts({ job: job._id });
}

export async function updateJob(jobId: string, input: { captions?: Partial<Record<Platform, string>>; platforms?: Platform[] }) {
  const job = await findJob(jobId);
  if (job.removedAt) throw new AppError(409, "Add this video to the queue first");
  const posts = await PlatformPost.find({ job: job._id });

  // Check every caption before changing anything.
  for (const platform of PLATFORMS) {
    const caption = input.captions?.[platform];
    const wanted = input.platforms ? input.platforms.includes(platform) : true;
    const problem = caption !== undefined && wanted ? captionProblem(platform, caption) : null;
    if (problem) throw new AppError(400, problem);
  }

  if (input.platforms) {
    const participant = await Participant.findById(job.participant).lean();
    const settings = await loadPublishingSettings();
    const status = job.releasedAt ? "queued" : "pending";
    for (const platform of PLATFORMS) {
      const post = posts.find((p) => p.platform === platform);
      if (input.platforms.includes(platform) && !isParked(platform)) {
        if (!post && participant) {
          await PlatformPost.create({
            job: job._id,
            participant: job.participant,
            videoPublicId: job.videoPublicId,
            platform,
            status,
            caption: captionFor(platform, settings.captionTemplates![platform], varsOf(participant)),
          });
        } else if (post?.status === "cancelled") {
          await PlatformPost.updateOne({ _id: post._id }, { status, nextAttemptAt: new Date(), ...fresh });
        }
      } else if (post) {
        await cancelPosts({ _id: post._id });
      }
    }
  }

  for (const [platform, caption] of Object.entries(input.captions ?? {})) {
    // A post that is going out or already out keeps the caption it was sent with.
    await PlatformPost.updateOne(
      { job: job._id, platform: platform as Platform, status: { $nin: ["publishing", "published", "needs_review"] } },
      { caption: caption!.trim(), captionEdited: true, captionSource: "manual", state: {}, ...unlocked },
    );
  }
}

/** Retries one platform only; the others are not touched. */
export async function retryPost(postId: string) {
  const post = await PlatformPost.findById(postId);
  if (!post) throw new AppError(404, "Post not found");
  if (!["failed", "requires_reconnection", "needs_review"].includes(post.status)) {
    throw new AppError(409, "Only a failed post can be retried");
  }
  const job = await findJob(String(post.job));
  if (job.removedAt) throw new AppError(409, "Add this video to the queue first");
  await assertEligible(job.participant, job.videoPublicId);
  await PlatformPost.updateOne({ _id: post._id }, { status: "queued", nextAttemptAt: new Date(), ...fresh });
  await PublishingJob.updateOne({ _id: job._id }, { releasedAt: job.releasedAt ?? new Date(), paused: false });
}

/**
 * Posts a published video again, for when it was deleted from the platform. The admin must confirm, because
 * if the old post is still there it will be posted twice.
 */
export async function repostPost(postId: string) {
  const post = await PlatformPost.findById(postId);
  if (!post) throw new AppError(404, "Post not found");
  if (post.status !== "published") throw new AppError(409, "Only a published post can be posted again");
  const job = await findJob(String(post.job));
  if (job.removedAt) throw new AppError(409, "Add this video to the queue first");
  await assertEligible(job.participant, job.videoPublicId);

  const now = new Date();
  const result = await PlatformPost.updateOne(
    { _id: post._id, status: "published" },
    {
      status: "queued",
      nextAttemptAt: now,
      externalId: "",
      url: "",
      publishedAt: null,
      ...fresh,
      $push: {
        log: {
          $each: [{ at: now, message: `Posted again at the admin's request. Previous post: ${post.url || post.externalId || "none"}` }],
          $slice: -20,
        },
      },
    },
  );
  if (!result.matchedCount) throw new AppError(409, "That post changed. Refresh and try again.");
  // Released now, so it goes out after anything released earlier.
  await PublishingJob.updateOne({ _id: job._id }, { releasedAt: now, paused: false });
}

/** For "needs review": the admin checked the platform and found the post there. */
export async function markPublished(postId: string, url: string) {
  const result = await PlatformPost.updateOne(
    { _id: postId, status: "needs_review" },
    { status: "published", url, publishedAt: new Date(), lastError: "", ...unlocked },
  );
  if (!result.matchedCount) throw new AppError(409, "Only a post that needs review can be marked as published");
}
