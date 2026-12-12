import { randomUUID } from "node:crypto";
import { PublishingJob } from "../../models/PublishingJob.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import { markAccountBroken, usableAccount } from "../social/accounts.js";
import { getPublisher } from "../social/registry.js";
import { PLATFORM_LABELS, PublishError, type Platform, type PostStatus } from "../social/types.js";
import { captionProblem } from "./captions.js";
import { blockReason } from "./jobs.js";

const LOCK_MS = 15 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_PROCESSING_MS = 2 * 60 * 60_000;
const BACKOFF_MINUTES = [1, 5, 15, 60];

/** Posts per rolling 24 hours that each platform accepts. X is limited by credits instead. */
export const DAILY_LIMIT: Partial<Record<Platform, number>> = { instagram: 50, facebook: 30, youtube: 100, threads: 200 };

type Post = NonNullable<Awaited<ReturnType<typeof claim>>>;

/** Takes one due post and locks it. */
async function claim(now: Date) {
  return PlatformPost.findOneAndUpdate(
    {
      status: { $in: ["queued", "processing", "publishing"] },
      nextAttemptAt: { $lte: now },
      $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }],
    },
    { lockId: randomUUID(), lockedUntil: new Date(now.getTime() + LOCK_MS) },
    { sort: { nextAttemptAt: 1 }, returnDocument: "after" },
  );
}

/**
 * Writes the outcome and lets go of the post. Does nothing when we no longer own it, which happens
 * when an admin cancelled or changed it while we were working.
 */
async function finish(post: Post, status: PostStatus, set: Record<string, unknown> = {}, message?: string) {
  const result = await PlatformPost.updateOne(
    { _id: post._id, lockId: post.lockId },
    {
      status,
      lockId: null,
      lockedUntil: null,
      ...set,
      ...(message ? { $push: { log: { $each: [{ at: new Date(), message: message.slice(0, 500) }], $slice: -20 } } } : {}),
    },
  );
  return result.matchedCount > 0;
}

const fail = (post: Post, status: PostStatus, error: string) =>
  finish(post, status, { lastError: error.slice(0, 500) }, error);

const later = (post: Post, status: PostStatus, ms: number, set: Record<string, unknown> = {}, message?: string) =>
  finish(post, status, { nextAttemptAt: new Date(Date.now() + ms), ...set }, message);

async function handleError(post: Post, err: unknown, whilePublishing: boolean) {
  const platform = post.platform as Platform;
  const message = err instanceof Error ? err.message : String(err);

  if (err instanceof PublishError) {
    if (err.kind === "auth") {
      await markAccountBroken(platform, "invalid", message);
      return fail(post, "requires_reconnection", message);
    }
    if (err.kind === "permanent") return fail(post, "failed", message);
    if (err.kind === "rate_limit") {
      return later(post, "queued", err.retryAfterMs ?? 30 * 60_000, { lastError: message }, message);
    }
  } else if (whilePublishing) {
    // The request may have reached the platform. Retrying could post the video twice.
    return fail(
      post,
      "needs_review",
      `${PLATFORM_LABELS[platform]} did not confirm the post. Check the account before retrying. (${message})`,
    );
  }

  const attempts = post.attempts + 1;
  if (attempts >= MAX_ATTEMPTS) {
    return finish(post, "failed", { attempts, lastError: message.slice(0, 500) }, message);
  }
  const wait = BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length) - 1]! * 60_000;
  return later(post, "queued", wait, { attempts, lastError: message.slice(0, 500) }, message);
}

/**
 * Videos go public in the order they were released, even when an earlier one is slower to finish
 * processing on the platform. A post waits while an earlier released video is still on its way to the
 * same platform. Paused and removed videos do not hold anything up.
 */
