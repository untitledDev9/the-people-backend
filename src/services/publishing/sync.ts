import { PublishingJob } from "../../models/PublishingJob.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import { Participant } from "../../models/Participant.js";
import { loadPublishingSettings } from "../../models/PublishingSettings.js";
import { formatName } from "../../utils/formatName.js";
import { aiConfigured, applyAiCaptions } from "./ai.js";
import { captionFor } from "./captions.js";
import { cancelPosts, enqueue } from "./jobs.js";
import type { Platform } from "../social/types.js";

/** Publishing must never stop a participant from being saved, so problems are only logged. */
async function safely(what: string, work: () => Promise<void>) {
  try {
    await work();
  } catch (err) {
    console.error(`Social publishing: ${what} failed`, err);
  }
}

/**
 * Call after a participant is created or edited. Only a newly attached video is queued, so editing
 * someone who was already on the site never posts their old video.
 */
export const participantSaved = (participantId: unknown, videoChanged: boolean) =>
  safely("sync after save", async () => {
    const p = await Participant.findById(participantId as string).lean();
    if (!p) return;
    const video = p.video as { url: string; publicId: string } | null;
    const settings = await loadPublishingSettings();

    if (videoChanged) {
      // Drop anything still waiting to send a video that has been replaced or removed.
      const stale = await PublishingJob.find({ participant: p._id, videoPublicId: { $ne: video?.publicId ?? "" } });
      for (const job of stale) {
        await cancelPosts({ job: job._id });
        await PublishingJob.updateOne({ _id: job._id }, { removedAt: new Date(), blockedReason: "The video was replaced." });
      }
      // Once a platform has this person, a replacement video is only sent if the admin asks.
      const alreadyOut = await PlatformPost.exists({
        participant: p._id,
        status: { $in: ["publishing", "published", "needs_review"] },
      });
      if (video && settings.autoEnqueue && !alreadyOut) await enqueue(String(p._id));
    }

    // Keep names and untouched captions in step with the profile.
    const jobs = await PublishingJob.find({ participant: p._id, removedAt: null });
    for (const job of jobs) {
      const renamed = job.participantName !== formatName(p.displayName);
      job.set({ participantName: formatName(p.displayName), blockedReason: "" });
      await job.save();
      const posts = await PlatformPost.find({
        job: job._id,
        captionEdited: false,
        status: { $in: ["pending", "queued", "failed", "requires_reconnection"] },
      });
      for (const post of posts) {
        // An AI caption stays as written, unless the name it was written for has changed.
        if (post.captionSource === "ai" && !renamed) continue;
        const caption = captionFor(post.platform as Platform, settings.captionTemplates![post.platform as Platform], {
          number: p.participantNumber,
          name: formatName(p.displayName),
          location: p.location,
          event: p.eventName,
        });
        await PlatformPost.updateOne({ _id: post._id }, { caption, captionSource: "template" });
      }
      if (renamed && aiConfigured()) {
        void applyAiCaptions(String(job._id)).catch((err) => console.error("AI captions failed:", err instanceof Error ? err.message : err));
      }
    }
  });

/** Call before a participant is deleted, so nothing still queued for them can go out. */
export const participantDeleted = (participantId: unknown) =>
  safely("cleanup after delete", async () => {
    await cancelPosts({ participant: participantId });
    await PublishingJob.updateMany(
      { participant: participantId as string, removedAt: null },
      { removedAt: new Date(), blockedReason: "The participant was deleted." },
    );
  });
