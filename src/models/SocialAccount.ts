import { Schema, model } from "mongoose";
import { PLATFORMS } from "../services/social/types.js";

/** One connected account per platform. Tokens are stored encrypted and never leave the server. */
const socialAccountSchema = new Schema(
  {
    platform: { type: String, enum: PLATFORMS, required: true, unique: true },
    accountId: { type: String, required: true },
    displayName: { type: String, default: "" },
    username: { type: String, default: "" },
    avatarUrl: { type: String, default: "" },
    accessToken: { type: String, required: true, select: false },
    refreshToken: { type: String, default: "", select: false },
    tokenExpiresAt: { type: Date, default: null },
    scopes: { type: [String], default: [] },
    status: { type: String, enum: ["connected", "expired", "invalid"], default: "connected" },
    lastError: { type: String, default: "" },
    meta: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, minimize: false },
);

export const SocialAccount = model("SocialAccount", socialAccountSchema);
