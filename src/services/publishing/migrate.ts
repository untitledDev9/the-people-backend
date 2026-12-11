import { PlatformPost } from "../../models/PlatformPost.js";
import { PublishingJob } from "../../models/PublishingJob.js";
import { Participant } from "../../models/Participant.js";
import {
  DEFAULT_TEMPLATES,
  OLD_DEFAULT_TEMPLATES,
  PublishingSettings,
  loadPublishingSettings,
} from "../../models/PublishingSettings.js";
import { formatName } from "../../utils/formatName.js";
import { PLATFORMS, type Platform } from "../social/types.js";
import { captionFor, ensureName } from "./captions.js";

/**
 * Runs at every start and is safe to repeat. It brings the person's name into captions that were made
 * before names were required: untouched default templates are replaced, and videos still waiting get a
 * caption that names the person. Captions the admin wrote or edited are never changed.
 */
export async function addNamesToCaptions() {
  const settings = await loadPublishingSettings();
  const templates = { ...settings.captionTemplates } as Record<Platform, string>;

  const changed: Record<string, string> = {};
  for (const platform of PLATFORMS) {
    if (templates[platform] === OLD_DEFAULT_TEMPLATES[platform as keyof typeof OLD_DEFAULT_TEMPLATES]) {
      templates[platform] = DEFAULT_TEMPLATES[platform as keyof typeof DEFAULT_TEMPLATES];
      changed[`captionTemplates.${platform}`] = templates[platform];
    }
  }
  if (Object.keys(changed).length) await PublishingSettings.updateOne({ key: "main" }, { $set: changed });

  const waiting = await PlatformPost.find({
    captionEdited: false,
    captionSource: { $ne: "manual" },
    status: { $in: ["pending", "queued", "failed", "requires_reconnection"] },
  });
  let updated = 0;
  for (const post of waiting) {
    const job = await PublishingJob.findById(post.job).lean();
    const person = await Participant.findById(post.participant).lean();
    if (!job || !person || job.removedAt) continue;
    const name = formatName(person.displayName);
    const platform = post.platform as Platform;
    const caption =
      post.captionSource === "ai"
        ? ensureName(platform, post.caption, name) // keep the AI's words, only add the name
        : captionFor(platform, templates[platform], {
            number: person.participantNumber,
            name,
            location: person.location,
            event: person.eventName,
          });
    if (caption === post.caption) continue;
    await PlatformPost.updateOne({ _id: post._id }, { caption });
    updated++;
  }
  if (updated || Object.keys(changed).length) {
    console.log(`Social publishing: added names to ${updated} waiting caption(s), ${Object.keys(changed).length} template(s) updated`);
  }
}
