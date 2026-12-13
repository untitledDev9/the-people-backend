import { Participant } from "../../models/Participant.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import { PublishingJob } from "../../models/PublishingJob.js";
import { loadPublishingSettings } from "../../models/PublishingSettings.js";
import { env } from "../../config/env.js";
import { formatName } from "../../utils/formatName.js";
import { listAccounts, readyPlatforms } from "../social/accounts.js";
import { blocking, platformsBehind, type StepRules } from "./scheduler.js";
import { aiConfigured, bulkStatus } from "./ai.js";
import { missingCounts, waitingForConnection } from "./catchup.js";
import { PLATFORMS, type Platform, type PostStatus } from "../social/types.js";

const OPEN: PostStatus[] = ["pending", "queued", "processing", "publishing", "failed", "requires_reconnection", "needs_review"];
const WAITING: PostStatus[] = ["pending", "queued", "processing", "publishing"];
const PROBLEM: PostStatus[] = ["failed", "requires_reconnection", "needs_review"];

/** When each waiting queue job is expected to go, given the order and the interval. */
async function estimates() {
  const settings = await loadPublishingSettings();
  const out = new Map<string, Date>();
  if (settings.paused) return out;
  const gap = settings.intervalMinutes * 60_000;
  let slot = Math.max(Date.now(), (settings.lastReleaseAt?.getTime() ?? 0) + gap);
  const queue = await PublishingJob.find({ releasedAt: null, removedAt: null, paused: false, blockedReason: "", mode: "queue" })
    .sort({ queuedAt: 1, _id: 1 })
    .select("notBefore")
    .lean();
  for (const job of queue) {
    const at = Math.max(slot, job.notBefore?.getTime() ?? 0);
    out.set(String(job._id), new Date(at));
    slot = at + gap;
  }
  return out;
}

/** What the dashboard shows while a post is on its way: how much has been uploaded, or what the platform is doing. */
function progressOf(post: { status: string; state?: unknown }) {
  if (!["queued", "processing", "publishing"].includes(post.status)) return null;
  const s = (post.state ?? {}) as { offset?: number; total?: number; videoId?: string; containerId?: string };
  if (s.videoId || s.containerId) return { stage: "processing" as const, percent: null, bytesDone: null, bytesTotal: null };
  if (s.total) {
    const done = Math.min(s.offset ?? 0, s.total);
    return { stage: "uploading" as const, percent: Math.floor((done / s.total) * 100), bytesDone: done, bytesTotal: s.total };
  }
  return null;
}

/** Whether all connected platforms are at the same video, and which ones are catching up. */
async function stepStatus(settings: StepRules) {
  const behind = await platformsBehind([...(await readyPlatforms())]);
  const holding = blocking(behind, settings);
  return {
    enabled: settings.keepInStep,
    maxBehind: settings.maxBehind,
    /** True while new videos are waiting for a platform to catch up. */
    holding: holding.length > 0,
    behind: Object.entries(behind).map(([platform, numbers]) => ({
      platform: platform as Platform,
      count: numbers!.length,
      numbers: numbers!.slice(0, 12),
      holdsQueue: holding.includes(platform as Platform),
    })),
  };
}

async function toViews(jobs: any[]) {
  const [posts, people, when] = await Promise.all([
    PlatformPost.find({ job: { $in: jobs.map((j) => j._id) } }).lean(),
    Participant.find({ _id: { $in: jobs.map((j) => j.participant) } }).select("portrait createdAt").lean(),
    estimates(),
  ]);
  return jobs.map((job) => {
    const person = people.find((p) => String(p._id) === String(job.participant));
    return {
      id: String(job._id),
      number: job.participantNumber as number,
      name: job.participantName as string,
      videoUrl: job.videoUrl as string,
      portraitUrl: ((person?.portrait as { url?: string } | null)?.url ?? null) as string | null,
      uploadedAt: (person?.createdAt ?? job.createdAt) as Date,
      mode: job.mode as string,
      releasedAt: job.releasedAt as Date | null,
      scheduledFor: (job.mode === "scheduled" ? job.scheduledFor : (when.get(String(job._id)) ?? null)) as Date | null,
      paused: job.paused as boolean,
      removed: Boolean(job.removedAt),
      note: job.blockedReason as string,
      research: (job.research ?? null) as { at: Date; summary: string; changed: string[]; compared: number; error: string } | null,
      posts: posts
        .filter((p) => String(p.job) === String(job._id))
        .sort((a, b) => PLATFORMS.indexOf(a.platform) - PLATFORMS.indexOf(b.platform))
        .map((p) => ({
          id: String(p._id),
          platform: p.platform,
          status: p.status,
          caption: p.caption,
          captionSource: (p.captionSource ?? "template") as string,
          progress: progressOf(p),
          stats: p.stats ? { views: p.stats.views ?? null, likes: p.stats.likes ?? null, comments: p.stats.comments ?? null } : null,
          url: p.url,
          publishedAt: p.publishedAt,
          nextAttemptAt: p.nextAttemptAt,
          error: p.lastError,
        })),
    };
  });
}

