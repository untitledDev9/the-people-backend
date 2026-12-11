import { Schema, model } from "mongoose";
import { PLATFORMS } from "../services/social/types.js";

export const DEFAULT_TEMPLATES = {
  instagram:
    "Meet another incredible person on my journey to meeting 5,000 unique people! ❤️\nPerson #{number}.\n📍 {location}",
  facebook: "Another introduction, another connection!\nPerson #{number} out of 5,000. ❤️",
  youtube: "Meet Person #{number} | The 5,000 People Project\n#5000PeopleProject #Shorts",
  x: "Person #{number} out of 5,000. One introduction at a time. ❤️\n#5000PeopleProject",
};

const publishingSettingsSchema = new Schema(
  {
    key: { type: String, default: "main", unique: true },
    intervalMinutes: { type: Number, default: 60, min: 5, max: 10080 },
    paused: { type: Boolean, default: false },
    autoEnqueue: { type: Boolean, default: true },
    holdMinutes: { type: Number, default: 15, min: 0, max: 1440 },
    defaultPlatforms: { type: [{ type: String, enum: PLATFORMS }], default: () => [...PLATFORMS] },
    captionTemplates: {
      instagram: { type: String, default: DEFAULT_TEMPLATES.instagram },
      facebook: { type: String, default: DEFAULT_TEMPLATES.facebook },
      youtube: { type: String, default: DEFAULT_TEMPLATES.youtube },
      x: { type: String, default: DEFAULT_TEMPLATES.x },
    },
    /** When the queue last let a video go. The next one waits a full interval after this. */
    lastReleaseAt: { type: Date, default: null },
  },
  { timestamps: true },
);

export const PublishingSettings = model("PublishingSettings", publishingSettingsSchema);

export async function loadPublishingSettings() {
  const doc = await PublishingSettings.findOneAndUpdate(
    { key: "main" },
    { $setOnInsert: { key: "main" } },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
  ).lean();
  return doc!;
}
