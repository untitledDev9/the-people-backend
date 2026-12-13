import { PlatformPost } from "../../models/PlatformPost.js";
import { PublishingJob } from "../../models/PublishingJob.js";
import { PublishingSettings, loadPublishingSettings, type Playbook } from "../../models/PublishingSettings.js";
import { readyPlatforms, usableAccount } from "../social/accounts.js";
import { PLATFORMS, type Platform } from "../social/types.js";
import { AiError, aiConfigured, chat, personOf, writeCaptions } from "./ai.js";
import { blocking, platformsBehind } from "./scheduler.js";
import { pastResults } from "./stats.js";

/**
 * Shortly before a video goes out, the AI studies how earlier videos did and what is working for similar
 * videos elsewhere, then rewrites the captions that nobody wrote by hand. What it learns is kept as a playbook.
 * It only ever changes captions. Nothing here can stop a video from being posted.
 */

const HOUR = 60 * 60_000;
const PLAYBOOK_MAX_AGE = 6 * HOUR;
const OUTSIDE_MAX_AGE = 12 * HOUR;
const RESEARCH_TIMEOUT_MS = 150_000;
const API = "https://www.googleapis.com/youtube/v3";

/** Short videos from the last three months about meeting people, which did well. Public data only. */
const SEARCH_QUERY = "meeting strangers street interview";

type Outside = Playbook["outside"];