async function waitsForEarlier(post: Post, job: { _id: unknown; releasedAt?: Date | null; participantNumber?: number }) {
  if (!job.releasedAt) return false;
  const since = new Date(job.releasedAt.getTime() - 12 * 60 * 60_000);
  const earlier = await PublishingJob.find({
    _id: { $ne: job._id },
    removedAt: null,
    paused: false,
    releasedAt: { $gte: since, $lte: job.releasedAt },
    $or: [
      { releasedAt: { $lt: job.releasedAt } },
      { releasedAt: job.releasedAt, participantNumber: { $lt: job.participantNumber ?? 0 } },
    ],
  })
    .select("_id")
    .lean();
  if (!earlier.length) return false;
  return Boolean(
    await PlatformPost.exists({
      platform: post.platform,
      job: { $in: earlier.map((j) => j._id) },
      status: { $in: ["queued", "processing", "publishing"] },
    }),
  );
}

async function handlePost(post: Post) {
  const platform = post.platform as Platform;
  const label = PLATFORM_LABELS[platform];

  // A post still marked "publishing" means the server stopped in the middle of sending it.
  if (post.status === "publishing") {
    return fail(post, "needs_review", `The server restarted while posting to ${label}. Check the account before retrying.`);
  }

  const job = await PublishingJob.findById(post.job);
  if (!job || job.removedAt) return finish(post, "cancelled");
  if (job.paused) return later(post, post.status as PostStatus, 60_000);

  const blocked = await blockReason(job.participant, job.videoPublicId);
  if (blocked) {
    // Back to waiting. The queue releases it again if the profile becomes eligible.
    await PublishingJob.updateOne({ _id: job._id }, { releasedAt: null, mode: "queue", blockedReason: blocked });
    return finish(post, "pending", {}, blocked);
  }

  const problem = captionProblem(platform, post.caption);
  if (problem) return fail(post, "failed", problem);

  let whilePublishing = false;
  try {
    const publisher = getPublisher(platform);
    const account = await usableAccount(platform);
    if (!publisher || !account) {
      return fail(post, "requires_reconnection", `${label} is not connected.`);
    }

    const limit = DAILY_LIMIT[platform];
    if (limit) {
      const since = new Date(Date.now() - 24 * 60 * 60_000);
      const sent = await PlatformPost.countDocuments({ platform, publishedAt: { $gte: since } });
      if (sent >= limit) {
        return later(post, "queued", 30 * 60_000, { lastError: `${label} daily limit reached. It will go out later.` });
      }
    }

    const ctx = {
      ...account,
      postId: String(post._id),
      caption: post.caption,
      videoUrl: job.videoUrl,
      videoPublicId: job.videoPublicId,
      state: (post.state ?? {}) as Record<string, unknown>,
    };
    const startedAt = post.processingSince ?? new Date();
    const prepared = await publisher.prepare(ctx);

    if (!prepared.ready) {
      if (Date.now() - startedAt.getTime() > MAX_PROCESSING_MS) {
        return fail(post, "failed", `${label} did not finish processing the video within two hours.`);
      }
      return later(post, "processing", prepared.retryInMs, { state: prepared.state, processingSince: startedAt });
    }

    // Keep the order: an earlier video that is still on its way goes public first.
    if (Date.now() - startedAt.getTime() < MAX_PROCESSING_MS && (await waitsForEarlier(post, job))) {
      return later(post, "processing", 30_000, { state: prepared.state, processingSince: startedAt }); // same pace as the platform checks, so the earlier video is looked at first
    }

    // Record that we are about to post BEFORE posting. If this fails, someone changed the post.
    const stillOurs = await PlatformPost.updateOne(
      { _id: post._id, lockId: post.lockId },
      { status: "publishing", state: prepared.state },
    );
    if (!stillOurs.matchedCount) return;

    whilePublishing = true;
    const { externalId, url } = await publisher.publish({ ...ctx, state: prepared.state });
    await finish(post, "published", { externalId, url: url ?? "", publishedAt: new Date(), lastError: "" }, "Published");
  } catch (err) {
    await handleError(post, err, whilePublishing);
  }
}

export async function processDue(now = new Date(), max = 10) {
  for (let i = 0; i < max; i++) {
    const post = await claim(now);
    if (!post) return;
    await handlePost(post);
  }
}
