import { Schema, model } from "mongoose";
import { PLATFORMS, POST_STATUSES } from "../services/social/types.js";

/** The state of one video on one platform. */
const platformPostSchema = new Schema(
  {
    job: { type: Schema.Types.ObjectId, ref: "PublishingJob", required: true },
    participant: { type: Schema.Types.ObjectId, ref: "Participant", required: true },
    videoPublicId: { type: String, required: true },
    platform: { type: String, enum: PLATFORMS, required: true },
    status: { type: String, enum: POST_STATUSES, default: "pending" },
    caption: { type: String, default: "", maxlength: 6000 },
    captionEdited: { type: Boolean, default: false },
    /** Where the caption came from: the template, the AI, or an admin typing it. */
    captionSource: { type: String, enum: ["template", "ai", "manual"], default: "template" },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: () => new Date() },
    // A worker holds a post for a limited time, so two workers can never send the same one.
    lockedUntil: { type: Date, default: null },
    lockId: { type: String, default: null },
    processingSince: { type: Date, default: null },
    state: { type: Schema.Types.Mixed, default: {} },
    externalId: { type: String, default: "" },
    url: { type: String, default: "" },
    publishedAt: { type: Date, default: null },
    lastError: { type: String, default: "" },
    /** Latest numbers from the platform, refreshed every few hours after publishing. */
    stats: {
      type: new Schema(
        {
          views: { type: Number, default: null },
          likes: { type: Number, default: null },
          comments: { type: Number, default: null },
          fetchedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    log: { type: [new Schema({ at: Date, message: String }, { _id: false })], default: [] },
  },
  { timestamps: true, minimize: false },
);

// The duplicate guard: a video can only ever have one post per platform.
platformPostSchema.index({ participant: 1, videoPublicId: 1, platform: 1 }, { unique: true });
platformPostSchema.index({ job: 1 });
platformPostSchema.index({ status: 1, nextAttemptAt: 1 });
platformPostSchema.index({ platform: 1, publishedAt: -1 });

export const PlatformPost = model("PlatformPost", platformPostSchema);
