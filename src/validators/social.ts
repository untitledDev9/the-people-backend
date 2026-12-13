import { z } from "zod";
import { DEFAULT_TEMPLATES } from "../models/PublishingSettings.js";
import { PLATFORMS } from "../services/social/types.js";

export const platformInput = z.enum(PLATFORMS);
const platforms = z.array(platformInput).transform((list) => [...new Set(list)]);
const caption = z.string().trim().max(5000);
const futureDate = z.coerce.date({ message: "A valid date is required" });

export const jobListQuery = z.object({
  view: z.enum(["queue", "history"]).default("queue"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(48).default(12),
});

export const createJobsInput = z.object({
  participantIds: z.array(z.string().regex(/^[a-f0-9]{24}$/i, "Invalid id")).min(1).max(48),
  mode: z.enum(["queue", "scheduled", "now"]).default("queue"),
  scheduledFor: futureDate.optional(),
});

export const jobUpdateInput = z.object({
  platforms: platforms.pipe(z.array(platformInput).min(1, "Choose at least one platform")).optional(),
  captions: z
    .object({ instagram: caption, facebook: caption, youtube: caption, threads: caption })
    .partial()
    .optional(),
});

export const jobActionInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("schedule"), scheduledFor: futureDate }),
  z.object({ action: z.enum(["publish_now", "queue", "pause", "resume", "remove"]) }),
]);

export const catchUpInput = z.object({ everyMinutes: z.number().int().min(5).max(10080).optional() });

export const aiDraftInput = z.object({ platforms: platforms.optional() });

export const resolveInput = z.object({
  url: z.union([z.literal(""), z.string().trim().url().max(500).regex(/^https:/i, "Use the https link")]).default(""),
});

export const publishingSettingsInput = z
  .object({
    intervalMinutes: z.number().int().min(5, "The shortest interval is 5 minutes").max(10080),
    paused: z.boolean(),
    autoEnqueue: z.boolean(),
    holdMinutes: z.number().int().min(0).max(1440),
    keepInStep: z.boolean(),
    maxBehind: z.number().int().min(0, "Cannot be negative").max(50),
    stepIgnore: platforms,
    aiEnabled: z.boolean(),
    researchEnabled: z.boolean(),
    researchLeadMinutes: z.number().int().min(1, "At least 1 minute").max(120),
    aiBrief: z.string().trim().min(20, "Tell the AI a little about the project").max(4000),
    defaultPlatforms: platforms.pipe(z.array(platformInput).min(1, "Choose at least one platform")),
    captionTemplates: z.object({
      instagram: caption.min(1, "Captions cannot be empty"),
      facebook: caption.min(1, "Captions cannot be empty"),
      youtube: caption.min(1, "Captions cannot be empty"),
      threads: caption.min(1, "Captions cannot be empty").default(DEFAULT_TEMPLATES.threads),
    }),
  })
  .partial();
