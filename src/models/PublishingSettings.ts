import { Schema, model } from "mongoose";
import { PLATFORMS } from "../services/social/types.js";

export const DEFAULT_TEMPLATES = {
  instagram:
    "Meet {name}, another incredible person on my journey to meeting 5,000 unique people! ❤️\nPerson #{number}.\n📍 {location}",
  facebook: "Another introduction, another connection! Meet {name}.\nPerson #{number} out of 5,000. ❤️",
  youtube: "Meet {name} | Person #{number} | The 5,000 People Project\n#5000PeopleProject #Shorts",
  x: "Meet {name}, Person #{number} out of 5,000. One introduction at a time. ❤️\n#5000PeopleProject",
};

/** The templates before the name was added. A saved template that still equals one of these was never customised. */
export const OLD_DEFAULT_TEMPLATES = {
  instagram:
    "Meet another incredible person on my journey to meeting 5,000 unique people! ❤️\nPerson #{number}.\n📍 {location}",
  facebook: "Another introduction, another connection!\nPerson #{number} out of 5,000. ❤️",
  youtube: "Meet Person #{number} | The 5,000 People Project\n#5000PeopleProject #Shorts",
  x: "Person #{number} out of 5,000. One introduction at a time. ❤️\n#5000PeopleProject",
};

/** What the AI is told about the project. Editable in the dashboard. */
export const DEFAULT_BRIEF = `The 5,000 People Project (tagline: "No Introduction Needed") is a documentary project. The creator is meeting 5,000 unique people, one introduction at a time. Each person is filmed in a short video and numbered in order: Person #0001, #0002 and so on, out of 5,000. The slogan is "5,000 people. 5,000 stories. One journey."
The captions are written by the creator, in the first person, to introduce one new person to followers.
Tone: warm, genuine, curious and grateful. Celebrate meeting the person without exaggeration. No clickbait, no sales language, no pressure to follow or share.
Always keep the hashtag #5000PeopleProject.`;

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
    aiEnabled: { type: Boolean, default: true },
    aiBrief: { type: String, default: DEFAULT_BRIEF, maxlength: 4000 },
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
  // Settings saved before the AI existed do not have these fields yet.
  return { ...doc!, aiEnabled: doc!.aiEnabled ?? true, aiBrief: doc!.aiBrief || DEFAULT_BRIEF };
}
