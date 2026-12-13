import { Participant } from "../../models/Participant.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import { usableAccount } from "../social/accounts.js";
import { getPublisher } from "../social/registry.js";
import { PLATFORMS, type Platform } from "../social/types.js";
import { formatName } from "../../utils/formatName.js";

const HOUR = 60 * 60_000;
/** A post is looked at again after this long. New posts change fast, so it is not too long. */
const STALE_MS = 6 * HOUR;
/** Numbers settle in the first day, and stop mattering after a month. */
const MIN_AGE_MS = HOUR;
const MAX_AGE_MS = 30 * 24 * HOUR;

/** Reads views, likes and comments for recently published posts. Read-only, and never affects publishing. */
export async function refreshStats(now = new Date()) {
  for (const platform of PLATFORMS) {
    const publisher = getPublisher(platform);
    if (!publisher?.stats) continue;
    const posts = await PlatformPost.find({
      platform,
      status: "published",
      externalId: { $ne: "" },
      publishedAt: { $lte: new Date(now.getTime() - MIN_AGE_MS), $gte: new Date(now.getTime() - MAX_AGE_MS) },
      $or: [{ stats: null }, { "stats.fetchedAt": { $lt: new Date(now.getTime() - STALE_MS) } }],
    })
      .select("_id externalId")
      .limit(100)
      .lean();
    if (!posts.length) continue;
    try {
      const account = await usableAccount(platform);
      if (!account) continue;
      const found = await publisher.stats(account.accessToken, posts.map((p) => p.externalId));
      await Promise.all(
        posts.map((p) => {
          const s = found[p.externalId];
          // A post the platform did not return (deleted, or private) is left as it was.
          return s ? PlatformPost.updateOne({ _id: p._id }, { stats: { ...s, fetchedAt: now } }) : null;
        }),
      );
    } catch (err) {
      console.error(`Reading ${platform} statistics failed:`, err instanceof Error ? err.message : err);
    }
  }
}

/* ---------- What the AI is shown ---------- */

export interface PastResult {
  caption: string;
  /** The hashtags it used, listed on their own so they are easy to compare. */
  hashtags: string[];
  views?: number;
  likes?: number;
  comments?: number;
  daysOnline: number;
  /** The hour of the day (UTC) it went out, to spot good times to post. */
  hourUtc: number;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Earlier captions with their results, so the AI can see what worked. The people in them are blanked out:
 * the AI is only ever told about the person it is writing for.
 */
export async function pastResults(platforms: Platform[], now = new Date(), limit = 8): Promise<Partial<Record<Platform, PastResult[]>>> {
  const out: Partial<Record<Platform, PastResult[]>> = {};
  for (const platform of platforms) {
    const posts = await PlatformPost.find({
      platform,
      status: "published",
      // Give a post a day to gather views before judging it.
      publishedAt: { $lte: new Date(now.getTime() - 24 * HOUR) },
      "stats.fetchedAt": { $ne: null },
    })
      .sort({ publishedAt: -1 })
      .limit(limit)
      .lean();
    // One result alone cannot be compared with anything.
    if (posts.length < 2) continue;

    const people = await Participant.find({ _id: { $in: posts.map((p) => p.participant) } })
      .select("displayName participantNumber location")
      .lean();
    out[platform] = posts.map((post) => {
      const who = people.find((x) => String(x._id) === String(post.participant));
      let caption = post.caption;
      if (who) {
        const name = formatName(who.displayName);
        caption = caption.replace(new RegExp(escape(name), "gi"), "{name}");
        caption = caption.replace(new RegExp("#0*" + who.participantNumber + "\\b", "g"), "#{number}");
        if (who.location) caption = caption.replace(new RegExp(escape(who.location), "gi"), "{location}");
      }
      const s = post.stats!;
      return {
        caption: caption.slice(0, 400),
        hashtags: [...new Set(caption.match(/#[\p{L}\p{N}_]+/gu) ?? [])].filter((tag) => tag !== "#{number}"),
        ...(s.views != null ? { views: s.views } : {}),
        ...(s.likes != null ? { likes: s.likes } : {}),
        ...(s.comments != null ? { comments: s.comments } : {}),
        daysOnline: Math.floor((now.getTime() - post.publishedAt!.getTime()) / (24 * HOUR)),
        hourUtc: post.publishedAt!.getUTCHours(),
      };
    });
  }
  return out;
}
