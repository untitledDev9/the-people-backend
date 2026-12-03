import { Schema, model } from "mongoose";

/** A behind-the-scenes clip or photo. Not tied to a participant and never takes a number. */
const momentSchema = new Schema(
  {
    kind: { type: String, enum: ["video", "image"], required: true },
    media: {
      type: new Schema({ url: { type: String, required: true }, publicId: { type: String, required: true } }, { _id: false }),
      required: true,
    },
    caption: { type: String, trim: true, maxlength: 300, default: "" },
    consentConfirmed: { type: Boolean, required: true, default: false },
    isPublished: { type: Boolean, required: true, default: false },
  },
  { timestamps: true },
);

momentSchema.index({ isPublished: 1, createdAt: -1 });

// Same rule as participants: nothing goes public without consent.
momentSchema.pre("validate", function () {
  if (this.isPublished && !this.consentConfirmed) {
    this.invalidate("isPublished", "A moment cannot be published without consent");
  }
});

export const Moment = model("Moment", momentSchema);