/** Other people's popular videos in the same space, read through the connected YouTube account. Empty when unavailable. */
export async function outsideExamples(): Promise<Outside> {
  const account = await usableAccount("youtube").catch(() => null);
  if (!account) return [];
  const headers = { Authorization: `Bearer ${account.accessToken}` };
  try {
    const since = new Date(Date.now() - 90 * 24 * HOUR).toISOString();
    const search = new URL(`${API}/search`);
    search.search = new URLSearchParams({
      part: "id",
      q: SEARCH_QUERY,
      type: "video",
      videoDuration: "short",
      order: "viewCount",
      publishedAfter: since,
      maxResults: "15",
    }).toString();
    const found = await fetch(search, { headers, signal: AbortSignal.timeout(20_000) });
    if (!found.ok) return [];
    const ids = ((await found.json()) as { items?: { id?: { videoId?: string } }[] }).items?.map((i) => i.id?.videoId).filter(Boolean) ?? [];
    if (!ids.length) return [];

    const details = new URL(`${API}/videos`);
    details.search = new URLSearchParams({ part: "snippet,statistics", id: ids.join(",") }).toString();
    const res = await fetch(details, { headers, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return [];
    const body = (await res.json()) as {
      items?: { snippet?: { title?: string; tags?: string[]; publishedAt?: string }; statistics?: Record<string, string> }[];
    };
    return (body.items ?? [])
      .map((v) => ({
        title: (v.snippet?.title ?? "").slice(0, 120),
        tags: (v.snippet?.tags ?? []).slice(0, 8),
        views: Number(v.statistics?.viewCount ?? 0),
        likes: Number(v.statistics?.likeCount ?? 0),
        comments: Number(v.statistics?.commentCount ?? 0),
        ageDays: Math.max(0, Math.floor((Date.now() - new Date(v.snippet?.publishedAt ?? Date.now()).getTime()) / (24 * HOUR))),
      }))
      .filter((v) => v.title && v.views > 0)
      .sort((a, b) => b.views - a.views)
      .slice(0, 12);
  } catch {
    return [];
  }
}

const ANALYST = `You are a growth analyst for short-form video. The project: a documentary series in which the creator meets one stranger per video and posts it as a short vertical video on YouTube Shorts, Instagram Reels, Threads and Facebook.
You are given "own" (this project's earlier posts per platform, with the person blanked out, the hashtags, the views, likes and comments, how many days online and the hour it went out) and "similar_videos" (other people's public videos that did well: title, tags, views).
Work out what separates the better results from the weaker ones, and what the similar videos do that the project's captions do not. Be concrete and honest:
- Only state a pattern the data supports. With fewer than about 6 own results in total, set confidence to "low" and say that the evidence is thin; lean on the similar videos and on good short-video practice instead, and label it as such.
- Rules must be things a caption or title writer controls: the opening line or hook, length, tone, question or statement, emoji, hashtag choice and count, the hour of posting. Do not give advice about filming or editing.
- Never recommend anything dishonest, such as clickbait that misrepresents the video, fake claims, or engagement bait ("like if...").
- Small numbers are noisy: do not treat one result as a rule.
Reply with JSON only: {"summary": "3 to 5 plain sentences", "rules": [up to 8 short, concrete do-statements], "avoid": [up to 6 short don't-statements], "confidence": "low" | "medium" | "high"}.`;

const strings = (v: unknown, max: number) =>
  (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim().slice(0, 240)).slice(0, max);

/** What the AI has learned so far. Rebuilt when it is old (or on request), otherwise reused. */
export async function getPlaybook(force = false): Promise<Playbook | null> {
  const settings = await loadPublishingSettings();
  const saved = settings.aiPlaybook;
  if (!force && saved && Date.now() - new Date(saved.updatedAt).getTime() < PLAYBOOK_MAX_AGE) return saved;

  const own = await pastResults([...PLATFORMS], new Date(), 20).catch(() => ({}));
  const ownCount = Object.values(own).reduce((n, list) => n + (list?.length ?? 0), 0);

  let outside = saved?.outside ?? [];
  let outsideAt = saved?.outsideAt ? new Date(saved.outsideAt) : null;
  if (force || !outsideAt || Date.now() - outsideAt.getTime() > OUTSIDE_MAX_AGE) {
    const fresh = await outsideExamples();
    if (fresh.length) {
      outside = fresh;
      outsideAt = new Date();
    }
  }
  if (!ownCount && !outside.length) return saved ?? null;

  const reply = JSON.parse(
    await chat(`${settings.aiBrief.trim()}\n\n${ANALYST}`, JSON.stringify({ own, similar_videos: outside.map(({ title, tags, views, likes, comments, ageDays }) => ({ title, tags, views, likes, comments, ageDays })) }), { temperature: 0.3 }),
  ) as Record<string, unknown>;

  const confidence = reply.confidence === "high" || reply.confidence === "medium" ? reply.confidence : "low";
  const playbook: Playbook = {
    summary: typeof reply.summary === "string" ? reply.summary.slice(0, 1200) : "",
    rules: strings(reply.rules, 8),
    avoid: strings(reply.avoid, 6),
    // Thin evidence is never presented as strong, whatever the AI says.
    confidence: ownCount < 6 ? "low" : confidence,
    updatedAt: new Date(),
    ownCount,
    outsideCount: outside.length,
    outside,
    outsideAt,
  };
  await PublishingSettings.updateOne({ key: "main" }, { $set: { aiPlaybook: playbook } });
  return playbook;
}

/** The captions the AI may change: nobody wrote or edited them, and the post has not started. */
const changeable = (jobId: unknown): Record<string, unknown> => ({
  job: jobId,
  captionEdited: false,
  captionSource: { $ne: "manual" },
  status: { $in: ["pending", "queued"] },
  lockId: null,
});

/** Studies the evidence and rewrites the captions of one video. Records what happened on the video. */
export async function researchJob(jobId: string) {
  const settings = await loadPublishingSettings();
  const posts = await PlatformPost.find(changeable(jobId)).select("platform").lean();
  const note = async (summary: string, changed: Platform[] = [], compared = 0, error = "") => {
    const research = { at: new Date(), summary, changed, compared, error };
    await PublishingJob.updateOne({ _id: jobId }, { research, researchedAt: research.at });
    return research;
  };

  if (!posts.length) return note("Every caption was written by hand, so the AI left them alone.");

  try {
    const playbook = await getPlaybook().catch((err) => {
      if (err instanceof AiError && err.kind === "auth") throw err;
      console.warn("Could not update the playbook:", err instanceof Error ? err.message : err);
      return settings.aiPlaybook;
    });
    const { person, brief } = await personOf(jobId);
    const written = await writeCaptions(person, posts.map((p) => p.platform as Platform), brief, {
      playbook,
      outside: playbook?.outside ?? [],
      improve: true,
    });

    const changed: Platform[] = [];
    for (const post of posts) {
      const caption = written.captions[post.platform as Platform];
      if (!caption) continue;
      const result = await PlatformPost.updateOne({ _id: post._id, ...changeable(jobId) }, { caption, captionSource: "ai", state: {} });
      if (result.matchedCount) changed.push(post.platform as Platform);
    }
    const compared = (playbook?.ownCount ?? 0) + (playbook?.outsideCount ?? 0);
    const why = written.improved?.why || playbook?.summary || "";
    return note(changed.length ? why || "Captions were rewritten using what the AI has learned." : "No caption could be improved this time.", changed, compared);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`Research for job ${jobId} failed:`, message);
    return note("The AI could not research this video, so its captions stay as they were.", [], 0, message.slice(0, 200));
  }
}

/** The video that will go out next, if that is soon and the AI has not studied it yet. */
export async function dueForResearch(now = new Date()) {
  const settings = await loadPublishingSettings();
  if (!settings.researchEnabled || !settings.aiEnabled || settings.paused || !aiConfigured()) return null;
  const horizon = now.getTime() + settings.researchLeadMinutes * 60_000;
  const open = { releasedAt: null, removedAt: null, paused: false, blockedReason: "" };

  const scheduled = await PublishingJob.findOne({ ...open, mode: "scheduled", researchedAt: null, scheduledFor: { $lte: new Date(horizon) } })
    .sort({ scheduledFor: 1 })
    .select("_id")
    .lean();
  if (scheduled) return String(scheduled._id);

  const next = await PublishingJob.findOne({ ...open, mode: "queue" }).sort({ queuedAt: 1, _id: 1 }).select("notBefore researchedAt").lean();
  if (!next || next.researchedAt) return null;
  // A video held back while a platform catches up is not going out soon.
  const ready = [...(await readyPlatforms())];
  if (!ready.length || blocking(await platformsBehind(ready), settings).length) return null;
  const free = settings.lastReleaseAt ? settings.lastReleaseAt.getTime() + settings.intervalMinutes * 60_000 : 0;
  const due = Math.max(free, next.notBefore?.getTime() ?? 0);
  return due <= horizon ? String(next._id) : null;
}

/** Called on every tick. Takes the next video that is due for research, once, and studies it. */
export async function researchNext(now = new Date()) {
  const id = await dueForResearch(now);
  if (!id) return;
  // Claim it first, so two servers never research the same video.
  const claimed = await PublishingJob.updateOne({ _id: id, researchedAt: null }, { researchedAt: now });
  if (!claimed.modifiedCount) return;
  await Promise.race([
    researchJob(id),
    new Promise((resolve) => setTimeout(resolve, RESEARCH_TIMEOUT_MS)),
  ]);
}
