import { PlatformPost } from "../../models/PlatformPost.js";
import { PublishingJob } from "../../models/PublishingJob.js";
import type { Platform } from "../social/types.js";

export type ActivityKind = "published" | "failed" | "reconnect" | "review";

export interface ActivityItem {
  /** Stable per event, so the browser never shows the same one twice. */
  id: string;
  kind: ActivityKind;
  platform: Platform;
  number: number;
  name: string;
  url: string;
  at: Date;
  message: string;
}

const PROBLEM_KIND: Record<string, ActivityKind> = {
  failed: "failed",
  requires_reconnection: "reconnect",
  needs_review: "review",
};

/** The first thing the browser asks, and later it passes back the `now` it was given. */
const MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const LIMIT = 30;

/**
 * Videos that went live, and posts that need attention, since a moment in time.
 * The caller keeps the returned `now` and sends it next time, so nothing is missed or repeated
 * even if the browser's clock is wrong.
 */
export async function recentActivity(sinceRaw: Date | null) {
  const now = new Date();
  if (!sinceRaw) return { now, items: [] as ActivityItem[] };
  const since = new Date(Math.max(sinceRaw.getTime(), now.getTime() - MAX_LOOKBACK_MS));

  const filter: Record<string, unknown> = {
    $or: [
      { status: "published", publishedAt: { $gt: since, $lte: now } },
      { status: { $in: Object.keys(PROBLEM_KIND) }, updatedAt: { $gt: since, $lte: now } },
    ],
  };
  const posts = await PlatformPost.find(filter).sort({ updatedAt: -1 }).limit(LIMIT).lean();

  const jobs = await PublishingJob.find({ _id: { $in: posts.map((p) => p.job) } })
    .select("participantNumber participantName")
    .lean();
  const byJob = new Map(jobs.map((j) => [String(j._id), j]));

  const items = posts.map((p): ActivityItem => {
    const job = byJob.get(String(p.job));
    const published = p.status === "published";
    const at = (published ? p.publishedAt : null) ?? (p as { updatedAt?: Date }).updatedAt ?? now;
    return {
      id: `${p._id}:${p.status}:${at.getTime()}`,
      kind: published ? "published" : (PROBLEM_KIND[p.status] ?? "failed"),
      platform: p.platform as Platform,
      number: job?.participantNumber ?? 0,
      name: job?.participantName ?? "",
      url: published ? p.url : "",
      at,
      message: published ? "" : p.lastError,
    };
  });
  items.sort((a, b) => a.at.getTime() - b.at.getTime());
  return { now, items };
}
