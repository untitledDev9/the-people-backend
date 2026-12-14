import { Schema, model } from "mongoose";
import { PLATFORMS, type Platform } from "../services/social/types.js";
import { isParked } from "../services/social/parked.js";

/** What the AI has worked out about what makes this project's videos do well. */
export interface Playbook {
  summary: string;
  rules: string[];
  avoid: string[];
  confidence: "low" | "medium" | "high";
  updatedAt: Date;
  /** How many of this project's own results it studied, and how many other videos it compared against. */
  ownCount: number;
  outsideCount: number;
  /** Other videos used for comparison, kept so they need not be searched for again straight away. */
  outside: { title: string; tags: string[]; views: number; likes: number; comments: number; ageDays: number }[];
  outsideAt: Date | null;
}

export const DEFAULT_TEMPLATES = {
  instagram:
    "Meet {name}, another incredible person on my journey to meeting 5,000 unique people! ❤️\nPerson #{number}.\n📍 {location}",
  facebook: "Another introduction, another connection! Meet {name}.\nPerson #{number} out of 5,000. ❤️",
  threads: "Meet {name}, Person #{number} out of 5,000. One introduction at a time. ❤️\n#5000PeopleProject",
  youtube: "Meet {name} | Person #{number} | The 5,000 People Project\n#5000PeopleProject #Shorts",
};

/** The templates before the name was added. A saved template that still equals one of these was never customised. */
export const OLD_DEFAULT_TEMPLATES = {
  instagram:
    "Meet another incredible person on my journey to meeting 5,000 unique people! ❤️\nPerson #{number}.\n📍 {location}",
  facebook: "Another introduction, another connection!\nPerson #{number} out of 5,000. ❤️",
  youtube: "Meet Person #{number} | The 5,000 People Project\n#5000PeopleProject #Shorts",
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
      threads: { type: String, default: DEFAULT_TEMPLATES.threads },
    },
    /** A new video is only released once every connected platform has posted all the earlier ones. */
    keepInStep: { type: Boolean, default: true },
    /** How many videos a platform may still owe before a new video is released. 0 means fully in step. */
    maxBehind: { type: Number, default: 0, min: 0, max: 50 },
    /** Platforms that never hold the queue back, however far behind they are. */
    stepIgnore: { type: [{ type: String, enum: PLATFORMS }], default: () => [] },
    aiEnabled: { type: Boolean, default: true },
    aiBrief: { type: String, default: DEFAULT_BRIEF, maxlength: 4000 },
    /** Shortly before a video goes out, the AI studies earlier results and similar videos and rewrites its captions. */
    researchEnabled: { type: Boolean, default: true },
    researchLeadMinutes: { type: Number, default: 10, min: 1, max: 120 },
    /** What the AI has learned so far. Rebuilt every few hours, and kept so it is not paid for again for every video. */
    aiPlaybook: { type: Schema.Types.Mixed, default: null },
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
  // Platforms that were removed from the product (X) may still be saved in old settings.
  const defaultPlatforms = (doc!.defaultPlatforms as string[]).filter((p) => (PLATFORMS as readonly string[]).includes(p) && !isParked(p));
  // Templates saved before a platform existed are missing it.
  const captionTemplates = { ...DEFAULT_TEMPLATES, ...(doc!.captionTemplates ?? {}) };
  return { ...doc!, defaultPlatforms, captionTemplates, keepInStep: doc!.keepInStep ?? true, maxBehind: doc!.maxBehind ?? 0, stepIgnore: (doc!.stepIgnore ?? []) as Platform[], aiEnabled: doc!.aiEnabled ?? true, aiBrief: doc!.aiBrief || DEFAULT_BRIEF, researchEnabled: doc!.researchEnabled ?? true, researchLeadMinutes: doc!.researchLeadMinutes ?? 10, aiPlaybook: (doc!.aiPlaybook ?? null) as Playbook | null };
}
