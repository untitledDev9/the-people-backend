import { Schema, model } from "mongoose";

/** One participant video waiting to be (or already) sent to social platforms. */
const publishingJobSchema = new Schema(
  {
    participant: { type: Schema.Types.ObjectId, ref: "Participant", required: true },
    // Copies, so the history still reads correctly after a participant is deleted.
    participantNumber: { type: Number, required: true },
    participantName: { type: String, required: true },
    videoUrl: { type: String, required: true },
    videoPublicId: { type: String, required: true },
    mode: { type: String, enum: ["queue", "scheduled", "now"], default: "queue" },
    scheduledFor: { type: Date, default: null },
    /** Queue mode: never released before this, which leaves time to edit captions. */
    notBefore: { type: Date, default: () => new Date() },
    queuedAt: { type: Date, default: () => new Date() },
    releasedAt: { type: Date, default: null },
    paused: { type: Boolean, default: false },
    removedAt: { type: Date, default: null },
    blockedReason: { type: String, default: "" },
    /** Set once the AI has studied results before this video goes out, so it happens only once. */
    researchedAt: { type: Date, default: null },
    research: {
      type: new Schema(
        { at: Date, summary: String, changed: [String], compared: Number, error: String },
        { _id: false },
      ),
      default: null,
    },
  },
  { timestamps: true },
);

publishingJobSchema.index({ participant: 1, videoPublicId: 1 }, { unique: true });
publishingJobSchema.index({ releasedAt: 1, removedAt: 1, mode: 1, queuedAt: 1 });

export const PublishingJob = model("PublishingJob", publishingJobSchema);