export type JobFilter = "queue" | "history";

export async function listJobs(view: JobFilter, page: number, limit: number) {
  const ids = await PlatformPost.distinct("job", {
    status: { $in: view === "queue" ? OPEN : ["published", "failed", "needs_review"] },
  });
  const filter = { _id: { $in: ids }, ...(view === "queue" ? { removedAt: null } : {}) };
  const light = await PublishingJob.find(filter).select("releasedAt mode scheduledFor queuedAt updatedAt").lean();

  if (view === "history") {
    light.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  } else {
    // In progress first, then scheduled by time, then the queue in order.
    const rank = (j: (typeof light)[number]) => (j.releasedAt ? 0 : j.mode === "scheduled" ? 1 : 2);
    const time = (j: (typeof light)[number]) =>
      (j.releasedAt ?? (j.mode === "scheduled" ? j.scheduledFor : j.queuedAt))?.getTime() ?? 0;
    light.sort((a, b) => rank(a) - rank(b) || time(a) - time(b));
  }

  const wanted = light.slice((page - 1) * limit, page * limit).map((j) => String(j._id));
  const docs = await PublishingJob.find({ _id: { $in: wanted } }).lean();
  docs.sort((a, b) => wanted.indexOf(String(a._id)) - wanted.indexOf(String(b._id)));
  return {
    items: await toViews(docs),
    page,
    limit,
    total: light.length,
    totalPages: Math.max(1, Math.ceil(light.length / limit)),
  };
}

/** Participants whose current video is not in the queue and has never been sent. */
export async function listUnqueued(page: number, limit: number) {
  const jobs = await PublishingJob.find({ removedAt: null }).select("videoPublicId").lean();
  const filter = {
    "video.publicId": { $exists: true, $nin: jobs.map((j) => j.videoPublicId) },
  };
  const [people, total] = await Promise.all([
    Participant.find(filter)
      .sort({ participantNumber: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Participant.countDocuments(filter),
  ]);
  return {
    items: people.map((p) => ({
      id: String(p._id),
      number: p.participantNumber,
      name: formatName(p.displayName),
      videoUrl: (p.video as { url: string }).url,
      eligible: Boolean(p.isPublished && p.consentConfirmed),
    })),
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function publishingOverview() {
  const [totalVideos, waiting, published, problems, accounts, settings, queue] = await Promise.all([
    Participant.countDocuments({ "video.publicId": { $exists: true } }),
    PlatformPost.distinct("job", { status: { $in: WAITING } }),
    PlatformPost.distinct("job", { status: "published" }),
    PlatformPost.countDocuments({ status: { $in: PROBLEM } }),
    listAccounts(),
    loadPublishingSettings(),
    listJobs("queue", 1, 48),
  ]);
  const next = queue.items
    .filter((j) => !j.releasedAt && j.scheduledFor && !j.paused)
    .sort((a, b) => a.scheduledFor!.getTime() - b.scheduledFor!.getTime())[0];
  return {
    totalVideos,
    waiting: waiting.length,
    published: published.length,
    failed: problems,
    accounts,
    paused: settings.paused,
    inStep: await stepStatus(settings),
    /** Earlier videos each connected platform does not have a post for yet. */
    catchUp: await missingCounts(),
    /** Posts waiting for a platform that is not connected. */
    waitingForConnection: await waitingForConnection(),
    intervalMinutes: settings.intervalMinutes,
    workerEnabled: env.publishWorkerEnabled,
    ai: { configured: aiConfigured(), enabled: settings.aiEnabled, bulk: bulkStatus() },
    next: next ?? null,
  };
}
